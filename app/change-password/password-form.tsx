"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useLiveUpdate, useLiveUpdateBlocker, useLiveUpdateIdentity } from "../../components/live-update";
import styles from "../login/auth.module.css";

export default function ChangePasswordForm({ username, mustChangePassword, userId, warehouseId }: { username: string; mustChangePassword: boolean; userId: string; warehouseId: string }) {
  const { runMutation } = useLiveUpdate();
  useLiveUpdateIdentity(userId, warehouseId);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useLiveUpdateBlocker(busy || currentPassword.length > 0 || newPassword.length > 0 || confirmation.length > 0);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError("");
    if (newPassword !== confirmation) { setError("两次输入的新密码不一致。"); return; }
    setBusy(true);
    try {
      const { response, data } = await runMutation(async () => {
        const response = await fetch("/api/auth/change-password", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ currentPassword, newPassword }) });
        return { response, data: await response.json() };
      });
      if (response.status === 401) { window.location.assign("/login"); return; }
      if (!response.ok) throw new Error(data.error || "修改失败，请稍后重试。");
      setCurrentPassword(""); setNewPassword(""); setConfirmation("");
      window.location.assign("/login?changed=1");
    } catch (error) { setError(error instanceof Error ? error.message : "暂时无法修改密码。"); setBusy(false); }
  }

  async function logout() {
    setBusy(true); setError("");
    try {
      const response = await runMutation(() => fetch("/api/auth/logout", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }));
      if (!response.ok) throw new Error("暂时无法退出，请稍后重试。");
      window.location.assign("/login");
    } catch (error) { setError(error instanceof Error ? error.message : "暂时无法退出。"); setBusy(false); }
  }

  return (
    <main className="signin-page">
      <section className="signin-card" aria-labelledby="password-heading">
        <div className="signin-mark" aria-hidden="true">仓</div>
        <h1 id="password-heading">{mustChangePassword ? "设置自己的密码" : "修改登录密码"}</h1>
        <p>{mustChangePassword ? "首次登录，请先替换管理员提供的临时密码。" : "修改后，需要在所有设备上重新登录。"}</p>
        {error && <div className={`notice error ${styles.message}`} role="alert">{error}</div>}
        <form className={styles.form} onSubmit={submit} data-live-update-sensitive>
          <div className={styles.account}>当前账号：<strong>{username}</strong></div>
          <input type="text" autoComplete="username" value={username} readOnly className="visually-hidden" aria-hidden="true" tabIndex={-1} />
          <label className="field"><span>{mustChangePassword ? "当前临时密码" : "原密码"}</span><input type="password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} autoComplete="current-password" maxLength={256} required disabled={busy} /></label>
          <label className="field"><span>新密码</span><input type="password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} autoComplete="new-password" minLength={12} maxLength={256} required disabled={busy} /><small>12–128 个字符，建议使用较长且不重复使用的密码。</small></label>
          <label className="field"><span>再次输入新密码</span><input type="password" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} autoComplete="new-password" minLength={12} maxLength={256} required disabled={busy} /></label>
          <button type="submit" className={`button primary ${styles.submit}`} disabled={busy}>{busy ? "正在处理…" : "保存密码并重新登录"}</button>
        </form>
        <div className={styles.footer}>
          {!mustChangePassword && <Link href="/">返回仓库</Link>}
          <button className="button subtle compact" type="button" disabled={busy} onClick={logout}>退出当前账号</button>
        </div>
      </section>
    </main>
  );
}
