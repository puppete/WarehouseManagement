"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useLiveUpdate, useLiveUpdateBlocker, useLiveUpdateIdentity } from "../../components/live-update";
import styles from "./admin.module.css";

type Role = "admin" | "operator" | "viewer";
type ManagedUser = { id: string; username: string; displayName: string; role: Role; warehouseId: string; mustChangePassword: boolean; active: boolean; createdAt: string; updatedAt: string };
type Mode = { kind: "create" } | { kind: "edit" | "reset"; user: ManagedUser };
const roleNames: Record<Role, string> = { admin: "管理员", operator: "操作员", viewer: "查看员" };

async function callApi(path: string, method: string, body: object) {
  const response = await fetch(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json();
  if (response.status === 401) { window.location.assign("/login"); throw new Error("登录已失效，请重新登录。"); }
  if (data.code === "PASSWORD_CHANGE_REQUIRED") { window.location.assign("/change-password"); throw new Error("请先修改密码。"); }
  if (!response.ok) throw new Error(data.error || "操作失败，请重试。");
  return data;
}

export default function UsersClient({ initialUsers, currentUserId, warehouseId }: { initialUsers: ManagedUser[]; currentUserId: string; warehouseId: string }) {
  useLiveUpdateIdentity(currentUserId, warehouseId);
  const [users, setUsers] = useState(initialUsers);
  const [mode, setMode] = useState<Mode | null>(null);
  const [notice, setNotice] = useState("");

  function saved(user: ManagedUser, message: string, reauthenticate = false) {
    if (reauthenticate) { window.location.assign("/login"); return; }
    setUsers((previous) => previous.some((item) => item.id === user.id) ? previous.map((item) => item.id === user.id ? user : item) : [...previous, user]);
    setNotice(message); setMode(null);
  }

  return <main className={styles.page}>
    <Link href="/" className={styles.back}>← 返回仓库工作台</Link>
    <header className={styles.heading}>
      <div><h1>员工与权限</h1><p>所有员工共用同一份仓库库存。当前共 {users.length} 个账号，{users.filter((user) => user.active).length} 个已启用。</p></div>
      <button className="button primary" onClick={() => { setNotice(""); setMode({ kind: "create" }); }}>＋ 创建员工账号</button>
    </header>
    <div className={styles.roles}>
      <section className={styles.role}><h2>管理员</h2><p>管理仓库、员工账号、权限与完整备份。</p></section>
      <section className={styles.role}><h2>操作员</h2><p>维护商品和库位，办理入库、出库、调拨和盘点。</p></section>
      <section className={styles.role}><h2>查看员</h2><p>查看库存和单据，不能修改仓库数据。</p></section>
    </div>
    {notice && <div className={`notice ${styles.message}`} role="status">{notice}</div>}
    <section className="panel" aria-labelledby="users-heading">
      <div className="panel-header"><div><h2 id="users-heading">员工账号</h2><p className="panel-subtitle">停用、修改角色或重置密码后，该员工现有登录会立即退出。</p></div></div>
      <div className={styles.tableWrap}><table className={styles.table}>
        <thead><tr><th scope="col">姓名 / 账号</th><th scope="col">角色</th><th scope="col">账号状态</th><th scope="col">操作</th></tr></thead>
        <tbody>{users.map((user) => <tr key={user.id}>
          <td><strong>{user.displayName}</strong>{user.id === currentUserId && <span className="muted"> · 你</span>}<span className={`${styles.secondary} mono`}>{user.username}</span></td>
          <td>{roleNames[user.role]}</td>
          <td><span className={`${styles.state} ${!user.active ? styles.inactive : ""}`}>{user.active ? "已启用" : "已停用"}</span>{user.mustChangePassword && <span className={styles.pending}>下次登录须改密码</span>}</td>
          <td><div className={styles.actions}><button className="button compact" onClick={() => { setNotice(""); setMode({ kind: "edit", user }); }} aria-label={`编辑 ${user.displayName}`}>编辑</button><button className="button subtle compact" onClick={() => { setNotice(""); setMode({ kind: "reset", user }); }} aria-label={`重置 ${user.displayName} 的密码`}>重置密码</button></div></td>
        </tr>)}</tbody>
      </table></div>
    </section>
    <div className="help-box">系统始终保留至少一名启用中的管理员。新建账号和重置密码会使用临时密码，员工首次登录后必须修改。</div>
    {mode && <AccountDialog mode={mode} close={() => setMode(null)} saved={saved} />}
  </main>;
}

function AccountDialog({ mode, close, saved }: { mode: Mode; close: () => void; saved: (user: ManagedUser, message: string, reauthenticate?: boolean) => void }) {
  const { runMutation } = useLiveUpdate();
  useLiveUpdateBlocker(true);
  const user = mode.kind === "create" ? undefined : mode.user;
  const [username, setUsername] = useState("");
  const [name, setName] = useState(user?.displayName ?? "");
  const [role, setRole] = useState<Role>(user?.role ?? "operator");
  const [active, setActive] = useState(user?.active ?? true);
  const [password, setPassword] = useState("");
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dialogRef = useRef<HTMLDivElement>(null);
  const title = mode.kind === "create" ? "创建员工账号" : mode.kind === "edit" ? "编辑员工账号" : "重置临时密码";

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const first = dialogRef.current?.querySelector<HTMLElement>("input,button,select");
    first?.focus();
    return () => { previous?.focus(); };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(""); setBusy(true);
    try {
      if (mode.kind === "create") {
        const data = await runMutation(() => callApi("/api/users", "POST", { username, displayName: name, role, password }));
        setPassword(""); saved(data.user, "员工账号已创建。请将账号和临时密码交给该员工，首次登录时需要修改密码。");
      } else if (mode.kind === "edit") {
        const data = await runMutation(() => callApi(`/api/users/${mode.user.id}`, "PATCH", { displayName: name, role, active }));
        saved(data.user, data.sessionsRevoked ? "员工信息已保存，该员工需要重新登录。" : "员工信息已保存。", data.reauthenticate);
      } else {
        const data = await runMutation(() => callApi(`/api/users/${mode.user.id}/reset-password`, "POST", { password }));
        setPassword(""); saved(data.user, "临时密码已重置，现有登录已撤销。请将临时密码交给该员工。", data.reauthenticate);
      }
    } catch (error) { setError(error instanceof Error ? error.message : "暂时无法保存。"); setBusy(false); }
  }

  return <div className="modal-backdrop" onKeyDown={(event) => {
    if (event.key === "Escape" && !busy) close();
    if (event.key === "Tab") {
      const items = dialogRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex="0"]');
      if (!items?.length) return;
      const first = items[0], last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  }}>
    <div className="modal" role="dialog" aria-modal="true" aria-labelledby="account-dialog-title" ref={dialogRef}>
      <header className="modal-header"><div><h2 id="account-dialog-title">{title}</h2>{user && <p>{user.displayName} · {user.username}</p>}</div><button type="button" className="icon-button" aria-label="关闭" onClick={close} disabled={busy}>✕</button></header>
      <form onSubmit={submit}>
        <div className="modal-body">
          {error && <div className="notice error form-error" role="alert">{error}</div>}
          <div className={styles.form}>
            {mode.kind === "create" && <label className="field"><span>员工账号</span><input autoComplete="off" autoCapitalize="none" spellCheck={false} value={username} onChange={(event) => setUsername(event.target.value)} minLength={3} maxLength={64} pattern="[A-Za-z0-9][A-Za-z0-9._-]{2,63}" required disabled={busy} /><small>3–64 位字母、数字、点、下划线或短横线；账号不区分大小写。</small></label>}
            {mode.kind !== "reset" && <><label className="field"><span>员工姓名</span><input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required disabled={busy} /></label><label className="field"><span>角色</span><select value={role} onChange={(event) => setRole(event.target.value as Role)} disabled={busy}><option value="operator">操作员</option><option value="viewer">查看员</option><option value="admin">管理员</option></select></label></>}
            {mode.kind === "edit" && <><label className={styles.check}><input type="checkbox" checked={active} onChange={(event) => setActive(event.target.checked)} disabled={busy} />启用此账号</label><p className={styles.modalInfo}>取消勾选后，该员工立即退出且不能再次登录。修改角色也会撤销当前登录。</p></>}
            {mode.kind !== "edit" && <><label className="field"><span>临时密码</span><div className={styles.password}><input type={visible ? "text" : "password"} autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} minLength={12} maxLength={256} required disabled={busy} /><button type="button" className="button compact" onClick={() => setVisible(!visible)} aria-label={visible ? "隐藏临时密码" : "显示临时密码"}>{visible ? "隐藏" : "显示"}</button></div><small>12–128 个字符。提交前请记下，保存后不能查看原密码。</small></label><p className={styles.modalInfo}>员工需要用此密码登录，并立即设置自己的新密码。{mode.kind === "reset" && "重置会撤销该员工在所有设备上的登录。"}</p></>}
          </div>
        </div>
        <footer className="modal-footer"><button type="button" className="button" onClick={close} disabled={busy}>取消</button><button type="submit" className="button primary" disabled={busy}>{busy ? "正在保存…" : mode.kind === "create" ? "创建账号" : mode.kind === "reset" ? "重置密码" : "保存修改"}</button></footer>
      </form>
    </div>
  </div>;
}
