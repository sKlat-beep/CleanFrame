#!/usr/bin/env node
/* CleanFrame TV timing tool. It reads the in-app timing recorder back from a real TV and drives repeatable scenarios.

   Transport: SDB (Samsung's developer bridge) starts the app with the web inspector, the inspector port is forwarded to
   this computer, and this script speaks the Chrome DevTools Protocol to the page. Real remote keys go through the TV's
   network remote-control channel. Private values (TV address, app identity, pairing token, results) live in the
   git-ignored .local/ folder and are never printed.

   Headline timings must come from normal launches recorded by the app (see docs/testing.md). An inspector launch is
   always a fresh start, so use it to read the log and to profile, never as the measurement itself. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL = path.join(ROOT, '.local');
const OUT = path.join(LOCAL, 'perf');
const PREFS = 'cleanframe.home.v1', FLAG = 'cleanframe.perf', LOG = 'cleanframe.perf.log.v1', VARIANTS = 'cleanframe.perf.ab.v1';
const KEYCODES = { left: 37, up: 38, right: 39, down: 40, ok: 13, back: 27 };
const REMOTE_KEYS = { left: 'KEY_LEFT', up: 'KEY_UP', right: 'KEY_RIGHT', down: 'KEY_DOWN', ok: 'KEY_ENTER', back: 'KEY_RETURN', home: 'KEY_HOME' };

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (fallback !== undefined) return fallback; throw new Error(`Missing or unreadable ${path.relative(ROOT, file)}`); }
}
function writeJson(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 1)); }
const signing = readJson(path.join(LOCAL, 'signing.json'));
const device = readJson(path.join(LOCAL, 'device.json'));
const SDB = path.join(signing.sdk_path, 'tools', process.platform === 'win32' ? 'sdb.exe' : 'sdb');
const SERIAL = `${device.host}:26101`, APP = signing.app_id, PACKAGE = APP.split('.')[0];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

function sdb(args, timeout = 20000) {
  try { return execFileSync(SDB, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] }).replace(/\r/g, ''); }
  catch (error) { return `${error.stdout || ''}${error.stderr || ''}`.replace(/\r/g, '') || `FAILED ${error.code || error.message}`; }
}
function connectDevice() {
  /* A second connect request to a TV that is already connected can be refused, so look at the device list first. */
  if (sdb(['devices']).split(String.fromCharCode(10)).some((line) => line.startsWith(SERIAL) && line.slice(SERIAL.length).trim().split(/[ 	]+/)[0] === 'device')) return;
  const out = sdb(['connect', device.host]);
  if (!/connected/.test(out)) throw new Error('The TV did not accept the SDB connection. It may be asleep: switch it off at the wall, wait ten seconds and power it on.');
}
/* The TV restarts a stopped Home app by itself within seconds, and a debug request against a running app hangs.
   So stop and debug-launch back to back. */
function stopApp() { return sdb(['-s', SERIAL, 'shell', '0', 'kill', PACKAGE]); }
function launchApp() { return sdb(['-s', SERIAL, 'shell', '0', 'execute', APP]); }
async function attach() {
  connectDevice();
  let port = 0;
  for (let attempt = 0; attempt < 3 && !port; attempt++) {
    stopApp();
    const out = sdb(['-s', SERIAL, 'shell', '0', 'debug', APP], 25000);
    const match = /port:\s*(\d+)/.exec(out);
    if (match) port = Number(match[1]);
  }
  if (!port) throw new Error('The inspector launch did not report a port.');
  /* The inspector listens on the TV's own network address, so talk to it there. Only when the network refuses that
     does the tool fall back to an SDB port forward. The TV picks a new inspector port each time and Windows reserves
     some port ranges, so the forward uses a port this computer reports as free. A forward that has stopped passing
     traffic accepts a connection and never answers, which is why every request here has a time limit. */
  const previous = readJson(path.join(OUT, 'session.json'), null);
  if (previous && previous.local) sdb(['-s', SERIAL, 'forward', '--remove', `tcp:${previous.local}`]);
  let session = { via: 'tv', port, remote: port, at: Date.now() };
  for (let i = 0; i < 12; i++) {
    try { if ((await pageTarget(session))) break; } catch (error) { /* The inspector is still starting, or the port is not reachable. */ }
    await sleep(250);
    if (i === 11) session = null;
  }
  if (!session) {
    const local = await freePort(), forwarded = sdb(['-s', SERIAL, 'forward', `tcp:${local}`, `tcp:${port}`]);
    if (/error/i.test(forwarded)) throw new Error(`SDB could not forward the inspector port: ${forwarded.trim()}`);
    session = { via: 'forward', port: local, local, remote: port, at: Date.now() };
    for (let i = 0; i < 40; i++) {
      try { if ((await pageTarget(session))) break; } catch (error) { /* The inspector is still starting. */ }
      await sleep(250);
    }
  }
  writeJson(path.join(OUT, 'session.json'), session);
  /* The target exists before the launcher has finished starting. Wait until its hooks answer. */
  await withPage(async (page) => {
    for (let i = 0; i < 80; i++) {
      if (await page.evaluate("document.readyState === 'complete' && !!(window.ShoreQA && ShoreQA.perf && ShoreQA.ready())").catch(() => false)) return;
      await sleep(250);
    }
    throw new Error('The launcher did not finish starting under the inspector.');
  });
  return port;
}
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}
async function pageTarget(session) {
  const address = `${session.via === 'tv' ? device.host : '127.0.0.1'}:${session.port}`;
  const list = await (await fetch(`http://${address}/json`, { signal: AbortSignal.timeout(4000) })).json();
  const target = list.find((item) => item.type === 'page');
  if (!target) return null;
  /* The TV reports its own idea of the address in the socket link; use the one that was reached. */
  target.webSocketDebuggerUrl = target.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/, `ws://${address}`);
  return target;
}
async function openPage() {
  const session = readJson(path.join(OUT, 'session.json'), null);
  if (!session) throw new Error('No inspector session. Run: node scripts/tv-perf.mjs attach');
  const target = await pageTarget(session).catch(() => null);
  if (!target) throw new Error('The inspector session has ended. Run: node scripts/tv-perf.mjs attach');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  let seq = 0;
  const waiting = new Map(), listeners = [];
  socket.onmessage = (message) => {
    const data = JSON.parse(message.data);
    if (data.id && waiting.has(data.id)) { waiting.get(data.id)(data); waiting.delete(data.id); }
    else listeners.forEach((listener) => listener(data));
  };
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The inspector socket did not open in time.')), 8000);
    socket.onopen = () => { clearTimeout(timer); resolve(); };
    socket.onerror = () => { clearTimeout(timer); reject(new Error('The inspector socket did not open.')); };
  });
  function send(method, params = {}, timeout = 30000) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`${method} timed out`)); }, timeout);
      waiting.set(id, (data) => { clearTimeout(timer); if (data.error) reject(new Error(`${method}: ${data.error.message}`)); else resolve(data.result); });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(`TV script failed: ${result.exceptionDetails.exception && result.exceptionDetails.exception.description || result.exceptionDetails.text}`);
    return result.result.value;
  }
  return { send, evaluate, on: (listener) => listeners.push(listener), close: () => socket.close() };
}
async function withPage(work) { const page = await openPage(); try { return await work(page); } finally { page.close(); } }

/* ---------- Saved preferences: back up before scripted runs, restore and verify afterwards ---------- */
async function backupPrefs(page) {
  const raw = await page.evaluate(`localStorage.getItem(${JSON.stringify(PREFS)})`);
  if (typeof raw !== 'string' || !raw) throw new Error('The TV has no saved preferences to back up.');
  const file = path.join(OUT, `prefs-backup-${stamp()}.json`);
  writeJson(file, { key: PREFS, raw });
  writeJson(path.join(OUT, 'prefs-backup.json'), { key: PREFS, raw });
  return { bytes: raw.length, file: path.relative(ROOT, file) };
}
/* Before any run that changes preferences: save what the owner has now, so the run puts back today's state and not an
   older backup. Preferences that still hold a timing app were left by a run that did not finish, and are not saved. */
async function freshBackup(page) {
  const raw = await page.evaluate(`localStorage.getItem(${JSON.stringify(PREFS)})`);
  return typeof raw === 'string' && raw && !raw.includes('ZzQq') ? backupPrefs(page) : null;
}
async function restorePrefs(page) {
  const backup = readJson(path.join(OUT, 'prefs-backup.json'));
  await page.evaluate(`localStorage.setItem(${JSON.stringify(PREFS)}, ${JSON.stringify(backup.raw)})`);
  const now = await page.evaluate(`localStorage.getItem(${JSON.stringify(PREFS)})`);
  if (now !== backup.raw) throw new Error('Restored preferences do not match the backup.');
  return { bytes: now.length, identical: true };
}
async function writePrefs(page, patch) {
  const backup = readJson(path.join(OUT, 'prefs-backup.json'));
  const next = Object.assign(JSON.parse(backup.raw), patch);
  await page.evaluate(`localStorage.setItem(${JSON.stringify(PREFS)}, ${JSON.stringify(JSON.stringify(next))})`);
  return next;
}

/* ---------- Recorder log ---------- */
async function readLog(page, clear) {
  const status = await page.evaluate('window.ShoreQA && ShoreQA.perf ? ShoreQA.perf() : null');
  const raw = await page.evaluate(`localStorage.getItem(${JSON.stringify(LOG)})`);
  const entries = raw ? JSON.parse(raw) : [];
  if (clear) await page.evaluate(`localStorage.removeItem(${JSON.stringify(LOG)})`);
  return { status, entries };
}
async function clockOffset(page, probes = 50) {
  let best = null;
  for (let i = 0; i < probes; i++) {
    const before = Date.now(), tv = await page.evaluate('Date.now()'), after = Date.now(), trip = after - before;
    if (!best || trip < best.trip) best = { trip, offset: tv - (before + trip / 2) };
  }
  return { offsetMs: Math.round(best.offset), errorMs: Math.ceil(best.trip / 2), probes };
}

/* ---------- Keys ---------- */
async function inspectorKey(page, name, repeat = false) {
  const code = KEYCODES[name];
  if (!code) throw new Error(`Unknown key ${name}`);
  await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, autoRepeat: repeat });
  if (!repeat) await page.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: code, nativeVirtualKeyCode: code });
}
/* The TV's own certificate is self-signed, so this one connection on the home network skips certificate checking. */
async function openRemote() {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const tokenFile = path.join(OUT, 'remote-token.json'), saved = readJson(tokenFile, {});
  const name = Buffer.from('CleanFrame timing').toString('base64');
  const url = `wss://${device.host}:8002/api/v2/channels/samsung.remote.control?name=${name}${saved.token ? `&token=${saved.token}` : ''}`;
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The TV did not answer the remote-control request. If a prompt is on the TV, choose Allow, then run this again.')), 45000);
    socket.onerror = () => { clearTimeout(timer); reject(new Error('The remote-control channel did not open.')); };
    socket.onmessage = (message) => {
      const data = JSON.parse(message.data);
      if (data.event === 'ms.channel.connect') {
        if (data.data && data.data.token) writeJson(tokenFile, { token: data.data.token });
        clearTimeout(timer); resolve();
      } else if (data.event === 'ms.channel.unauthorized' || data.event === 'ms.channel.timeOut') { clearTimeout(timer); reject(new Error(`The TV refused remote control (${data.event}).`)); }
    };
  });
  return {
    key(nameOfKey) {
      const sentAt = Date.now();
      socket.send(JSON.stringify({ method: 'ms.remote.control', params: { Cmd: 'Click', DataOfCmd: REMOTE_KEYS[nameOfKey] || nameOfKey, Option: 'false', TypeOfRemote: 'SendRemoteKey' } }));
      return sentAt;
    },
    close() { socket.close(); }
  };
}

/* ---------- Scripted scenarios (inspector keys; the app's recorder does the timing) ---------- */
const GAP = 450;
const where = (page) => page.evaluate('ShoreQA.where()');
async function step(page, name, gap = GAP) { await inspectorKey(page, name); await sleep(gap); }
async function waitReady(page) {
  for (let i = 0; i < 120; i++) {
    if (await page.evaluate("document.readyState === 'complete' && !!(window.ShoreQA && ShoreQA.perf && ShoreQA.ready())").catch(() => false)) return;
    await sleep(250);
  }
  throw new Error('The launcher did not become ready.');
}
async function reload(page) { await page.send('Page.reload'); await sleep(800); await waitReady(page); await sleep(1500); }
async function toUtil(page, action) {
  for (let i = 0; i < 8 && (await where(page)).zone !== 'util'; i++) await step(page, 'up');
  for (const name of ['right', 'left']) for (let i = 0; i < 6; i++) { if ((await where(page)).focusAction === action) return; await step(page, name); }
  if ((await where(page)).focusAction !== action) throw new Error(`Could not reach ${action}`);
}
async function toRow(page, action) {
  for (const name of ['down', 'up']) for (let i = 0; i < 14; i++) { if ((await where(page)).focusAction === action) return; await step(page, name); }
  throw new Error(`Could not reach ${action}`);
}
async function toTile(page, action) {
  for (let n = 0; n < 60; n++) {
    const info = await page.evaluate(`(function () { var f = document.querySelector('#home .is-focus[data-action]'), t = document.querySelector('[data-action="${action}"]');
      return { on: !!f && f === t, zone: f ? f.getAttribute('data-z') : '', from: f ? Number(f.getAttribute('data-i')) : -1, to: t ? Number(t.getAttribute('data-i')) : -1 }; })()`);
    if (info.on) return;
    if (info.to < 0) throw new Error(`No tile for ${action}`);
    if (info.zone !== 'app') { await step(page, 'down'); continue; }
    const row = Math.floor(info.from / 7), wanted = Math.floor(info.to / 7);
    await step(page, row < wanted ? 'down' : row > wanted ? 'up' : info.from % 7 < info.to % 7 ? 'right' : 'left');
  }
  throw new Error(`Could not reach ${action}`);
}
function scenarioPrefs(layout, count, tiles) {
  const prefs = JSON.parse(readJson(path.join(OUT, 'prefs-backup.json')).raw);
  const home = prefs.home.slice(), records = (prefs.appRecords || []).slice();
  for (let i = 0; home.length < count; i++) {
    const id = `ZzQq${String(i).padStart(2, '0')}abcd.Timing${i}`;
    home.push(id); records.push({ id, appId: id, name: `Timing app ${String(i + 1).padStart(2, '0')}`, brand: '', icon: '' });
  }
  prefs.home = home.slice(0, count); prefs.dock = prefs.home.slice(); prefs.appRecords = records; prefs.layout = layout; prefs.tiles = tiles || prefs.tiles;
  if (prefs.look && typeof prefs.look === 'object') { prefs.look.layout = layout; prefs.look.tiles = prefs.tiles; }
  return prefs;
}
const SEQUENCES = {
  grid: ['up', 'up', 'right', 'right', 'right', 'left', 'left', 'left', 'down', 'right', 'right', 'right', 'right', 'right', 'right', 'down', 'left', 'left', 'left', 'left', 'down', 'down', 'down', 'up', 'up', 'up', 'up'],
  dock: ['right', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'left', 'left', 'left', 'left', 'left', 'left', 'left', 'left', 'up', 'right', 'right', 'left', 'left', 'down'],
  list: ['down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'up', 'up', 'up', 'up', 'up', 'up', 'up', 'up', 'up', 'up', 'right', 'left']
};
const HELD = { grid: ['down', 'down', 'down', 'down', 'up', 'up', 'up', 'up', 'right', 'right', 'right', 'right', 'right', 'right', 'left', 'left', 'left', 'left', 'left', 'left'],
  dock: ['right', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'left', 'left', 'left', 'left', 'left', 'left', 'left', 'left', 'left', 'left', 'left', 'left'],
  list: ['down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'up', 'up', 'up', 'up', 'up', 'up', 'up', 'up', 'up', 'up', 'up', 'up'] };
const SCENARIOS = {
  'grid-real': { layout: 'grid', real: true }, 'grid-30': { layout: 'grid', count: 30 }, 'grid-30-colour': { layout: 'grid', count: 30, tiles: 'color' },
  'dock-30': { layout: 'dock', count: 30 }, 'list-30': { layout: 'list', count: 30 },
  'grid-30-held': { layout: 'grid', count: 30, held: true }, 'dock-30-held': { layout: 'dock', count: 30, held: true }, 'list-30-held': { layout: 'list', count: 30, held: true },
  settings: { layout: 'grid', real: true, settings: true }, 'settings-twice': { layout: 'grid', real: true, settings: true, twice: true }, launch: { layout: 'grid', real: true, launch: true }
};
const COUNTERS = ['ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration', 'TaskDuration', 'LayoutCount', 'RecalcStyleCount'];
async function counters(page) {
  const { metrics } = await page.send('Performance.getMetrics'), out = {};
  metrics.forEach((metric) => { if (COUNTERS.includes(metric.name)) out[metric.name] = metric.value; });
  return out;
}
function quantile(values, q) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}
function summarise(entries) {
  const groups = {};
  entries.filter((entry) => entry.t === 'key').forEach((entry) => {
    const name = entry.from === entry.to ? `move in ${entry.from}` : `${entry.from} > ${entry.to}`;
    (groups[name] = groups[name] || []).push(entry);
  });
  return Object.keys(groups).map((name) => {
    const list = groups[name], stat = (field) => ({ median: quantile(list.map((entry) => entry[field]), 0.5), worst: Math.max(...list.map((entry) => entry[field])) });
    return { what: name, presses: list.length, handlerMs: stat('h'), firstFrameMs: stat('f1'), drawnMs: stat('f2'), queuedMs: stat('wait') };
  });
}
/* ---------- Engine trace: the only trustworthy record on this engine of when a frame was actually drawn ---------- */
const TRACE_CATEGORIES = 'cc,viz,gpu,blink,devtools.timeline';
async function traced(page, run, categories = TRACE_CATEGORIES) {
  const events = [];
  let complete = null;
  const finished = new Promise((resolve) => { complete = resolve; });
  page.on((message) => {
    if (message.method === 'Tracing.dataCollected') events.push(...message.params.value);
    if (message.method === 'Tracing.tracingComplete') complete();
  });
  await page.send('Tracing.start', { transferMode: 'ReportEvents', categories });
  let value;
  try { value = await run(); }
  finally { await page.send('Tracing.end'); await Promise.race([finished, sleep(90000)]); }
  return { value, events };
}
/* For each key press: script time, then when its change was handed over, repainted and ready, and drawn. A press that
   changed nothing asks for no frame, so it is counted separately instead of being charged the wait for the next press. */
function drawLatencies(events) {
  const pick = (name) => events.filter((event) => event.name === name && event.ts).sort((a, b) => a.ts - b.ts);
  const firstFrom = (list, ts) => list.find((event) => event.ts >= ts);
  const keys = events.filter((event) => event.name === 'EventDispatch' && event.args && event.args.data && event.args.data.type === 'keydown').sort((a, b) => a.ts - b.ts);
  const frames = pick('ThreadProxy::BeginMainFrame'), commits = pick('ProxyImpl::ScheduledActionCommit'), ready = pick('ProxyImpl::ScheduledActionActivateSyncTree'), draws = pick('DirectRenderer::DrawFrame');
  const ms = (us) => Math.round(us / 100) / 10, rows = [];
  let idle = 0;
  keys.forEach((key) => {
    const end = key.ts + (key.dur || 0), frame = firstFrom(frames, key.ts);
    /* The frame that follows a real change hands that change over before it ends. A frame that hands nothing over means the press changed nothing. */
    const commit = frame && firstFrom(commits, frame.ts);
    if (!frame || frame.ts - end > 100000 || !commit || commit.ts > frame.ts + (frame.dur || 0) + 5000) { idle++; return; }
    const active = firstFrom(ready, commit.ts), draw = active && firstFrom(draws, active.ts);
    if (!draw) return;
    rows.push({ script: ms(key.dur || 0), handedOver: ms(commit.ts + (commit.dur || 0) - key.ts), repainted: ms(active.ts + (active.dur || 0) - key.ts), drawn: ms(draw.ts + (draw.dur || 0) - key.ts) });
  });
  const total = (name) => Math.round(events.filter((event) => event.name === name && event.ph === 'X').reduce((sum, event) => sum + (event.dur || 0), 0) / 1000);
  const count = (name) => events.filter((event) => event.name === name && event.ph === 'X').length;
  const stat = (field) => ({ median: quantile(rows.map((row) => row[field]), 0.5), worst: rows.length ? Math.max(...rows.map((row) => row[field])) : null });
  return { presses: rows.length, pressesThatChangedNothing: idle, scriptMs: stat('script'), handedOverMs: stat('handedOver'), repaintedMs: stat('repainted'), drawnMs: stat('drawn'),
    perPress: rows.length ? { repaintWorkMs: Math.round(total('RasterTask') / rows.length), imageDecodeMs: Math.round(total('SoftwareImageDecodeTaskImpl::RunOnWorkerThread') / rows.length), repaintTasks: Math.round(count('RasterTask') / rows.length * 10) / 10,
      mainThreadFrames: Math.round(frames.length / rows.length * 10) / 10, paints: Math.round(count('Paint') / rows.length * 10) / 10, layouts: Math.round(count('Layout') / rows.length * 10) / 10 } : null, rows };
}
/* Pairs each traced key press with the recorder's entry for it, so a walk through several screens can be reported per
   action ("home > settings", "move in settings") instead of as one average. drawn is null when the press changed nothing. */
function actionLatencies(events, entries) {
  const pick = (name) => events.filter((event) => event.name === name && event.ts).sort((a, b) => a.ts - b.ts);
  const firstFrom = (list, ts) => list.find((event) => event.ts >= ts);
  const keys = events.filter((event) => event.name === 'EventDispatch' && event.args && event.args.data && event.args.data.type === 'keydown').sort((a, b) => a.ts - b.ts);
  const frames = pick('ThreadProxy::BeginMainFrame'), commits = pick('ProxyImpl::ScheduledActionCommit'), ready = pick('ProxyImpl::ScheduledActionActivateSyncTree'), draws = pick('DirectRenderer::DrawFrame');
  const recorded = entries.filter((entry) => entry.t === 'key');
  if (recorded.length !== keys.length) return [];
  return keys.map((key, index) => {
    const entry = recorded[index], end = key.ts + (key.dur || 0), frame = firstFrom(frames, key.ts), commit = frame && firstFrom(commits, frame.ts);
    let drawn = null;
    if (frame && commit && frame.ts - end <= 100000 && commit.ts <= frame.ts + (frame.dur || 0) + 5000) {
      const active = firstFrom(ready, commit.ts), draw = active && firstFrom(draws, active.ts);
      if (draw) drawn = Math.round((draw.ts + (draw.dur || 0) - key.ts) / 100) / 10;
    }
    return { action: entry.from === entry.to ? `move in ${entry.from}` : `${entry.from} > ${entry.to}`, script: entry.h, drawn };
  });
}
function byAction(rows) {
  const groups = {};
  rows.forEach((row) => { (groups[row.action] = groups[row.action] || []).push(row); });
  return Object.keys(groups).map((action) => {
    const drawn = groups[action].map((row) => row.drawn).filter((value) => value !== null), script = groups[action].map((row) => row.script);
    return { action, presses: groups[action].length, scriptMs: { median: quantile(script, 0.5), worst: Math.max(...script) }, drawnMs: drawn.length ? { median: quantile(drawn, 0.5), worst: Math.max(...drawn) } : null };
  });
}
/* Lines up the computer's Home requests with what the launcher recorded: a new boot number is a cold start, the same
   boot becoming visible is a resume. Times from the computer are converted with the measured clock offset. */
function homeReport(entries, records, offset) {
  const pageStart = {};
  entries.forEach((entry) => { if (entry.t === 'boot') pageStart[entry.b] = entry.w - entry.at; });
  const wall = (entry) => (pageStart[entry.b] !== undefined ? pageStart[entry.b] + entry.at : entry.w);
  const rows = [];
  records.forEach((record) => {
    if (record.failed) { rows.push({ run: record.run, kind: 'other app did not open' }); return; }
    const sent = record.homeSentAt + offset, back = record.homeReturnedAt + offset;
    const boot = entries.find((entry) => entry.t === 'boot' && pageStart[entry.b] > sent - 300 && pageStart[entry.b] < sent + 8000);
    const show = entries.find((entry) => entry.t === 'show' && wall(entry) > sent - 300 && wall(entry) < sent + 8000);
    if (boot && (!show || pageStart[boot.b] < wall(show))) {
      const frame = entries.find((entry) => entry.t === 'boot-frame' && entry.b === boot.b), look = entries.find((entry) => entry.t === 'look' && entry.b === boot.b && entry.photo);
      const long = entries.filter((entry) => entry.t === 'long' && entry.b === boot.b && entry.at < 6000);
      rows.push({ run: record.run, kind: 'cold', tizenLow: Math.round(pageStart[boot.b] - back), tizenHigh: Math.round(pageStart[boot.b] - sent), scriptsBegin: Math.round(boot.scripts), webapis: typeof boot.webapis === 'number' ? Math.round(boot.webapis - boot.scripts) : null, built: Math.round(boot.at),
        firstFrame: frame ? Math.round(boot.at + frame.f1) : null, photo: look ? Math.round(look.at) : null, blockedMs: long.reduce((sum, entry) => sum + entry.d, 0), answersFrom: long.length ? Math.round(Math.max(...long.map((entry) => entry.at + entry.d))) : Math.round(boot.at) });
    } else if (show) rows.push({ run: record.run, kind: 'resume', tizenLow: Math.round(wall(show) - back), tizenHigh: Math.round(wall(show) - sent), work: show.h, firstFrame: show.f1, drawn: show.f2 });
    else rows.push({ run: record.run, kind: 'no event recorded' });
  });
  const summary = {};
  ['cold', 'resume'].forEach((kind) => {
    const list = rows.filter((row) => row.kind === kind);
    if (!list.length) return;
    summary[kind] = { runs: list.length };
    Object.keys(list[0]).filter((field) => field !== 'run' && field !== 'kind').forEach((field) => {
      const values = list.map((row) => row[field]).filter((value) => typeof value === 'number');
      if (values.length) summary[kind][field] = { median: quantile(values, 0.5), worst: Math.max(...values) };
    });
  });
  return { rows, summary };
}
/* Experiments: temporary style rules applied to the running page through the inspector. They are never installed and
   vanish when the app restarts. They exist to measure what a candidate change would save before anyone builds it. */
function experimentCss(parts) {
  const option = parts.find((part) => part.startsWith('--css='));
  return option ? fs.readFileSync(option.slice(6), 'utf8') : '';
}
function experimentJs(parts) {
  const option = parts.find((part) => part.startsWith('--js='));
  return option ? fs.readFileSync(option.slice(5), 'utf8') : '';
}
async function applyCss(page, css) {
  if (css) await page.evaluate(`(function () { var s = document.getElementById('perf-experiment') || document.createElement('style'); s.id = 'perf-experiment'; s.textContent = ${JSON.stringify(css)}; document.head.appendChild(s); })()`);
}
async function applyCssAtStart(page, css) {
  if (!css) return null;
  const source = `(function () { var s = document.createElement('style'); s.id = 'perf-experiment'; s.textContent = ${JSON.stringify(css)};
    new MutationObserver(function (list, observer) { if (document.head) { document.head.appendChild(s); observer.disconnect(); } }).observe(document, { childList: true, subtree: true }); })()`;
  return (await page.send('Page.addScriptToEvaluateOnNewDocument', { source })).identifier;
}
/* What the engine did while the launcher started: when the first frame was drawn and how much painting it took. */
function startSummary(events) {
  const named = (name) => events.filter((event) => event.name === name && event.ph === 'X');
  const sum = (name) => Math.round(named(name).reduce((total, event) => total + (event.dur || 0), 0) / 1000);
  const parse = named('ParseHTML').sort((a, b) => a.ts - b.ts)[0], draws = named('DirectRenderer::DrawFrame').sort((a, b) => a.ts - b.ts), rasters = named('RasterTask');
  if (!parse) return null;
  const since = (event) => (event ? Math.round((event.ts + (event.dur || 0) - parse.ts) / 100) / 10 : null);
  const afterStart = draws.filter((event) => event.ts > parse.ts);
  return { firstFrameDrawnMs: since(afterStart[0]), lastPaintingDoneMs: since(rasters.filter((event) => event.ts > parse.ts).sort((a, b) => b.ts - a.ts)[0]), framesDrawn: afterStart.length,
    paintingWorkMs: sum('RasterTask'), paintingTasks: rasters.length, imageDecodeMs: sum('SoftwareImageDecodeTaskImpl::RunOnWorkerThread'), mainThreadWaitingOnPaintMs: sum('ProxyMain::BeginMainFrame::commit'),
    scriptMs: sum('EvaluateScript') + sum('FunctionCall'), styleAndLayoutMs: sum('UpdateLayoutTree') + sum('Layout'), parseMs: sum('ParseHTML') };
}
async function settingsWalk(page, twice) {
  const seen = {};
  await toUtil(page, 'util.settings');
  await step(page, 'ok', 900);
  for (const name of ['down', 'down', 'down', 'down', 'down', 'up', 'up', 'up', 'up', 'up']) await step(page, name);
  await toRow(page, 'settings.group.samsung');
  await step(page, 'ok', 900);
  seen.samsung = await page.evaluate('ShoreQA.actions()');
  /* With twice, every TV page is opened a second time, which shows a visit that can reuse the values of the first. */
  for (const group of twice ? ['sound', 'network', 'info', 'sound', 'network', 'info'] : ['sound', 'network', 'info']) {
    const action = seen.samsung.find((item) => new RegExp(group === 'info' ? 'info|system|about' : group, 'i').test(item));
    if (!action) { seen[group] = 'no row found'; continue; }
    await toRow(page, action);
    await step(page, 'ok', 1500);
    seen[group] = (await where(page)).settingsGroup;
    /* Up and Down only: on the Sound page Left and Right would change the TV's volume. */
    for (const name of ['down', 'down', 'up', 'up']) await step(page, name);
    await step(page, 'back', 900);
  }
  await step(page, 'back', 900); await step(page, 'back', 900);
  return seen;
}
async function launchWalk(page, rounds) {
  const target = 'home.app.youtube';
  for (let i = 0; i < rounds; i++) {
    await toTile(page, target);
    await sleep(600);
    await step(page, 'ok', 7000);
    launchApp();
    await sleep(5000);
  }
  return { target, rounds };
}
async function runScenario(page, name, rounds, withTrace, css, js) {
  const spec = SCENARIOS[name];
  if (!spec) throw new Error(`Unknown scenario ${name}. Known: ${Object.keys(SCENARIOS).join(', ')}`);
  const prefs = spec.real ? JSON.parse(readJson(path.join(OUT, 'prefs-backup.json')).raw) : scenarioPrefs(spec.layout, spec.count, spec.tiles);
  await page.evaluate(`localStorage.setItem(${JSON.stringify(PREFS)}, ${JSON.stringify(JSON.stringify(prefs))})`);
  await reload(page);
  if (css) { await applyCss(page, css); await sleep(1500); }
  if (js) { await page.evaluate(js); await sleep(500); }
  const state = await page.evaluate('(function () { var s = ShoreQA.state(); return { layout: s.layout, tiles: s.tiles, apps: s.home.length, watched: s.watched.length, dom: document.getElementsByTagName("*").length }; })()');
  /* Each scripted run starts from an empty recorder log, so its entries cannot be crowded out by earlier runs. */
  await page.evaluate(`localStorage.removeItem(${JSON.stringify(LOG)})`);
  const boot = (await page.evaluate('ShoreQA.perf()')).boot, startAt = await page.evaluate('performance.now()'), before = await counters(page);
  let extra = null, keys = 0, trace = null;
  async function drive() {
    if (spec.settings) { extra = await settingsWalk(page, spec.twice); return; }
    if (spec.launch) { extra = await launchWalk(page, rounds); return; }
    const sequence = spec.held ? HELD[spec.layout] : SEQUENCES[spec.layout];
    for (let round = 0; round < rounds; round++) {
      if (!spec.held) { for (const key of sequence) { await step(page, key); keys++; } continue; }
      /* A held key repeats about every 60 ms on a remote: send repeats without waiting for the transition. */
      let last = '';
      for (const key of sequence) { await inspectorKey(page, key, key === last); last = key; keys++; await sleep(60); }
      await sleep(800);
    }
  }
  let events = null;
  if (withTrace) { const run = await traced(page, drive); events = run.events; trace = drawLatencies(events); fs.writeFileSync(path.join(OUT, `trace-${name}-${stamp()}.json`), JSON.stringify({ traceEvents: events })); }
  else await drive();
  const after = await counters(page), log = await readLog(page, false);
  const entries = log.entries.filter((entry) => entry.b === boot && entry.at >= startAt);
  const work = {};
  COUNTERS.forEach((counter) => { work[counter] = Math.round((after[counter] - before[counter]) * (/Duration/.test(counter) ? 1000 : 1) * 10) / 10; });
  const result = { scenario: name, state, rounds, sequenceKeys: keys, extra, engineWorkMs: work, keys: summarise(entries), drawn: trace, actions: events ? actionLatencies(events, entries) : null, entries };
  writeJson(path.join(OUT, `scenario-${name}-${stamp()}.json`), result);
  return result;
}
async function profile(page, name, run) {
  await page.send('Profiler.enable');
  await page.send('Profiler.setSamplingInterval', { interval: 1000 });
  await page.send('Profiler.start');
  await run();
  const { profile: data } = await page.send('Profiler.stop', {}, 120000);
  const file = path.join(OUT, `profile-${name}-${stamp()}.cpuprofile`);
  fs.writeFileSync(file, JSON.stringify(data));
  const self = {}, step2 = data.timeDeltas || [], byId = new Map(data.nodes.map((node) => [node.id, node]));
  (data.samples || []).forEach((id, i) => {
    const frame = byId.get(id).callFrame, label = `${frame.functionName || '(anonymous)'} ${frame.url.replace(/^.*\//, '')}:${frame.lineNumber + 1}`;
    self[label] = (self[label] || 0) + (step2[i] || 0) / 1000;
  });
  const top = Object.entries(self).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([label, ms]) => `${ms.toFixed(1).padStart(8)} ms  ${label}`);
  return { file: path.relative(ROOT, file), totalMs: Math.round((data.endTime - data.startTime) / 1000), top };
}

async function cycleRun({ others, runs, away, back, remote: useRemote, cold }) {
  connectDevice();
  const remote = useRemote ? await openRemote() : null, record = [];
  try {
    for (let i = 0; i < runs; i++) {
      const other = others[i % others.length], openAt = Date.now(), opened = sdb(['-s', SERIAL, 'shell', '0', 'execute', other], 30000);
      if (!/successfully launched/.test(opened)) { record.push({ run: i + 1, other, failed: opened.trim().slice(0, 80) }); continue; }
      await sleep(away);
      if (cold) { stopApp(); await sleep(2500); }
      const before = Date.now();
      if (remote) remote.key('home'); else launchApp();
      record.push({ run: i + 1, other, via: remote ? 'remote' : 'sdb', cold: !!cold, openAt, homeSentAt: before, homeReturnedAt: Date.now() });
      await sleep(back);
    }
  } finally { if (remote) remote.close(); }
  return record;
}
/* The repo's package.py and tv.py are written for macOS and Linux, so this does the same steps in a portable way.
   Samsung's tizen tool resolves relative paths inside its own folder: every path passed to it is absolute. */
function buildAndInstall() {
  const dist = path.join(ROOT, 'dist'), unsigned = path.join(dist, 'CleanFrame-unsigned.wgt'), signedDir = path.join(dist, 'signed'), signed = path.join(dist, 'CleanFrame.wgt');
  const windows = process.platform === 'win32', env = { ...process.env };
  delete env.NoDefaultCurrentDirectoryInExePath;
  fs.mkdirSync(dist, { recursive: true });
  const run = (file, args, timeout = 600000) => execFileSync(file, args, { encoding: 'utf8', cwd: ROOT, timeout, env, stdio: ['ignore', 'pipe', 'pipe'] });
  run(windows ? 'python' : 'python3', ['-c', "import sys; sys.path.insert(0, 'scripts'); from local_config import load_settings, ROOT; from font_assets import write_widget_archive; s = load_settings(); write_widget_archive(ROOT / 'dist' / 'CleanFrame-unsigned.wgt', root=ROOT, identity=s['identity'])"]);
  fs.rmSync(signedDir, { recursive: true, force: true });
  const tizen = path.join(signing.sdk_path, 'tools', 'ide', 'bin', windows ? 'tizen.bat' : 'tizen'), args = ['package', '-t', 'wgt', '-s', signing.profile, '-o', signedDir, '--', unsigned];
  const packed = windows ? run('cmd.exe', ['/c', tizen, ...args]) : run(tizen, args);
  if (!/created successfully/.test(packed) || !fs.existsSync(path.join(signedDir, 'CleanFrame-unsigned.wgt'))) throw new Error('Signing did not produce a package.');
  fs.copyFileSync(path.join(signedDir, 'CleanFrame-unsigned.wgt'), signed);
  connectDevice();
  const remote = '/home/owner/share/tmp/sdk_tools/CleanFrame-perf.wgt';
  sdb(['-s', SERIAL, 'push', signed, remote], 180000);
  const installed = sdb(['-s', SERIAL, 'shell', '0', 'vd_appinstall', APP, remote], 240000);
  if (!/install completed/.test(installed)) throw new Error(`The TV did not confirm the install: ${installed.trim().split('\n').pop()}`);
  return `Installed ${fs.statSync(signed).size} bytes. The TV reported: install completed.`;
}
/* One flat list of the headline numbers in a saved suite, used for printing and for comparing two suites. */
function suiteRows(result) {
  const rows = {}, value = (stat, field = 'median') => (stat && typeof stat[field] === 'number' ? stat[field] : null);
  const cold = result.home.cold.summary.cold || {}, resume = result.home.resume.summary.resume || {}, starts = result.start.filter(Boolean);
  rows['cold starts recorded (of 10)'] = cold.runs || 0;
  rows['cold: Tizen before the page, upper bound'] = value(cold.tizenHigh);
  rows['cold: scripts begin'] = value(cold.scriptsBegin);
  rows['cold: webapis.js'] = value(cold.webapis);
  rows['cold: first screen built'] = value(cold.built);
  rows['cold: first frame'] = value(cold.firstFrame);
  rows['cold: answers the remote from'] = value(cold.answersFrom);
  rows['cold: answers the remote from (worst)'] = value(cold.answersFrom, 'worst');
  rows['cold: photo on screen'] = value(cold.photo);
  rows['cold: photo on screen (worst)'] = value(cold.photo, 'worst');
  rows['cold: main thread blocked, total'] = value(cold.blockedMs);
  rows['resumes recorded (of 10)'] = resume.runs || 0;
  rows['resume: page work'] = value(resume.work);
  rows['resume: frame drawn after'] = value(resume.drawn);
  rows['resume: frame drawn after (worst)'] = value(resume.drawn, 'worst');
  ['paintingWorkMs', 'mainThreadWaitingOnPaintMs', 'lastPaintingDoneMs', 'imageDecodeMs', 'scriptMs'].forEach((field) => { rows[`start trace: ${field}`] = quantile(starts.map((start) => start[field]), 0.5); });
  Object.keys(result.keys).forEach((name) => {
    const keys = result.keys[name];
    rows[`${name}: frame drawn`] = value(keys.drawnMs); rows[`${name}: frame drawn (worst)`] = value(keys.drawnMs, 'worst');
    rows[`${name}: script`] = value(keys.scriptMs); rows[`${name}: painting work per press`] = keys.perPress ? keys.perPress.repaintWorkMs : null;
  });
  result.settings.forEach((row) => { if (row.drawnMs) { rows[`settings: ${row.action}, drawn`] = row.drawnMs.median; if (/>/.test(row.action)) rows[`settings: ${row.action}, script`] = row.scriptMs.median; } });
  if (result.launch) rows['launch: OK to request sent'] = value(result.launch.okToRequestMs);
  return rows;
}
/* One row per start from the recorder's entries: when the scripts began, when the launcher's own script began, when the
   first screen was built and drawn, when the main thread was last busy, when the photo arrived and how long the main
   thread was blocked in total. The first start (the restart after the log was cleared) and the last (the inspector
   launch that reads the log) are not part of the series. */
const START_FIELDS = ['scripts', 'main', 'built', 'frame', 'free', 'photo', 'blocked'];
function startSeries(entries, variants, runs) {
  const boots = entries.filter((entry) => entry.t === 'boot'), measured = boots.slice(1, 1 + runs); // The first start after the log was emptied is the TV's own restart; the series follows it.
  const rows = measured.map((boot) => {
    const frame = entries.find((entry) => entry.t === 'boot-frame' && entry.b === boot.b), look = entries.find((entry) => entry.t === 'look' && entry.b === boot.b && entry.photo);
    const long = entries.filter((entry) => entry.t === 'long' && entry.b === boot.b && entry.at < 6000), startedAt = boot.w - boot.at;
    const variant = variants.find((item) => Math.abs(item.w - startedAt) < 400);
    return { variant: variant ? variant.v : '', scripts: boot.scripts, main: boot.main, built: boot.at, frame: frame ? boot.at + frame.f1 : null,
      /* Every cold start has long tasks, so a start with none recorded had them pushed out of the recorder's capped log. */
      free: long.length ? Math.max(...long.map((entry) => entry.at + entry.d)) : null, photo: look ? look.at : null, blocked: long.length ? long.reduce((total, entry) => total + entry.d, 0) : null };
  });
  const summary = (list) => Object.fromEntries(START_FIELDS.map((field) => {
    const values = list.map((row) => row[field]).filter((value) => typeof value === 'number').sort((a, b) => a - b);
    return [field, values.length ? { median: Math.round(quantile(values, 0.5)), mean: Math.round(values.reduce((a, b) => a + b, 0) / values.length), worst: Math.round(values[values.length - 1]) } : null];
  }));
  const names = [...new Set(rows.map((row) => row.variant))].filter(Boolean).sort();
  return { bootsInLog: boots.length, starts: rows.length, rows, all: summary(rows), variants: Object.fromEntries(names.map((name) => [name, { starts: rows.filter((row) => row.variant === name).length, ...summary(rows.filter((row) => row.variant === name)) }])) };
}
function printStarts(result) {
  const cell = (value) => String(value === null || value === undefined ? '-' : Math.round(value)).padStart(8);
  console.log(`${result.starts} cold starts read back (${result.bootsInLog} starts in the log). Milliseconds since the page began loading.`);
  console.log(`${'start'.padEnd(10)}${START_FIELDS.map((field) => field.padStart(8)).join('')}`);
  result.rows.forEach((row, index) => console.log(`${(`${index + 1} ${row.variant}`).padEnd(10)}${START_FIELDS.map((field) => cell(row[field])).join('')}`));
  const line = (label, summary, pick) => console.log(`${label.padEnd(10)}${START_FIELDS.map((field) => cell(summary[field] && summary[field][pick])).join('')}`);
  line('median', result.all, 'median'); line('worst', result.all, 'worst');
  const names = Object.keys(result.variants);
  names.forEach((name) => { line(`${name} median`, result.variants[name], 'median'); line(`${name} mean`, result.variants[name], 'mean'); });
  if (names.length === 2) {
    const [a, b] = names.map((name) => result.variants[name]);
    console.log(`${`${names[1]} - ${names[0]}`.padEnd(10)}${START_FIELDS.map((field) => cell(a[field] && b[field] ? b[field].median - a[field].median : null)).join('')}   (difference of medians)`);
    console.log(`${''.padEnd(10)}${START_FIELDS.map((field) => cell(a[field] && b[field] ? b[field].mean - a[field].mean : null)).join('')}   (difference of means)`);
  }
}
function printSuite(result) {
  const rows = suiteRows(result);
  Object.keys(rows).forEach((name) => console.log(`${name.padEnd(52)} ${String(rows[name] ?? '-').padStart(10)}`));
}

/* ---------- Commands ---------- */
const commands = {
  async attach() { await attach(); console.log(`Inspector attached ${readJson(path.join(OUT, 'session.json')).via === 'tv' ? 'directly on the TV' : 'through an SDB port forward'}.`); },
  async stop() { console.log(stopApp().trim()); },
  async launch() { console.log(launchApp().replace(APP, '<app>').trim()); },
  async backup() { console.log(await withPage(backupPrefs)); },
  async restore() { console.log(await withPage(restorePrefs)); },
  async flag(value) {
    if (value !== 'on' && value !== 'off') throw new Error('Use: flag on|off');
    await withPage((page) => page.evaluate(value === 'on' ? `localStorage.setItem(${JSON.stringify(FLAG)}, '1')` : `localStorage.removeItem(${JSON.stringify(FLAG)})`));
    console.log(`Recorder flag ${value}. It takes effect at the next start of the app.`);
  },
  async log(option) {
    const result = await withPage((page) => readLog(page, option === '--clear'));
    const file = path.join(OUT, `log-${stamp()}.json`);
    writeJson(file, result);
    const kinds = {};
    result.entries.forEach((entry) => { kinds[entry.t] = (kinds[entry.t] || 0) + 1; });
    console.log({ recorder: result.status, entries: result.entries.length, kinds, boots: new Set(result.entries.map((entry) => entry.b)).size, file: path.relative(ROOT, file) });
  },
  async clock() { console.log(await withPage((page) => clockOffset(page))); },
  /* Opens another app, then returns to the launcher, several times, in a normal (non-inspector) process. The app's own
     recorder captures each return; this side only stamps when each request left the computer. Several app ids are
     used in turn. With --cold the launcher is stopped while the other app is in front, so each return is a cold start. */
  async cycle(...parts) {
    const rest = parts.filter((part) => part.startsWith('--')), others = parts.filter((part) => !part.startsWith('--'));
    const option = (name, fallback) => Number((rest.find((part) => part.startsWith(`--${name}=`)) || `--${name}=${fallback}`).split('=')[1]);
    if (!others.length) throw new Error('Use: cycle <other app id>... [--runs=10] [--away=ms] [--back=ms] [--remote] [--cold]');
    const record = await cycleRun({ others, runs: option('runs', 10), away: option('away', 8000), back: option('back', 6000), remote: rest.includes('--remote'), cold: rest.includes('--cold') });
    const file = path.join(OUT, `cycle-${stamp()}.json`);
    writeJson(file, record);
    console.log(`${record.length} returns to the launcher recorded in ${path.relative(ROOT, file)}.`);
  },
  /* A series of cold starts in a normal (non-inspector) process, read back from the app's recorder and printed per start.
     The launcher is stopped and started back to back with nothing else in front, which keeps other apps out of the
     numbers. With --behind=<app id> each start happens behind that app, as a return from it would; that app is stopped
     after every return so its state is the same each time.
     To compare two ways of starting (a change that cannot be switched while the page runs), install a test package that
     alternates them on each start and notes which one ran under the storage key cleanframe.perf.ab.v1 (docs/testing.md
     shows how). The starts are then also summarised per variant, so a TV that slows down during the run affects both
     variants equally. */
  async starts(...parts) {
    const option = (name, fallback) => (parts.find((part) => part.startsWith(`--${name}=`)) || `--${name}=${fallback}`).split('=').slice(1).join('=');
    const runs = Number(option('runs', 12)), gap = Number(option('gap', 12000)), behind = option('behind', '');
    /* With --read nothing is restarted: the series already in the TV's log is read back again, for when the readback failed. */
    const readOnly = parts.includes('--read');
    if (!readOnly) { connectDevice(); launchApp(); await sleep(3000); await attach(); }
    if (!readOnly) await withPage((page) => page.evaluate(`localStorage.removeItem(${JSON.stringify(LOG)}); localStorage.removeItem(${JSON.stringify(VARIANTS)})`));
    /* Stopping the launcher while it is in front makes the TV restart it by itself in a normal, non-inspector process. */
    if (!readOnly) { stopApp(); await sleep(gap); }
    for (let i = 0; i < (readOnly ? 0 : runs); i++) {
      if (behind) {
        sdb(['-s', SERIAL, 'shell', '0', 'execute', behind], 30000); await sleep(8000);
        stopApp(); await sleep(2500); launchApp(); await sleep(gap);
        sdb(['-s', SERIAL, 'shell', '0', 'kill', behind.split('.')[0]]); await sleep(2000);
      } else { stopApp(); launchApp(); await sleep(gap); }
    }
    await attach();
    const read = await withPage(async (page) => ({ entries: (await readLog(page)).entries, variants: JSON.parse((await page.evaluate(`localStorage.getItem(${JSON.stringify(VARIANTS)})`)) || '[]') }));
    const result = startSeries(read.entries, read.variants, runs);
    const file = path.join(OUT, `starts-${stamp()}.json`);
    writeJson(file, { at: new Date().toISOString(), runs, gap, behind: behind ? 'another app' : '', ...result, entries: read.entries });
    printStarts(result);
    console.log(`Saved ${path.relative(ROOT, file)}. The launcher is running under the inspector; run "stop" to return it to a normal process.`);
  },
  /* Builds the package from app/, signs it with the profile in .local/signing.json and installs it on the TV. */
  async install() { console.log(buildAndInstall()); },
  /* The whole measurement in one go, the same way every time: ten cold starts and ten resumes in a normal process, then
     under the inspector three traced starts, the arrow-key scenarios in every layout and three Settings walks. The
     result is saved under a label so two builds can be compared with the compare command. */
  async suite(label, ...parts) {
    if (!label || label.startsWith('--')) throw new Error('Use: suite <label> [--launch]');
    const other = '9Ur5IzDKqV.TizenYouTube', result = { label, at: new Date().toISOString() };
    connectDevice(); launchApp(); await sleep(3000);
    /* Start from an empty recorder log, so nothing from an earlier run can crowd out this run's entries. */
    await attach();
    await withPage(freshBackup);
    await withPage((page) => page.evaluate(`localStorage.removeItem(${JSON.stringify(LOG)})`));
    /* Stopping the launcher while it is in front makes the TV restart it by itself in a normal, non-inspector process. */
    stopApp(); await sleep(12000);
    const cold = await cycleRun({ others: [other], runs: 10, away: 6000, back: 9000, cold: true });
    const warm = await cycleRun({ others: [other], runs: 10, away: 8000, back: 6000, cold: false });
    await sleep(2500);
    await attach();
    await withPage(async (page) => {
      await page.send('Page.enable'); await page.send('Performance.enable');
      const offset = (await clockOffset(page)).offsetMs, log = await readLog(page, false);
      result.home = { cold: homeReport(log.entries, cold, offset), resume: homeReport(log.entries, warm, offset) };
      try {
        result.start = [];
        for (let i = 0; i < 3; i++) result.start.push(startSummary((await traced(page, () => reload(page))).events));
        result.keys = {};
        for (const name of ['grid-real', 'grid-30', 'dock-30', 'list-30']) { const { drawn } = await runScenario(page, name, 1, true); const { rows, ...summary } = drawn; result.keys[name] = summary; }
        const walks = [];
        for (let i = 0; i < 3; i++) walks.push(...(await runScenario(page, 'settings', 1, true)).actions);
        result.settings = byAction(walks);
        if (parts.includes('--launch')) {
          const launches = (await runScenario(page, 'launch', 10, false)).entries, pre = launches.filter((entry) => entry.t === 'launch').map((entry) => entry.pre);
          result.launch = { runs: pre.length, okToRequestMs: { median: quantile(pre, 0.5), worst: Math.max(...pre) } };
        }
      } finally { await restorePrefs(page); await reload(page); }
    });
    stopApp(); await sleep(6000);
    const session = readJson(path.join(OUT, 'session.json'), null);
    if (session && session.local) sdb(['-s', SERIAL, 'forward', '--remove', `tcp:${session.local}`]);
    const file = path.join(OUT, `suite-${label}-${stamp()}.json`);
    writeJson(file, result);
    console.log(`Suite saved to ${path.relative(ROOT, file)}. The launcher is running normally again.`);
    printSuite(result);
  },
  /* Prints two saved suites side by side with the ratio between them. */
  async compare(before, after) {
    const latest = (label) => { const name = fs.readdirSync(OUT).filter((file) => file.startsWith(`suite-${label}-`)).sort().pop(); if (!name) throw new Error(`No saved suite called ${label}`); return readJson(path.join(OUT, name)); };
    const a = suiteRows(latest(before)), b = suiteRows(latest(after));
    console.log(`${'measure (median unless marked)'.padEnd(52)} ${before.padStart(10)} ${after.padStart(10)}   change`);
    Object.keys(a).forEach((name) => {
      const x = a[name], y = b[name];
      const change = typeof x === 'number' && typeof y === 'number' && y > 0 ? `${(x / y).toFixed(2)}x faster`.replace(/^0\.\d+x faster$/, (text) => `${(y / x).toFixed(2)}x slower`) : '';
      console.log(`${name.padEnd(52)} ${String(x ?? '-').padStart(10)} ${String(y ?? '-').padStart(10)}   ${change}`);
    });
  },
  /* Runs one or more scripted scenarios under the inspector, then restores the owner's saved preferences and verifies them. */
  async scenario(...parts) {
    const rounds = Number((parts.find((part) => part.startsWith('--rounds=')) || '--rounds=2').split('=')[1]);
    const names = parts.filter((part) => !part.startsWith('--'));
    const list = names[0] === 'all' ? Object.keys(SCENARIOS) : names;
    if (!list.length) throw new Error(`Use: scenario <all|${Object.keys(SCENARIOS).join('|')}>... [--rounds=2]`);
    await withPage(async (page) => {
      await page.send('Performance.enable');
      await freshBackup(page);
      try {
        for (const name of list) {
          const result = await runScenario(page, name, rounds, parts.includes('--trace'), experimentCss(parts), experimentJs(parts));
          console.log(`\n== ${name}: ${JSON.stringify(result.state)} engine work over the run ${JSON.stringify(result.engineWorkMs)}`);
          if (result.extra) console.log(`   ${JSON.stringify(result.extra)}`);
          if (result.drawn) { const { rows, ...drawn } = result.drawn; console.log(`   key to frame drawn (engine trace): ${JSON.stringify(drawn)}`); }
          result.keys.forEach((row) => console.log(`   ${row.what.padEnd(44)} n=${String(row.presses).padStart(3)}  handler ${row.handlerMs.median}/${row.handlerMs.worst}  first frame ${row.firstFrameMs.median}/${row.firstFrameMs.worst}  drawn ${row.drawnMs.median}/${row.drawnMs.worst}  queued ${row.queuedMs.median}/${row.queuedMs.worst}  (median/worst ms)`));
          result.entries.filter((entry) => ['launch', 'launch-done', 'panel'].includes(entry.t)).forEach((entry) => { const { b, w, ...rest } = entry; console.log(`   ${JSON.stringify(rest)}`); });
        }
      } finally {
        const restored = await restorePrefs(page);
        await reload(page);
        const now = await page.evaluate(`localStorage.getItem(${JSON.stringify(PREFS)})`);
        console.log(`\nSaved preferences restored: ${restored.identical && now.length > 0 ? 'yes' : 'CHECK'} (${now.length} bytes after restart; the launcher may rewrite them in its own format).`);
      }
    });
  },
  /* Records a processor profile on the TV while the launcher restarts in place or while a key sequence runs. */
  async profile(what = 'start') {
    const result = await withPage(async (page) => {
      await page.send('Page.enable');
      if (what === 'start') return profile(page, 'start', () => reload(page));
      const sequence = SEQUENCES[what];
      if (!sequence) throw new Error('Use: profile start|grid|dock|list');
      return profile(page, what, async () => { for (const key of sequence) await step(page, key, 250); });
    });
    console.log(`${result.file}  (${result.totalMs} ms recorded)\n${result.top.join('\n')}`);
  },
  /* Records an engine trace (what each engine thread did, including drawing and presenting frames) during a key sequence. */
  async trace(what = 'grid', ...parts) {
    const custom = (parts.find((part) => part.startsWith('--keys=')) || '').slice(7), sequence = custom ? custom.split(',') : SEQUENCES[what], gap = Number(parts.find((part) => /^\d+$/.test(part)) || 450), css = experimentCss(parts);
    const layout = (parts.find((part) => part.startsWith('--layout=')) || '').slice(9), runs = Number((parts.find((part) => part.startsWith('--runs=')) || '--runs=1').slice(7));
    if (!sequence && what !== 'start') throw new Error('Use: trace start|grid|dock|list [gap ms] [--css=file] [--layout=grid|dock|list] [--runs=n]');
    await withPage(async (page) => {
      await page.send('Page.enable');
      if (layout) await freshBackup(page);
      if (layout) await page.evaluate(`localStorage.setItem(${JSON.stringify(PREFS)}, ${JSON.stringify(JSON.stringify(scenarioPrefs(layout, 30)))})`);
      const script = what === 'start' ? await applyCssAtStart(page, css) : null;
      try {
        for (let i = 0; i < runs; i++) {
          if (what !== 'start' && parts.includes('--reload')) await reload(page);
          if (what !== 'start') { await applyCss(page, css); const js = experimentJs(parts); if (js) await page.evaluate(js); if (css || js) await sleep(1200); }
          const run = await traced(page, async () => { if (what === 'start') await reload(page); else for (const key of sequence) await step(page, key, gap); }, parts.includes('--invalidations') ? `${TRACE_CATEGORIES},disabled-by-default-devtools.timeline.invalidationTracking,disabled-by-default-blink.invalidation,disabled-by-default-cc.debug` : TRACE_CATEGORIES);
          const file = path.join(OUT, `trace-${what}-${stamp()}.json`);
          fs.writeFileSync(file, JSON.stringify({ traceEvents: run.events }));
          console.log(JSON.stringify(what === 'start' ? startSummary(run.events) : (({ rows, ...rest }) => rest)(drawLatencies(run.events))));
        }
      } finally {
        if (script) await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: script });
        if (layout) await restorePrefs(page);
        if (script || layout) await reload(page);
      }
    });
  },
  /* Lists the graphics layers the engine keeps for the current screen: what each belongs to, its size and why it exists. */
  async layers(layout, countText = '30') {
    const result = await withPage(async (page) => {
      let tree = null;
      if (layout) { await freshBackup(page); await page.evaluate(`localStorage.setItem(${JSON.stringify(PREFS)}, ${JSON.stringify(JSON.stringify(scenarioPrefs(layout, Number(countText))))})`); await reload(page); }
      try { return await dump(); } finally { if (layout) { await restorePrefs(page); await reload(page); } }
      async function dump() {
      page.on((message) => { if (message.method === 'LayerTree.layerTreeDidChange' && message.params.layers) tree = message.params.layers; });
      await page.send('DOM.enable'); await page.send('DOM.getDocument', { depth: 0 });
      await page.send('LayerTree.enable');
      for (let i = 0; i < 40 && !tree; i++) await sleep(250);
      if (!tree) throw new Error('The engine did not report its layers.');
      const rows = [];
      for (const layer of tree) {
        if (!layer.drawsContent) continue;
        let label = '(no element)', reasons = [];
        if (layer.backendNodeId) {
          const node = await page.send('DOM.describeNode', { backendNodeId: layer.backendNodeId }).catch(() => null);
          if (node) { const attrs = node.node.attributes || [], get = (name) => { const at = attrs.indexOf(name); return at >= 0 ? attrs[at + 1] : ''; }; label = `${node.node.nodeName.toLowerCase()}${get('id') ? `#${get('id')}` : ''}${get('class') ? `.${get('class').split(/\s+/).slice(0, 3).join('.')}` : ''}`; }
        }
        const why = await page.send('LayerTree.compositingReasons', { layerId: layer.layerId }).catch(() => null);
        if (why) reasons = why.compositingReasons || [];
        rows.push({ id: layer.layerId, label, width: Math.round(layer.width), height: Math.round(layer.height), megapixels: Math.round(layer.width * layer.height / 10000) / 100, paints: layer.paintCount, invisible: !!layer.invisible, reasons: reasons.join(',') });
      }
      await page.send('LayerTree.disable');
      const file = path.join(OUT, `layers-${layout || 'saved'}-${stamp()}.json`);
      writeJson(file, rows);
      return rows;
      }
    });
    const total = result.reduce((sum, row) => sum + row.megapixels, 0);
    console.log(`${result.length} painted layers, ${total.toFixed(1)} megapixels in all (one full screen is 2.07), about ${Math.round(total * 4)} MB of texture`);
    result.sort((a, b) => b.megapixels - a.megapixels).slice(0, 60).forEach((row) => console.log(`${String(row.megapixels).padStart(6)} MP ${String(row.width).padStart(5)}x${String(row.height).padEnd(5)} paints ${String(row.paints).padStart(3)} ${row.invisible ? 'INVISIBLE ' : ''}${row.label.padEnd(44)} ${row.reasons}`));
  },
  /* Re-reads saved engine traces and prints key-to-frame-drawn timings. Works without the TV. */
  async analyse(...files) {
    const list = files.length ? files : fs.readdirSync(OUT).filter((name) => /^trace-.*\.json$/.test(name)).map((name) => path.join(OUT, name));
    list.forEach((file) => {
      const { rows, ...drawn } = drawLatencies(JSON.parse(fs.readFileSync(file, 'utf8')).traceEvents);
      console.log(`${path.basename(file).replace(/-\d{4}-.*$/, '').padEnd(22)} ${JSON.stringify(drawn)}`);
    });
  },
  async eval(...parts) { console.log(JSON.stringify(await withPage((page) => page.evaluate(parts.join(' '))), null, 1)); },
  async prefs(json) { console.log(Object.keys(await withPage((page) => writePrefs(page, JSON.parse(json)))).length, 'preference fields written'); },
  async keys(via, ...rest) {
    const gap = Number((rest.find((part) => /^--gap=/.test(part)) || '--gap=450').slice(6));
    const names = rest.filter((part) => !/^--/.test(part));
    if (via === 'remote') {
      const remote = await openRemote(), sent = [];
      try { for (const name of names) { sent.push({ key: name, sentAt: remote.key(name) }); await sleep(gap); } }
      finally { remote.close(); }
      writeJson(path.join(OUT, `remote-keys-${stamp()}.json`), sent);
      console.log(`${sent.length} remote keys sent.`);
    } else if (via === 'inspector') {
      await withPage(async (page) => { for (const name of names) { await inspectorKey(page, name); await sleep(gap); } });
      console.log(`${names.length} inspector keys sent.`);
    } else throw new Error('Use: keys remote|inspector <left|right|up|down|ok|back|home>... [--gap=ms]');
  }
};

const [command, ...args] = process.argv.slice(2);
if (!commands[command]) {
  console.log(`Usage: node scripts/tv-perf.mjs <${Object.keys(commands).join('|')}>`);
  process.exit(command ? 1 : 0);
}
commands[command](...args).then(() => process.exit(0), (error) => { console.error(error.message); process.exit(1); });
