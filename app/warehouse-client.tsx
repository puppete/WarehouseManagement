"use client";

import { parseCSV, readCsvFile, validInteger } from "../components/warehouse-csv";
import { useLiveUpdate, useLiveUpdateBlocker, useLiveUpdateIdentity } from "../components/live-update";
import { parseWorkspaceView, workspaceViewKey } from "../components/live-update-policy.mjs";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type FormEvent } from "react";
import { Warehouse, LayoutDashboard, Boxes, Package, PackagePlus, PackageMinus, ClipboardList, ClipboardCheck, MapPin, History, Search, Plus, Download, Upload, X, CheckCircle2, AlertTriangle, Info, Menu, RefreshCw, Pencil, Shirt, Clock3, FlaskConical, Trash2, LoaderCircle, Layers, FileText, Archive, Grid2X2, ScanLine, SlidersHorizontal } from "lucide-react";

type Mode = "live" | "demo";
type DocType = "receipt" | "shipment" | "transfer" | "count";
type LocationKind = "storage" | "staging" | "quarantine" | "returns";
type Tab = "dashboard" | "products" | "stock" | "documents" | "counts" | "locations" | "ledger";
type Product = { id: string; sku: string; name: string; style: string; color: string; size: string; barcode: string | null; minStock: number; active: number; createdAt: string };
type Location = { id: string; code: string; name: string; zone: string; kind: LocationKind; active: number };
type Stock = { productId: string; locationId: string; quantity: number; version: number; sku: string; name: string; style: string; color: string; size: string; locationCode: string; locationName: string; kind: LocationKind; minStock: number };
type DocLine = { productId: string; locationId: string; targetLocationId?: string; quantity: number; expectedVersion?: number; sku: string; name: string; color: string; size: string; locationCode: string; targetLocationCode?: string };
type Document = { id: string; number: string; type: DocType; reason: string; note: string; reference: string; actor: string; createdAt: string; quantity: number; lines: DocLine[] };
type Movement = { id: string; documentId: string; documentNumber: string; type: DocType; sku: string; name: string; color: string; size: string; locationCode: string; delta: number; balanceAfter: number; actor: string; createdAt: string; reason: string };
type Snapshot = { mode: Mode; products: Product[]; locations: Location[]; stock: Stock[]; documents: Document[]; movements: Movement[]; stats: { totalUnits: number; activeSkus: number; occupiedLocations: number; lowStockSkus: number; todayIn: number; todayOut: number; quarantineUnits: number; documentCount: number } };
type ModalState = { kind: "product"; product?: Product } | { kind: "location"; location?: Location } | { kind: "document"; type: DocType; reason?: string } | { kind: "import" } | { kind: "detail"; doc: Document } | null;
type Post = (body: Record<string, unknown>) => Promise<unknown>;

const nav: { id: Tab; label: string; icon: typeof Warehouse }[] = [
  { id: "dashboard", label: "仓库总览", icon: LayoutDashboard },
  { id: "products", label: "商品档案", icon: Shirt },
  { id: "stock", label: "库存查询", icon: Boxes },
  { id: "documents", label: "入出库单", icon: ClipboardList },
  { id: "counts", label: "调拨与盘点", icon: ClipboardCheck },
  { id: "locations", label: "库位管理", icon: Grid2X2 },
  { id: "ledger", label: "库存流水", icon: History },
];
const descriptions: Record<Tab, string> = {
  dashboard: "掌握库存现状，让每一次收发都有据可查。",
  products: "每个款式、颜色、尺码对应一个独立商品，沿用你的商家编码。",
  stock: "按商品和库位查看现存数量，待发货物仍计入在库实物。",
  documents: "入库增加库存，确认出库扣减库存；已完成单据保留原始记录。",
  counts: "记录货物在库位间的移动，并通过实盘核对账面数量。",
  locations: "为货架、待发区和待检区建立清楚的存放位置。",
  ledger: "每一次库存变动都有单据、数量和操作记录。",
};
const kindLabels: Record<LocationKind, string> = { storage: "正常库位", staging: "待发区", quarantine: "隔离区", returns: "退货待检" };
const typeLabels: Record<DocType, string> = { receipt: "入库", shipment: "出库", transfer: "调拨", count: "盘点" };
const typeColors: Record<DocType, string> = { receipt: "teal", shipment: "blue", transfer: "purple", count: "amber" };
const typeIcons = { receipt: PackagePlus, shipment: PackageMinus, transfer: Layers, count: ClipboardCheck };
const fmt = (value: number) => new Intl.NumberFormat("zh-CN").format(value || 0);
const dateFormat = (value: string, short = false) => {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", ...(short ? {} : { year: "numeric" as const }), hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
};
const normalized = (value: string) => value.trim().toLowerCase();
const matches = (values: unknown[], query: string) => values.join(" ").toLowerCase().includes(normalized(query));
function stockByProduct(data: Snapshot, regularOnly = false) {
  const map = new Map<string, number>();
  for (const s of data.stock) {
    if (regularOnly && !["storage", "staging"].includes(s.kind)) continue;
    map.set(s.productId, (map.get(s.productId) || 0) + s.quantity);
  }
  return map;
}
async function request<T = unknown>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, cache: "no-store" });
  const result = await response.json().catch(() => ({ error: "暂时无法读取响应，请稍后刷新重试。" })) as T & { error?: string };
  if (response.status === 401) { window.location.assign("/login"); throw new Error("登录已过期，请重新登录。"); }
  if (!response.ok) throw new Error(result.error || "操作未完成，请稍后重试。");
  return result;
}
function downloadText(name: string, value: string, type = "text/csv;charset=utf-8") {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob(["\ufeff", value], { type }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1500);
}
function ProductCell({ product, index = 0 }: { product: { sku: string; name: string; style?: string }; index?: number }) {
  return <div className="sku-cell"><div className={`product-symbol ${["", "blue", "purple", "amber"][index % 4]}`}><Shirt size={20} strokeWidth={1.5} /></div><div><div className="cell-title">{product.name}</div><span className="cell-secondary mono">{product.sku}</span></div></div>;
}
function Empty({ title, text, action }: { title: string; text: string; action?: ReactNode }) { return <div className="empty-state"><div className="empty-icon"><Package size={29} strokeWidth={1.3} /></div><h3>{title}</h3><p>{text}</p>{action}</div>; }
function SearchField({ value, setValue, placeholder = "搜索商品名称、商家编码或款号" }: { value: string; setValue: (v: string) => void; placeholder?: string }) { return <label className="search-field"><span className="visually-hidden">{placeholder}</span><Search size={17} /><input value={value} onChange={e => setValue(e.target.value)} placeholder={placeholder} /></label>; }
function ErrorNote({ text }: { text: string }) { return <div className="notice error form-error" role="alert"><AlertTriangle size={18} /><span>{text}</span></div>; }
function Pager({ page, setPage, total, pageSize = 30 }: { page: number; setPage: (n: number) => void; total: number; pageSize?: number }) { const pages = Math.max(1, Math.ceil(total / pageSize)); return <div className="pagination"><button className="button compact" disabled={page <= 0} onClick={() => setPage(page - 1)}>上一页</button><span>{page + 1} / {pages}</span><button className="button compact" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>下一页</button></div>; }
function ModeBadge({ kind }: { kind: LocationKind }) { return <span className={`badge ${kind === "storage" ? "green" : kind === "staging" ? "blue" : "amber"}`}>{kindLabels[kind]}</span>; }

export default function WarehouseClient({ displayName, role, userId, warehouseId }: { displayName: string; role: "admin" | "operator" | "viewer"; userId: string; warehouseId: string }) {
  const { runMutation } = useLiveUpdate();
  useLiveUpdateIdentity(userId, warehouseId);
  const canWrite = role !== "viewer";
  const roleLabel = { admin: "管理员", operator: "仓库操作员", viewer: "只读账号" }[role];
  const logout = async () => { try { await runMutation(() => request("/api/auth/logout", {method:"POST",headers:{"Content-Type":"application/json"},body:"{}"})); window.location.assign("/login"); } catch(e) { setToast({text:(e as Error).message,error:true}); } };
  const [mode, setMode] = useState<Mode>("live");
  const [tab, setTab] = useState<Tab>("dashboard");
  const [viewReady, setViewReady] = useState(false);
  const [data, setData] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [modeBusy, setModeBusy] = useState(false);
  const [error, setError] = useState("");
  const [mobileOpen, setMobileOpen] = useState(false);
  const [modal, setModal] = useState<ModalState>(null);
  const [toast, setToast] = useState<{ text: string; error?: boolean } | null>(null);
  const [version, setVersion] = useState(0);
  const [stockLowOnly, setStockLowOnly] = useState(false);
  useLiveUpdateBlocker(!viewReady || modeBusy || Boolean(modal && modal.kind !== "detail"));
  const generation = useRef(0);
  const currentTitle = nav.find(n => n.id === tab)?.label || "仓库总览";
  useEffect(() => {
    try {
      const view = parseWorkspaceView(window.sessionStorage.getItem(workspaceViewKey(userId, warehouseId)));
      setMode(view.mode as Mode); setTab(view.tab as Tab);
    } catch { /* Navigation storage may be disabled; warehouse operations still work. */ }
    setViewReady(true);
  }, [userId, warehouseId]);
  useEffect(() => {
    if (!viewReady) return;
    try { window.sessionStorage.setItem(workspaceViewKey(userId, warehouseId), JSON.stringify({ mode, tab })); }
    catch { /* The update provider separately pauses reloads when storage is unavailable. */ }
  }, [mode, tab, userId, warehouseId, viewReady]);
  const load = useCallback(async () => {
    const token = ++generation.current;
    const next = await request(`/api/warehouse?mode=${mode}`) as Snapshot;
    if (generation.current === token) { setData(next); setError(""); }
    return next;
  }, [mode]);
  useEffect(() => { if (!viewReady) return; let active = true; setLoading(true); setData(null); setError(""); load().catch(e => active && setError(e.message)).finally(() => active && setLoading(false)); return () => { active = false; generation.current++; }; }, [load, viewReady]);
  useEffect(() => { if (!toast) return; const id = setTimeout(() => setToast(null), toast.error ? 8500 : 5000); return () => clearTimeout(id); }, [toast]);
  const post: Post = async body => { if (!canWrite) throw new Error("当前账号只有查看权限。"); return runMutation(() => request("/api/warehouse", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, mode }) })); };
  const refresh = async () => { setRefreshing(true); try { await load(); setVersion(v => v + 1); } catch (e) { setToast({ text: (e as Error).message, error: true }); } finally { setRefreshing(false); } };
  const afterSave = async (message: string) => { setModal(null); setToast({ text: message }); setVersion(v => v + 1); try { await load(); } catch { setToast({ text: "记录已保存。列表刷新失败，请点击刷新重新读取。", error: true }); } };
  const switchMode = async (next: Mode) => { if (next === mode || modeBusy) return; setModeBusy(true); try { if (next === "demo" && canWrite) await runMutation(() => request("/api/warehouse", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "demo", action: "seedDemo" }) })); setModal(null); setMode(next); setStockLowOnly(false); } catch (e) { setToast({ text: (e as Error).message, error: true }); } finally { setModeBusy(false); } };
  const go = (next: Tab) => { setTab(next); setMobileOpen(false); setStockLowOnly(false); };
  const openDocument = (type: DocType, reason?: string) => { if (!canWrite) return; if (!data?.products.some(p => p.active) || !data?.locations.some(l => l.active)) { setToast({ text: "请先建立至少一个商品和一个库位，再登记库存作业。", error: true }); return; } setModal({ kind: "document", type, reason }); };
  const toggleActive = async (kind: "Product" | "Location", id: string, active: number) => { try { await post({ action: `set${kind}Active`, id, active: active ? 0 : 1 }); await afterSave(active ? "已停用，历史记录仍然保留。" : "已重新启用。"); } catch (e) { setToast({ text: (e as Error).message, error: true }); } };
  const exportUrl = (kind: string) => `/api/warehouse?mode=${mode}&export=${kind}`;
  return <div className="app-shell">
    {mobileOpen && <button className="mobile-backdrop" aria-label="关闭导航菜单" onClick={() => setMobileOpen(false)} />}
    <aside className={`sidebar ${mobileOpen ? "open" : ""}`} aria-label="主导航">
      <div className="brand"><div className="brand-mark"><Warehouse size={23} strokeWidth={1.7} /></div><div><span className="brand-name">仓序</span><span className="brand-subtitle">服装仓库管理</span></div></div>
      <div className="nav-label">仓库工作台</div><nav className="nav-items">{nav.map(item => <button key={item.id} className={`nav-button ${tab === item.id ? "active" : ""}`} onClick={() => go(item.id)} aria-current={tab === item.id ? "page" : undefined}><item.icon size={19} strokeWidth={1.7} />{item.label}</button>)}</nav>
      <div className="sidebar-bottom"><div className="warehouse-badge"><Warehouse size={19} /><div><strong>{mode === "demo" ? "演示仓库" : "我的服装仓库"}</strong><span>{mode === "demo" ? "共享练习 · 不影响正式库存" : "员工共享 · 内部作业"}</span></div></div><div className="sidebar-profile"><div className="avatar">{displayName.slice(0, 1).toUpperCase()}</div><div className="profile-text"><strong title={displayName}>{displayName}</strong><span>{roleLabel}</span></div></div><div className="account-actions">{role === "admin" && <a href="/admin">员工管理</a>}<a href="/change-password">修改密码</a><button onClick={logout}>退出登录</button></div></div>
    </aside>
    <div className="main-shell"><header className="topbar"><button className="icon-button mobile-menu" aria-label="打开导航菜单" onClick={() => setMobileOpen(true)}><Menu size={21} /></button><div className="breadcrumbs">仓库工作台 <span>/</span> <strong>{currentTitle}</strong></div><div className="topbar-right"><span className="date-label">{new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "long", day: "numeric", weekday: "long" }).format(new Date())}</span><div className="mode-switch" aria-label="选择仓库数据"><button className={mode === "live" ? "selected" : ""} disabled={modeBusy} onClick={() => switchMode("live")}>正式仓库</button><button className={mode === "demo" ? "selected demo-selected" : ""} disabled={modeBusy} onClick={() => switchMode("demo")}>{modeBusy ? "加载中…" : "演示仓库"}</button></div>{role === "admin" && <a className="button backup-button" href={exportUrl("backup")} download title="导出仓库业务数据，不包含员工账号；完整恢复请使用服务器备份"><Archive size={16} />导出仓库数据</a>}</div></header>
      <main className="page-content">
        {mode === "demo" && <div className="demo-banner"><FlaskConical size={18} /><span><strong>当前为演示仓库。</strong> 这里的商品和库存与正式仓库相互独立；同事也能看到演示仓库中的练习记录。</span><span className="badge amber">演示数据</span></div>}
        <div className="page-heading"><div><h1>{currentTitle}</h1><p>{descriptions[tab]}</p></div><div className="page-actions">
          <button className="button" onClick={refresh} disabled={loading || refreshing}><RefreshCw size={16} className={refreshing ? "spin" : ""} />刷新</button>
          {canWrite && (tab === "products" ? <><button className="button" onClick={() => setModal({ kind: "import" })}><Upload size={16} />批量导入</button><button className="button primary" onClick={() => setModal({ kind: "product" })}><Plus size={17} />新增商品</button></> : tab === "locations" ? <button className="button primary" onClick={() => setModal({ kind: "location" })}><Plus size={17} />新增库位</button> : tab === "ledger" || tab === "stock" ? <a className="button" download href={exportUrl(tab === "ledger" ? "ledger" : "stock")}><Download size={16} />{tab === "ledger" ? "导出全部流水" : "导出全部库存"}</a> : <><button className="button" onClick={() => openDocument("shipment")}><PackageMinus size={16} />登记出库</button><button className="button primary" onClick={() => openDocument("receipt")}><Plus size={17} />登记入库</button></>)}
          {!canWrite && (tab === "stock" || tab === "ledger") && <a className="button" download href={exportUrl(tab === "stock" ? "stock" : "ledger")}><Download size={16} />导出数据</a>}
        </div></div>
        {!canWrite && <div className="notice"><Info size={17}/><span>当前账号可查询和导出库存。需要办理出入库时，请联系管理员调整权限。</span></div>}
        {error && <ErrorNote text={error} />}
        {loading ? <div className="loading-page" role="status" aria-label="正在读取仓库数据"><div className="loading-cards">{[0, 1, 2, 3].map(i => <div className="skeleton" key={i} />)}</div><div className="skeleton" style={{ height: 330 }} /></div> : data && <>
          {tab === "dashboard" && <Dashboard canWrite={canWrite} data={data} go={go} openDocument={openDocument} openProduct={() => setModal({ kind: "import" })} openLocation={() => setModal({ kind: "location" })} onLowStock={() => { setStockLowOnly(true); setTab("stock"); }} onDetail={doc => setModal({ kind: "detail", doc })} />}
          {tab === "products" && <Products canWrite={canWrite} data={data} edit={product => setModal({ kind: "product", product })} add={() => setModal({ kind: "product" })} onToggle={p => toggleActive("Product", p.id, p.active)} exportUrl={exportUrl("products")} />}
          {tab === "stock" && <StockView canWrite={canWrite} data={data} initialLowOnly={stockLowOnly} onReceipt={() => openDocument("receipt")} />}
          {(tab === "documents" || tab === "counts") && <>{tab === "counts" && canWrite && <div className="section-intro"><div className="intro-tile"><div className="intro-icon"><Layers size={23} /></div><div><h3>库位调拨</h3><p>移动货物位置，总在库量保持不变。</p></div><button className="button primary" onClick={() => openDocument("transfer")}>新建调拨</button></div><div className="intro-tile"><div className="intro-icon"><ClipboardCheck size={23} /></div><div><h3>库存盘点</h3><p>记录实盘数量，核对差异后确认调整。</p></div><button className="button" onClick={() => openDocument("count")}>新建盘点</button></div></div>}<HistoryView key={`${mode}-${tab}`} mode={mode} kind="documents" version={version} defaultType={tab === "counts" ? "transfer" : ""} onDetail={doc => setModal({ kind: "detail", doc })} /></>}
          {tab === "locations" && <Locations canWrite={canWrite} data={data} edit={location => setModal({ kind: "location", location })} add={() => setModal({ kind: "location" })} onToggle={l => toggleActive("Location", l.id, l.active)} />}
          {tab === "ledger" && <HistoryView key={mode} mode={mode} kind="ledger" version={version} />}
        </>}
        <div className="help-box"><Info size={17} /><span><strong>库存口径：</strong>确认出库时扣减实物。已拣货、已打包但尚未确认出库的货物仍计入在库，可移至待发区管理。记录时间统一使用北京时间。</span></div>
      </main>
    </div>
    {toast && <div className={`toast ${toast.error ? "error" : ""}`} role={toast.error ? "alert" : "status"}>{toast.error ? <AlertTriangle size={20} /> : <CheckCircle2 size={20} />}<span>{toast.text}</span><button className="icon-button" onClick={() => setToast(null)} aria-label="关闭提示"><X size={17} /></button></div>}
    {modal?.kind === "product" && <ProductForm product={modal.product} post={post} close={() => setModal(null)} saved={afterSave} />}
    {modal?.kind === "location" && <LocationForm location={modal.location} post={post} close={() => setModal(null)} saved={afterSave} />}
    {modal?.kind === "import" && <ProductImport data={data} post={post} close={() => setModal(null)} saved={afterSave} />}
    {modal?.kind === "document" && data && <DocumentForm data={data} type={modal.type} initialReason={modal.reason} post={post} close={() => setModal(null)} saved={afterSave} />}
    {modal?.kind === "detail" && <DocumentDetail doc={modal.doc} close={() => setModal(null)} />}
  </div>;
}

function Dashboard({ canWrite, data, go, openDocument, openProduct, openLocation, onLowStock, onDetail }: { canWrite: boolean; data: Snapshot; go: (tab: Tab) => void; openDocument: (type: DocType, reason?: string) => void; openProduct: () => void; openLocation: () => void; onLowStock: () => void; onDetail: (doc: Document) => void }) {
  const totals = stockByProduct(data, true);
  const hasStock = data.stock.some(s => s.quantity > 0);
  const stats = [
    { title: "现存库存", value: data.stats.totalUnits, unit: "件", note: `包含待检 / 隔离 ${fmt(data.stats.quarantineUnits)} 件`, icon: Boxes, color: "" },
    { title: "在用商品规格", value: data.stats.activeSkus, unit: "个 SKU", note: "按款式 · 颜色 · 尺码独立管理", icon: Shirt, color: "blue" },
    { title: "今日入库", value: data.stats.todayIn, unit: "件", note: "已完成入库单的实收数量", icon: PackagePlus, color: "orange" },
    { title: "今日出库", value: data.stats.todayOut, unit: "件", note: "已确认出库的实发数量", icon: PackageMinus, color: "indigo" },
  ];
  return <>
    <div className="metrics">{stats.map(s => <section className="metric-card" key={s.title}><div className="metric-top"><span>{s.title}</span><span className={`metric-icon ${s.color}`}><s.icon size={19} strokeWidth={1.6} /></span></div><div className="metric-value">{fmt(s.value)}<span>{s.unit}</span></div><div className="metric-foot">{s.note}</div></section>)}</div>
    {!hasStock && canWrite && <section className="onboarding"><div className="onboarding-copy"><h2>先建好第一份库存账</h2><p>按仓库实际情况完成这三步，就能开始记录日常出入库。也可以切换到演示仓库，先熟悉操作。</p></div><div className="setup-steps"><button className={`setup-step ${data.locations.length ? "done" : ""}`} onClick={openLocation}><MapPin size={20} /><strong>建立库位</strong><span>{data.locations.length ? `${data.locations.length} 个已建立` : "从一排货架开始"}</span></button><button className={`setup-step ${data.products.length ? "done" : ""}`} onClick={openProduct}><Shirt size={20} /><strong>导入商品</strong><span>{data.products.length ? `${data.products.length} 个已建立` : "沿用商家编码"}</span></button><button className="setup-step" onClick={() => openDocument("receipt", "期初建账")}><PackagePlus size={20} /><strong>期初入库</strong><span>录入实盘数量</span></button></div></section>}
    <div className="workspace-grid"><div><section className="panel"><div className="panel-header"><div><h2>库存一览</h2><p className="panel-subtitle">按商品与实际存放库位查看</p></div><button className="button subtle compact" onClick={() => go("stock")}>查看全部</button></div>{data.stock.length ? <div className="table-scroll"><table><thead><tr><th>商品</th><th>规格</th><th>库位</th><th className="right">现存数量</th><th>状态</th></tr></thead><tbody>{data.stock.slice(0, 7).map((s, i) => <tr key={`${s.productId}-${s.locationId}`}><td><ProductCell product={s} index={i} /></td><td>{s.color}<span className="cell-secondary">{s.size}</span></td><td><span className="mono">{s.locationCode}</span></td><td className="right"><span className={`stock-number ${(totals.get(s.productId) || 0) < s.minStock ? "low" : ""}`}>{fmt(s.quantity)}</span></td><td><ModeBadge kind={s.kind} /></td></tr>)}</tbody></table></div> : <Empty title="库存账已经准备好" text="建立商品与库位后，登记一张期初入库单，将实盘数量带入库存。" action={canWrite && <button className="button soft" onClick={() => openDocument("receipt", "期初建账")}><Plus size={16} />登记期初入库</button>} />}<div className="balance-strip"><span>占用库位 <strong>{fmt(data.stats.occupiedLocations)}</strong> 个</span><span>已完成单据 <strong>{fmt(data.stats.documentCount)}</strong> 张</span><span>库存变动全程留痕</span></div></section>
      <section className="panel"><div className="panel-header"><div><h2>近期作业</h2><p className="panel-subtitle">每次确认都留下完整单据</p></div><button className="button subtle compact" onClick={() => go("documents")}>查看单据</button></div>{data.documents.length ? <div className="table-scroll"><table><thead><tr><th>单据编号</th><th>作业类型</th><th>业务原因</th><th className="right">数量</th><th>完成时间</th><th /></tr></thead><tbody>{data.documents.slice(0, 5).map(d => <tr key={d.id}><td className="mono">{d.number}</td><td><span className={`badge ${typeColors[d.type]}`}>{typeLabels[d.type]}</span></td><td>{d.reason || "—"}</td><td className="right">{fmt(d.quantity)} 件</td><td>{dateFormat(d.createdAt, true)}</td><td><button className="button subtle compact" onClick={() => onDetail(d)}>详情</button></td></tr>)}</tbody></table></div> : <Empty title="还没有作业记录" text="完成第一张出入库单后，会在这里显示。" />}</section>
    </div><aside className="dashboard-aside">{canWrite && <section className="panel"><div className="panel-header"><h2>快捷作业</h2><ScanLine size={18} className="muted" /></div><div className="panel-content"><div className="quick-actions"><button className="quick-action" onClick={() => openDocument("receipt")}><PackagePlus size={23} />登记入库<span>收货 · 期初 · 退货</span></button><button className="quick-action" onClick={() => openDocument("shipment")}><PackageMinus size={23} />登记出库<span>确认实际发出</span></button><button className="quick-action" onClick={() => openDocument("transfer")}><Layers size={23} />库位调拨<span>调整存放位置</span></button><button className="quick-action" onClick={() => openDocument("count")}><ClipboardCheck size={23} />库存盘点<span>核对账实差异</span></button></div></div></section>}
      <section className="panel warning-card"><div className="panel-header"><h2>库存预警</h2><AlertTriangle size={19} style={{ color: "#c29753" }} /></div><div className="panel-content"><div className="warning-count">{fmt(data.stats.lowStockSkus)}<span>个规格低于预警值</span></div><p>按正常库位和待发区的合计数量判断，不包含退货待检及隔离库存。</p><button className="button" onClick={onLowStock}>查看预警商品</button></div></section>
      <section className="panel"><div className="panel-header"><h2>最近库存变动</h2><Clock3 size={18} className="muted" /></div>{data.movements.length ? <div className="activity-list">{data.movements.slice(0, 4).map(m => { const Icon = typeIcons[m.type]; return <div className="activity-item" key={m.id}><div className={`activity-icon ${m.type}`}><Icon size={16} /></div><div className="activity-copy"><strong>{m.name}</strong><p>{m.locationCode} · {typeLabels[m.type]} · {m.size}</p><span className="activity-time">{dateFormat(m.createdAt, true)}</span></div><span className={`activity-qty ${m.delta < 0 ? "shipment" : ""}`}>{m.delta > 0 ? "+" : ""}{fmt(m.delta)}</span></div>; })}</div> : <div className="panel-content"><p className="muted small">暂无库存变动，完成作业后自动记录。</p></div>}</section>
    </aside></div>
  </>;
}

function Products({ canWrite, data, edit, add, onToggle, exportUrl }: { canWrite: boolean; data: Snapshot; edit: (p: Product) => void; add: () => void; onToggle: (p: Product) => void; exportUrl: string }) {
  const [query, setQuery] = useState(""); const [status, setStatus] = useState("active"); const [page, setPage] = useState(0);
  const totals = stockByProduct(data);
  const filtered = data.products.filter(p => (status === "all" || Boolean(p.active) === (status === "active")) && matches([p.sku, p.name, p.style, p.color, p.size, p.barcode], query));
  useEffect(() => setPage(0), [query, status]);
  return <section className="panel"><div className="toolbar"><SearchField value={query} setValue={setQuery} /><div className="toolbar-filters"><select value={status} onChange={e => setStatus(e.target.value)} aria-label="商品状态"><option value="active">启用中的商品</option><option value="all">全部商品</option><option value="inactive">已停用商品</option></select><a className="button" download href={exportUrl}><Download size={16} />导出商品</a></div></div>{filtered.length ? <div className="table-scroll"><table><thead><tr><th>商品 / 商家编码</th><th>款号</th><th>颜色 / 尺码</th><th className="right">现存总量</th><th className="right">预警值</th><th>条码</th><th>状态</th>{canWrite && <th className="right">操作</th>}</tr></thead><tbody>{filtered.slice(page * 30, page * 30 + 30).map((p, i) => <tr key={p.id}><td><ProductCell product={p} index={i} /></td><td className="mono">{p.style || "—"}</td><td>{p.color || "—"} / {p.size || "—"}</td><td className="right"><span className="stock-number">{fmt(totals.get(p.id) || 0)}</span></td><td className="right">{fmt(p.minStock)}</td><td className="mono">{p.barcode || <span className="muted small">未设置</span>}</td><td><span className={`badge ${p.active ? "green" : ""}`}>{p.active ? "启用中" : "已停用"}</span></td>{canWrite && <td className="right"><button className="button subtle compact" onClick={() => edit(p)}><Pencil size={14} />编辑</button><button className="button subtle compact" onClick={() => onToggle(p)}>{p.active ? "停用" : "启用"}</button></td>}</tr>)}</tbody></table></div> : <Empty title={query ? "没有找到匹配的商品" : "建立你的商品档案"} text={query ? "试试商家编码、款号或颜色，或清空筛选条件。" : "每个款色码独立建档。没有条码也可以直接使用商家编码管理。"} action={canWrite && !query && <button className="button primary" onClick={add}><Plus size={16} />新增第一个商品</button>} />}<div className="panel-footer"><span>共 {fmt(filtered.length)} 个商品规格 · 库存只通过作业单据变动</span><Pager page={page} setPage={setPage} total={filtered.length} /></div></section>;
}

function StockView({ canWrite, data, initialLowOnly, onReceipt }: { canWrite: boolean; data: Snapshot; initialLowOnly: boolean; onReceipt: () => void }) {
  const [query, setQuery] = useState(""); const [kind, setKind] = useState(""); const [lowOnly, setLowOnly] = useState(initialLowOnly); const [page, setPage] = useState(0);
  const regular = stockByProduct(data, true), total = stockByProduct(data);
  const lows = data.products.filter(p => p.active && (regular.get(p.id) || 0) < p.minStock);
  const filtered = data.stock.filter(s => (!kind || s.kind === kind) && matches([s.sku, s.name, s.style, s.color, s.size, s.locationCode, s.locationName], query));
  const lowRows = lows.filter(p => matches([p.sku, p.name, p.style, p.color, p.size], query));
  useEffect(() => setPage(0), [query, kind, lowOnly]);
  const count = lowOnly ? lowRows.length : filtered.length;
  return <section className="panel"><div className="tab-row"><button className={`tab ${!lowOnly ? "active" : ""}`} onClick={() => setLowOnly(false)}>库位库存<span>{data.stock.length}</span></button><button className={`tab ${lowOnly ? "active" : ""}`} onClick={() => setLowOnly(true)}>库存预警<span>{lows.length}</span></button></div><div className="toolbar"><SearchField value={query} setValue={setQuery} placeholder="搜索商品、商家编码或库位" /><div className="toolbar-filters">{!lowOnly && <select value={kind} onChange={e => setKind(e.target.value)} aria-label="库位类型"><option value="">全部库位类型</option>{Object.entries(kindLabels).map(([k, label]) => <option key={k} value={k}>{label}</option>)}</select>}<span className="muted small">现存共 <strong>{fmt(data.stats.totalUnits)}</strong> 件</span></div></div>{count ? <div className="table-scroll">{lowOnly ? <table><thead><tr><th>预警商品</th><th>规格</th><th className="right">正常 + 待发</th><th className="right">预警值</th><th className="right">现存总量</th><th>提醒</th></tr></thead><tbody>{lowRows.slice(page * 30, page * 30 + 30).map((p, i) => <tr key={p.id}><td><ProductCell product={p} index={i} /></td><td>{p.color} / {p.size}</td><td className="right"><span className="stock-number low">{fmt(regular.get(p.id) || 0)}</span></td><td className="right">{fmt(p.minStock)}</td><td className="right">{fmt(total.get(p.id) || 0)}</td><td><span className="badge amber">低于预警值</span></td></tr>)}</tbody></table> : <table><thead><tr><th>商品 / 商家编码</th><th>颜色 / 尺码</th><th>存放库位</th><th>库位类型</th><th className="right">现存数量</th><th>库存提醒</th></tr></thead><tbody>{filtered.slice(page * 30, page * 30 + 30).map((s, i) => <tr key={`${s.productId}-${s.locationId}`}><td><ProductCell product={s} index={i} /></td><td>{s.color || "—"} / {s.size || "—"}</td><td><span className="mono cell-title">{s.locationCode}</span><span className="cell-secondary">{s.locationName}</span></td><td><ModeBadge kind={s.kind} /></td><td className="right"><span className="stock-number">{fmt(s.quantity)}</span> 件</td><td>{(regular.get(s.productId) || 0) < s.minStock ? <span className="badge amber">该规格库存偏低</span> : <span className="muted">—</span>}</td></tr>)}</tbody></table>}</div> : <Empty title={lowOnly ? "当前没有库存预警" : query || kind ? "没有找到匹配的库存" : "还没有库存记录"} text={lowOnly ? "正常库位与待发区合计数量均达到已设置的预警值。" : "完成入库后，系统会按实际库位展示每个商品的库存数量。"} action={canWrite && !lowOnly && !query && <button className="button primary" onClick={onReceipt}><PackagePlus size={16} />登记入库</button>} />}<div className="panel-footer"><span>{lowOnly ? "预警不包含退货待检和隔离区数量" : `共 ${fmt(count)} 条商品与库位记录`}</span><Pager page={page} setPage={setPage} total={count} /></div></section>;
}

function Locations({ canWrite, data, edit, add, onToggle }: { canWrite: boolean; data: Snapshot; edit: (l: Location) => void; add: () => void; onToggle: (l: Location) => void }) {
  const [query, setQuery] = useState("");
  const locations = data.locations.filter(l => matches([l.code, l.name, l.zone, kindLabels[l.kind]], query));
  return <section className="panel"><div className="toolbar"><SearchField value={query} setValue={setQuery} placeholder="搜索库位编码、名称或区域" /><span className="muted small">{data.locations.filter(l => l.active).length} 个启用库位</span></div>{locations.length ? <div className="location-grid">{locations.map(l => { const records = data.stock.filter(s => s.locationId === l.id), quantity = records.reduce((sum, s) => sum + s.quantity, 0); return <article className="location-card" key={l.id}><div className="location-card-top"><div><div className="location-code mono">{l.code}</div><div className="location-name">{l.name}</div></div>{canWrite && <button className="icon-button" aria-label={`编辑库位 ${l.code}`} onClick={() => edit(l)}><Pencil size={16} /></button>}</div><div className="location-meta"><ModeBadge kind={l.kind} /><div className="location-quantity">{fmt(quantity)}<span>件</span></div></div><div className="location-card-foot"><span>{l.zone || "未设区域"} · {records.filter(s => s.quantity > 0).length} 个规格</span>{canWrite && <button className="button subtle compact" onClick={() => onToggle(l)}>{l.active ? "停用库位" : "重新启用"}</button>}</div>{!l.active && <span className="badge">已停用</span>}</article>; })}</div> : <Empty title={query ? "没有找到这个库位" : "给货物一个明确的位置"} text="例如 A-01-01 代表 A 区第一排第一层。建议单独建立待发区与退货待检区。" action={canWrite && <button className="button primary" onClick={add}><Plus size={16} />新增库位</button>} />}</section>;
}

function HistoryView({ mode, kind, version, defaultType = "", onDetail }: { mode: Mode; kind: "documents" | "ledger"; version: number; defaultType?: string; onDetail?: (doc: Document) => void }) {
  const [query, setQuery] = useState(""); const [type, setType] = useState(defaultType); const [page, setPage] = useState(0); const [rows, setRows] = useState<(Document | Movement)[]>([]); const [total, setTotal] = useState(0); const [busy, setBusy] = useState(true); const [error, setError] = useState("");
  useEffect(() => setPage(0), [query, type]);
  useEffect(() => { let active = true; setBusy(true); const timer = setTimeout(() => { const params = new URLSearchParams({ mode, view: kind, q: query, type, offset: String(page * 30), limit: "30" }); request<{ rows: (Document | Movement)[]; total: number }>(`/api/warehouse?${params}`).then(r => { if (active) { setRows(r.rows); setTotal(r.total); setError(""); } }).catch(e => active && setError(e.message)).finally(() => active && setBusy(false)); }, 160); return () => { active = false; clearTimeout(timer); }; }, [mode, kind, query, type, page, version]);
  return <section className="panel"><div className="tab-row">{[["", "全部记录"], ...Object.entries(typeLabels)].map(([key, label]) => <button key={key} className={`tab ${type === key ? "active" : ""}`} onClick={() => setType(key)}>{label}</button>)}</div><div className="toolbar"><SearchField value={query} setValue={setQuery} placeholder={kind === "ledger" ? "搜索商品、商家编码或单据编号" : "搜索单据编号、来源单号或业务原因"} /><span className="muted small">{busy ? <span className="busy-inline"><LoaderCircle size={15} className="spin" />读取中</span> : `共 ${fmt(total)} 条记录`}</span></div>{error ? <div className="panel-content" style={{ paddingTop: 20 }}><ErrorNote text={error} /></div> : rows.length ? <div className="table-scroll">{kind === "documents" ? <table><thead><tr><th>单据编号</th><th>类型</th><th>业务原因</th><th>来源单号</th><th className="right">数量</th><th>完成时间</th><th>操作人</th><th /></tr></thead><tbody>{(rows as Document[]).map(d => <tr key={d.id}><td className="mono cell-title">{d.number}</td><td><span className={`badge ${typeColors[d.type]}`}>{typeLabels[d.type]}</span></td><td>{d.reason}</td><td className="mono">{d.reference || "—"}</td><td className="right">{fmt(d.quantity)} 件</td><td>{dateFormat(d.createdAt)}</td><td>{d.actor}</td><td><button className="button subtle compact" onClick={() => onDetail?.(d)}>查看详情</button></td></tr>)}</tbody></table> : <table><thead><tr><th>变动时间</th><th>商品</th><th>规格</th><th>库位</th><th>类型</th><th className="right">变动数量</th><th className="right">变动后数量</th><th>关联单据</th></tr></thead><tbody>{(rows as Movement[]).map(m => <tr key={m.id}><td>{dateFormat(m.createdAt)}</td><td><span className="cell-title">{m.name}</span><span className="cell-secondary mono">{m.sku}</span></td><td>{m.color} / {m.size}</td><td className="mono">{m.locationCode}</td><td><span className={`badge ${typeColors[m.type]}`}>{typeLabels[m.type]}</span></td><td className={`right ${m.delta > 0 ? "positive" : m.delta < 0 ? "negative" : "muted"}`}><strong>{m.delta > 0 ? "+" : ""}{fmt(m.delta)}</strong></td><td className="right">{fmt(m.balanceAfter)}</td><td className="mono">{m.documentNumber}</td></tr>)}</tbody></table>}</div> : !busy && <Empty title="暂无匹配记录" text="完成仓库作业后，相关单据与库存变动会自动保存在这里。" />}<div className="panel-footer"><span>已完成记录不可直接修改，差异通过新单据更正</span><Pager page={page} setPage={setPage} total={total} /></div></section>;
}

function Modal({ title, subtitle, wide, close, busy, children, footer }: { title: string; subtitle?: string; wide?: boolean; close: () => void; busy?: boolean; children: ReactNode; footer: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null); const closeRef = useRef(close); closeRef.current = close;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const oldOverflow = document.body.style.overflow; document.body.style.overflow = "hidden";
    const first = ref.current?.querySelector<HTMLElement>("input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])"); first?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) closeRef.current();
      if (event.key !== "Tab") return;
      const elements = Array.from(ref.current?.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]') || []).filter(el => el.offsetParent !== null);
      if (!elements.length) return;
      const first = elements[0], last = elements[elements.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => { document.body.style.overflow = oldOverflow; document.removeEventListener("keydown", onKey); previous?.focus(); };
  }, [busy]);
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !busy) close(); }}><section className={`modal ${wide ? "wide" : ""}`} ref={ref} role="dialog" aria-modal="true" aria-label={title}><header className="modal-header"><div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div><button className="icon-button" disabled={busy} aria-label="关闭窗口" onClick={close}><X size={21} /></button></header><div className="modal-body">{children}</div><footer className="modal-footer">{footer}</footer></section></div>;
}
function Field({ label, required, hint, full, children }: { label: string; required?: boolean; hint?: string; full?: boolean; children: ReactNode }) { return <label className={`field ${full ? "full" : ""}`}><span>{label}{required && <span className="required">*</span>}</span>{children}{hint && <small>{hint}</small>}</label>; }

function ProductForm({ product, post, close, saved }: { product?: Product; post: Post; close: () => void; saved: (message: string) => Promise<void> }) {
  const [form, setForm] = useState({ sku: product?.sku || "", name: product?.name || "", style: product?.style || "", color: product?.color || "", size: product?.size || "", barcode: product?.barcode || "", minStock: String(product?.minStock ?? 10) });
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const update = (key: keyof typeof form, value: string) => setForm(s => ({ ...s, [key]: value }));
  const submit = async (e?: FormEvent) => { e?.preventDefault(); setError(""); if (!form.sku.trim() || !form.name.trim()) return setError("请填写商家编码和商品名称。"); if (!validInteger(form.minStock)) return setError("预警数量须为 0 或正整数。"); setBusy(true); try { await post({ action: "saveProduct", product: { ...form, id: product?.id, minStock: Number(form.minStock), active: product?.active ?? 1 } }); await saved(product ? "商品资料已更新，现存库存保持不变。" : "商品已建立，可以开始登记入库。"); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } };
  return <Modal title={product ? "编辑商品" : "新增商品"} subtitle="每个款式、颜色、尺码独立建档" close={close} busy={busy} footer={<><span className="footer-note">商品资料不会改变现存库存</span><button className="button" disabled={busy} onClick={close}>取消</button><button className="button primary" disabled={busy} onClick={() => submit()}>{busy ? <LoaderCircle size={16} className="spin" /> : <CheckCircle2 size={16} />}保存商品</button></>}><form onSubmit={submit}><fieldset disabled={busy}>{error && <ErrorNote text={error} />}<div className="form-grid"><Field label="商家编码" required hint={product ? "编码作为商品身份保留，不能在此修改。" : "按原样填写，保留前导零。"}><input value={form.sku} onChange={e => update("sku", e.target.value)} disabled={Boolean(product)} placeholder="例如：TS001-BK-M" maxLength={80} required /></Field><Field label="商品名称" required><input value={form.name} onChange={e => update("name", e.target.value)} placeholder="例如：纯棉圆领短袖" maxLength={120} required /></Field><Field label="款号"><input value={form.style} onChange={e => update("style", e.target.value)} placeholder="例如：TS001" maxLength={80} /></Field><Field label="预警数量" hint="正常库位 + 待发区低于此数量时提醒。"><input type="number" min="0" step="1" value={form.minStock} onChange={e => update("minStock", e.target.value)} /></Field><Field label="颜色"><input value={form.color} onChange={e => update("color", e.target.value)} placeholder="例如：黑色" maxLength={50} /></Field><Field label="尺码"><input value={form.size} onChange={e => update("size", e.target.value)} placeholder="例如：M" maxLength={30} /></Field><Field label="条码（选填）" full hint="目前没有条码可以留空，仍可使用商家编码办理出入库。"><input value={form.barcode} onChange={e => update("barcode", e.target.value)} placeholder="已有条码时再填写" maxLength={100} /></Field></div></fieldset></form></Modal>;
}

function LocationForm({ location, post, close, saved }: { location?: Location; post: Post; close: () => void; saved: (message: string) => Promise<void> }) {
  const [form, setForm] = useState({ code: location?.code || "", name: location?.name || "", zone: location?.zone || "", kind: location?.kind || "storage" }); const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const submit = async (e?: FormEvent) => { e?.preventDefault(); setError(""); if (!form.code.trim() || !form.name.trim()) return setError("请填写库位编码和库位名称。"); setBusy(true); try { await post({ action: "saveLocation", location: { ...form, id: location?.id, active: location?.active ?? 1 } }); await saved(location ? "库位资料已更新。" : "库位已建立，可以存放商品。"); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } };
  return <Modal title={location ? "编辑库位" : "新增库位"} subtitle="库位编码建议与货架上的标识保持一致" close={close} busy={busy} footer={<><button className="button" disabled={busy} onClick={close}>取消</button><button className="button primary" disabled={busy} onClick={() => submit()}>{busy && <LoaderCircle size={16} className="spin" />}保存库位</button></>}><form onSubmit={submit}><fieldset disabled={busy}>{error && <ErrorNote text={error} />}<div className="form-grid"><Field label="库位编码" required hint="例如 A-01-01、STAGE-01、RETURN-01。"><input value={form.code} onChange={e => setForm({ ...form, code: e.target.value })} disabled={Boolean(location)} placeholder="A-01-01" maxLength={60} /></Field><Field label="库位名称" required><input value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="例如：A 区 1 号货架 1 层" maxLength={100} /></Field><Field label="所属区域"><input value={form.zone} onChange={e => setForm({ ...form, zone: e.target.value })} placeholder="例如：A 区" maxLength={60} /></Field><Field label="库位类型"><select value={form.kind} onChange={e => setForm({ ...form, kind: e.target.value as LocationKind })}>{Object.entries(kindLabels).map(([key, label]) => <option value={key} key={key}>{label}</option>)}</select></Field></div><div className="help-box"><Info size={17} /><span>退货待检和隔离区的货物计入现存总量。检查完成后，调拨到正常库位，才能办理普通出库。</span></div></fieldset></form></Modal>;
}

function ProductImport({ data, post, close, saved }: { data: Snapshot | null; post: Post; close: () => void; saved: (message: string) => Promise<void> }) {
  const [text, setText] = useState(""); const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const parsed = useMemo(() => {
    const products: { sku: string; name: string; style?: string; color?: string; size?: string; minStock?: number; barcode?: string }[] = [], errors: string[] = [];
    if (!text.trim()) return { products, errors };
    try {
      const rows = parseCSV(text); const headers = (rows.shift() || []).map(v => v.trim());
      for (const name of ["商家编码", "商品名称"]) if (!headers.includes(name)) errors.push(`缺少表头「${name}」。`);
      if (new Set(headers).size !== headers.length) errors.push("表头不能重复。");
      if (rows.length > 3000) errors.push("单次最多导入 3,000 个商品，请分批处理。");
      const seen = new Set<string>();
      rows.slice(0, 3000).forEach((row, i) => {
        const get = (key: string) => (row[headers.indexOf(key)] || "").trim();
        const sku = get("商家编码"), name = get("商品名称"), min = get("预警数量");
        if (!sku || !name) errors.push(`第 ${i + 2} 行：商家编码和商品名称不能为空。`);
        if (seen.has(sku)) errors.push(`第 ${i + 2} 行：商家编码 ${sku} 在文件中重复。`);
        seen.add(sku);
        if (headers.includes("预警数量") && !validInteger(min)) errors.push(`第 ${i + 2} 行：预警数量须明确填写非负整数，空白不能作为 0。`);
        if (row.length !== headers.length) errors.push(`第 ${i + 2} 行：列数与表头不一致，请检查逗号或引号。`);
        products.push({ sku, name, ...(headers.includes("款号") ? { style: get("款号") } : {}), ...(headers.includes("颜色") ? { color: get("颜色") } : {}), ...(headers.includes("尺码") ? { size: get("尺码") } : {}), ...(headers.includes("预警数量") ? { minStock: Number(min) } : {}), ...(headers.includes("条码") ? { barcode: get("条码") } : {}) });
      });
      if (!products.length) errors.push("文件只有表头，还没有商品记录。");
    } catch (e) { errors.push((e as Error).message); }
    return { products, errors };
  }, [text]);
  const existing = new Set(data?.products.map(p => p.sku) || []);
  const updates = parsed.products.filter(p => existing.has(p.sku)).length;
  const submit = async () => { if (!parsed.products.length || parsed.errors.length) return; setBusy(true); setError(""); try { await post({ action: "importProducts", products: parsed.products }); await saved(`已导入 ${parsed.products.length} 个商品，其中 ${updates} 个更新资料；库存未改动。`); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } };
  return <Modal title="批量导入商品" subtitle="先检查预览，再确认写入商品档案" wide close={close} busy={busy} footer={<><span className="footer-note">新增 {parsed.products.length - updates} 个 · 更新 {updates} 个</span><button className="button" disabled={busy} onClick={close}>取消</button><button className="button primary" disabled={busy || !parsed.products.length || Boolean(parsed.errors.length)} onClick={submit}>{busy ? <LoaderCircle size={16} className="spin" /> : <Upload size={16} />}确认导入</button></>}><fieldset disabled={busy}>{error && <ErrorNote text={error} />}<div className="notice"><Info size={18} /><span>按商家编码识别商品。已有商品仅更新文件中包含的列，缺失列保留原值；空白文本列会清空对应字段。新商品缺少预警数量列时默认为 5 件。导入不会改变库存；编辑表格时请将编码列设为文本，保留前导零。</span></div><div className="upload-panel"><Upload size={30} strokeWidth={1.5} /><div><strong>选择 CSV 文件，或在下方粘贴内容</strong><p>支持 UTF-8、常见中文编码；单次最多 3,000 个商品。</p><input className="file-input" type="file" accept=".csv,text/csv" aria-label="选择商品 CSV 文件" onChange={async e => { const file = e.target.files?.[0]; if (!file) return; try { setText(await readCsvFile(file)); setError(""); } catch (e) { setError((e as Error).message); } }} /></div><button className="button" onClick={() => downloadText("商品导入模板.csv", "商家编码,商品名称,款号,颜色,尺码,预警数量,条码\nTS001-BK-M,示例短袖,TS001,黑色,M,10,\nTS001-BK-L,示例短袖,TS001,黑色,L,10,\n") }><Download size={16} />下载模板</button></div><label className="field"><span>CSV 内容</span><textarea className="csv-area" value={text} onChange={e => setText(e.target.value)} placeholder="商家编码,商品名称,款号,颜色,尺码,预警数量,条码" /></label>{parsed.errors.length > 0 && <div className="csv-errors" role="alert"><strong>请先修正 {parsed.errors.length} 处问题</strong><ul>{parsed.errors.slice(0, 8).map((e, i) => <li key={i}>{e}</li>)}</ul>{parsed.errors.length > 8 && <p>另有 {parsed.errors.length - 8} 处问题，请逐行检查。</p>}</div>}{parsed.products.length > 0 && <><div className="form-section-label"><span>导入预览 · 共 {parsed.products.length} 行</span><span className="muted small">展示前 6 行</span></div><div className="preview-table"><table><thead><tr><th>商家编码</th><th>商品名称</th><th>款号</th><th>颜色</th><th>尺码</th><th>预警数量</th><th>处理方式</th></tr></thead><tbody>{parsed.products.slice(0, 6).map((p, i) => <tr key={i}><td className="mono">{p.sku}</td><td>{p.name}</td><td>{p.style ?? "未提供"}</td><td>{p.color ?? "未提供"}</td><td>{p.size ?? "未提供"}</td><td>{p.minStock ?? "未提供"}</td><td><span className={`badge ${existing.has(p.sku) ? "blue" : "green"}`}>{existing.has(p.sku) ? "更新资料" : "新增商品"}</span></td></tr>)}</tbody></table></div></>}</fieldset></Modal>;
}

type EditLine = { uid: string; search: string; productId: string; locationId: string; targetLocationId: string; quantity: string; expectedVersion: number; expectedQuantity: number };
function DocumentForm({ data, type, initialReason, post, close, saved }: { data: Snapshot; type: DocType; initialReason?: string; post: Post; close: () => void; saved: (message: string) => Promise<void> }) {
  const products = data.products.filter(p => p.active), locations = data.locations.filter(l => l.active);
  const sourceLocations = type === "shipment" ? locations.filter(l => ["storage", "staging"].includes(l.kind)) : locations;
  const defaultReason = { receipt: "采购到货", shipment: "销售出库", transfer: "库位整理", count: "日常盘点" };
  const [reason, setReason] = useState(initialReason || defaultReason[type]), [reference, setReference] = useState(""), [note, setNote] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [csvOpen, setCsvOpen] = useState(false), [csvText, setCsvText] = useState(""), [csvErrors, setCsvErrors] = useState<string[]>([]);
  const requestId = useRef(crypto.randomUUID());
  const newLine = (): EditLine => ({ uid: crypto.randomUUID(), search: "", productId: "", locationId: sourceLocations[0]?.id || "", targetLocationId: "", quantity: "", expectedVersion: 0, expectedQuantity: 0 });
  const [lines, setLines] = useState<EditLine[]>(() => [newLine()]);
  const productLabel = (p: Product) => `${p.sku} | ${p.name} | ${p.color} / ${p.size}`;
  const snapshot = (productId: string, locationId: string) => data.stock.find(s => s.productId === productId && s.locationId === locationId);
  const updateLine = (uid: string, patch: Partial<EditLine>) => setLines(old => old.map(line => { if (line.uid !== uid) return line; const next = { ...line, ...patch }; if ("search" in patch) { const p = products.find(p => productLabel(p) === patch.search || p.sku === patch.search || (p.barcode && p.barcode === patch.search)); next.productId = p?.id || ""; } if ("search" in patch || "locationId" in patch) { const stock = snapshot(next.productId, next.locationId); next.expectedQuantity = stock?.quantity || 0; next.expectedVersion = stock?.version || 0; } return next; }));
  const changeReason = (next: string) => { setReason(next); if (type === "receipt" && next === "退货入库") { const target = locations.find(l => l.kind === "returns"); if (target) setLines(old => old.map(line => { const stock = snapshot(line.productId, target.id); return { ...line, locationId: target.id, expectedQuantity: stock?.quantity || 0, expectedVersion: stock?.version || 0 }; })); } };
  const importLines = () => {
    const errors: string[] = [], imported: EditLine[] = [];
    try {
      const rows = parseCSV(csvText), headers = (rows.shift() || []).map(v => v.trim());
      for (const name of ["商家编码", "库位", "数量", ...(type === "transfer" ? ["目标库位"] : [])]) if (!headers.includes(name)) errors.push(`缺少表头「${name}」。`);
      if (new Set(headers).size !== headers.length) errors.push("表头不能重复，请保留唯一的商品、库位和数量列。");
      if (rows.length > 200) errors.push("一张单据最多 200 行，请分批登记。");
      if (!rows.length) errors.push("请提供至少一行明细。");
      rows.slice(0, 200).forEach((row, index) => {
        if (row.length !== headers.length) errors.push(`第 ${index + 2} 行：列数与表头不一致，请检查逗号或引号。`);
        const get = (key: string) => (row[headers.indexOf(key)] || "").trim();
        const product = products.find(p => p.sku === get("商家编码")), location = sourceLocations.find(l => l.code === get("库位")), target = locations.find(l => l.code === get("目标库位"));
        if (!product) errors.push(`第 ${index + 2} 行：商家编码「${get("商家编码")}」不存在或已停用。`);
        if (!location) errors.push(`第 ${index + 2} 行：库位「${get("库位")}」不存在或不能用于此作业。`);
        if (type === "transfer" && (!target || target.id === location?.id)) errors.push(`第 ${index + 2} 行：目标库位无效，或与来源相同。`);
        if (!validInteger(get("数量"), type === "count" ? 0 : 1)) errors.push(`第 ${index + 2} 行：数量须为${type === "count" ? "非负" : "正"}整数。`);
        if (product && location) { const stock = snapshot(product.id, location.id); imported.push({ uid: crypto.randomUUID(), search: productLabel(product), productId: product.id, locationId: location.id, targetLocationId: target?.id || "", quantity: get("数量"), expectedVersion: stock?.version || 0, expectedQuantity: stock?.quantity || 0 }); }
      });
    } catch (e) { errors.push((e as Error).message); }
    setCsvErrors(errors);
    if (!errors.length) { setLines(imported); setCsvOpen(false); setError(""); }
  };
  const submit = async () => {
    setError("");
    if (!reason.trim()) return setError("请填写业务原因。");
    if ((type === "transfer" || type === "count") && !note.trim()) return setError("请填写作业备注，说明本次调拨或盘点的原因。");
    if (!lines.length || lines.length > 200) return setError("单据须包含 1 至 200 行明细。");
    const seen = new Set<string>(); const outgoing = new Map<string, number>();
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (!l.productId || !l.locationId) return setError(`第 ${i + 1} 行：请选择有效商品和库位。`);
      if (!validInteger(l.quantity, type === "count" ? 0 : 1)) return setError(`第 ${i + 1} 行：请明确填写${type === "count" ? "非负" : "正"}整数数量，空白不能作为 0。`);
      if (type === "transfer" && (!l.targetLocationId || l.targetLocationId === l.locationId)) return setError(`第 ${i + 1} 行：请选择不同的目标库位。`);
      const key = `${l.productId}:${l.locationId}`;
      if (type === "count" && seen.has(key)) return setError(`第 ${i + 1} 行：同一商品与库位不能重复盘点。`);
      seen.add(key);
      if (["shipment", "transfer"].includes(type)) { outgoing.set(key, (outgoing.get(key) || 0) + Number(l.quantity)); if ((outgoing.get(key) || 0) > (snapshot(l.productId, l.locationId)?.quantity || 0)) return setError(`第 ${i + 1} 行：本单合计移出数量超过该库位现存数量。`); }
    }
    setBusy(true);
    try {
      await post({ action: "postDocument", type, reason, reference, note, requestId: requestId.current, lines: lines.map(l => ({ productId: l.productId, locationId: l.locationId, ...(type === "transfer" ? { targetLocationId: l.targetLocationId } : {}), quantity: Number(l.quantity), ...(type === "count" ? { expectedVersion: l.expectedVersion } : {}) })) });
      await saved(`${typeLabels[type]}单已完成，库存与流水已同步记录。`);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const total = lines.reduce((sum, l) => sum + (Number(l.quantity) || 0), 0);
  const productOptions = <datalist id="document-product-list">{products.map(p => <option key={p.id} value={productLabel(p)} />)}</datalist>;
  const differences = lines.reduce((sum, l) => sum + (l.quantity.trim() ? Number(l.quantity) - l.expectedQuantity : 0), 0);
  const reasonOptions: Record<DocType, string[]> = { receipt: ["采购到货", "期初建账", "退货入库", "其他入库"], shipment: ["销售出库", "样品领用", "报损处理", "其他出库"], transfer: ["库位整理", "转入待发", "质检放行", "隔离处理"], count: ["日常盘点", "周期盘点", "差异复核"] };
  return <Modal title={`新建${typeLabels[type]}单`} subtitle={type === "count" ? "实盘数量可以为 0；库存发生变化时会要求重新核对" : "核对明细后确认，库存将在确认时记账"} wide close={close} busy={busy} footer={<><span className="footer-note">{type === "count" ? "确认后按差异调整库存，保留盘点记录" : type === "transfer" ? "来源与目标库位同时记账" : "确认后生成正式单据与库存流水"}</span><button className="button" disabled={busy} onClick={close}>取消</button><button className="button primary" disabled={busy || csvOpen} onClick={submit}>{busy ? <LoaderCircle size={16} className="spin" /> : <CheckCircle2 size={16} />}确认{typeLabels[type]}</button></>}><fieldset disabled={busy}>{productOptions}{error && <ErrorNote text={error} />}{type === "receipt" && reason === "期初建账" && <div className="notice warning notice-spaced"><Info size={18} /><span>按统一盘点时点录入实际在库数量。已拣好或已打包、尚未确认出库的货物也计入实物；同一件货只登记一次。</span></div>}{type === "receipt" && reason === "退货入库" && <div className="notice warning notice-spaced"><Info size={18} /><span>建议先入退货待检库位。检查合格后，再调拨到正常库位。</span></div>}<div className="form-grid"><Field label="业务原因" required><select value={reason} onChange={e => changeReason(e.target.value)}>{reasonOptions[type].map(v => <option key={v}>{v}</option>)}</select></Field><Field label="来源单号（选填）" hint="可填写采购单、发货批次或原始业务单号。"><input value={reference} onChange={e => setReference(e.target.value)} placeholder="便于后续查找与核对" maxLength={100} /></Field></div><div className="form-section-label"><span>商品明细 <span className="muted small">最多 200 行</span></span><button className="button compact" onClick={() => { setCsvOpen(v => !v); setCsvErrors([]); }}><Upload size={15} />{csvOpen ? "返回手工填写" : "从 CSV 导入明细"}</button></div>{csvOpen ? <><div className="notice"><Info size={17} /><span>表头为「商家编码、库位、数量{type === "transfer" ? "、目标库位" : ""}」。导入后会替换当前明细，核对预览后再确认单据。{type === "count" && "盘点中的数量指实际盘点件数。"}</span></div><div className="upload-panel"><input className="file-input" type="file" accept=".csv,text/csv" aria-label="选择作业明细 CSV 文件" onChange={async e => { const file = e.target.files?.[0]; if (file) try { setCsvText(await readCsvFile(file)); } catch (e) { setCsvErrors([(e as Error).message]); } }} /><button className="button compact" onClick={() => downloadText(`${typeLabels[type]}明细模板.csv`, `商家编码,库位,数量${type === "transfer" ? ",目标库位" : ""}\n`)}><Download size={15} />下载空白模板</button></div><textarea className="csv-area" value={csvText} onChange={e => setCsvText(e.target.value)} aria-label="作业明细 CSV 内容" placeholder={`商家编码,库位,数量${type === "transfer" ? ",目标库位" : ""}`} />{csvErrors.length > 0 && <div className="csv-errors" role="alert"><strong>请修正后再导入</strong><ul>{csvErrors.slice(0, 10).map((e, i) => <li key={i}>{e}</li>)}</ul></div>}<button className="button soft" style={{ marginTop: 13 }} disabled={!csvText.trim()} onClick={importLines}>校验并载入明细</button></> : <><div className="table-scroll"><table className="line-table"><thead><tr><th>#</th><th className="line-product">商品 / 商家编码</th><th className="line-location">{type === "transfer" ? "来源库位" : "库位"}</th>{type === "transfer" && <th className="line-location">目标库位</th>}{type === "count" && <th>账面数</th>}<th className="line-qty">{type === "count" ? "实盘数量" : "数量（件）"}</th>{type === "count" && <th>差异</th>}<th /></tr></thead><tbody>{lines.map((line, i) => <tr key={line.uid}><td><div className="line-row-number">{i + 1}</div></td><td><input list="document-product-list" value={line.search} onChange={e => updateLine(line.uid, { search: e.target.value })} placeholder="输入编码、商品名或扫码" aria-label={`第 ${i + 1} 行商品`} autoComplete="off" /><div className="line-note">{line.productId ? "已匹配商品" : "输入后从匹配列表选择"}</div></td><td><select value={line.locationId} onChange={e => updateLine(line.uid, { locationId: e.target.value })} aria-label={`第 ${i + 1} 行库位`}><option value="">选择库位</option>{sourceLocations.map(l => <option value={l.id} key={l.id}>{l.code} · {l.name}</option>)}</select><div className="line-note">当前 {fmt(line.expectedQuantity)} 件</div></td>{type === "transfer" && <td><select value={line.targetLocationId} onChange={e => updateLine(line.uid, { targetLocationId: e.target.value })} aria-label={`第 ${i + 1} 行目标库位`}><option value="">选择目标库位</option>{locations.filter(l => l.id !== line.locationId).map(l => <option value={l.id} key={l.id}>{l.code} · {l.name}</option>)}</select></td>}{type === "count" && <td><div style={{ paddingTop: 10 }}>{fmt(line.expectedQuantity)}</div></td>}<td><input type="number" min={type === "count" ? 0 : 1} step="1" value={line.quantity} onChange={e => updateLine(line.uid, { quantity: e.target.value })} placeholder="填写数量" aria-label={`第 ${i + 1} 行${type === "count" ? "实盘" : ""}数量`} /></td>{type === "count" && <td><div className={Number(line.quantity) - line.expectedQuantity < 0 ? "negative" : "positive"} style={{ paddingTop: 10 }}>{line.quantity.trim() ? (Number(line.quantity) - line.expectedQuantity > 0 ? "+" : "") + (Number(line.quantity) - line.expectedQuantity) : "—"}</div></td>}<td><div className="line-row-remove"><button className="icon-button danger" onClick={() => setLines(old => old.filter(l => l.uid !== line.uid))} disabled={lines.length === 1} aria-label={`删除第 ${i + 1} 行`}><Trash2 size={16} /></button></div></td></tr>)}</tbody></table></div><button className="button subtle compact" style={{ marginTop: 8 }} disabled={lines.length >= 200} onClick={() => setLines(old => [...old, newLine()])}><Plus size={15} />添加一行</button><div className="line-summary"><span>共 <strong>{lines.length}</strong> 行</span><span>{type === "count" ? "实盘合计" : "合计数量"}<strong>{fmt(total)}</strong> 件</span>{type === "count" && <span>差异合计 <strong>{differences > 0 ? "+" : ""}{fmt(differences)}</strong> 件</span>}</div></>}<div style={{ marginTop: 21 }}><Field label="作业备注" required={type === "transfer" || type === "count"}><textarea rows={2} value={note} onChange={e => setNote(e.target.value)} placeholder={type === "count" ? "例如：本次盘点区域、差异原因、复核情况" : type === "transfer" ? "例如：整理货架，将已打包商品移到待发区" : "选填：收发货说明、核对情况等"} maxLength={1000} /></Field></div></fieldset></Modal>;
}

function DocumentDetail({ doc, close }: { doc: Document; close: () => void }) {
  return <Modal title={`${typeLabels[doc.type]}单详情`} subtitle={doc.number} wide close={close} footer={<><span className="footer-note">已完成单据 · 保留原始记录</span><button className="button primary" onClick={close}>关闭详情</button></>}><dl className="detail-facts"><div><dt>作业类型</dt><dd><span className={`badge ${typeColors[doc.type]}`}>{typeLabels[doc.type]}</span></dd></div><div><dt>业务原因</dt><dd>{doc.reason || "—"}</dd></div><div><dt>来源单号</dt><dd className="mono">{doc.reference || "—"}</dd></div><div><dt>完成时间</dt><dd>{dateFormat(doc.createdAt)}</dd></div><div><dt>操作人</dt><dd>{doc.actor}</dd></div><div><dt>{doc.type === "count" ? "实盘件数合计" : "作业件数合计"}</dt><dd>{fmt(doc.quantity)} 件</dd></div></dl><div className="preview-table"><table><thead><tr><th>商品</th><th>商家编码</th><th>颜色 / 尺码</th><th>库位</th>{doc.type === "transfer" && <th>目标库位</th>}<th className="right">{doc.type === "count" ? "实盘数量" : "数量"}</th></tr></thead><tbody>{(doc.lines || []).map((l, i) => <tr key={i}><td>{l.name}</td><td className="mono">{l.sku}</td><td>{l.color} / {l.size}</td><td className="mono">{l.locationCode}</td>{doc.type === "transfer" && <td className="mono">{l.targetLocationCode}</td>}<td className="right">{fmt(l.quantity)}</td></tr>)}</tbody></table></div><p className="detail-note"><strong>作业备注：</strong>{doc.note || "未填写"}</p></Modal>;
}
