import { experimental_defineHostEntry } from '@get-bb/plugin-sdk/host';
import { execFile, spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { arch, homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostContract, type CallResult } from './contract';
import { OVERLAY_JXA } from './overlay-script';
import { Geometry } from './geometry';
import { APPLET_BUNDLE_ID, APPLET_NAME, APPLET_SOURCE, APPLET_VERSION } from './automation-applet';
import { createHash, randomUUID } from 'node:crypto';
import { INTERRUPTED_TEXT, Inflight, STOPPED_TEXT, StopRegistry } from './stop';

/** What a call cut short answers: a revocation says so, anything else is a plain «Стоп». */
const cutText = (signal?: AbortSignal) => (signal?.reason === 'revoke' ? STOPPED_TEXT : INTERRUPTED_TEXT);

const MAX_TEXT = 60_000;
const APP = '/Applications/CuaDriver.app';
const APP_BIN = `${APP}/Contents/MacOS/cua-driver`;
const ENV = { ...process.env, CUA_DRIVER_RS_TELEMETRY_ENABLED: '0' };

/** Runs a program without a shell; resolves with exit code and output even on failure. `signal` kills it. */
function run(file: string, args: string[], timeout = 120_000, signal?: AbortSignal): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile(file, args, { timeout, maxBuffer: 64 * 1024 * 1024, env: ENV, ...(signal ? { signal } : {}) }, (error, stdout, stderr) => {
      const raw = (error as { code?: unknown } | null)?.code;
      const code = error ? (typeof raw === 'number' ? raw : 1) : 0;
      const err = String(stderr ?? '') || (error && !stdout ? String(error.message) : '');
      resolve({ code, stdout: String(stdout ?? ''), stderr: err });
    });
  });
}

/** The CuaDriver CLI. The app-bundle copy keeps the driver's own TCC identity. */
async function driverPath(): Promise<string | null> {
  for (const p of [APP_BIN, join(homedir(), '.local/bin/cua-driver')]) {
    try { await access(p, constants.X_OK); return p; } catch { /* next */ }
  }
  return null;
}

async function requireDriver(): Promise<string> {
  if (process.platform !== 'darwin') throw new Error('Эта машина не macOS: управление экраном доступно только на Mac.');
  const p = await driverPath();
  if (!p) throw new Error('Cua Driver не установлен на этом Mac: установи его в настройках плагина Mac Computer Use.');
  return p;
}

/** Starts the CuaDriver app (in the background, no focus change) when its daemon is not running. */
let daemonOkAt = 0;
async function ensureDaemon(driver: string): Promise<void> {
  if (Date.now() - daemonOkAt < 20_000) return;      // a healthy daemon was seen moments ago
  await ensureDaemonUncached(driver);
  daemonOkAt = Date.now();
}
async function ensureDaemonUncached(driver: string): Promise<void> {
  // `status` prints "not running" on stderr: test for the positive line instead.
  const running = async () => /daemon is running/i.test((await run(driver, ['status'], 15_000)).stdout);
  if (await running()) return;
  // A just-replaced or just-quit app can swallow the first open: retry a few times.
  for (let attempt = 0; attempt < 3; attempt++) {
    await run('/usr/bin/open', ['-g', '-a', APP], 15_000);
    for (let i = 0; i < 10; i++) {
      await new Promise(r => setTimeout(r, 500));
      if (await running()) return;
    }
  }
}

function clip(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n…[обрезано ${text.length - MAX_TEXT} символов]` : text;
}

const joinOut = (r: { stdout: string; stderr: string }) => [r.stdout.trim(), r.stderr.trim()].filter(Boolean).join('\n');

/** The first balanced {...} in text, respecting JSON strings. */
function firstJsonObject(text: string): string {
  const start = text.indexOf('{');
  if (start < 0) return '';
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return '';
}

type Schema = { description: string; props: Record<string, { type?: unknown; description?: string; enum?: unknown[] }>; required: string[] };
const schemaCache = new Map<string, Schema | null>();

/** Parses `cua-driver describe <tool>`: free-text description, then the JSON input schema. */
async function schemaOf(driver: string, tool: string): Promise<Schema | null> {
  if (schemaCache.has(tool)) return schemaCache.get(tool)!;
  const r = await run(driver, ['describe', tool], 30_000);
  let parsed: Schema | null = null;
  const at = r.stdout.indexOf('input_schema:');
  if (r.code === 0 && at >= 0) {
    try {
      const json = JSON.parse(firstJsonObject(r.stdout.slice(at + 'input_schema:'.length)));
      const description = r.stdout.slice(0, at).replace(/^name:.*\n/, '').replace(/^\s*description:\s*/, '').trim();
      parsed = { description, props: json.properties ?? {}, required: json.required ?? [] };
    } catch { parsed = null; }
  }
  schemaCache.set(tool, parsed);
  return parsed;
}

/** Short readable form of a tool's schema: what an agent needs to fill args. */
function compact(tool: string, s: Schema): string {
  const lines = [`${tool}: ${s.description.slice(0, 1500)}`, '', 'args:'];
  for (const [k, v] of Object.entries(s.props)) {
    if (k === 'session') continue;
    const type = Array.isArray(v.enum) ? v.enum.map(String).join('|') : String(v.type ?? 'any');
    lines.push(`- ${k}${s.required.includes(k) ? ' (обязательно)' : ''} [${type}]: ${(v.description ?? '').replace(/\s+/g, ' ').slice(0, 220)}`);
  }
  return lines.join('\n');
}

async function size(path: string): Promise<{ w: number; h: number }> {
  const { stdout } = await run('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', path], 30_000);
  return { w: Number(/pixelWidth:\s*(\d+)/.exec(stdout)?.[1] ?? 0), h: Number(/pixelHeight:\s*(\d+)/.exec(stdout)?.[1] ?? 0) };
}

/** Reads the screenshot, downscaled to maxWidth and re-encoded as JPEG to keep model input small. */
async function loadImage(path: string, dir: string, maxWidth: number): Promise<CallResult['image']> {
  try { await access(path); } catch { return null; }
  const original = await size(path);
  if (!original.w) return null;
  const out = join(dir, 'shot.jpg');
  const args = ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80'];
  if (original.w > maxWidth) args.push('--resampleWidth', String(maxWidth));
  const r = await run('/usr/bin/sips', [...args, path, '--out', out], 60_000);
  if (r.code !== 0) throw new Error(`Не удалось обработать снимок: ${r.stderr.trim()}`);
  const scaled = await size(out);
  return { data: (await readFile(out)).toString('base64'), mimeType: 'image/jpeg', width: scaled.w, height: scaled.h, originalWidth: original.w, originalHeight: original.h };
}

function parsePermissions(text: string) {
  try {
    const j = JSON.parse(text);
    return { daemon: j.daemon_running === true, accessibility: j.accessibility === true, screenRecording: j.screen_recording === true };
  } catch { return { daemon: false, accessibility: false, screenRecording: false }; }
}

/** Bundle id and name of the app that owns a process, from its executable path. */
async function appOf(pid: number): Promise<{ pid: number; bundleId: string | null; name: string | null }> {
  const exe = (await run('/bin/ps', ['-o', 'comm=', '-p', String(pid)], 10_000)).stdout.trim();
  const m = /^(.*?\/([^/]+)\.app)\//.exec(exe);
  if (!m) return { pid, bundleId: null, name: exe ? exe.split('/').pop() ?? null : null };
  const id = await run('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', `${m[1]}/Contents/Info.plist`], 10_000);
  return { pid, bundleId: id.code === 0 ? id.stdout.trim() : null, name: m[2] ?? null };
}

/** Downloads one release, checks its sha256 and Developer ID team, then installs the app and CLI link. */
async function install(version: string, teamId: string, pinned?: Record<string, string>): Promise<{ ok: boolean; log: string }> {
  if (process.platform !== 'darwin') return { ok: false, log: 'Не macOS.' };
  const log: string[] = [];
  const dir = await mkdtemp(join(tmpdir(), 'bb-cua-install-'));
  const target = arch() === 'arm64' ? 'darwin-arm64' : 'darwin-x86_64';
  const asset = `cua-driver-rs-${version}-${target}.tar.gz`;
  const base = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${version}`;
  const step = async (label: string, file: string, args: string[], timeout = 300_000) => {
    const r = await run(file, args, timeout);
    log.push(`${r.code === 0 ? '✓' : '✗'} ${label}`);
    if (r.code !== 0) throw new Error(`${label}: ${joinOut(r).slice(0, 800)}`);
    return r.stdout;
  };
  try {
    await step(`Скачан ${asset}`, '/usr/bin/curl', ['-fsSL', '-o', join(dir, asset), `${base}/${asset}`]);
    await step('Скачан SHA256SUMS', '/usr/bin/curl', ['-fsSL', '-o', join(dir, 'SHA256SUMS'), `${base}/SHA256SUMS`]);
    const sums = await readFile(join(dir, 'SHA256SUMS'), 'utf8');
    const expected = sums.split('\n').map(l => l.trim().split(/\s+/)).find(p => p[1]?.replace(/^\*/, '') === asset)?.[0];
    if (!expected) throw new Error('В SHA256SUMS нет записи для архива.');
    if (pinned) {
      if (!pinned[target]) throw new Error(`Для ${target} в плагине нет проверенного sha256.`);
      if (pinned[target] !== expected) throw new Error(`SHA256SUMS релиза не совпадает с проверенным в плагине: ${expected} ≠ ${pinned[target]}`);
    }
    const actual = (await step('Посчитан sha256', '/usr/bin/shasum', ['-a', '256', join(dir, asset)])).split(/\s+/)[0];
    if (actual !== expected) throw new Error(`sha256 не совпал: ${actual} ≠ ${expected}`);
    log.push('✓ sha256 совпал');
    await step('Распакован архив', '/usr/bin/tar', ['xzf', join(dir, asset), '-C', dir]);
    const src = join(dir, `cua-driver-rs-${version}-${target}`, 'CuaDriver.app');
    await step('Подпись цела', '/usr/bin/codesign', ['--verify', '--deep', '--strict', src]);
    const info = await run('/usr/bin/codesign', ['-dv', src], 30_000);
    const team = /TeamIdentifier=(\S+)/.exec(info.stderr + info.stdout)?.[1];
    if (team !== teamId) throw new Error(`Подпись другого разработчика: ${team ?? 'нет'} (ожидался ${teamId}).`);
    log.push(`✓ Developer ID ${teamId}`);
    await step('Gatekeeper принял (нотаризация)', '/usr/sbin/spctl', ['-a', '-vv', src], 60_000);
    // macOS App Management forbids writing inside an existing app bundle, but a
    // new bundle path and whole-bundle renames are allowed: stage, swap, keep the
    // previous copy in the Trash.
    const stamp = Date.now();
    const staged = `/Applications/.CuaDriver.app.new-${stamp}`;
    await step('Подготовлена новая копия', '/usr/bin/ditto', [src, staged]);
    await step('Новая копия проверена', '/usr/bin/codesign', ['--verify', '--deep', '--strict', staged]);
    let previous: string | null = null;
    try { await access(APP); previous = join(homedir(), '.Trash', `CuaDriver-${stamp}.app`); } catch { previous = null; }
    if (previous) {
      const old = await driverPath();
      if (old) await run(old, ['stop'], 20_000);
      await step('Прежняя версия перемещена в Корзину', '/bin/mv', [APP, previous]);
    }
    const swap = await run('/bin/mv', [staged, APP], 60_000);
    if (swap.code !== 0) {
      if (previous) await run('/bin/mv', [previous, APP], 60_000);
      await run('/bin/rm', ['-rf', staged], 60_000);
      throw new Error(`Не удалось поставить новую версию, прежняя возвращена: ${joinOut(swap)}`);
    }
    log.push('✓ Установлено в /Applications/CuaDriver.app');
    await run('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-f', APP], 30_000);
    await mkdir(join(homedir(), '.local/bin'), { recursive: true });
    const link = join(homedir(), '.local/bin/cua-driver');
    await unlink(link).catch(() => undefined);
    await symlink(APP_BIN, link);
    log.push('✓ ~/.local/bin/cua-driver');
    await run(APP_BIN, ['telemetry', 'disable'], 20_000);
    log.push('✓ Телеметрия выключена');
    await ensureDaemon(APP_BIN);
    log.push('✓ Служба Cua Driver запущена');
    schemaCache.clear();
    return { ok: true, log: log.join('\n') };
  } catch (e) {
    log.push(`Ошибка: ${e instanceof Error ? e.message : String(e)}`);
    return { ok: false, log: log.join('\n') };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---- Visible mode: driver agent cursor + caption overlay ----

const OVERLAY_DIR = join(homedir(), 'Library/Application Support/bb-mac-computer-use');
const OVERLAY_SCRIPT = join(OVERLAY_DIR, 'overlay2.jxa.js');
const OVERLAY_STATE = join(OVERLAY_DIR, 'overlay-state.json');
const OVERLAY_PID = join(OVERLAY_DIR, 'overlay.pid');
const MOVE_ACK = join(OVERLAY_DIR, 'move-ack.json');
let overlaySeq = Date.now();
let frontPid = 0, frontAt = 0;
let legacyCleaned = false;
const cursorReady = new Set<string>();
const lastPos = new Map<string, { x: number; y: number }>();

const alive = (pid: number | null) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };

/** Longest one driver CLI call may run (a run_steps batch); the HUD stays up for it. */
const DRIVER_CALL_MS = 120_000;

const STOP_REQUEST = join(OVERLAY_DIR, 'stop-request.json');
const STOPPED = join(OVERLAY_DIR, 'stopped-sessions.json');
/** Shared with other BB plugins acting on this Mac (Browser Relay): one Stop blocks them all. */
const SHARED_STOPPED = join(homedir(), 'Library/Application Support/bb-agent-stop/stopped-threads.json');
const stops = new StopRegistry({ sessions: STOPPED, shared: SHARED_STOPPED, request: STOP_REQUEST });
const inflight = new Inflight();
/** Sessions with a driver CLI call running right now: Stop has to stop the daemon to cut it short. */
const driverBusy = new Map<string, number>();

type Caption = { title: string; step: string; session: string; label?: string };

/**
 * «Стоп» for one session: aborts its calls in flight and, if a driver action is
 * running, stops the driver daemon (the only way to cut a running batch short,
 * checked on a MacBook; it restarts on the next call). Access stays: the next
 * turn works as before.
 *
 * With `revoke`, the session is also written to the revoked lists until an
 * explicit resume, and revoked inside the driver, so a direct
 * `cua-driver call` with this label is refused too.
 */
async function halt(session: string, revoke: boolean): Promise<{ aborted: number }> {
  if (revoke) await stops.stop(session);
  // Aborting a call with a driver action running also stops the daemon (see `cut` in `call`).
  const aborted = inflight.abort(session, revoke ? 'revoke' : 'stop');
  if (revoke) {
    const driver = process.platform === 'darwin' ? await driverPath() : null;
    if (driver) await run(driver, ['revoke', '--session', session], 10_000);
  }
  await stoppedOverlay(session, revoke).catch(() => undefined);
  return { aborted };
}

/** While calls run, watch for a HUD «Stop» click and for revocations written by other plugins. */
let watchTimer: ReturnType<typeof setInterval> | null = null;
let watchTick = 0;
let watching = false;
function watchStops(): void {
  if (watchTimer) return;
  watchTimer = setInterval(() => {
    if (watching) return;
    if (!inflight.count()) { clearInterval(watchTimer!); watchTimer = null; return; }
    watching = true;
    void (async () => {
      const click = await stops.pendingClick();
      // A click for a session with nothing running waits for that session's next call (see `call`).
      if (click && inflight.count(click)) { await stops.consumeClick(); await halt(click, false); }
      if (++watchTick % 4 === 0) {
        const all = await stops.stopped();
        for (const s of Object.keys(all)) if (inflight.count(s)) await halt(s, true);
      }
    })().catch(() => undefined).finally(() => { watching = false; });
  }, 250);
}

type Point = { x: number; y: number };
/** `busyMs`: an action is starting and may run this long; the HUD stays up meanwhile. Without it the Mac is idle again. */
type OverlayOpts = { theme: string; move?: Point | null; halo?: boolean; avoid?: { x: number; y: number; w: number; h: number } | null; count?: boolean; busyMs?: number };
const progress = new Map<string, { n: number; startedAt: number }>();

/** One overlay process at a time: the pid file owner, started by this host worker (it exits when the worker dies). */
let overlayOkAt = 0;
async function ensureOverlay(): Promise<void> {
  if (Date.now() - overlayOkAt < 3000) return;        // checked moments ago: one overlay per session
  await ensureOverlayUncached();
  overlayOkAt = Date.now();
}
async function ensureOverlayUncached(): Promise<void> {
  if (!legacyCleaned) {
    legacyCleaned = true;
    // Overlays from 0.3.x had no pid file and could linger; stop them once.
    const old = await run('/usr/bin/pgrep', ['-f', 'bb-mac-computer-use/overlay.jxa.js'], 5000);
    for (const pid of old.stdout.split(/\s+/).map(Number).filter(Boolean)) { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
  }
  let pid = 0;
  try { pid = Number((await readFile(OVERLAY_PID, 'utf8')).trim()); } catch { pid = 0; }
  if (pid && alive(pid)) {
    const cmd = (await run('/bin/ps', ['-o', 'command=', '-p', String(pid)], 5000)).stdout;
    if (cmd.includes('overlay2.jxa.js')) return;
  }
  let current = '';
  try { current = await readFile(OVERLAY_SCRIPT, 'utf8'); } catch { /* first run */ }
  if (current !== OVERLAY_JXA) await writeFile(OVERLAY_SCRIPT, OVERLAY_JXA);
  const child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', OVERLAY_SCRIPT, OVERLAY_STATE, String(process.pid)], { detached: true, stdio: 'ignore' });
  child.unref();
}

/**
 * Writes the overlay state (picked up within ~50 ms). With `move`, the overlay
 * glides the real cursor there first; we wait for its acknowledgement so the
 * click lands after the cursor arrived.
 */
async function showOverlay(caption: Caption, pos: Point | null, ttlMs: number, opts: OverlayOpts): Promise<void> {
  await mkdir(OVERLAY_DIR, { recursive: true });
  const seq = ++overlaySeq;
  const pr = progress.get(caption.session) ?? { n: 0, startedAt: Date.now() };
  if (opts.count) pr.n++;
  progress.set(caption.session, pr);
  const tmp = `${OVERLAY_STATE}.tmp`;
  await writeFile(tmp, JSON.stringify({ seq, ...caption, label: caption.label ?? 'BB', n: pr.n, startedAt: pr.startedAt, x: pos?.x ?? null, y: pos?.y ?? null, ttlMs, busy: !!opts.busyMs, busyMs: opts.busyMs ?? 0, theme: opts.theme, move: opts.move ? { ...opts.move, ms: 300 } : null }));
  await rename(tmp, OVERLAY_STATE);
  await ensureOverlay();
  if (!opts.move) return;
  const until = Date.now() + 2500;
  while (Date.now() < until) {
    try { if ((JSON.parse(await readFile(MOVE_ACK, 'utf8')) as { seq?: number }).seq === seq) return; } catch { /* not yet */ }
    await new Promise(r => setTimeout(r, 40));
  }
}

/** Session stopped: the HUD says so and hides. */
async function stoppedOverlay(session: string, revoked = false): Promise<void> {
  progress.delete(session);
  await mkdir(OVERLAY_DIR, { recursive: true });
  const tmp = `${OVERLAY_STATE}.tmp`;
  await writeFile(tmp, JSON.stringify({ seq: ++overlaySeq, end: true, stopped: true, revoked, session }));
  await rename(tmp, OVERLAY_STATE);
}

/** The agent let the Mac go (`release` on its last action): the HUD says «Компьютер свободен» and hides until the next action. */
async function releaseOverlay(session: string): Promise<void> {
  if (!progress.has(session)) return;
  await mkdir(OVERLAY_DIR, { recursive: true });
  const tmp = `${OVERLAY_STATE}.tmp`;
  await writeFile(tmp, JSON.stringify({ seq: ++overlaySeq, end: true, released: true, session }));
  await rename(tmp, OVERLAY_STATE);
}

/** An action ended without its closing HUD update (an error): the Mac is idle, the idle timer runs from now. */
async function settleOverlay(session: string): Promise<void> {
  if (!progress.has(session)) return;
  const tmp = `${OVERLAY_STATE}.tmp`;
  await writeFile(tmp, JSON.stringify({ seq: ++overlaySeq, idle: true, session }));
  await rename(tmp, OVERLAY_STATE);
}

/** Session finished (turn ended, failed, thread archived): the HUD shows «Готово» and hides. */
async function endOverlay(session: string): Promise<void> {
  if (!progress.has(session)) return;
  progress.delete(session);
  const tmp = `${OVERLAY_STATE}.tmp`;
  await writeFile(tmp, JSON.stringify({ seq: ++overlaySeq, end: true, session }));
  await rename(tmp, OVERLAY_STATE);
}

const geometry = new Geometry();
const frames = geometry.frames;
const rememberGeometry = (o: Record<string, unknown>) => geometry.remember(o);
const targetPoint = (tool: string, input: Record<string, unknown>) => geometry.target(tool, input);

const REAL_MOUSE_TOOLS = new Set(['click', 'double_click', 'right_click', 'type_text', 'set_value', 'scroll', 'drag', 'move_cursor']);

async function driverJson(driver: string, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const r = await run(driver, ['call', tool, JSON.stringify(args)], 15_000);
  if (r.code !== 0) return null;
  try { return JSON.parse(r.stdout) as Record<string, unknown>; } catch { return null; }
}

async function cursorPosition(driver: string, session: string): Promise<{ x: number; y: number } | null> {
  const s = await driverJson(driver, 'get_agent_cursor_state', { session });
  const p = s?.position as { x?: unknown; y?: unknown } | null | undefined;
  return p && typeof p.x === 'number' && typeof p.y === 'number' ? { x: p.x, y: p.y } : null;
}

/** Turns the driver's own agent cursor on (with glow and click ripple) or off for this session. */
async function prepareCursor(driver: string, session: string, show: boolean): Promise<void> {
  const key = `${session}:${show}`;
  if (cursorReady.has(key)) return;
  await driverJson(driver, 'set_agent_cursor_enabled', { session, enabled: show });
  if (show) await driverJson(driver, 'set_agent_cursor_motion', { session, effects: { glow: 'on', ripple: 'on' } });
  cursorReady.delete(`${session}:${!show}`);
  cursorReady.add(key);
}

// ---- «BB Automation» helper for AppleScript ----

const APPLET_DIR = join(OVERLAY_DIR, 'automation');
const APPLET = join(APPLET_DIR, `${APPLET_NAME}.app`);

/** Builds the helper once per source version: osacompile, background app, stable bundle id, ad-hoc signature. */
async function ensureApplet(): Promise<void> {
  const marker = join(APPLET_DIR, 'version');
  try { if ((await readFile(marker, 'utf8')).trim() === APPLET_VERSION) { await access(APPLET); return; } } catch { /* build */ }
  await mkdir(APPLET_DIR, { recursive: true });
  const work = await mkdtemp(join(tmpdir(), 'bb-applet-'));
  try {
    const src = join(work, 'applet.applescript');
    await writeFile(src, APPLET_SOURCE);
    const app = join(work, `${APPLET_NAME}.app`);
    const steps: [string, string[]][] = [
      ['/usr/bin/osacompile', ['-o', app, src]],
      ['/usr/bin/plutil', ['-replace', 'CFBundleIdentifier', '-string', APPLET_BUNDLE_ID, `${app}/Contents/Info.plist`]],
      ['/usr/bin/plutil', ['-replace', 'CFBundleName', '-string', APPLET_NAME, `${app}/Contents/Info.plist`]],
      ['/usr/bin/plutil', ['-replace', 'LSUIElement', '-bool', 'true', `${app}/Contents/Info.plist`]],
      ['/usr/bin/codesign', ['--force', '--deep', '-s', '-', app]],
    ];
    for (const [file, args] of steps) {
      const r = await run(file, args, 60_000);
      if (r.code !== 0) throw new Error(`Не удалось собрать ${APPLET_NAME}: ${joinOut(r).slice(0, 400)}`);
    }
    await rm(APPLET, { recursive: true, force: true });
    await rename(app, APPLET);
    await writeFile(marker, APPLET_VERSION);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function runAppleScript(script: string, timeoutMs: number, signal?: AbortSignal): Promise<{ ok: boolean; text: string; timedOut: boolean; aborted?: boolean }> {
  await ensureApplet();
  const reqDir = join(APPLET_DIR, 'requests');
  await mkdir(reqDir, { recursive: true });
  const req = join(reqDir, `${randomUUID()}.applescript`);
  const out = `${req}.out`;
  await writeFile(req, script);
  try {
    const launched = await run('/usr/bin/open', ['-g', '-n', '-a', APPLET, '--args', req], 15_000);
    if (launched.code !== 0) return { ok: false, text: `Не удалось запустить ${APPLET_NAME}: ${joinOut(launched)}`, timedOut: false };
    const until = Date.now() + timeoutMs;
    // The helper runs the script in its own process (the request path is its last argument): kill it on Stop or timeout.
    const kill = () => run('/usr/bin/pkill', ['-f', req], 10_000);
    while (Date.now() < until) {
      if (signal?.aborted) { await kill(); return { ok: false, text: cutText(signal), timedOut: false, aborted: true }; }
      try {
        const text = await readFile(out, 'utf8');
        const ok = text.startsWith('OK');
        return { ok, text: clip(text.replace(/^OK\n?/, '')), timedOut: false };
      } catch { await new Promise(r => setTimeout(r, 200)); }
    }
    await kill();
    return { ok: false, text: `Нет ответа за ${Math.round(timeoutMs / 1000)} с, скрипт остановлен. Возможно, на Mac был открыт системный запрос «${APPLET_NAME}» хочет управлять приложением — пользователь должен ответить на него, затем повтори.`, timedOut: true };
  } finally {
    await rm(req, { force: true });
    await rm(out, { force: true });
  }
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    info: async () => {
      const driver = process.platform === 'darwin' ? await driverPath() : null;
      const version = driver ? (await run(driver, ['--version'], 15_000)).stdout.trim().replace(/^cua-driver\s+/, '') || null : null;
      return { platform: process.platform, arch: arch(), driver, version };
    },
    call: async ({ tool, args, session, wantImage, maxImageWidth, display }, ctx) => {
      const driver = await requireDriver();
      // Arguments must be one JSON object; the driver validates the tool's own schema.
      const parsed: unknown = JSON.parse(args || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('args должен быть JSON-объектом.');
      const input = parsed as Record<string, unknown>;
      // Each CLI call is a new transport: without a shared session label a window
      // snapshot (and its element tokens) is gone by the next call.
      if (session && input.session === undefined && (await schemaOf(driver, tool))?.props.session) input.session = session;
      await ensureDaemon(driver);
      if (session) {
        if (await stops.isStopped(session)) {
          await prepareCursor(driver, session, false).catch(() => undefined);
          return { ok: false, exitCode: 75, text: STOPPED_TEXT, image: null };
        }
        // «Стоп» clicked on the HUD between calls: this call is the one it stops.
        if ((await stops.pendingClick()) === session) {
          await stops.consumeClick();
          await prepareCursor(driver, session, false).catch(() => undefined);
          await stoppedOverlay(session).catch(() => undefined);
          return { ok: false, exitCode: 75, text: INTERRUPTED_TEXT, image: null };
        }
      }
      // From here the call can be cut short: HUD «Stop», `stop` RPC, BB thread stop (ctx.signal).
      const flight = inflight.begin(session ?? '', ctx?.signal);
      const signal = flight.ac.signal;
      watchStops();
      let unsettled = false;    // the HUD was told an action is running and has not heard it ended
      try {
        const visible = !!(display?.show && session);
        const realMouse = visible && !!display?.realMouse;
        // The driver's own agent cursor is only useful when the real pointer stays put.
        if (session) await prepareCursor(driver, session, visible && !realMouse).catch(() => undefined);
        const caption: Caption | null = visible ? { title: display!.title, step: display!.step, session: session!, label: display!.label } : null;
        const opts: OverlayOpts = { theme: display?.theme ?? 'dark' };
        // Window snapshots: ask for element frames too (for gliding to a token), hand back only what the agent asked for.
        const agentTree = tool === 'get_window_state' ? input.tree_format : undefined;
        if (tool === 'get_window_state' && (agentTree === undefined || agentTree === 'markdown')) input.tree_format = 'both';
        let target: Point | null = null;
        if (realMouse && REAL_MOUSE_TOOLS.has(tool)) {
          target = targetPoint(tool, input);
          const props = (await schemaOf(driver, tool))?.props ?? {};
          if (props.delivery_mode && input.delivery_mode === undefined) input.delivery_mode = 'foreground';
        }
        const avoid = typeof input.element_token === 'string' ? frames.get(input.element_token) ?? null : null;
        if (caption) { await showOverlay(caption, target, 30_000, { ...opts, move: target, avoid, count: true, busyMs: DRIVER_CALL_MS + 5000 }).catch(() => undefined); unsettled = true; }
        // Visible mode: keep the target app in front so the user sees the action
        // (a bare foreground delivery would restore the previous app afterwards).
        if (realMouse && typeof input.pid === 'number' && (input.pid !== frontPid || Date.now() - frontAt > 5000) && !['bring_to_front', 'list_apps', 'list_windows', 'launch_app', 'get_window_state', 'get_desktop_state', 'zoom'].includes(tool)) {
          await driverJson(driver, 'bring_to_front', { pid: input.pid, ...(session ? { session } : {}) });
          frontPid = input.pid; frontAt = Date.now();     // already in front: skip for the next few seconds
        }
        if (display?.foreground && !realMouse && typeof input.pid === 'number' && !['bring_to_front', 'list_apps', 'list_windows', 'launch_app'].includes(tool))
          await driverJson(driver, 'bring_to_front', { pid: input.pid, ...(session ? { session } : {}) });
        const dir = await mkdtemp(join(tmpdir(), 'bb-mac-cu-'));
        try {
          const png = join(dir, 'shot.png');
          const argv = ['call', tool, JSON.stringify(input)];
          if (wantImage) argv.push('--screenshot-out-file', png);
          if (signal.aborted) return { ok: false, exitCode: 75, text: cutText(signal), image: null };
          const key = session ?? '';
          // A running driver action (a run_steps batch especially) ends only when the daemon stops.
          const cut = () => { if ((driverBusy.get(key) ?? 0) > 0) void run(driver, ['stop'], 15_000).then(() => { daemonOkAt = 0; }); };
          const drive = async () => {
            driverBusy.set(key, (driverBusy.get(key) ?? 0) + 1);
            signal.addEventListener('abort', cut, { once: true });
            try { return await run(driver, argv, DRIVER_CALL_MS, signal); }
            finally { signal.removeEventListener('abort', cut); driverBusy.set(key, (driverBusy.get(key) ?? 1) - 1); if (!driverBusy.get(key)) driverBusy.delete(key); }
          };
          let r = await drive();
          if (signal.aborted) return { ok: false, exitCode: 75, text: cutText(signal), image: null };
          // The daemon can report itself up a moment before its socket accepts calls.
          if (r.code !== 0 && /daemon is not running/i.test(r.stdout + r.stderr)) {
            daemonOkAt = 0;
            await new Promise(res => setTimeout(res, 1500));
            await ensureDaemon(driver);
            if (signal.aborted) return { ok: false, exitCode: 75, text: cutText(signal), image: null };
            r = await drive();
            if (signal.aborted) return { ok: false, exitCode: 75, text: cutText(signal), image: null };
          }
          const image = wantImage ? await loadImage(png, dir, maxImageWidth) : null;
          let text = joinOut(r);
          if (tool === 'get_window_state' && r.code === 0) {
            try {
              const out = JSON.parse(r.stdout) as Record<string, unknown>;
              rememberGeometry(out);
              if (agentTree === undefined || agentTree === 'markdown') delete out.elements;
              text = [JSON.stringify(out, null, 2), r.stderr.trim()].filter(Boolean).join('\n');
            } catch { /* keep raw text */ }
          }
          if (visible) {
            // Real-mouse mode: the halo rides on the real pointer; otherwise sit next to the driver's agent cursor.
            const pos = realMouse ? target : (await cursorPosition(driver, session!).catch(() => null)) ?? lastPos.get(session!) ?? null;
            if (pos) lastPos.set(session!, pos);
            await showOverlay(caption!, pos, 4000, { ...opts, avoid }).catch(() => undefined);
            unsettled = false;
          }
          return { ok: r.code === 0, exitCode: r.code, text: clip(text), image };
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      } finally {
        flight.done();
        if (unsettled && session && !signal.aborted) await settleOverlay(session).catch(() => undefined);
      }
    },
    describe: async ({ tool }) => {
      const driver = await requireDriver();
      if (!tool) {
        const r = await run(driver, ['list-tools'], 30_000);
        // One line per tool: name and the first sentence of its description.
        return { text: clip(r.stdout.split('\n').filter(l => /^[a-z_]+:/.test(l)).map(l => l.replace(/^([a-z_]+:[^.]*\.?).*/, '$1').slice(0, 200)).join('\n')) };
      }
      const s = await schemaOf(driver, tool);
      return { text: s ? clip(compact(tool, s)) : clip(joinOut(await run(driver, ['describe', tool], 30_000))) };
    },
    status: async () => {
      const driver = await requireDriver();
      const daemon = await run(driver, ['status'], 30_000);
      const perms = await run(driver, ['permissions', 'status', '--json'], 30_000);
      return { text: clip(`${joinOut(daemon)}\n${joinOut(perms)}`.trim()) };
    },
    permissions: async () => {
      const driver = await requireDriver();
      await ensureDaemon(driver);
      return parsePermissions((await run(driver, ['permissions', 'status', '--json'], 30_000)).stdout);
    },
    grant: async () => {
      const driver = await requireDriver();
      const child = spawn(driver, ['permissions', 'grant'], { detached: true, stdio: 'ignore', env: ENV });
      child.unref();
      return { started: true };
    },
    install: ({ version, teamId, sha256 }) => install(version, teamId, sha256),
    applescript: async ({ script, timeoutMs, display, session: sessionIn }, ctx) => {
      if (process.platform !== 'darwin') throw new Error('Не macOS.');
      // The thread's session is checked even when the HUD is off.
      const session = sessionIn ?? display?.session ?? null;
      if (session) {
        if (await stops.isStopped(session)) return { ok: false, text: STOPPED_TEXT, timedOut: false };
        if ((await stops.pendingClick()) === session) { await stops.consumeClick(); await stoppedOverlay(session).catch(() => undefined); return { ok: false, text: INTERRUPTED_TEXT, timedOut: false }; }
      }
      if (display) await showOverlay(display, null, timeoutMs, { theme: display.theme ?? 'dark', count: true, busyMs: timeoutMs + 5000 }).catch(() => undefined);
      const flight = inflight.begin(session ?? '', ctx?.signal);
      watchStops();
      let settled = !display;
      try {
        const r = await runAppleScript(script, timeoutMs, flight.ac.signal);
        if (r.aborted) { settled = true; return { ok: false, text: r.text, timedOut: false }; }
        if (display) { await showOverlay(display, null, 4000, { theme: display.theme ?? 'dark' }).catch(() => undefined); settled = true; }
        return { ok: r.ok, text: r.text, timedOut: r.timedOut };
      } finally {
        flight.done();
        if (!settled && session) await settleOverlay(session).catch(() => undefined);
      }
    },
    endSession: async ({ session }) => { await endOverlay(session).catch(() => undefined); return { ok: true }; },
    release: async ({ session }) => { await releaseOverlay(session).catch(() => undefined); return { ok: true }; },
    stopped: async () => ({ sessions: Object.entries(await stops.stopped()).map(([session, at]) => ({ session, at })) }),
    stop: async ({ session }) => {
      const { aborted } = await halt(session, false);
      return { ok: true, aborted };
    },
    revoke: async ({ session }) => {
      const { aborted } = await halt(session, true);
      return { ok: true, aborted };
    },
    unstop: async ({ session }) => {
      await stops.resume(session);
      // Re-open the driver session closed by the revocation.
      const driver = process.platform === 'darwin' ? await driverPath() : null;
      if (driver) await run(driver, ['call', 'start_session', JSON.stringify({ session })], 15_000);
      return { ok: true };
    },
    identity: async () => {
      if (process.platform !== 'darwin') return { hw: null };
      const r = await run('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], 15_000);
      const uuid = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(r.stdout)?.[1];
      // Only a salted hash leaves the Mac; the UUID itself is never stored or sent.
      return { hw: uuid ? createHash('sha256').update(`bb-mac-computer-use:${uuid}`).digest('hex').slice(0, 32) : null };
    },
    apps: async ({ pids }) => ({ apps: await Promise.all(pids.map(appOf)) }),
  },
});
