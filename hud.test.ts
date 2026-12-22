import { test } from 'node:test';
import assert from 'node:assert/strict';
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

test('overlay runs the shared rules, says «Компьютер свободен» and no longer waits 2 minutes', () => {
  assert.ok(OVERLAY_JXA.includes('function hudNext(s, now)'));
  assert.match(OVERLAY_JXA, /hudNext\(\{ active: active, busy: busy, busyUntil: busyUntil, lastAction: lastAction \}, Date\.now\(\)\) === 'release'\) \{ busy = false; finish\('Компьютер свободен · BB'/);
  assert.doesNotMatch(OVERLAY_JXA, /Нет действий 2 минуты/);
});

test('explicit release hides the HUD; an action end without a closing update makes the Mac idle', () => {
  assert.match(OVERLAY_JXA, /st\.released \? 'Компьютер свободен · BB'/);
  assert.match(OVERLAY_JXA, /else if \(st\.idle\) \{ if \(active && st\.session === session\) \{ busy = false; lastAction = Date\.now\(\); \} \}/);
});

test('the next action brings a released HUD back', () => {
  // startOrUpdate fades the HUD in whenever it is not active, and marks the action busy.
  assert.match(OVERLAY_JXA, /if \(!active \|\| session !== String\(st\.session \|\| ''\)\) \{[\s\S]*?fade\(\[hud\], 1, 160\);/);
  assert.match(OVERLAY_JXA, /busy = !!st\.busy; busyUntil = busy \? Date\.now\(\) \+ \(Number\(st\.busyMs\) \|\| 125000\) : 0;/);
});
