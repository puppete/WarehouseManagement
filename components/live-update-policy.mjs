export const POLL_INTERVAL_MS = 15_000;
export const IDLE_WINDOW_MS = 8_000;
export const VERSION_FRESHNESS_MS = 30_000;

/** @typedef {{releaseId: string, apiCompatibility: number}} ReleaseInfo */
/** @typedef {{from: string, to: string}} ReloadAttempt */
/** @typedef {{userId: string, warehouseId: string}} UpdateIdentity */

/** @param {unknown} value @returns {value is ReleaseInfo} */
export function isReleaseInfo(value) {
  return Boolean(value && typeof value === 'object' &&
    typeof value.releaseId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.releaseId) &&
    Number.isSafeInteger(value.apiCompatibility) && value.apiCompatibility > 0);
}

/** No form values or credentials enter this policy or its reload marker. */
export function createLiveUpdatePolicy(/** @type {ReleaseInfo} */ initial, { now = Date.now } = {}) {
  const enabled = isReleaseInfo(initial) && initial.releaseId !== 'development';
  /** @type {ReleaseInfo | null} */
  let latest = null;
  /** @type {ReloadAttempt | null} */
  let previousAttempt = null;
  let lastActivityAt = now(), candidateSince = now(), checkedAt = -Infinity;
  let reachable = false, visible = true, storageAvailable = false, reloadStarted = false;
  const blockers = new Set();
  const requests = new Set();

  const activity = () => { lastActivityAt = now(); };
  function observe(/** @type {unknown} */ version) {
    if (!isReleaseInfo(version) || version.releaseId === 'development') {
      reachable = false;
      return false;
    }
    if (latest?.releaseId !== version.releaseId || latest?.apiCompatibility !== version.apiCompatibility) candidateSince = now();
    latest = { releaseId: version.releaseId, apiCompatibility: version.apiCompatibility };
    reachable = true;
    checkedAt = now();
    return true;
  }
  function evaluate() {
    if (!enabled) return 'disabled';
    if (reloadStarted) return 'reloading';
    if (!latest) return 'current';
    if (latest.apiCompatibility !== initial.apiCompatibility) return 'paused-incompatible';
    if (latest.releaseId === initial.releaseId) return 'current';
    if (previousAttempt?.from === initial.releaseId && previousAttempt.to === latest.releaseId) return 'paused-loop';
    if (!storageAvailable) return 'paused-storage';
    if (requests.size) return 'waiting-request';
    if (blockers.size) return 'waiting-form';
    if (!visible) return 'waiting-hidden';
    if (!reachable || now() - checkedAt > VERSION_FRESHNESS_MS) return 'waiting-network';
    if (now() - Math.max(lastActivityAt, candidateSince) < IDLE_WINDOW_MS) return 'waiting-idle';
    return 'ready';
  }

  return {
    enabled,
    observe,
    activity,
    evaluate,
    failed() { reachable = false; },
    setVisible(value) { if (visible !== value) { visible = value; activity(); } },
    setStorageAvailable(value) { storageAvailable = value; },
    setPreviousAttempt(/** @type {ReloadAttempt | null} */ value) { previousAttempt = value; },
    setBlocker(key, value) {
      if (value && !blockers.has(key)) { blockers.add(key); activity(); }
      else if (!value && blockers.delete(key)) activity();
    },
    beginRequest() {
      const token = Symbol('request');
      requests.add(token);
      activity();
      // Idempotence is useful for cancellation and prevents a negative pending count.
      return () => { if (requests.delete(token)) activity(); };
    },
    getReloadAttempt() { return latest ? { from: initial.releaseId, to: latest.releaseId } : null; },
    claimReload() {
      if (evaluate() !== 'ready') return false;
      reloadStarted = true;
      return true;
    },
  };
}

/** @param {UpdateIdentity | null} identity */
export function reloadAttemptKey(identity) {
  return `cangxu:auto-update:v1:${identity ? `${encodeURIComponent(identity.userId)}:${encodeURIComponent(identity.warehouseId)}` : 'public'}`;
}

/** @param {string | null} value @returns {ReloadAttempt | null} */
export function parseReloadAttempt(value) {
  try {
    const result = JSON.parse(value || 'null');
    if (result && typeof result.from === 'string' && typeof result.to === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(result.from) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(result.to)) {
      return { from: result.from, to: result.to };
    }
  } catch { /* A malformed browser preference must not affect warehouse work. */ }
  return null;
}

export function workspaceViewKey(userId, warehouseId) {
  return `cangxu:workspace-view:v1:${encodeURIComponent(userId)}:${encodeURIComponent(warehouseId)}`;
}

/** Store only navigation preferences; never draft fields, document contents or passwords. */
export function parseWorkspaceView(value) {
  const fallback = { mode: 'live', tab: 'dashboard' };
  try {
    const data = JSON.parse(value || 'null');
    if (data && ['live', 'demo'].includes(data.mode) &&
      ['dashboard', 'products', 'stock', 'documents', 'counts', 'locations', 'ledger'].includes(data.tab)) {
      return { mode: data.mode, tab: data.tab };
    }
  } catch { /* Use the default view if session storage is unavailable or damaged. */ }
  return fallback;
}
