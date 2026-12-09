// Development only. Captures fixed screens of the desktop preview and compares two capture sets pixel by pixel.
//   node scripts/visual-diff.mjs capture <outDir> [--walls=all|id,id,...] [--only=<substring>]
//   node scripts/visual-diff.mjs compare <dirA> <dirB> [--tolerance=0]
// Mocks only the public Tizen boundary; never contacts a TV.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { chromium } from 'playwright';
import { openPreview, root } from './browser.mjs';

const FROZEN_TIME = new Date('2026-03-14T09:41:00');
const DEFAULT_WALLS = ['misty', 'forest', 'sydney', 'peaks', 'golden']; // light and dark photos
const LAYOUTS = ['list', 'dock', 'grid'];
const PRIMARY = ['stremio', 'netflix', 'disneyplus', 'youtube', 'appletv', 'primevideo', 'abciview', 'sbs', 'applemusic'];
const IDS = ['IkWsFHtOY9.Stremio', 'org.tizen.netflix-app', 'MCmYXNxgcu.DisneyPlus', '9Ur5IzDKqV.TizenYouTube', 'com.samsung.tv.aria-video', 'org.tizen.primevideo', 'mWK87Xghap.ABCiview', 'OyE7OuxlUi.SBSOnDemand', 'org.tizen.apple.apple-music'];
const NAMES = ['Stremio', 'Netflix', 'Disney+', 'YouTube', 'Apple TV', 'Prime Video', 'ABC iview', 'SBS On Demand', 'Apple Music'];
const EXTRA_12 = ['rJeHak5zRg.Spotify', '5b8c3eb16b.BeamCTVDev', 'AbCdEf1234.FamilyApp'];
const EXTRA_30 = Array.from({ length: 21 }, (_, i) => 'ZzQq' + String(i).padStart(2, '0') + 'abcd.App' + i);
const CATALOG = IDS.map((id, i) => ({ id, name: NAMES[i], show: true, iconPath: '' })).concat(
  [['rJeHak5zRg.Spotify', 'Spotify'], ['5b8c3eb16b.BeamCTVDev', 'HBO Max'], ['AbCdEf1234.FamilyApp', 'Family App']].map(([id, name]) => ({ id, name, show: true, iconPath: '' })),
  EXTRA_30.map((id, i) => ({ id, name: 'Test app ' + String(i).padStart(2, '0'), show: true, iconPath: '' })));
// Software rasterisation and a fixed colour profile, so blur and compositing round the same way on every run.
// The target TVs draw text without subpixel (LCD) smoothing: a probe on the reference TV found no coloured fringe pixels
// even on an opaque surface. Desktop Chromium uses it on opaque layers only, so without this flag a change that moves
// a layer boundary would show up here as a text difference that the TV cannot have.
const RENDER_ARGS = (process.env.VD_ARGS ?? '--disable-gpu --force-color-profile=srgb --disable-lcd-text').split(' ').filter(Boolean);
const WATCHED = ['netflix', 'youtube', 'primevideo', 'applemusic'];

// Fixed values for the Sound, Network and TV information pages, and a catalogue that answers at once.
function installMock(catalog) {
  window.ShoreQA = { minuteMs: 60000 };
  const audio = { volume: 40, muted: false };
  window.tizen = {
    application: {
      getCurrentApplication: () => ({ appInfo: { id: 'nClrkHome1.FrameHome' } }),
      getAppsInfo: ok => setTimeout(() => ok(catalog.map(a => ({ ...a }))), 0),
      launch: (id, ok) => setTimeout(ok, 0),
      launchAppControl: (control, id, ok) => setTimeout(ok, 0)
    },
    ApplicationControlData: function (key, value) { this.key = key; this.value = value; },
    ApplicationControl: function (operation, uri, mime, category, data) { Object.assign(this, { operation, uri, mime, category, data }); },
    systeminfo: {
      getCapability: () => true,
      getPropertyValue: (name, ok) => setTimeout(() => ok({ connected: [{ type: 'HDMI', number: 2 }], disconnected: [{ type: 'HDMI', number: 1 }, { type: 'HDMI', number: 3 }] }), 0)
    },
    tvwindow: { getSource: () => ({ type: 'HDMI', number: 2 }), setSource: (source, ok) => setTimeout(() => ok(source), 0) },
    tvaudiocontrol: {
      getVolume: () => audio.volume, setVolume: v => { audio.volume = v; }, isMute: () => audio.muted, setMute: m => { audio.muted = m; },
      getOutputMode: () => 'DOLBY', setVolumeChangeListener() {}, unsetVolumeChangeListener() {}
    }
  };
  window.webapis = {
    network: {
      getActiveConnectionType: () => 1, getIp: () => '192.168.1.20', getMac: () => 'AA:BB:CC:00:11:22', getDns: () => '192.168.1.1',
      getGateway: () => '192.168.1.1', getTVName: () => 'Living room Frame', getWiFiSsid: () => 'HomeNet', getWiFiSignalStrengthLevel: () => 4
    },
    productinfo: {
      getModel: () => 'QA50LS03T', getRealModel: () => 'QE50LS03TAUXXU', getFirmware: () => 'T-TKP7AKUC-1234',
      isUdPanelSupported: () => true, is8KPanelSupported: () => false, isOledPanelSupported: () => false, getDuid: () => 'PRIVATE-DUID-0001'
    },
    avinfo: { isHdrTvSupport: () => true }
  };
}

function seedFor(count, wall, look) {
  const dock = count === 30 ? PRIMARY.concat(EXTRA_12, EXTRA_30).slice(0, 30) : PRIMARY.concat(EXTRA_12);
  return { version: 3, dock, lastApp: dock[0], watched: WATCHED, wallpaper: wall, mode: 'fixed', look: { wall, apps: 'both', tiles: 'glass', bg: 'photo', layout: 'grid', ...look } };
}

const raf2 = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
async function settle(page) {
  await page.waitForFunction(() => ShoreQA.ready(), null, { timeout: 15000 });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].map(i => i.complete ? 0 : i.decode().catch(() => {})));
  });
  await raf2(page);
  await page.waitForTimeout(800); // JS-timed focus, veil and Grid settle changes (up to about 600 ms) that CSS animation control does not cover
  await raf2(page);
}
const call = (page, method, ...args) => page.evaluate(([m, a]) => ShoreQA[m](...a), [method, args]);
async function act(page, action) {
  if (!(await call(page, 'activate', action))) throw Error('Action unavailable: ' + action);
  await raf2(page);
}
// The controls sit above the apps, except in List where they are to the right.
async function toControls(page, state) {
  for (let i = 0; i < 8; i++) {
    if ((await call(page, 'where')).zone === 'util') return;
    await call(page, 'nav', [state.look.layout === 'list' ? 'right' : 'up']);
  }
  throw Error('Home controls not reached');
}
async function openGroup(page, name) {
  await call(page, 'scene', 'settings'); await raf2(page);
  await act(page, 'settings.group.' + name);
}

function buildStates(walls) {
  const home = (name, count, wall, look, steps = []) => ({ name, count, wall, look, steps });
  const states = [];
  for (const wall of walls) for (const layout of LAYOUTS) {
    states.push(home(`${layout}-12-glass-${wall}-app`, 12, wall, { layout }));
    states.push(home(`${layout}-12-glass-${wall}-control`, 12, wall, { layout }, [toControls]));
    if (layout === 'grid') {
      states.push(home(`grid-12-glass-${wall}-recent`, 12, wall, { layout }, [async p => { await call(p, 'nav', ['up']); if ((await call(p, 'where')).zone !== 'recent') throw Error('Recently watched not reached'); }]));
      states.push(home(`grid-12-color-${wall}-app`, 12, wall, { layout, tiles: 'color' }));
    }
  }
  const first = walls[0], scroll = { list: ['down', 8], dock: ['right', 10], grid: ['down', 4] };
  for (const layout of LAYOUTS) {
    states.push(home(`${layout}-30-glass-${first}-initial`, 30, first, { layout }));
    const [key, times] = scroll[layout];
    states.push(home(`${layout}-30-glass-${first}-scrolled`, 30, first, { layout }, [p => call(p, 'nav', Array(times).fill(key))]));
  }
  // Looks in which other things are drawn over the List or Dock: the focused app's name (icons only), and each glass material.
  for (const layout of ['list', 'dock']) {
    states.push(home(`${layout}-12-icons-${first}-app`, 12, first, { layout, apps: 'icons' }));
    states.push(home(`${layout}-12-icons-${first}-moved`, 12, first, { layout, apps: 'icons' }, [p => call(p, 'nav', [layout === 'list' ? 'down' : 'right', layout === 'list' ? 'down' : 'right'])]));
    for (const material of ['frost', 'tint']) states.push(home(`${layout}-12-${material}-${first}-moved`, 12, first, { layout, material }, [p => call(p, 'nav', [layout === 'list' ? 'down' : 'right'])]));
    states.push(home(`${layout}-12-typefocus-${first}-moved`, 12, first, { layout, focus: 'type' }, [p => call(p, 'nav', [layout === 'list' ? 'down' : 'right'])]));
  }
  const scene = (name, run) => home(name, 12, first, { layout: 'grid' }, [run]);
  states.push(scene('grid-settings-sheet', p => call(p, 'scene', 'settings')));
  for (const g of ['background', 'layout', 'typography', 'focus', 'samsung']) states.push(scene('grid-settings-' + g, p => openGroup(p, g)));
  for (const s of ['sound', 'network', 'system']) states.push(scene('grid-samsung-' + s, async p => { await openGroup(p, 'samsung'); await act(p, 'samsung.' + s); }));
  states.push(scene('grid-all-apps', p => call(p, 'scene', 'apps')));
  states.push(scene('grid-editor', p => call(p, 'scene', 'editor')));
  for (const bg of ['light', 'dark']) for (const layout of LAYOUTS) states.push(home(`flat-${bg}-${layout}-12-app`, 12, first, { layout, bg }));
  return states;
}

async function captureState(browser, baseURL, dir, state) {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  try {
    page.setDefaultTimeout(15000);
    await page.clock.setFixedTime(FROZEN_TIME);
    const seed = seedFor(state.count, state.wall, state.look);
    await page.addInitScript(saved => localStorage.setItem('cleanframe.home.v1', JSON.stringify(saved)), seed);
    await page.addInitScript(installMock, CATALOG);
    await page.goto(baseURL + '/home/', { waitUntil: 'load' });
    await settle(page);
    for (const step of state.steps) { await step(page, state); await settle(page); }
    const file = state.name + '.png';
    await page.screenshot({ path: join(dir, file), animations: 'disabled', caret: 'hide' });
    return file;
  } finally { await page.close(); }
}

async function capture(outDir, options) {
  process.env.CLEANFRAME_PUBLIC_FONTS ??= '1';
  const dir = resolve(outDir);
  mkdirSync(dir, { recursive: true });
  const known = JSON.parse(readFileSync(root + 'app/assets/wallpapers/SOURCES.json', 'utf8')).map(w => w.id);
  const walls = options.walls === 'all' ? known : (options.walls ? options.walls.split(',') : DEFAULT_WALLS);
  const unknown = walls.filter(w => !known.includes(w));
  if (unknown.length) throw Error('Unknown wallpaper: ' + unknown.join(', '));
  const states = buildStates(walls).filter(s => !options.only || s.name.includes(options.only));
  const preview = await openPreview();
  await preview.browser.close(); // only the server is wanted; the browser below has the fixed rendering flags
  const browser = await chromium.launch({ headless: true, args: RENDER_ARGS });
  const manifest = { size: '1920x1080', frozenTime: FROZEN_TIME.toISOString(), states: [] }, failed = [];
  const started = Date.now();
  try {
    for (const state of states) {
      try {
        const file = await captureState(browser, preview.baseURL, dir, state);
        manifest.states.push({ name: state.name, file });
        console.log('ok      ' + state.name);
      } catch (error) {
        failed.push(state.name);
        console.log('FAILED  ' + state.name + ': ' + error.message.split('\n')[0]);
      }
    }
  } finally { await browser.close(); await preview.close(); }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`${manifest.states.length} captured, ${failed.length} failed, ${((Date.now() - started) / 1000).toFixed(1)} s`);
  if (failed.length) { console.log('Unreachable: ' + failed.join(', ')); process.exitCode = 1; }
}

// Runs inside a page: decodes both PNGs onto canvases and diffs them without an image library.
async function diffInPage({ a, b }) {
  const load = async data => {
    const bitmap = await createImageBitmap(await (await fetch('data:image/png;base64,' + data)).blob(), { colorSpaceConversion: 'none' });
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    return ctx.getImageData(0, 0, bitmap.width, bitmap.height);
  };
  const [A, B] = await Promise.all([load(a), load(b)]);
  if (A.width !== B.width || A.height !== B.height) return { sizeMismatch: [A.width, A.height, B.width, B.height] };
  const out = new ImageData(A.width, A.height);
  let count = 0, max = 0, x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for (let i = 0; i < A.data.length; i += 4) {
    let d = 0;
    for (let c = 0; c < 4; c++) d = Math.max(d, Math.abs(A.data[i + c] - B.data[i + c]));
    if (d) {
      const p = i / 4, x = p % A.width, y = (p - x) / A.width;
      count++; max = Math.max(max, d);
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
      out.data.set([255, 0, 255, 255], i);
    } else out.data.set([A.data[i] * .3, A.data[i + 1] * .3, A.data[i + 2] * .3, 255], i);
  }
  let image = null;
  if (count) {
    const canvas = new OffscreenCanvas(A.width, A.height);
    canvas.getContext('2d').putImageData(out, 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    image = '';
    for (let i = 0; i < bytes.length; i += 0x8000) image += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    image = btoa(image);
  }
  return { count, max, box: count ? { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 } : null, image };
}

async function compare(dirA, dirB, tolerance) {
  const [A, B] = [resolve(dirA), resolve(dirB)];
  const names = dir => new Map(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).states.map(s => [s.name, s.file]));
  const [ma, mb] = [names(A), names(B)];
  const all = [...new Set([...ma.keys(), ...mb.keys()])].sort();
  const diffDir = join(B, '_diff');
  rmSync(diffDir, { recursive: true, force: true });
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const results = [];
  try {
    for (const name of all) {
      const fa = ma.get(name) && join(A, ma.get(name)), fb = mb.get(name) && join(B, mb.get(name));
      const missing = [!fa || !existsSync(fa) ? 'A' : '', !fb || !existsSync(fb) ? 'B' : ''].filter(Boolean);
      if (missing.length) { results.push({ name, missing }); console.log(`MISSING   ${name} (in ${missing.join(' and ')})`); continue; }
      const r = await page.evaluate(diffInPage, { a: readFileSync(fa).toString('base64'), b: readFileSync(fb).toString('base64') });
      const { image, ...rest } = r;
      if (r.sizeMismatch) { results.push({ name, ...rest }); console.log(`DIFFERENT ${name}: image sizes differ ${r.sizeMismatch.join(',')}`); continue; }
      if (image) { mkdirSync(diffDir, { recursive: true }); writeFileSync(join(diffDir, name + '.png'), Buffer.from(image, 'base64')); }
      results.push({ name, identical: r.count === 0, differingPixels: r.count, maxChannelDifference: r.max, boundingBox: r.box });
      console.log(r.count ? `DIFFERENT ${name}: ${r.count} px, max channel ${r.max}, box ${r.box.x},${r.box.y} ${r.box.width}x${r.box.height}` : `identical ${name}`);
    }
  } finally { await browser.close(); }
  const bad = results.filter(r => r.missing || r.sizeMismatch || r.maxChannelDifference > tolerance);
  writeFileSync(join(B, 'compare.json'), JSON.stringify({ a: A, b: B, tolerance, states: results, failing: bad.map(r => r.name) }, null, 2));
  const same = results.filter(r => r.identical).length;
  console.log(`${results.length} states, ${same} identical, ${bad.length} over tolerance ${tolerance} or missing`);
  if (bad.length) process.exitCode = 1;
}

const [command, ...rest] = process.argv.slice(2);
const flags = Object.fromEntries(rest.filter(a => a.startsWith('--')).map(a => { const [k, ...v] = a.slice(2).split('='); return [k, v.join('=')]; }));
const paths = rest.filter(a => !a.startsWith('--'));
try {
  if (command === 'capture' && paths.length === 1) await capture(paths[0], { walls: flags.walls, only: flags.only });
  else if (command === 'compare' && paths.length === 2) await compare(paths[0], paths[1], Number(flags.tolerance ?? 0));
  else { console.error('Usage: visual-diff.mjs capture <outDir> [--walls=all|id,...] [--only=text] | compare <dirA> <dirB> [--tolerance=0]'); process.exitCode = 2; }
} catch (error) { console.error(error.message); process.exitCode = 1; }
