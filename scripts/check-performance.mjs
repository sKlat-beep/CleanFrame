// Bounded browser performance audit of production views. This is not a TV benchmark.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { openPreview, root } from './browser.mjs';

const STARTUP_BUDGET = 2500; // Slowest startupMs in three runs was 1085 ms (945, 1005, 1085); twice that, rounded up to the next 500 ms.
const output = root + '.local/qa/performance/';
mkdirSync(output, { recursive: true });
const sourceFiles = ['app/main.js', 'app/device.js', 'app/index.html', 'app/style.css', 'app/assets/wallpapers/catalog.js', 'app/assets/adaptive-ink.js'];
function hashes() {
  return Object.fromEntries(sourceFiles.map(file => {
    try { return [file, createHash('sha256').update(readFileSync(root + file)).digest('hex')]; }
    catch { return [file, null]; }
  }));
}
// CLEANFRAME_PERF_RECORDER=1 runs the whole check with the app's timing recorder switched on, to measure its overhead.
const recorder = process.env.CLEANFRAME_PERF_RECORDER === '1';
const report = {
  recorder, recorderMode: recorder ? 'on' : 'off',
  scope: 'Production /home/ in local Playwright Chromium, 1920×1080, CPU throttled 4×. Mocked public app inventory only. No TV contact or TV timing claim.',
  sourceBefore: hashes(), checks: [], warnings: [], failures: [], scenarios: [], errors: [],
  budgets: { keyP95Ms: 50, keyMaximumMs: 120, frameMaximumMs: 250, appearanceMaximumMs: 4000, launchIssueMaximumMs: 50, startupMaximumMs: STARTUP_BUDGET },
  notes: [
    'A 4× Chromium slowdown is a reproducible regression screen, not an emulation of the Samsung processor, GPU, decoder, memory limit or browser engine.',
    'Key work measures the complete production navigation handler, including render calls. Frame gaps include paint/compositing scheduling.',
    'DOM and post-GC JavaScript heap checks detect retained growth, not GPU texture allocation or total TV process memory.',
    'The localhost preview sends no-store; repeated asset transfers are reported separately from decoded-image or DOM retention.'
  ]
};
let preview, page, cdp, layers = [];
function check(name, passed, detail) {
  report.checks.push({ name, passed, ...(detail === undefined ? {} : { detail }) });
  if (!passed) report.failures.push({ name, detail });
}
const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
const ready = () => page.waitForFunction(() => window.ShoreQA && ShoreQA.ready(), null, { timeout: 15000 });
const call = (method, ...args) => page.evaluate(([name, a]) => ShoreQA[name](...a), [method, args]);
async function look(patch) { await call('look', patch); await ready(); await page.waitForTimeout(230); }
async function scene(name) { await call('scene', name); await page.waitForFunction(() => !ShoreQA.state().catalog.loading); await page.waitForTimeout(230); }
const percentile = (list, p) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * p))] || 0;
async function sample(name, keys, rounds = 4) {
  const before = await metrics();
  const raw = await page.evaluate(async ({ keys, rounds }) => {
    const frames = [], work = [], longTasks = [];
    let stop = false, previous, frame;
    const observer = typeof PerformanceObserver === 'function' ? new PerformanceObserver(list => list.getEntries().forEach(e => longTasks.push({ start: e.startTime, duration: e.duration }))) : null;
    try { observer?.observe({ type: 'longtask' }); } catch {}
    const tick = time => { if (previous !== undefined) frames.push(time - previous); previous = time; if (!stop) frame = requestAnimationFrame(tick); };
    frame = requestAnimationFrame(tick);
    // Two frames settle instrumentation before inputs begin.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    for (let round = 0; round < rounds; round++) for (const key of keys) {
      const start = performance.now(); ShoreQA.nav(key); work.push(performance.now() - start);
      await new Promise(resolve => setTimeout(resolve, 55));
    }
    await new Promise(resolve => setTimeout(resolve, 240));
    stop = true; cancelAnimationFrame(frame); observer?.disconnect();
    return { work, frames, longTasks, where: ShoreQA.where() };
  }, { keys, rounds });
  const after = await metrics();
  const value = {
    name, keys: raw.work.length, keyP50Ms: percentile(raw.work, .5), keyP95Ms: percentile(raw.work, .95), keyMaximumMs: Math.max(...raw.work),
    frameP95Ms: percentile(raw.frames, .95), frameMaximumMs: Math.max(...raw.frames), longTasks: raw.longTasks,
    taskDurationMs: (after.TaskDuration - before.TaskDuration) * 1000,
    scriptDurationMs: (after.ScriptDuration - before.ScriptDuration) * 1000,
    layoutDurationMs: (after.LayoutDuration - before.LayoutDuration) * 1000,
    recalcDurationMs: (after.RecalcStyleDuration - before.RecalcStyleDuration) * 1000,
    focus: raw.where, raw
  };
  report.scenarios.push(value);
  check(name + ': bounded key work', value.keyP95Ms < report.budgets.keyP95Ms && value.keyMaximumMs < report.budgets.keyMaximumMs, { p95: value.keyP95Ms, max: value.keyMaximumMs });
  check(name + ': no long frame stall', value.frameMaximumMs < report.budgets.frameMaximumMs, { p95: value.frameP95Ms, max: value.frameMaximumMs });
  check(name + ': one visible focus', raw.where.focusCount === 1, raw.where);
  if (value.keyP95Ms > 16.7 || value.frameP95Ms > 33.5) report.warnings.push({ name, reason: 'Work exceeded one 60Hz frame or recurring frame gaps exceeded two frames.', keyP95Ms: value.keyP95Ms, frameP95Ms: value.frameP95Ms });
  console.log(name + ': key p95 ' + value.keyP95Ms.toFixed(1) + 'ms, max ' + value.keyMaximumMs.toFixed(1) + 'ms; frame max ' + value.frameMaximumMs.toFixed(1) + 'ms');
}
const median = list => percentile(list, .5);
const goHome = async patch => { await scene('home'); if (patch) await look(patch); };
// Presses OK on a focused app tile the way the remote does and times it until the mocked tizen.application.launch is called.
async function launchSample(name, runs) {
  const times = [];
  for (let i = 0; i < runs; i++) {
    await goHome();
    if (i % 3) await call('nav', Array(i % 3).fill('right'));
    const where = await call('where');
    check(name + ' run ' + (i + 1) + ': an app tile is focused', /^home\.app\./.test(where.focusAction || ''), where);
    const ms = await page.evaluate(async () => {
      window.__launchAt = 0;
      const start = performance.now(); ShoreQA.nav('ok');
      const stamp = window.__launchAt;
      return stamp ? stamp - start : -1;
    });
    times.push(ms);
    await page.waitForTimeout(350);
  }
  const value = { name, runs: times.length, launchMs: times, medianMs: median(times), maximumMs: Math.max(...times) };
  report.launchSelection = value;
  check(name + ': launch call issued every run', times.every(t => t >= 0), times);
  check(name + ': launch issued within budget', value.maximumMs < report.budgets.launchIssueMaximumMs, { median: value.medianMs, max: value.maximumMs });
  console.log(name + ': median ' + value.medianMs.toFixed(1) + 'ms, max ' + value.maximumMs.toFixed(1) + 'ms over ' + times.length + ' runs');
}
// Times the work to open a Samsung page, then Down and Up on it.
async function panelSample(group, action, keys) {
  const name = 'TV settings ' + group;
  const ms = await page.evaluate(action => { const start = performance.now(); const r = ShoreQA.activate(action); return r ? performance.now() - start : -1; }, action);
  const valuesMs = await page.evaluate(() => new Promise(done => {
    const start = performance.now(), shown = () => document.querySelector('#appearance .is-info, #appearance [data-action="sound.volume"]');
    (function poll() { if (shown()) done(performance.now() - start); else if (performance.now() - start > 3000) done(-1); else setTimeout(poll, 10); }());
  }));
  await page.waitForTimeout(150);
  (report.panelOpens = report.panelOpens || []).push({ name, openMs: ms, valuesAfterMs: valuesMs });
  check(name + ': page opened with one focus', ms >= 0 && (await call('where')).focusCount <= 1, { ms, where: await call('where') });
  check(name + ': open within key budget while the TV read blocks for 150 ms', ms < report.budgets.keyMaximumMs, { openMs: ms });
  check(name + ': values arrive after the page is drawn', valuesMs >= 0, { valuesAfterMs: valuesMs });
  await sample(name + ' navigation', keys);
  await call('nav', 'back'); await page.waitForTimeout(150);
}
async function memory() {
  await cdp.send('HeapProfiler.collectGarbage');
  const m = await metrics(), dom = await cdp.send('Memory.getDOMCounters');
  const images = await page.evaluate(() => ({ elements: document.images.length, sources: [...new Set([...document.images].map(i => i.currentSrc || i.src))], resources: performance.getEntriesByType('resource').filter(r => /\/(wallpapers|materials)\//.test(r.name)).length }));
  return { heapBytes: m.JSHeapUsedSize, dom, images };
}

try {
  preview = await openPreview();
  page = await preview.browser.newPage({ viewport: { width: 1920, height: 1080 } });
  page.on('pageerror', error => report.errors.push(error.message));
  page.on('response', response => { if (response.status() >= 400 && !response.url().includes('webapis.js')) report.errors.push(response.status() + ' ' + response.url()); });
  page.on('requestfailed', request => { if (!page.__closing && request.failure()?.errorText !== 'net::ERR_ABORTED') report.errors.push(request.failure()?.errorText + ' ' + request.url()); });
  await page.addInitScript(withRecorder => {
    if (withRecorder) localStorage.setItem('cleanframe.perf', '1');
    const primary = [
      ['IkWsFHtOY9.Stremio', 'Stremio'], ['org.tizen.netflix-app', 'Netflix'], ['MCmYXNxgcu.DisneyPlus', 'Disney+'],
      ['9Ur5IzDKqV.TizenYouTube', 'YouTube'], ['com.samsung.tv.aria-video', 'Apple TV'], ['org.tizen.primevideo', 'Prime Video'],
      ['mWK87Xghap.ABCiview', 'ABC iview'], ['OyE7OuxlUi.SBSOnDemand', 'SBS On Demand'], ['org.tizen.apple.apple-music', 'Apple Music']
    ];
    const catalogue = primary.map(([id, name]) => ({ id, name, show: true, iconPath: '' }));
    for (let i = 0; i < 14; i++) catalogue.push({ id: 'Qa12345678.Stream' + i, name: 'Streaming app ' + String(i + 1).padStart(2, '0'), show: true, iconPath: '' });
    window.__launchAt = 0;
    window.tizen = { application: {
      getAppsInfo(ok) { setTimeout(() => ok(catalogue), 0); },
      launch(id, ok) { window.__launchAt = performance.now(); setTimeout(ok, 0); }
    }, systeminfo: { getCapability: key => { if (key !== 'http://tizen.org/feature/tv.audio') throw Error('unexpected capability ' + key); return true; } } };
    // Minimum copy of the TV audio, network and product-info mocks in check-browser.mjs, for the Sound, Network and TV information pages.
    // Each first read blocks for 150 ms, as a blocking call into the TV does, so a page that reads before it draws misses the key budget.
    const blockLikeTheTv = () => { const until = performance.now() + 150; while (performance.now() < until) { /* busy */ } };
    const audio = { volume: 40, muted: false };
    tizen.tvaudiocontrol = {
      getVolume() { blockLikeTheTv(); return audio.volume; }, setVolume(v) { audio.volume = v; }, isMute() { return audio.muted; }, setMute(m) { audio.muted = m; },
      getOutputMode() { return 'DOLBY'; }, setVolumeChangeListener() {}, unsetVolumeChangeListener() {}
    };
    window.webapis = {
      network: {
        getActiveConnectionType() { blockLikeTheTv(); return 1; }, getIp() { return '192.168.1.20'; }, getMac() { return 'AA:BB:CC:00:11:22'; },
        getDns() { return '192.168.1.1'; }, getGateway() { return '192.168.1.1'; }, getTVName() { return 'Living room Frame'; },
        getWiFiSsid() { return 'HomeNet'; }, getWiFiSignalStrengthLevel() { return 4; }
      },
      productinfo: {
        getModel() { blockLikeTheTv(); return 'QA50LS03T'; }, getRealModel() { return 'QE50LS03TAUXXU'; }, getFirmware() { return 'T-TKP7AKUC-1234'; },
        isUdPanelSupported() { return true; }, is8KPanelSupported() { return false; }, isOledPanelSupported() { return false; }, getDuid() { return 'PRIVATE-DUID-0001'; }
      },
      avinfo: { isHdrTvSupport() { return true; } }
    };
    localStorage.setItem('cleanframe.home.v1', JSON.stringify({ dock: ['stremio', 'netflix', 'disneyplus', 'youtube', 'appletv', 'primevideo', 'abciview', 'sbs', 'applemusic'].concat(Array.from({ length: 21 }, (_, i) => 'ZzQq' + String(i).padStart(2, '0') + 'abcd.App' + i)), wallpaper: 'misty', mode: 'fixed', theme: 'shore', lastApp: 'netflix', version: 3, watched: ['netflix', 'youtube', 'primevideo', 'applemusic'] }));
  }, recorder);
  cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await cdp.send('LayerTree.enable');
  cdp.on('LayerTree.layerTreeDidChange', e => { layers = e.layers || []; });
  const start = Date.now();
  await page.goto(preview.baseURL + '/home/'); await ready(); await page.waitForLoadState('networkidle');
  report.startupMs = Date.now() - start;
  check('Startup within budget', report.startupMs < report.budgets.startupMaximumMs, { startupMs: report.startupMs, budget: report.budgets.startupMaximumMs });
  const startupResources = await page.evaluate(() => performance.getEntriesByType('resource').map(r => r.name));
  check('No wallpaper gallery thumbnail fetch at startup', !startupResources.some(u => /-thumb\./.test(u)));
  await look({ bg: 'photo', layout: 'list', apps: 'both', controls: 'icons', focus: 'glass', material: 'soft', font: 'manrope' });
  await sample('Photo List navigation', ['down', 'down', 'down', 'up', 'up', 'up']);
  await look({ layout: 'dock' });
  await sample('Photo Dock navigation', ['right', 'right', 'right', 'left', 'left', 'left']);
  await call('nav', 'up');
  await sample('Dock utilities', ['right', 'right', 'left', 'left']);
  await scene('home'); await look({ layout: 'grid' });
  await sample('Photo Grid navigation', ['down', 'down', 'down', 'right', 'up', 'up', 'up', 'left']);
  await look({ tiles: 'color' });
  await sample('Grid App colour navigation', ['down', 'down', 'down', 'up', 'up', 'up']);
  await look({ tiles: 'glass', layout: 'dock' }); await call('nav', 'up');
  await scene('settings');
  await sample('Settings navigation', ['down', 'down', 'up', 'up']);
  await scene('apps');
  check('Performance inventory includes 23 real-adapter rows', (await call('state')).catalog.ids.length === 23);
  await sample('All Apps grid navigation', ['down', 'down', 'right', 'up', 'up', 'left']);
  await scene('editor');
  await sample('Apps on Home navigation', ['down', 'down', 'down', 'up', 'up', 'up']);
  await call('activate', 'editor.move.netflix');
  await sample('Picked-up app movement', ['down', 'up'], 6);
  await call('nav', 'back');
  await scene('appearance');
  await sample('Appearance row navigation', ['down', 'down', 'down', 'up', 'up', 'up']);
  await scene('home');
  await look({ font: 'newsreader', layout: 'list', apps: 'text', controls: 'text' });
  await sample('Newsreader List navigation', ['down', 'down', 'down', 'up', 'up', 'up']);
  await call('nav', 'right');
  await sample('Newsreader Home controls', ['up', 'up', 'down', 'down']);

  await goHome({ layout: 'grid' });
  await launchSample('App selection until launch is issued', 12);
  await goHome({ layout: 'grid' });
  await sample('Grid row scrolling', Array(5).fill('down').concat(Array(4).fill('up')), 4);
  await goHome();
  for (let i = 0; i < 4 && (await call('where')).zone !== 'recent'; i++) await call('nav', 'up');
  check('Recently watched row is focused', (await call('where')).zone === 'recent', await call('where'));
  await sample('Recently watched row', ['right', 'right', 'right', 'left', 'left', 'left'], 5);
  await goHome();
  await scene('settings');
  await call('activate', 'settings.group.samsung'); await page.waitForTimeout(200);
  await panelSample('Sound', 'samsung.sound', ['down', 'up', 'down', 'up']);
  await panelSample('Network', 'samsung.network', ['down', 'up', 'down', 'up']);
  await panelSample('TV information', 'samsung.system', ['down', 'up', 'down', 'up']);
  await goHome();

  const walls = await page.evaluate(() => CleanFrameWallpapers.map(w => w.id));
  const loadTimes = [];
  await scene('home');
  for (const wall of walls) {
    const t = Date.now(); await call('look', { wall, bg: 'photo' }); await ready();
    loadTimes.push({ wall, ms: Date.now() - t });
  }
  report.appearanceLoads = loadTimes;
  check('All photo bundles load within bounded browser budget', loadTimes.every(r => r.ms < report.budgets.appearanceMaximumMs), loadTimes);
  await page.waitForLoadState('networkidle');
  const beforeSame = await memory();
  const sameWall = (await call('state')).wallpaper;
  for (let i = 0; i < 4; i++) { await call('look', { wall: sameWall }); await ready(); }
  await page.waitForTimeout(100);
  const afterSame = await memory();
  check('Selecting current photo reuses bundle', beforeSame.images.resources === afterSame.images.resources && beforeSame.images.elements === afterSame.images.elements, { before: beforeSame.images, after: afterSame.images });
  // Prime the small cycle before comparing retained objects.
  const cycle = walls.slice(0, 3);
  for (const wall of cycle) { await call('look', { wall }); await ready(); }
  await page.waitForTimeout(300);
  report.memoryBefore = await memory();
  for (let repeat = 0; repeat < 4; repeat++) for (const wall of cycle) { await call('look', { wall }); await ready(); }
  await page.waitForTimeout(300);
  report.memoryAfter = await memory();
  const a = report.memoryAfter, b = report.memoryBefore;
  check('Photo cycles retain bounded DOM/image count', a.dom.nodes - b.dom.nodes < 40 && a.images.elements <= b.images.elements + 2, { before: b.dom, after: a.dom, imagesBefore: b.images.elements, imagesAfter: a.images.elements });
  check('Post-GC JS heap has no multi-megabyte growth over photo cycles', a.heapBytes - b.heapBytes < 2 * 1024 * 1024, { before: b.heapBytes, after: a.heapBytes, growth: a.heapBytes - b.heapBytes });

  await scene('appearance');
  // Background's current-photo swatch belongs to Settings, not selector preloading.
  await page.waitForLoadState('networkidle');
  const beforeGallery = await page.evaluate(() => performance.getEntriesByType('resource').length);
  await call('activate', 'background.wallpaper');
  await page.waitForFunction(() => ShoreQA.where().view === 'wallpaper');
  const beforePreview = (await call('state')).shown.wall;
  await call('nav', 'down');
  await page.waitForFunction(previous => !ShoreQA.state().pending && ShoreQA.state().shown.wall !== previous, beforePreview);
  await page.waitForLoadState('networkidle');
  report.gallery = await page.evaluate(start => ({
    thumbnailsFetched: [...new Set(performance.getEntriesByType('resource').filter(r => /-thumb\./.test(r.name)).map(r => r.name))].length,
    images: document.images.length, nodes: document.querySelectorAll('*').length,
    newPhotoResources: performance.getEntriesByType('resource').slice(start).filter(r => /\/(wallpapers|materials)\//.test(r.name)).map(r => r.name),
    shown: ShoreQA.state().shown.wall
  }), beforeGallery);
  // Small catalogue thumbnails are allowed; full photo/material bundles load on demand.
  check('Photo selector has bounded thumbnails and only the requested full preview bundle', report.gallery.images <= report.memoryAfter.images.elements + walls.length + 2 && report.gallery.newPhotoResources.filter(url => !/-thumb\.jpg$/.test(url)).every(url => url.includes('/' + report.gallery.shown + '.') || url.includes('/' + report.gallery.shown + '-')), report.gallery);
  await call('nav', 'back'); await ready(); await scene('home');

  report.layers = layers.filter(l => l.drawsContent).map(l => ({ width: l.width, height: l.height, paintCount: l.paintCount }));
  report.liveFilters = await page.evaluate(() => [...document.querySelectorAll('#stage, #stage *')].filter(e => e.getClientRects().length).map(e => {
    const s = getComputedStyle(e); return { tag: e.tagName, cls: e.className, filter: s.filter, backdrop: s.backdropFilter || s.webkitBackdropFilter || 'none' };
  }).filter(s => /blur|url\(/.test(s.filter) || s.backdrop !== 'none'));
  check('No runtime optical blur/backdrop layer', report.liveFilters.length === 0, report.liveFilters);
  check('No browser/resource errors', report.errors.length === 0, report.errors);
  report.sourceAfter = hashes();
  check('Source remained stable for measurements', JSON.stringify(report.sourceBefore) === JSON.stringify(report.sourceAfter));
} catch (error) {
  report.failures.push({ error: error.stack });
} finally {
  if (page) { page.__closing = true; await page.close(); }
  if (preview) await preview.close();
  report.finishedAt = new Date().toISOString();
  writeFileSync(output + 'production-performance.json', JSON.stringify(report, null, 2) + '\n');
}
console.log(report.checks.filter(c => c.passed).length + ' performance checks passed; ' + report.failures.length + ' failures; ' + report.warnings.length + ' frame-budget observations. Report: .local/qa/performance/production-performance.json');
if (report.failures.length) process.exitCode = 1;
