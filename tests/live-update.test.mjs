import test from 'node:test';
import assert from 'node:assert/strict';
import { API_COMPATIBILITY, getReleaseInfo } from '../lib/release.mjs';
import {
  createLiveUpdatePolicy, IDLE_WINDOW_MS, POLL_INTERVAL_MS, VERSION_FRESHNESS_MS,
  isReleaseInfo, parseReloadAttempt, parseWorkspaceView, reloadAttemptKey, workspaceViewKey,
} from '../components/live-update-policy.mjs';

const release = (releaseId, apiCompatibility = 1) => ({ releaseId, apiCompatibility });
function fixture(initial = release('release-a')) {
  let time = 0;
  const policy = createLiveUpdatePolicy(initial, { now: () => time });
  policy.setStorageAvailable(true);
  return { policy, advance: (milliseconds) => { time += milliseconds; } };
}

test('release identity is runtime metadata; API compatibility cannot be changed by environment', () => {
  assert.equal(API_COMPATIBILITY, 1);
  assert.deepEqual(getReleaseInfo({ RELEASE_ID: 'f1a2b3c4', API_COMPATIBILITY: '99' }), release('f1a2b3c4'));
  for (const value of [undefined, '', ' ', 'wrong/id', 'x'.repeat(129)]) {
    assert.deepEqual(getReleaseInfo({ RELEASE_ID: value }), release('development'));
  }
  assert.deepEqual(getReleaseInfo({ RELEASE_ID: ' release-a.1 ' }), release('release-a.1'));
});

test('development and unchanged releases never trigger automatic navigation', () => {
  const dev = fixture(release('development'));
  assert.equal(dev.policy.enabled, false);
  dev.policy.observe(release('release-b'));
  dev.advance(60_000);
  assert.equal(dev.policy.evaluate(), 'disabled');
  assert.equal(dev.policy.claimReload(), false);

  const current = fixture();
  current.policy.observe(release('release-a'));
  current.advance(60_000);
  assert.equal(current.policy.evaluate(), 'current');
  assert.equal(current.policy.claimReload(), false);
});

test('new release waits a full idle window after discovery and reloads only once', () => {
  const { policy, advance } = fixture();
  advance(60_000); // The employee was already idle when the release arrived.
  policy.observe(release('release-b'));
  assert.deepEqual(policy.getReloadAttempt(), { from: 'release-a', to: 'release-b' });
  assert.equal(policy.evaluate(), 'waiting-idle');
  advance(IDLE_WINDOW_MS - 1);
  assert.equal(policy.claimReload(), false);
  advance(1);
  assert.equal(policy.evaluate(), 'ready');
  assert.equal(policy.claimReload(), true);
  assert.equal(policy.claimReload(), false);
  policy.observe(release('release-c'));
  advance(IDLE_WINDOW_MS);
  assert.equal(policy.evaluate(), 'reloading');
  assert.equal(policy.claimReload(), false);
});

test('typing and pointer activity restart the idle window', () => {
  const { policy, advance } = fixture();
  policy.observe(release('release-b'));
  advance(IDLE_WINDOW_MS - 1);
  policy.activity();
  advance(IDLE_WINDOW_MS - 1);
  assert.equal(policy.evaluate(), 'waiting-idle');
  advance(1);
  assert.equal(policy.evaluate(), 'ready');
});

test('every pending mutation holds the update, including overlapping requests and duplicate cleanup', () => {
  const { policy, advance } = fixture();
  policy.observe(release('release-b'));
  const finishDocument = policy.beginRequest();
  const finishSeed = policy.beginRequest();
  advance(20_000);
  assert.equal(policy.evaluate(), 'waiting-request');
  assert.equal(policy.claimReload(), false);
  finishDocument();
  finishDocument();
  advance(1_000);
  assert.equal(policy.evaluate(), 'waiting-request');
  finishSeed();
  assert.equal(policy.evaluate(), 'waiting-idle');
  advance(IDLE_WINDOW_MS);
  policy.observe(release('release-b'));
  assert.equal(policy.evaluate(), 'ready');
});

test('an open or edited form survives a release, failed save, and successful save until it closes', () => {
  const { policy, advance } = fixture();
  policy.setBlocker('receipt-form', true);
  policy.observe(release('release-b'));
  advance(15_000);
  assert.equal(policy.evaluate(), 'waiting-form');
  const failedSave = policy.beginRequest();
  assert.equal(policy.evaluate(), 'waiting-request');
  failedSave();
  advance(IDLE_WINDOW_MS);
  assert.equal(policy.evaluate(), 'waiting-form');
  assert.equal(policy.claimReload(), false);
  const successfulSave = policy.beginRequest();
  successfulSave();
  assert.equal(policy.evaluate(), 'waiting-form');
  policy.setBlocker('receipt-form', false);
  assert.equal(policy.evaluate(), 'waiting-idle');
  advance(IDLE_WINDOW_MS);
  policy.observe(release('release-b'));
  assert.equal(policy.claimReload(), true);
});

test('cancel releases only its own blocker and password input continues to protect the page', () => {
  const { policy, advance } = fixture();
  policy.observe(release('release-b'));
  policy.setBlocker('employee-form', true);
  policy.setBlocker('native-credentials', true);
  advance(IDLE_WINDOW_MS);
  policy.setBlocker('employee-form', false);
  advance(IDLE_WINDOW_MS);
  assert.equal(policy.evaluate(), 'waiting-form');
  policy.setBlocker('native-credentials', false);
  assert.equal(policy.evaluate(), 'waiting-idle');
  advance(IDLE_WINDOW_MS);
  assert.equal(policy.evaluate(), 'ready');
});

test('hidden tabs never reload, and returning to the page begins a new idle window', () => {
  const { policy, advance } = fixture();
  policy.setVisible(false);
  policy.observe(release('release-b'));
  advance(15_000);
  assert.equal(policy.evaluate(), 'waiting-hidden');
  assert.equal(policy.claimReload(), false);
  policy.setVisible(true);
  assert.equal(policy.evaluate(), 'waiting-idle');
  advance(IDLE_WINDOW_MS);
  assert.equal(policy.evaluate(), 'ready');
});

test('API incompatibility pauses the updater even when release IDs match', () => {
  const { policy, advance } = fixture();
  policy.observe(release('release-a', 2));
  advance(IDLE_WINDOW_MS);
  assert.equal(policy.evaluate(), 'paused-incompatible');
  assert.equal(policy.claimReload(), false);
  policy.observe(release('release-b', 2));
  assert.equal(policy.evaluate(), 'paused-incompatible');
  policy.observe(release('release-b'));
  assert.equal(policy.evaluate(), 'waiting-idle');
  advance(IDLE_WINDOW_MS);
  assert.equal(policy.evaluate(), 'ready');
});

test('malformed or unreachable version checks remain quiet until an update is known, and never reload offline', () => {
  const { policy, advance } = fixture();
  for (const value of [null, [], {}, 'release-b', release(''), release('release-b', 0), release('release-b', '1'), release('release-b', 1.5), release('development')]) {
    assert.equal(policy.observe(value), false);
    assert.equal(policy.evaluate(), 'current');
  }
  assert.equal(isReleaseInfo(release('release-b', 2)), true);
  policy.failed();
  assert.equal(policy.evaluate(), 'current');
  policy.observe(release('release-b'));
  advance(IDLE_WINDOW_MS);
  policy.failed();
  assert.equal(policy.evaluate(), 'waiting-network');
  assert.equal(policy.claimReload(), false);
  // An update outage does not prevent a warehouse operation from running.
  const finish = policy.beginRequest();
  assert.equal(policy.evaluate(), 'waiting-request');
  finish();
  advance(IDLE_WINDOW_MS);
  policy.observe(release('release-b'));
  assert.equal(policy.evaluate(), 'ready');
});

test('stale successful checks do not justify a later reload after a long form edit', () => {
  const { policy, advance } = fixture();
  policy.observe(release('release-b'));
  policy.setBlocker('csv-import', true);
  advance(VERSION_FRESHNESS_MS + 1);
  policy.setBlocker('csv-import', false);
  advance(IDLE_WINDOW_MS);
  assert.equal(policy.evaluate(), 'waiting-network');
  policy.observe(release('release-b'));
  assert.equal(policy.evaluate(), 'ready');
  assert.equal(POLL_INTERVAL_MS, 15_000);
});

test('a rollback to the served HTML release cancels an outstanding update', () => {
  const { policy, advance } = fixture();
  policy.observe(release('release-b'));
  advance(IDLE_WINDOW_MS);
  policy.observe(release('release-a'));
  assert.equal(policy.evaluate(), 'current');
  assert.equal(policy.claimReload(), false);
});

test('a failed navigation cannot repeatedly reload the same old HTML, but a new target can update', () => {
  const { policy, advance } = fixture();
  policy.setPreviousAttempt({ from: 'release-a', to: 'release-b' });
  policy.observe(release('release-b'));
  advance(IDLE_WINDOW_MS);
  assert.equal(policy.evaluate(), 'paused-loop');
  assert.equal(policy.claimReload(), false);
  policy.observe(release('release-c'));
  advance(IDLE_WINDOW_MS);
  assert.equal(policy.evaluate(), 'ready');
  const nextDocument = fixture(release('release-b'));
  nextDocument.policy.setPreviousAttempt({ from: 'release-a', to: 'release-b' });
  nextDocument.policy.observe(release('release-c'));
  nextDocument.advance(IDLE_WINDOW_MS);
  assert.equal(nextDocument.policy.evaluate(), 'ready');
});

test('unavailable session storage prevents auto navigation without blocking mutation tracking', () => {
  const { policy, advance } = fixture();
  policy.observe(release('release-b'));
  advance(IDLE_WINDOW_MS);
  assert.equal(policy.evaluate(), 'ready');
  // A write failure immediately before navigation must still stop the reload.
  policy.setStorageAvailable(false);
  assert.equal(policy.evaluate(), 'paused-storage');
  assert.equal(policy.claimReload(), false);
  const finish = policy.beginRequest();
  finish();
  policy.setStorageAvailable(true);
  assert.equal(policy.evaluate(), 'waiting-idle');
  advance(IDLE_WINDOW_MS);
  assert.equal(policy.evaluate(), 'ready');
});

test('reload markers and view preferences are separated per user and warehouse and contain no draft data', () => {
  const first = { userId: 'employee:a', warehouseId: 'warehouse:b' };
  const second = { userId: 'employee', warehouseId: 'a:warehouse:b' };
  assert.notEqual(reloadAttemptKey(first), reloadAttemptKey(second));
  assert.notEqual(reloadAttemptKey(first), reloadAttemptKey(null));
  assert.notEqual(workspaceViewKey(first.userId, first.warehouseId), workspaceViewKey(first.userId, 'another-warehouse'));
  assert.notEqual(workspaceViewKey(first.userId, first.warehouseId), workspaceViewKey('another-employee', first.warehouseId));
  assert.deepEqual(parseReloadAttempt('{"from":"release-a","to":"release-b","password":"not-stored"}'), { from: 'release-a', to: 'release-b' });
  assert.deepEqual(parseWorkspaceView('{"mode":"demo","tab":"documents","password":"not-stored","lines":[1]}'), { mode: 'demo', tab: 'documents' });
  for (const value of [null, '', '{', '[]', '{"from":2,"to":"release-b"}', '{"from":"release-a","to":"bad/id"}']) {
    assert.equal(parseReloadAttempt(value), null);
  }
  for (const value of [null, '', '{', '[]', '{"mode":"unknown","tab":"documents"}', '{"mode":"live","tab":"unknown"}']) {
    assert.deepEqual(parseWorkspaceView(value), { mode: 'live', tab: 'dashboard' });
  }
});
