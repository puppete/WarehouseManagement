"use client";

import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createLiveUpdatePolicy, parseReloadAttempt, POLL_INTERVAL_MS, reloadAttemptKey } from "./live-update-policy.mjs";

type ReleaseInfo = { releaseId: string; apiCompatibility: number };
type Identity = { userId: string; warehouseId: string };
type Policy = ReturnType<typeof createLiveUpdatePolicy>;
type Status = ReturnType<Policy["evaluate"]>;
type UpdateContext = {
  setBlocker: (key: string, blocked: boolean) => void;
  setIdentity: (identity: Identity | null) => void;
  runMutation: <T>(operation: () => Promise<T>) => Promise<T>;
};

const Context = createContext<UpdateContext | null>(null);
const notices: Partial<Record<Status, string>> = {
  "waiting-form": "新版本已就绪。请先保存、提交或取消当前操作，完成后会自动更新。",
  "waiting-request": "新版本已就绪，正在等待当前操作完成。",
  "waiting-idle": "新版本已就绪，停止操作 8 秒后会自动更新。",
  "waiting-hidden": "新版本已就绪，返回页面并完成当前操作后会自动更新。",
  "waiting-network": "新版本已就绪，恢复连接后会自动更新。当前操作不会被关闭。",
  "paused-incompatible": "系统版本兼容性发生变化，自动更新已暂停。请完成当前操作后联系管理员。",
  "paused-loop": "新版本暂未加载成功，自动更新已暂停。当前操作不会被关闭，请联系管理员。",
  "paused-storage": "浏览器无法保存更新状态，自动更新已暂停。请完成当前操作后重新打开页面。",
  ready: "正在更新页面…",
  reloading: "正在更新页面…",
};

// Browser/password-manager autofill can populate native inputs before React sees
// an input event. Inspect only whether a sensitive field has content; do not save it.
function hasNativeCredentials() {
  return Array.from(document.querySelectorAll<HTMLInputElement>('form[data-live-update-sensitive] input:not([type="hidden"]):not([readonly])'))
    .some((field) => field.value.length > 0);
}

export function LiveUpdateProvider({ initialVersion, children }: { initialVersion: ReleaseInfo; children: ReactNode }) {
  // This identifies the actual document that loaded this JS. Do not replace it
  // with the first polling result or with new props from a client-side navigation.
  const [policy] = useState(() => createLiveUpdatePolicy(initialVersion, { now: () => performance.now() }));
  const [status, setStatus] = useState<Status>("current");
  const identity = useRef<Identity | null>(null);
  const initialReleaseId = useRef(initialVersion.releaseId);
  const notify = useCallback(() => setStatus(policy.evaluate()), [policy]);

  const prepareStorage = useCallback(() => {
    try {
      const storage = window.sessionStorage;
      const probe = "cangxu:auto-update:storage-check";
      storage.setItem(probe, "1");
      storage.removeItem(probe);
      const key = reloadAttemptKey(identity.current);
      const previous = parseReloadAttempt(storage.getItem(key));
      if (previous?.to === initialReleaseId.current) {
        storage.removeItem(key);
        policy.setPreviousAttempt(null);
      } else policy.setPreviousAttempt(previous);
      policy.setStorageAvailable(true);
    } catch {
      policy.setPreviousAttempt(null);
      policy.setStorageAvailable(false);
    }
    notify();
  }, [notify, policy]);

  const setIdentity = useCallback((value: Identity | null) => {
    identity.current = value;
    prepareStorage();
  }, [prepareStorage]);
  const setBlocker = useCallback((key: string, blocked: boolean) => {
    policy.setBlocker(key, blocked);
    notify();
  }, [notify, policy]);
  const runMutation = useCallback(async function runMutation<T>(operation: () => Promise<T>): Promise<T> {
    const finish = policy.beginRequest();
    notify();
    try { return await operation(); }
    finally { finish(); notify(); }
  }, [notify, policy]);
  const context = useMemo(() => ({ setBlocker, setIdentity, runMutation }), [setBlocker, setIdentity, runMutation]);

  useEffect(() => {
    if (!policy.enabled) return;
    let stopped = false;
    let polling = false;
    let controller: AbortController | null = null;
    prepareStorage();

    const check = () => {
      if (stopped) return;
      policy.setVisible(document.visibilityState === "visible");
      policy.setBlocker("native-credentials", hasNativeCredentials());
      if (policy.evaluate() === "ready") {
        const attempt = policy.getReloadAttempt();
        try {
          // Persist before navigation so a stale response cannot start a reload loop.
          window.sessionStorage.setItem(reloadAttemptKey(identity.current), JSON.stringify(attempt));
        } catch { policy.setStorageAvailable(false); }
        if (policy.claimReload()) window.location.reload();
      }
      notify();
    };
    const poll = async () => {
      if (polling || stopped) return;
      polling = true;
      controller = new AbortController();
      const timeout = window.setTimeout(() => controller?.abort(), 5_000);
      try {
        const response = await fetch("/api/version", { cache: "no-store", credentials: "same-origin", headers: { Accept: "application/json" }, signal: controller.signal });
        if (!response.ok) throw new Error("Version check failed");
        const version: unknown = await response.json();
        if (!stopped) policy.observe(version);
      } catch { if (!stopped) policy.failed(); }
      finally { window.clearTimeout(timeout); polling = false; if (!stopped) check(); }
    };
    const activity = () => policy.activity();
    const visibility = () => { policy.setVisible(document.visibilityState === "visible"); policy.activity(); check(); if (!document.hidden) void poll(); };
    const online = () => { policy.activity(); void poll(); };
    const offline = () => { policy.failed(); check(); };
    const activityEvents = ["pointerdown", "keydown", "input", "wheel", "touchstart", "scroll"] as const;
    for (const name of activityEvents) window.addEventListener(name, activity, { capture: true, passive: true });
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    const pollTimer = window.setInterval(() => { void poll(); }, POLL_INTERVAL_MS);
    const idleTimer = window.setInterval(check, 1_000);
    check();
    void poll();
    return () => {
      stopped = true;
      controller?.abort();
      window.clearInterval(pollTimer);
      window.clearInterval(idleTimer);
      for (const name of activityEvents) window.removeEventListener(name, activity, true);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
    };
  }, [notify, policy, prepareStorage]);

  const notice = notices[status];
  return <Context.Provider value={context}>
    {children}
    {notice && <aside role="status" aria-live="polite" aria-atomic="true" data-live-update-status={status} style={{ position: "fixed", top: 12, left: 16, right: 16, zIndex: 120, pointerEvents: "none" }}>
      <div className="notice" style={{ width: "fit-content", maxWidth: 620, margin: "0 auto", padding: "10px 16px", background: "#f2f9f9", boxShadow: "0 4px 20px #153c4520" }}>{notice}</div>
    </aside>}
  </Context.Provider>;
}

export function useLiveUpdate() {
  const context = useContext(Context);
  if (!context) throw new Error("LiveUpdateProvider is required");
  return context;
}

/** An open business form remains protected until its save/cancel finishes. */
export function useLiveUpdateBlocker(blocked: boolean) {
  const { setBlocker } = useLiveUpdate();
  const id = useId();
  useLayoutEffect(() => {
    setBlocker(id, blocked);
    return () => setBlocker(id, false);
  }, [blocked, id, setBlocker]);
}

export function useLiveUpdateIdentity(userId: string, warehouseId: string) {
  const { setIdentity } = useLiveUpdate();
  useLayoutEffect(() => {
    setIdentity({ userId, warehouseId });
    return () => setIdentity(null);
  }, [userId, warehouseId, setIdentity]);
}
