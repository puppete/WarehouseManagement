"use client";

import { useState, type FormEvent } from "react";
import { useLiveUpdate, useLiveUpdateBlocker } from "../../components/live-update";
import styles from "./auth.module.css";

export default function LoginForm({ passwordChanged }: { passwordChanged: boolean }) {
  const { runMutation } = useLiveUpdate();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useLiveUpdateBlocker(busy || username.length > 0 || password.length > 0);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(""); setBusy(true);
    try {
      const data = await runMutation(async () => {
        const response = await fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "登录失败，请稍后重试。");
        return result;
      });
      setPassword("");
      window.location.assign(data.user.mustChangePassword ? "/change-password" : "/");
    } catch (error) {
      setError(error instanceof Error ? error.message : "暂时无法登录，请重试。");
      setPassword(""); setBusy(false);
    }
  }

  return (
    <main className="signin-page">
      <section className="signin-card" aria-labelledby="login-heading">
        <div className="signin-mark" aria-hidden="true">仓</div>
        <p className="eyebrow">CANGXU WAREHOUSE</p>
        <h1 id="login-heading">登录仓序</h1>
        <p>用员工账号进入共享仓库</p>
        {passwordChanged && <div className={`notice ${styles.message}`} role="status">密码已修改，其他设备的登录也已退出。请使用新密码登录。</div>}
        {error && <div className={`notice error ${styles.message}`} role="alert">{error}</div>}
        <form className={styles.form} onSubmit={submit} data-live-update-sensitive>
          <label className="field"><span>员工账号</span><input name="username" value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={64} required autoFocus disabled={busy} /></label>
          <label className="field"><span>密码</span><input name="password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" maxLength={256} required disabled={busy} /></label>
          <button className={`button primary ${styles.submit}`} type="submit" disabled={busy}>{busy ? "正在登录…" : "登录仓库"}</button>
          <div className={styles.note}>账号由管理员创建。忘记密码或账号被停用时，请联系你的仓库管理员。</div>
        </form>
      </section>
    </main>
  );
}
