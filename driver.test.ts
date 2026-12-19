import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DRIVER, compareVersions, driverNotice, driverState, newerUpstream } from './driver.ts';

test('pinned driver: an X.Y.Z version and a sha256 for both Mac targets', () => {
  assert.match(DRIVER.version, /^\d+\.\d+\.\d+$/);
  for (const t of ['darwin-arm64', 'darwin-x86_64']) assert.match(DRIVER.sha256[t] ?? '', /^[0-9a-f]{64}$/);
});

test('versions compare numerically, not as text', () => {
  assert.equal(compareVersions('0.54.0', '0.9.0'), 1);
  assert.equal(compareVersions('0.54.0', '0.54.0'), 0);
  assert.equal(compareVersions('0.53.9', '0.54.0'), -1);
  assert.equal(compareVersions(null, '0.1.0'), -1);
});

test('installed vs pinned: missing, pinned, or a mismatch either way', () => {
  assert.deepEqual(driverState(null, '1.2.3'), { kind: 'missing' });
  assert.deepEqual(driverState('1.2.3', '1.2.3'), { kind: 'pinned' });
  assert.deepEqual(driverState('1.2.0', '1.2.3'), { kind: 'mismatch', installed: '1.2.0' });
  assert.equal(driverNotice('1.2.3', '1.2.3'), null);
  assert.match(driverNotice('1.2.0', '1.2.3') ?? '', /Обновить до 1\.2\.3.*Сам не обновляй/);
  assert.match(driverNotice('1.3.0', '1.2.3') ?? '', /новее проверенного/);
});

test('a newer upstream release is reported, never offered for install by itself', () => {
  assert.equal(newerUpstream('1.3.0', '1.2.3'), '1.3.0');
  assert.equal(newerUpstream('1.2.3', '1.2.3'), null);
  assert.equal(newerUpstream(null, '1.2.3'), null);
});
