import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hud } from './hud.ts';
import { HUD_IDLE_MS, HUD_RULES_JS, OVERLAY_JXA } from './overlay-script.ts';

type HudState = { active: boolean; busy: boolean; busyUntil: number; lastAction: number };
// The very rules the overlay runs on the Mac.
const hudNext = new Function(`${HUD_RULES_JS}; return hudNext;`)() as (s: HudState, now: number) => 'keep' | 'release';

test('a long action keeps the HUD up for its whole run', () => {
  const t0 = 1_000_000;
  const s = { active: true, busy: true, busyUntil: t0 + 125_000, lastAction: t0 };
  assert.equal(hudNext(s, t0 + 60_000), 'keep');
  assert.equal(hudNext(s, t0 + 124_000), 'keep');
});

test('once the Mac is idle (server work, the agent thinking) the HUD lets go', () => {
  const t0 = 1_000_000;
  const s = { active: true, busy: false, busyUntil: 0, lastAction: t0 };
  assert.equal(hudNext(s, t0 + HUD_IDLE_MS - 1), 'keep');      // between quick steps it stays
  assert.equal(hudNext(s, t0 + HUD_IDLE_MS + 1), 'release');
});

test('an action that never reported its end still lets go after its deadline', () => {
  const t0 = 1_000_000;
  const s = { active: true, busy: true, busyUntil: t0 + 10_000, lastAction: t0 };
  assert.equal(hudNext(s, t0 + 10_000 + HUD_IDLE_MS - 1), 'keep');
  assert.equal(hudNext(s, t0 + 10_000 + HUD_IDLE_MS + 1), 'release');
});

test('a hidden HUD has nothing to release', () => {
  assert.equal(hudNext({ active: false, busy: false, busyUntil: 0, lastAction: 0 }, 9e12), 'keep');
});

// ---- The real overlay script on a fake macOS with a virtual clock ----

type State = Record<string, unknown>;
type Sample = { t: number; shown: boolean; title: string; step: string };

/** Runs OVERLAY_JXA to `end` ms; `events` change the state file or click «Стоп» at their time. */
function playOverlay(events: { t: number; state?: State; click?: boolean }[], end: number) {
  const T0 = 1_800_000_000_000;
  let now = T0, seq = 0, mtime = 0, onStop = () => {};
  const files = new Map<string, string>([['/d/overlay-state.json', 'null']]);
  const queue = [...events].sort((a, b) => a.t - b.t);
  const samples: Sample[] = [];
  const panels: { alpha: number }[] = [], labels: { text: string }[] = [];
  const str = (v: unknown) => (v && typeof v === 'object' && 'js' in v ? String((v as { js: unknown }).js) : String(v));
  // Anything the test does not care about: callable, chainable, zero as a number.
  const any: any = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => 0 : any), apply: () => any, construct: () => any, set: () => true });
  const withRest = (own: object): any => new Proxy(own, { get: (o: any, k) => (k in o ? o[k] : any) });
  const advance = (ms: number) => {
    // What has been on screen since the last step, before the clock moves on.
    if (panels[1] && labels[1]) samples.push({ t: now - T0, shown: panels[1].alpha > 0, title: labels[0]!.text, step: labels[1].text });
    now += ms;
    while (queue.length && T0 + queue[0]!.t <= now) {
      const e = queue.shift()!;
      if (e.state) { files.set('/d/overlay-state.json', JSON.stringify({ seq: ++seq, ...e.state })); mtime++; }
      if (e.click) onStop();
    }
    if (now - T0 > end) files.set('/d/overlay.pid', '1');    // a "newer instance": the script leaves its loop
  };
  const own: Record<string, unknown> = {
    getpid: () => 42, kill: () => 0,
    NSThread: { sleepForTimeInterval: (s: number) => advance(s * 1000) },
    NSDate: { dateWithTimeIntervalSinceNow: (s: number) => s },
    NSWorkspace: { sharedWorkspace: { accessibilityDisplayShouldReduceMotion: false } },
    NSApplication: { sharedApplication: withRest({ nextEventMatchingMaskUntilDateInModeDequeue: (_m: number, s: number) => { advance(s * 1000); return { isNil: () => true }; } }) },
    NSString: { stringWithContentsOfFileEncodingError: (p: unknown) => ({ isNil: () => !files.has(str(p)), js: files.get(str(p)) }) },
    NSFileManager: { defaultManager: {
      attributesOfItemAtPathError: () => ({ isNil: () => false, fileModificationDate: { timeIntervalSince1970: mtime } }),
      removeItemAtPathError: (p: unknown) => { files.delete(str(p)); },
    } },
    NSPanel: { alloc: { initWithContentRectStyleMaskBackingDefer: () => {
      const p = { alpha: 0, get alphaValue() { return p.alpha; }, setAlphaValue: (a: number) => { p.alpha = a; }, frame: { origin: { x: 0, y: 0 } }, setFrameOrigin: () => {} };
      panels.push(p); return withRest(p);
    } } },
    NSTextField: { labelWithString: () => { const l = { text: '', setStringValue: (v: unknown) => { l.text = str(v); } }; labels.push(l); return withRest(l); } },
  };
  const $: any = new Proxy(function () {}, {
    get: (_t, k) => (k in own ? own[k as string] : any),
    apply: (_t, _s, [v]) => withRest({ js: v, writeToFileAtomicallyEncodingError: (p: unknown) => { files.set(str(p), str(v)); } }),
  });
  const ObjC = { import: () => {}, registerSubclass: (c: any) => { onStop = c.methods['stop:'].implementation; } };
  class FakeDate extends Date { static override now() { return now; } }
  const result = new Function('$', 'ObjC', 'Date', `${OVERLAY_JXA}; return run(['/d/overlay-state.json', '0']);`)($, ObjC, FakeDate);
  const at = (t: number) => samples.findLast(s => s.t <= t)!;
  return { at, files, result, last: samples.at(-1)! };
}

const step = (busy: boolean, session = 'bb-a', text = 'печатает') => ({ session, title: 'цель', step: text, n: 1, busy, busyMs: busy ? 125_000 : 0 });

test('overlay: release takes the HUD away at once', () => {
  const o = playOverlay([{ t: 1000, state: step(true) }, { t: 2000, state: step(false) }, { t: 2050, state: { end: true, released: true, session: 'bb-a' } }], 6000);
  assert.equal(o.at(1900).shown, true);
  assert.match(o.at(2300).title, /Компьютер свободен/);
  assert.equal(o.at(2300).step, '');                       // the old step is gone right away
  assert.equal(o.at(3800).shown, false);
});

test('overlay: a long action keeps the HUD, 8 s idle hides it, the next action brings it back', () => {
  const o = playOverlay([{ t: 1000, state: step(true) }, { t: 91_000, state: step(false) }, { t: 105_000, state: step(true, 'bb-a', 'нажимает') }], 107_000);
  for (const t of [2000, 30_000, 60_000, 90_000, 98_500]) assert.match(o.at(t).step, /печатает/, `at ${t}`);
  assert.match(o.at(99_500).title, /Компьютер свободен/);
  assert.equal(o.at(101_500).shown, false);
  assert.equal(o.at(106_000).shown, true);
  assert.match(o.at(106_000).step, /нажимает/);
});

test('overlay: a click on «Стоп» is passed on and the HUD leaves', () => {
  const o = playOverlay([{ t: 1000, state: step(true) }, { t: 5000, click: true }, { t: 5300, state: { end: true, stopped: true, session: 'bb-a' } }], 12_000);
  assert.equal(JSON.parse(o.files.get('/d/stop-request.json')!).session, 'bb-a');
  assert.match(o.at(5500).title, /Остановлено/);
  assert.equal(o.at(9000).shown, false);
});

test('overlay: the end of another session does not hide this one; hidden for 8 s, the process exits', () => {
  const o = playOverlay([{ t: 1000, state: step(true) }, { t: 2000, state: { end: true, released: true, session: 'bb-b' } }, { t: 4000, state: { end: true, session: 'bb-a' } }], 60_000);
  assert.equal(o.at(3900).shown, true);
  assert.equal(o.result, 'bye');
  assert.ok(o.last.t < 16_000);
});

// ---- Host side: what gets written for the overlay ----

async function hudIn() {
  const dir = await mkdtemp(join(tmpdir(), 'bb-hud-'));
  const hud = new Hud(dir, async () => undefined);
  return { hud, read: async () => JSON.parse(await readFile(join(dir, 'overlay-state.json'), 'utf8')) as State };
}
const cap = (session: string, text: string) => ({ session, title: 'цель', step: text });

test('host: busy while the action runs, idle after it, then release', async () => {
  const { hud, read } = await hudIn();
  const a = hud.begin(cap('bb-a', 'один'), 125_000);
  await a.ready;
  assert.equal((await read()).busy, true);
  await hud.finish(a.id);
  assert.equal((await read()).busy, false);
  await hud.release('bb-a');
  assert.equal((await read()).released, true);
  const b = hud.begin(cap('bb-a', 'два'), 125_000);
  await b.ready;
  assert.deepEqual([(await read()).busy, (await read()).n], [true, 2]);
});

test('host: a quick action ending does not hide a long one, of this thread or another', async () => {
  for (const other of ['bb-a', 'bb-b']) {
    const { hud, read } = await hudIn();
    const long = hud.begin(cap('bb-a', 'долго'), 125_000);
    const quick = hud.begin(cap(other, 'быстро'), 125_000);
    await Promise.all([long.ready, quick.ready]);
    await hud.finish(quick.id);
    if (other === 'bb-a') await hud.release('bb-a');       // ignored: the long one still runs
    const s = await read();
    assert.deepEqual([s.busy, s.step, s.end], [true, 'долго', undefined]);
    await hud.finish(long.id);
    assert.equal((await read()).busy, false);
  }
});

test('host: parallel writes never lose the last one', async () => {
  const { hud, read } = await hudIn();
  const runs = Array.from({ length: 40 }, (_, i) => hud.begin(cap('bb-a', `шаг ${i}`), 125_000));
  await Promise.all([...runs.map(r => r.ready), ...runs.map(r => hud.finish(r.id))]);
  assert.equal((await read()).busy, false);
  await Promise.all([hud.finish(0), hud.release('bb-a')]);
  assert.equal((await read()).released, true);
});

test('host: an action cut by «Стоп» does not put its step back over the message', async () => {
  const { hud, read } = await hudIn();
  const a = hud.begin(cap('bb-a', 'один'), 125_000);
  await a.ready;
  await hud.stopped('bb-a');
  await hud.finish(a.id, true);
  assert.equal((await read()).stopped, true);
});
