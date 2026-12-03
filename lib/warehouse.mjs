import { randomUUID } from 'node:crypto';

/** All stock writes use one PostgreSQL client and one transaction. */
export class WarehouseError extends Error {
  constructor(message, status = 400, options) {
    super(message, options);
    this.name = 'WarehouseError';
    this.status = status;
  }
}

const TYPES = new Set(['receipt', 'shipment', 'transfer', 'count']);
const KINDS = new Set(['storage', 'staging', 'quarantine', 'returns']);
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const NUMERIC_FIELDS = new Set(['quantity', 'version', 'delta', 'balanceAfter', 'balance_after', 'minStock', 'min_stock', 'total', 'n', 'todayIn', 'todayOut']);
const PRODUCT_SQL = `SELECT p.id,p.sku,p.name,p.style,p.color,p.size,p.barcode,p.min_stock AS "minStock",p.active,p.created_at AS "createdAt" FROM products p WHERE p.scope=$1`;
const LOCATION_SQL = `SELECT l.id,l.code,l.name,l.zone,l.kind,l.active,l.created_at AS "createdAt" FROM locations l WHERE l.scope=$1`;
const DOC_SQL = `SELECT d.id,d.number,d.type,d.reason,d.note,d.reference,d.actor,d.actor_id AS "actorId",d.created_at AS "createdAt",d.quantity,d.lines_json AS "linesJson" FROM documents d WHERE d.scope=$1`;
const LEDGER_SQL = `SELECT m.id,m.document_id AS "documentId",d.number AS "documentNumber",d.type,m.sku,m.name,m.color,m.size,m.location_code AS "locationCode",m.delta,m.balance_after AS "balanceAfter",d.actor,d.actor_id AS "actorId",m.created_at AS "createdAt",d.reason
  FROM movements m JOIN documents d ON d.scope=m.scope AND d.id=m.document_id WHERE m.scope=$1`;
const STOCK_SQL = `SELECT s.product_id AS "productId",s.location_id AS "locationId",s.quantity,s.version,p.sku,p.name,p.style,p.color,p.size,p.min_stock AS "minStock",l.code AS "locationCode",l.name AS "locationName",l.kind
  FROM stock s JOIN products p ON p.scope=s.scope AND p.id=s.product_id JOIN locations l ON l.scope=s.scope AND l.id=s.location_id WHERE s.scope=$1`;

function asText(value, name, max = 120, required = false) {
  if (value == null) value = '';
  if (typeof value !== 'string') throw new WarehouseError(`${name}必须是文本，请保留编码前导零。`);
  const result = value.trim();
  if ((required && !result) || result.length > max || result.includes('\u0000')) {
    throw new WarehouseError(`${name}${required ? '不能为空，且' : ''}最多 ${max} 个字符，不能包含空字符。`);
  }
  return result;
}

function integer(value, name, min = 0, max = 10000000) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new WarehouseError(`${name}须为 ${min} 至 ${max} 的整数，不能留空。`);
  }
  return value;
}

function object(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new WarehouseError(`${name}无效。`);
  return value;
}

function scopeValue(scope) { return asText(scope, '仓库范围', 250, true); }

function normalized(row) {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => {
    if (value instanceof Date) return [key, value.toISOString()];
    if (value != null && NUMERIC_FIELDS.has(key)) {
      const number = Number(value);
      if (!Number.isSafeInteger(number)) throw new WarehouseError('数据库数量超出安全整数范围，请联系管理员。', 500);
      return [key, number];
    }
    return [key, value];
  }));
}

async function rows(client, sql, parameters = []) {
  return (await client.query(sql, parameters)).rows.map(normalized);
}

async function first(client, sql, parameters = []) { return (await rows(client, sql, parameters))[0] ?? null; }

function documentRow(row) {
  const { linesJson, ...rest } = row;
  return { ...rest, lines: typeof linesJson === 'string' ? JSON.parse(linesJson) : linesJson };
}

function databaseError(error) {
  if (error instanceof WarehouseError) return error;
  const options = { cause: error };
  if (error?.code === '23505') {
    if (error.constraint === 'products_scope_sku') return new WarehouseError('商家编码已存在，请在原商品中修改或检查重复编码。', 409, options);
    if (error.constraint === 'products_scope_barcode') return new WarehouseError('该条码已被另一商品使用，请检查后重试。', 409, options);
    if (error.constraint === 'locations_scope_code') return new WarehouseError('库位编号已存在。', 409, options);
    if (error.constraint === 'documents_scope_request') return new WarehouseError('提交编号已存在，请刷新后核对原单据。', 409, options);
    return new WarehouseError('记录编号发生冲突，请刷新后重试。', 409, options);
  }
  if (['40001', '40P01', '55P03'].includes(error?.code)) return new WarehouseError('其他作业正在更新这些数据，本次操作未记账，请刷新后重试。', 409, options);
  if (error?.code === '23514' || error?.code === '22003') return new WarehouseError('数量或数据状态不符合要求，整张单据未记账，请刷新后核对。', 409, options);
  if (error?.code === '57014') return new WarehouseError('数据库处理超时，本次操作未完成，请稍后核对并重试。', 503, options);
  return new WarehouseError('本次操作未完成，请刷新后重试。', 500, options);
}

async function transaction(pool, operation, { readOnly = false } = {}) {
  let client;
  try {
    client = await pool.connect();
    await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL READ COMMITTED');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch { /* Preserve the original failure. */ }
    }
    throw databaseError(error);
  } finally {
    client?.release();
  }
}

async function advisoryLock(client, key) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(key)]);
}

export async function getSnapshot(pool, scope, mode = 'live') {
  scope = scopeValue(scope);
  return transaction(pool, async client => {
    const products = await rows(client, PRODUCT_SQL + ' ORDER BY p.active DESC,p.sku', [scope]);
    const locations = await rows(client, LOCATION_SQL + ' ORDER BY l.active DESC,l.code', [scope]);
    const stock = await rows(client, STOCK_SQL + ' ORDER BY p.sku,l.code', [scope]);
    const documents = (await rows(client, DOC_SQL + ' ORDER BY d.created_at DESC,d.id DESC LIMIT 50', [scope])).map(documentRow);
    const movements = await rows(client, LEDGER_SQL + ' ORDER BY m.created_at DESC,m.id DESC LIMIT 100', [scope]);
    const totals = await first(client, `SELECT COUNT(*) AS n,
      COALESCE(SUM(quantity) FILTER (WHERE type='receipt' AND (created_at AT TIME ZONE 'Asia/Shanghai')::date=(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date),0) AS "todayIn",
      COALESCE(SUM(quantity) FILTER (WHERE type='shipment' AND (created_at AT TIME ZONE 'Asia/Shanghai')::date=(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date),0) AS "todayOut"
      FROM documents WHERE scope=$1`, [scope]);
    const usableByProduct = new Map();
    for (const entry of stock) {
      if (entry.kind === 'storage' || entry.kind === 'staging') usableByProduct.set(entry.productId, (usableByProduct.get(entry.productId) ?? 0) + entry.quantity);
    }
    const stats = {
      totalUnits: stock.reduce((total, entry) => total + entry.quantity, 0),
      activeSkus: products.filter(product => product.active === 1).length,
      occupiedLocations: new Set(stock.filter(entry => entry.quantity > 0).map(entry => entry.locationId)).size,
      lowStockSkus: products.filter(product => product.active === 1 && (usableByProduct.get(product.id) ?? 0) < product.minStock).length,
      quarantineUnits: stock.filter(entry => entry.kind === 'quarantine' || entry.kind === 'returns').reduce((total, entry) => total + entry.quantity, 0),
      todayIn: totals.todayIn, todayOut: totals.todayOut, documentCount: totals.n,
    };
    return { mode, products, locations, stock, documents, movements, stats };
  }, { readOnly: true });
}

export async function upsertProducts(pool, scope, input, { single = false } = {}) {
  scope = scopeValue(scope);
  if (!Array.isArray(input) || input.length < 1 || input.length > 3000 || (single && input.length !== 1)) {
    throw new WarehouseError(single ? '一次只能新增或编辑一个商品。' : '商品导入需为 1–3,000 行。');
  }
  const used = new Set(), barcodes = new Set(), createdAt = new Date().toISOString();
  const incoming = input.map((value, index) => {
    const product = object(value, `第 ${index + 1} 行商品资料`);
    const sku = asText(product.sku, `第 ${index + 1} 行商家编码`, 100, true);
    if (used.has(sku)) throw new WarehouseError(`第 ${index + 1} 行商家编码「${sku}」在本批次重复。`);
    used.add(sku);
    const barcode = asText(product.barcode, `第 ${index + 1} 行条码`, 120) || null;
    if (barcode && barcodes.has(barcode)) throw new WarehouseError(`第 ${index + 1} 行条码在本批次重复。`);
    if (barcode) barcodes.add(barcode);
    return {
      id: randomUUID(), sku, name: asText(product.name, `第 ${index + 1} 行商品名称`, 120, true),
      style: asText(product.style, '款号', 100), color: asText(product.color, '颜色', 60), size: asText(product.size, '尺码', 40), barcode,
      min_stock: integer(product.minStock === undefined ? 5 : product.minStock, '预警数量'), created_at: createdAt,
      has_style: Object.hasOwn(product, 'style'), has_color: Object.hasOwn(product, 'color'), has_size: Object.hasOwn(product, 'size'),
      has_barcode: Object.hasOwn(product, 'barcode'), has_min_stock: Object.hasOwn(product, 'minStock'),
    };
  });
  const editingId = single && input[0].id !== undefined ? asText(input[0].id, '商品编号', 100, true) : null;
  const recordDefinition = `id text,sku text,name text,style text,color text,size text,barcode text,min_stock integer,created_at timestamptz,
    has_style boolean,has_color boolean,has_size boolean,has_barcode boolean,has_min_stock boolean`;
  return transaction(pool, async client => {
    // Catalog mutations are serialized per warehouse. Stock operations do not take this lock.
    // Existing product rows are always locked by id before changing or adding catalog records.
    await advisoryLock(client, ['warehouse-catalog', scope]);
    if (editingId) {
      const old = await first(client, 'SELECT id,sku FROM products WHERE scope=$1 AND id=$2 FOR UPDATE', [scope, editingId]);
      if (!old) throw new WarehouseError('商品不存在。', 404);
      if (old.sku !== incoming[0].sku) throw new WarehouseError('已建档的商家编码不能直接改写，请保留历史对应关系。');
    } else if (!single) {
      await client.query('SELECT id FROM products WHERE scope=$1 AND sku=ANY($2::text[]) ORDER BY id FOR UPDATE', [scope, incoming.map(product => product.sku)]);
    }
    const payload = JSON.stringify(incoming);
    if (!editingId) {
      await client.query(`INSERT INTO products (id,scope,sku,name,style,color,size,barcode,min_stock,active,created_at)
        SELECT id,$2,sku,name,style,color,size,barcode,min_stock,1,created_at FROM jsonb_to_recordset($1::jsonb) AS i(${recordDefinition}) ORDER BY sku
        ${single ? '' : 'ON CONFLICT ON CONSTRAINT products_scope_sku DO NOTHING'}`, [payload, scope]);
    }
    if (!single || editingId) {
      const parameters = [payload, scope];
      if (editingId) parameters.push(editingId);
      await client.query(`WITH incoming AS MATERIALIZED (SELECT * FROM jsonb_to_recordset($1::jsonb) AS i(${recordDefinition}))
        UPDATE products p SET name=i.name,
          style=CASE WHEN i.has_style THEN i.style ELSE p.style END,
          color=CASE WHEN i.has_color THEN i.color ELSE p.color END,
          size=CASE WHEN i.has_size THEN i.size ELSE p.size END,
          barcode=CASE WHEN i.has_barcode THEN i.barcode ELSE p.barcode END,
          min_stock=CASE WHEN i.has_min_stock THEN i.min_stock ELSE p.min_stock END
        FROM incoming i WHERE p.scope=$2 AND p.sku=i.sku${editingId ? ' AND p.id=$3' : ''}`, parameters);
    }
    return { ok: true, count: incoming.length };
  });
}

export async function upsertLocation(pool, scope, input) {
  scope = scopeValue(scope);
  object(input, '库位资料');
  const code = asText(input.code, '库位编号', 60, true), name = asText(input.name, '库位名称', 100, true);
  const zone = Object.hasOwn(input, 'zone') ? asText(input.zone, '分区', 80) : undefined;
  const kind = input.kind;
  if (kind !== undefined && !KINDS.has(kind)) throw new WarehouseError('库位类型无效。');
  const editingId = input.id !== undefined ? asText(input.id, '库位编号', 100, true) : null;
  return transaction(pool, async client => {
    if (editingId) {
      // Holding the parent location FOR UPDATE excludes all stock writers that hold FOR SHARE.
      const old = await first(client, 'SELECT id,code,kind,zone FROM locations WHERE scope=$1 AND id=$2 FOR UPDATE', [scope, editingId]);
      if (!old) throw new WarehouseError('库位不存在。', 404);
      if (old.code !== code) throw new WarehouseError('已建档的库位编号不能直接改写。');
      const nextKind = kind ?? old.kind;
      if (old.kind !== nextKind && await first(client, 'SELECT 1 FROM stock WHERE scope=$1 AND location_id=$2 AND quantity>0 LIMIT 1', [scope, editingId])) {
        throw new WarehouseError('库位有库存时不能改变类型，请先调拨库存。', 409);
      }
      await client.query('UPDATE locations SET name=$1,zone=$2,kind=$3 WHERE scope=$4 AND id=$5', [name, zone ?? old.zone, nextKind, scope, editingId]);
    } else {
      await client.query('INSERT INTO locations (id,scope,code,name,zone,kind,active) VALUES ($1,$2,$3,$4,$5,$6,1)', [randomUUID(), scope, code, name, zone ?? '', kind ?? 'storage']);
    }
    return { ok: true };
  });
}

export async function setActive(pool, scope, entity, entityId, active) {
  scope = scopeValue(scope);
  if (!['product', 'location'].includes(entity) || ![0, 1].includes(active)) throw new WarehouseError('停用参数无效。');
  entityId = asText(entityId, '记录编号', 100, true);
  const table = entity === 'product' ? 'products' : 'locations';
  const column = entity === 'product' ? 'product_id' : 'location_id';
  return transaction(pool, async client => {
    if (!await first(client, `SELECT id FROM ${table} WHERE scope=$1 AND id=$2 FOR UPDATE`, [scope, entityId])) throw new WarehouseError('记录不存在。', 404);
    if (active === 0 && await first(client, `SELECT 1 FROM stock WHERE scope=$1 AND ${column}=$2 AND quantity>0 LIMIT 1`, [scope, entityId])) {
      throw new WarehouseError('该记录仍有库存，请处理完库存后再停用。', 409);
    }
    await client.query(`UPDATE ${table} SET active=$1 WHERE scope=$2 AND id=$3`, [active, scope, entityId]);
    return { ok: true };
  });
}

export async function postDocument(pool, scope, actor, input) {
  scope = scopeValue(scope);
  object(input, '单据');
  object(actor, '操作员');
  const actorId = asText(actor.id, '操作员编号', 100, true), actorName = asText(actor.displayName, '操作员名称', 200, true);
  const type = input.type;
  if (!TYPES.has(type)) throw new WarehouseError('单据类型无效。');
  const reason = asText(input.reason, '业务原因', 100, true), note = asText(input.note, '备注', 1000), reference = asText(input.reference, '外部参考号', 100);
  const requestId = asText(input.requestId, '请求编号', 100, true);
  if (!Array.isArray(input.lines) || input.lines.length < 1 || input.lines.length > 200) throw new WarehouseError('每张单据需有 1–200 行明细。');
  const countKeys = new Set();
  const lines = input.lines.map((value, index) => {
    const line = object(value, `第 ${index + 1} 行单据明细`);
    const result = {
      productId: asText(line.productId, `第 ${index + 1} 行商品`, 100, true),
      locationId: asText(line.locationId, `第 ${index + 1} 行库位`, 100, true),
      ...(type === 'transfer' ? { targetLocationId: asText(line.targetLocationId, '目标库位', 100, true) } : {}),
      quantity: integer(line.quantity, `第 ${index + 1} 行${type === 'count' ? '实盘' : '操作'}数量`, type === 'count' ? 0 : 1),
      ...(type === 'count' ? { expectedVersion: integer(line.expectedVersion, '盘点账面版本', 0, MAX_SAFE) } : {}),
    };
    if (type === 'count') {
      const key = JSON.stringify([result.productId, result.locationId]);
      if (countKeys.has(key)) throw new WarehouseError('同一商品、同一库位不能在一张盘点单中重复。');
      countKeys.add(key);
    }
    return result;
  });
  const fingerprint = JSON.stringify({ type, reason, note, reference, lines });
  return transaction(pool, async client => {
    // A retry waits for the earlier request to commit or roll back before checking the result.
    await advisoryLock(client, ['warehouse-document', scope, requestId]);
    const previous = await first(client, 'SELECT id,number,fingerprint FROM documents WHERE scope=$1 AND request_id=$2', [scope, requestId]);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new WarehouseError('这次提交编号已用于不同内容，请重新打开表单。', 409);
      return { ok: true, id: previous.id, number: previous.number, replayed: true };
    }

    // Global lock order for every stock operation: product ids, location ids, then stock pairs.
    // Shared parent locks allow different stock rows to progress concurrently while excluding
    // product deactivation, location deactivation, and location type changes.
    const productIds = [...new Set(lines.map(line => line.productId))];
    const locationIds = [...new Set(lines.flatMap(line => [line.locationId, ...(line.targetLocationId ? [line.targetLocationId] : [])]))];
    const products = await rows(client, PRODUCT_SQL + ' AND p.id=ANY($2::text[]) ORDER BY p.id FOR SHARE', [scope, productIds]);
    const locations = await rows(client, LOCATION_SQL + ' AND l.id=ANY($2::text[]) ORDER BY l.id FOR SHARE', [scope, locationIds]);
    const pMap = new Map(products.map(product => [product.id, product]));
    const lMap = new Map(locations.map(location => [location.id, location]));
    const deltas = new Map(), packed = [];
    const add = (product, location, delta, outgoing = 0, count = null, expectedVersion = null) => {
      const key = JSON.stringify([product.id, location.id]);
      const entry = deltas.get(key) ?? {
        id: randomUUID(), product_id: product.id, location_id: location.id,
        delta: 0, outgoing: 0, count, expectedVersion,
        sku: product.sku, name: product.name, color: product.color, size: product.size, location_code: location.code,
      };
      entry.delta += delta;
      entry.outgoing += outgoing;
      deltas.set(key, entry);
    };
    for (const line of lines) {
      const product = pMap.get(line.productId), location = lMap.get(line.locationId), target = lMap.get(line.targetLocationId);
      if (!product || !location || product.active !== 1 || location.active !== 1) throw new WarehouseError('明细中的商品或库位不存在或已停用，请刷新后检查。', 409);
      if (type === 'shipment' && ['quarantine', 'returns'].includes(location.kind)) throw new WarehouseError(`${location.code} 为待检/隔离库位，请验收并调拨到正常库位后出库。`);
      if (type === 'transfer' && (!target || target.active !== 1 || target.id === location.id)) throw new WarehouseError('调拨目标必须是另一个启用的库位。');
      if (type === 'count') add(product, location, 0, 0, line.quantity, line.expectedVersion);
      else {
        add(product, location, type === 'receipt' ? line.quantity : -line.quantity, type === 'receipt' ? 0 : line.quantity);
        if (type === 'transfer') add(product, target, line.quantity);
      }
      packed.push({ ...line, sku: product.sku, name: product.name, color: product.color, size: product.size, locationCode: location.code, ...(target ? { targetLocationCode: target.code } : {}) });
    }

    const pairs = JSON.stringify([...deltas.values()].map(entry => ({ product_id: entry.product_id, location_id: entry.location_id })));
    await client.query(`INSERT INTO stock (scope,product_id,location_id,quantity,version)
      SELECT $1,product_id,location_id,0,0 FROM jsonb_to_recordset($2::jsonb) AS i(product_id text,location_id text)
      ORDER BY product_id,location_id ON CONFLICT (scope,product_id,location_id) DO NOTHING`, [scope, pairs]);
    const balances = await rows(client, `SELECT s.product_id,s.location_id,s.quantity,s.version FROM stock s
      JOIN jsonb_to_recordset($2::jsonb) AS i(product_id text,location_id text) ON i.product_id=s.product_id AND i.location_id=s.location_id
      WHERE s.scope=$1 ORDER BY s.product_id,s.location_id FOR UPDATE OF s`, [scope, pairs]);
    if (balances.length !== deltas.size) throw new WarehouseError('库存记录不完整，整张单据未记账，请联系管理员。', 500);
    const movements = balances.map(balance => {
      const entry = deltas.get(JSON.stringify([balance.product_id, balance.location_id]));
      if (type === 'count' && balance.version !== entry.expectedVersion) throw new WarehouseError('盘点期间库存已变化，整张盘点单未记账，请刷新后重新盘点。', 409);
      if (balance.quantity < entry.outgoing) throw new WarehouseError(`${entry.sku} 在 ${entry.location_code} 的库存不足，整张单据未记账。`, 409);
      const balanceAfter = type === 'count' ? entry.count : balance.quantity + entry.delta;
      if (!Number.isSafeInteger(balanceAfter) || balanceAfter < 0 || balanceAfter > MAX_SAFE || balance.version >= MAX_SAFE) throw new WarehouseError('累计库存或版本超出允许范围，整张单据未记账。', 409);
      return { ...entry, delta: balanceAfter - balance.quantity, balance_after: balanceAfter };
    });

    const documentId = randomUUID(), createdAt = new Date().toISOString();
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()).replaceAll('-', '');
    const number = { receipt: 'RK', shipment: 'CK', transfer: 'DB', count: 'PD' }[type] + day + '-' + documentId.replaceAll('-', '').slice(0, 12).toUpperCase();
    await client.query(`INSERT INTO documents (id,scope,number,type,reason,note,reference,actor,actor_id,created_at,quantity,lines_json,request_id,fingerprint)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14)`,
    [documentId, scope, number, type, reason, note, reference, actorName, actorId, createdAt, lines.reduce((sum, line) => sum + line.quantity, 0), JSON.stringify(packed), requestId, fingerprint]);
    const payload = JSON.stringify(movements);
    const inserted = await client.query(`INSERT INTO movements (id,scope,document_id,product_id,location_id,delta,balance_after,sku,name,color,size,location_code,created_at)
      SELECT id,$1,$2,product_id,location_id,delta,balance_after,sku,name,color,size,location_code,$3
      FROM jsonb_to_recordset($4::jsonb) AS i(id text,product_id text,location_id text,delta bigint,balance_after bigint,sku text,name text,color text,size text,location_code text)
      ORDER BY product_id,location_id`, [scope, documentId, createdAt, payload]);
    const updated = await client.query(`UPDATE stock s SET quantity=i.balance_after,version=s.version+1
      FROM jsonb_to_recordset($2::jsonb) AS i(product_id text,location_id text,balance_after bigint)
      WHERE s.scope=$1 AND s.product_id=i.product_id AND s.location_id=i.location_id`, [scope, payload]);
    if (inserted.rowCount !== movements.length || updated.rowCount !== movements.length) throw new WarehouseError('库存写入数量不一致，整张单据已回滚。', 500);
    return { ok: true, id: documentId, number, replayed: false };
  });
}

export async function getHistory(pool, scope, { view = 'ledger', q = '', type = '', offset = 0, limit = 50 } = {}) {
  scope = scopeValue(scope);
  if (!['ledger', 'documents'].includes(view)) throw new WarehouseError('查询类型无效。');
  const search = asText(q, '搜索内容', 100);
  offset = integer(offset, '分页位置', 0, 10000000);
  limit = integer(limit, '每页条数', 1, 200);
  if (type && !TYPES.has(type)) throw new WarehouseError('业务类型无效。');
  const ledger = view === 'ledger', parameters = [scope];
  let filter = '';
  if (search) {
    parameters.push('%' + search.replace(/[!%_]/g, '!$&') + '%');
    const fields = ledger ? ['m.sku', 'm.name', 'd.number'] : ['d.number', 'd.reference', 'd.reason'];
    filter += ' AND (' + fields.map(field => `${field} ILIKE $${parameters.length} ESCAPE '!'`).join(' OR ') + ')';
  }
  if (type) { parameters.push(type); filter += ` AND d.type=$${parameters.length}`; }
  const from = ledger ? 'movements m JOIN documents d ON d.scope=m.scope AND d.id=m.document_id WHERE m.scope=$1' : 'documents d WHERE d.scope=$1';
  return transaction(pool, async client => {
    const list = await rows(client, (ledger ? LEDGER_SQL : DOC_SQL) + filter + (ledger ? ' ORDER BY m.created_at DESC,m.id DESC' : ' ORDER BY d.created_at DESC,d.id DESC') + ` LIMIT $${parameters.length + 1} OFFSET $${parameters.length + 2}`, [...parameters, limit, offset]);
    const count = await first(client, 'SELECT COUNT(*) AS total FROM ' + from + filter, parameters);
    return { rows: ledger ? list : list.map(documentRow), total: count.total };
  }, { readOnly: true });
}

export async function exportData(pool, scope, type) {
  scope = scopeValue(scope);
  if (type === 'products') return transaction(pool, client => rows(client, PRODUCT_SQL + ' ORDER BY p.sku', [scope]), { readOnly: true });
  if (type === 'stock') return transaction(pool, client => rows(client, STOCK_SQL + ' ORDER BY p.sku,l.code', [scope]), { readOnly: true });
  if (type === 'ledger') return transaction(pool, client => rows(client, LEDGER_SQL + ' ORDER BY m.created_at DESC,m.id DESC', [scope]), { readOnly: true });
  if (type === 'backup') {
    return transaction(pool, async client => {
      const data = {};
      for (const table of ['products', 'locations', 'stock', 'documents', 'movements']) {
        const order = table === 'stock' ? 'product_id,location_id' : 'id';
        data[table] = (await rows(client, `SELECT * FROM ${table} WHERE scope=$1 ORDER BY ${order}`, [scope])).map(({ scope: unusedScope, ...row }) => row);
      }
      return { format: 'cangxu-wms-backup', version: 2, database: 'postgresql', exportedAt: new Date().toISOString(), timezone: 'Asia/Shanghai', data };
    }, { readOnly: true });
  }
  throw new WarehouseError('导出类型无效。');
}

export async function seedDemo(pool, scope, actor) {
  scope = scopeValue(scope);
  if (!scope.endsWith(':demo')) throw new WarehouseError('示例只能写入演示仓库。');
  if (await first(pool, 'SELECT id FROM documents WHERE scope=$1 AND request_id=$2', [scope, 'demo-out-v1'])) return { ok: true, existing: true };
  const styles = [['TS101', '棉感圆领短袖', '黑色'], ['TS102', '棉感圆领短袖', '奶白'], ['SH201', '休闲牛津衬衫', '雾蓝'], ['PT301', '直筒休闲长裤', '炭灰'], ['KN401', '轻薄针织开衫', '浅灰'], ['DR501', '法式收腰连衣裙', '藏青']];
  const products = styles.flatMap(([style, name, color], index) => ['S', 'M', 'L', 'XL'].map(size => ({ sku: `${style}-${['BK', 'WH', 'BL', 'GY', 'LG', 'NV'][index]}-${size}`, name, style, color, size, minStock: 10, barcode: null })));
  await upsertProducts(pool, scope, products);
  const locations = [
    { code: 'A-01-01', name: 'A 区一排一层', zone: '成衣区', kind: 'storage' },
    { code: 'A-01-02', name: 'A 区一排二层', zone: '成衣区', kind: 'storage' },
    { code: 'B-01-01', name: 'B 区一排一层', zone: '裤装区', kind: 'storage' },
    { code: 'WAIT-01', name: '打包待发区', zone: '作业区', kind: 'staging' },
    { code: 'QC-01', name: '退货待检区', zone: '质检区', kind: 'returns' },
    { code: 'HOLD-01', name: '次品隔离区', zone: '质检区', kind: 'quarantine' },
  ];
  for (const location of locations) {
    if (!await first(pool, 'SELECT id FROM locations WHERE scope=$1 AND code=$2', [scope, location.code])) {
      try { await upsertLocation(pool, scope, location); }
      catch (error) { if (!await first(pool, 'SELECT id FROM locations WHERE scope=$1 AND code=$2', [scope, location.code])) throw error; }
    }
  }
  const savedProducts = await rows(pool, PRODUCT_SQL + ' AND p.sku=ANY($2::text[]) ORDER BY p.sku', [scope, products.map(product => product.sku)]);
  const savedLocations = await rows(pool, LOCATION_SQL + ' AND l.code=ANY($2::text[]) ORDER BY l.code', [scope, ['A-01-01', 'A-01-02', 'B-01-01']]);
  const lines = savedProducts.map((product, index) => ({ productId: product.id, locationId: savedLocations[index % 3].id, quantity: [64, 82, 8, 36, 54, 29, 3, 72][index % 8] }));
  await postDocument(pool, scope, actor, { type: 'receipt', reason: '演示期初库存', note: '虚构示例，仅供体验流程。', reference: 'DEMO-OPENING', requestId: 'demo-opening-v1', lines });
  await postDocument(pool, scope, actor, { type: 'shipment', reason: '演示销售出库', note: '虚构出库示例。', reference: 'DEMO-OUT-001', requestId: 'demo-out-v1', lines: lines.slice(0, 2).map(line => ({ ...line, quantity: 5 })) });
  return { ok: true };
}
