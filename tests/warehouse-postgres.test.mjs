import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const databaseUrl = process.env.TEST_DATABASE_URL;
const ACTOR = { id: 'test-user', displayName: '测试操作员' };
const productInput = (sku, extra = {}) => ({ sku, name: '棉感短袖', style: 'TS001', color: '黑色', size: 'M', minStock: 3, ...extra });

// This suite always uses an actual PostgreSQL server, never an in-memory substitute.
// It creates and drops only its own randomly named schema in TEST_DATABASE_URL.
test('warehouse engine against real PostgreSQL', {
  skip: databaseUrl ? false : 'Set TEST_DATABASE_URL to a disposable PostgreSQL database with CREATE SCHEMA permission.',
  timeout: 120_000,
}, async t => {
  const { Pool } = await import('pg');
  const engine = await import('../lib/warehouse.mjs');
  const { WarehouseError, getSnapshot, upsertProducts, upsertLocation, setActive, postDocument, getHistory, exportData, seedDemo } = engine;
  const isError = status => error => error instanceof WarehouseError && error.status === status;
  const schema = `wms_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: databaseUrl, max: 2, application_name: `${schema}_admin` });
  let pool;
  let created = false;
  t.after(async () => {
    if (pool) await pool.end();
    try { if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); }
    finally { await admin.end(); }
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  created = true;
  pool = new Pool({
    connectionString: databaseUrl,
    max: 24,
    application_name: schema,
    options: `-c search_path=${schema},public -c statement_timeout=15000 -c lock_timeout=10000`,
  });
  await pool.query(await readFile(new URL('../db/migrations/002_warehouse.sql', import.meta.url), 'utf8'));
  const server = await pool.query('SELECT version() AS version');
  assert.match(server.rows[0].version, /PostgreSQL/);
  t.diagnostic(`Testing ${server.rows[0].version.split(' on ')[0]} in an isolated temporary schema.`);

  async function fixture() {
    const scope = `test-warehouse-${randomUUID()}:live`;
    await upsertProducts(pool, scope, [productInput('000123'), productInput('000124', { size: 'L' })]);
    for (const [code, kind] of [['A-01', 'storage'], ['A-02', 'storage'], ['WAIT', 'staging'], ['QC', 'returns'], ['HOLD', 'quarantine']]) {
      await upsertLocation(pool, scope, { code, name: code, zone: '测试区', kind });
    }
    const initial = await getSnapshot(pool, scope);
    const products = Object.fromEntries(initial.products.map(product => [product.sku, product]));
    const locations = Object.fromEntries(initial.locations.map(location => [location.code, location]));
    return {
      scope, products, locations,
      line: (sku, code, quantity, extra = {}) => ({ productId: products[sku].id, locationId: locations[code].id, quantity, ...extra }),
      input: (type, lines, extra = {}) => ({ type, reason: '测试业务', reference: '', note: '', requestId: randomUUID(), lines, ...extra }),
      post: input => postDocument(pool, scope, ACTOR, input),
      snapshot: () => getSnapshot(pool, scope),
    };
  }

  async function state(scope) {
    const backup = await exportData(pool, scope, 'backup');
    return Object.fromEntries(Object.entries(backup.data).map(([name, rows]) => [name,
      [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ]));
  }

  async function stockRow(f, sku = '000123', locationCode = 'A-01') {
    return (await f.snapshot()).stock.find(row => row.sku === sku && row.locationCode === locationCode);
  }

  async function assertReconciles(scope) {
    const result = await pool.query(`SELECT s.product_id,s.location_id,s.quantity,COALESCE(SUM(m.delta),0) AS from_ledger
      FROM stock s LEFT JOIN movements m ON m.scope=s.scope AND m.product_id=s.product_id AND m.location_id=s.location_id
      WHERE s.scope=$1 GROUP BY s.product_id,s.location_id,s.quantity HAVING s.quantity<>COALESCE(SUM(m.delta),0)`, [scope]);
    assert.deepEqual(result.rows, [], 'Every balance must equal the sum of its immutable ledger entries');
    assert.equal(Number((await pool.query('SELECT count(*) AS n FROM stock WHERE scope=$1 AND quantity<0', [scope])).rows[0].n), 0);
    const mismatch = await pool.query(`SELECT m.id FROM movements m JOIN documents d ON d.id=m.document_id
      JOIN products p ON p.id=m.product_id JOIN locations l ON l.id=m.location_id
      WHERE m.scope=$1 AND (d.scope<>m.scope OR p.scope<>m.scope OR l.scope<>m.scope)`, [scope]);
    assert.deepEqual(mismatch.rows, []);
  }

  await t.test('last-unit competition commits exactly one shipment and records the stable actor ID', async () => {
    const f = await fixture();
    await f.post(f.input('receipt', [f.line('000123', 'A-01', 5)]));
    const outcomes = await Promise.allSettled([
      f.post(f.input('shipment', [f.line('000123', 'A-01', 4)])),
      f.post(f.input('shipment', [f.line('000123', 'A-01', 4)])),
    ]);
    assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
    assert.ok(isError(409)(outcomes.find(outcome => outcome.status === 'rejected').reason));
    assert.equal((await stockRow(f)).quantity, 1);
    assert.equal((await f.snapshot()).stats.documentCount, 2);
    const actors = await pool.query('SELECT actor,actor_id FROM documents WHERE scope=$1', [f.scope]);
    assert.ok(actors.rows.every(row => row.actor === ACTOR.displayName && row.actor_id === ACTOR.id));
    await assertReconciles(f.scope);
  });

  await t.test('twenty concurrent shipments compete for ten units with exactly ten successful postings', async () => {
    const f = await fixture();
    await f.post(f.input('receipt', [f.line('000123', 'A-01', 10)]));
    const outcomes = await Promise.allSettled(Array.from({ length: 20 }, () =>
      f.post(f.input('shipment', [f.line('000123', 'A-01', 1)])),
    ));
    const successful = outcomes.filter(outcome => outcome.status === 'fulfilled');
    const rejected = outcomes.filter(outcome => outcome.status === 'rejected');
    assert.equal(successful.length, 10);
    assert.equal(rejected.length, 10);
    assert.ok(rejected.every(outcome => isError(409)(outcome.reason)));
    assert.equal(new Set(successful.map(outcome => outcome.value.id)).size, 10);
    const snapshot = await f.snapshot();
    assert.equal((await stockRow(f)).quantity, 0);
    assert.equal(snapshot.stats.documentCount, 11);
    assert.equal(snapshot.movements.length, 11);
    assert.equal((await getHistory(pool, f.scope, { view: 'ledger' })).total, 11);
    await assertReconciles(f.scope);
  });

  await t.test('opposite transfers with reversed product order both complete and preserve inventory', async () => {
    const f = await fixture();
    await f.post(f.input('receipt', ['000123', '000124'].flatMap(sku => [f.line(sku, 'A-01', 10), f.line(sku, 'A-02', 10)])));
    await Promise.all([
      f.post(f.input('transfer', [
        f.line('000123', 'A-01', 8, { targetLocationId: f.locations['A-02'].id }),
        f.line('000124', 'A-02', 8, { targetLocationId: f.locations['A-01'].id }),
      ])),
      f.post(f.input('transfer', [
        f.line('000124', 'A-01', 7, { targetLocationId: f.locations['A-02'].id }),
        f.line('000123', 'A-02', 7, { targetLocationId: f.locations['A-01'].id }),
      ])),
    ]);
    assert.equal((await stockRow(f, '000123', 'A-01')).quantity, 9);
    assert.equal((await stockRow(f, '000123', 'A-02')).quantity, 11);
    assert.equal((await stockRow(f, '000124', 'A-01')).quantity, 11);
    assert.equal((await stockRow(f, '000124', 'A-02')).quantity, 9);
    assert.equal((await f.snapshot()).stats.totalUnits, 40);
    const net = await pool.query(`SELECT d.id,SUM(m.delta) AS delta FROM documents d JOIN movements m ON m.document_id=d.id
      WHERE d.scope=$1 AND d.type='transfer' GROUP BY d.id`, [f.scope]);
    assert.equal(net.rows.length, 2);
    assert.ok(net.rows.every(row => Number(row.delta) === 0));
    await assertReconciles(f.scope);
  });

  await t.test('concurrent identical request IDs replay once; changed payloads conflict without a second posting', async () => {
    const f = await fixture();
    const input = f.input('receipt', [f.line('000123', 'A-01', 5)]);
    const [a, b] = await Promise.all([f.post(input), f.post(structuredClone(input))]);
    assert.equal(a.id, b.id);
    assert.equal([a, b].filter(result => result.replayed).length, 1);
    const replay = await f.post(input);
    assert.equal(replay.id, a.id);
    assert.equal(replay.replayed, true);
    const before = await state(f.scope);
    await assert.rejects(f.post({ ...input, lines: [f.line('000123', 'A-01', 7)] }), isError(409));
    assert.deepEqual(await state(f.scope), before);

    const competing = f.input('receipt', [f.line('000123', 'A-01', 2)]);
    const outcomes = await Promise.allSettled([
      f.post(competing), f.post({ ...competing, lines: [f.line('000123', 'A-01', 3)] }),
    ]);
    assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
    assert.ok(isError(409)(outcomes.find(outcome => outcome.status === 'rejected').reason));
    assert.equal((await stockRow(f)).quantity, outcomes[0].status === 'fulfilled' ? 7 : 8);
    assert.equal((await f.snapshot()).stats.documentCount, 2);
    await assertReconciles(f.scope);
  });

  await t.test('multi-line shortage rolls back the whole document, including duplicate source lines', async () => {
    const f = await fixture();
    await f.post(f.input('receipt', [f.line('000123', 'A-01', 5), f.line('000124', 'A-01', 1)]));
    const before = await state(f.scope);
    await assert.rejects(f.post(f.input('shipment', [f.line('000123', 'A-01', 3), f.line('000124', 'A-01', 2)])), isError(409));
    assert.deepEqual(await state(f.scope), before);
    await assert.rejects(f.post(f.input('shipment', [f.line('000123', 'A-01', 3), f.line('000123', 'A-01', 3)])), isError(409));
    assert.deepEqual(await state(f.scope), before);
    // A real server-side error must also undo document/ledger/stock changes.
    await pool.query(`CREATE FUNCTION wms_test_fail_movement() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.scope=TG_ARGV[0] AND NEW.sku='000124' AND NEW.delta<0 THEN
          RAISE EXCEPTION 'Injected inventory transaction failure' USING ERRCODE='P0001';
        END IF;
        RETURN NEW;
      END $$`);
    await pool.query(`CREATE TRIGGER wms_test_fail_movement BEFORE INSERT ON movements
      FOR EACH ROW EXECUTE FUNCTION wms_test_fail_movement('${f.scope}')`);
    try {
      await assert.rejects(f.post(f.input('shipment', [f.line('000123', 'A-01', 1), f.line('000124', 'A-01', 1)])), isError(500));
      assert.deepEqual(await state(f.scope), before);
    } finally {
      await pool.query('DROP TRIGGER wms_test_fail_movement ON movements');
      await pool.query('DROP FUNCTION wms_test_fail_movement()');
    }
    await assertReconciles(f.scope);
  });

  await t.test('stale stocktake versions reject all lines; real zero counts work and blanks do not', async () => {
    const f = await fixture();
    await f.post(f.input('receipt', [f.line('000123', 'A-01', 10), f.line('000124', 'A-01', 3)]));
    const oldA = await stockRow(f);
    const oldB = await stockRow(f, '000124');
    await f.post(f.input('shipment', [f.line('000123', 'A-01', 2)]));
    const before = await state(f.scope);
    await assert.rejects(f.post(f.input('count', [
      f.line('000124', 'A-01', 1, { expectedVersion: oldB.version }),
      f.line('000123', 'A-01', 10, { expectedVersion: oldA.version }),
    ])), isError(409));
    assert.deepEqual(await state(f.scope), before);
    const current = await stockRow(f);
    for (const quantity of ['', '0', null, undefined, -1, 1.5, Number.NaN]) {
      await assert.rejects(f.post(f.input('count', [f.line('000123', 'A-01', quantity, { expectedVersion: current.version })])), isError(400));
    }
    assert.deepEqual(await state(f.scope), before);
    const counted = await f.post(f.input('count', [f.line('000123', 'A-01', 0, { expectedVersion: current.version })]));
    assert.equal((await stockRow(f)).quantity, 0);
    const movement = await pool.query('SELECT delta,balance_after FROM movements WHERE document_id=$1', [counted.id]);
    assert.equal(Number(movement.rows[0].delta), -8);
    assert.equal(Number(movement.rows[0].balance_after), 0);
    await assertReconciles(f.scope);
  });

  await t.test('returns and quarantined stock cannot ship until a deliberate transfer to a normal location', async () => {
    const f = await fixture();
    await f.post(f.input('receipt', [f.line('000123', 'QC', 2), f.line('000123', 'HOLD', 3)]));
    const before = await state(f.scope);
    for (const code of ['QC', 'HOLD']) {
      await assert.rejects(f.post(f.input('shipment', [f.line('000123', code, 1)])), error => error instanceof WarehouseError && [400, 409].includes(error.status));
    }
    assert.deepEqual(await state(f.scope), before);
    await f.post(f.input('transfer', [f.line('000123', 'QC', 2, { targetLocationId: f.locations['A-01'].id })], { reason: '验收合格后归位' }));
    await f.post(f.input('shipment', [f.line('000123', 'A-01', 2)]));
    assert.equal((await f.snapshot()).stats.totalUnits, 3);
    assert.equal((await f.snapshot()).stats.quarantineUnits, 3);
    await assertReconciles(f.scope);
  });

  await t.test('scope isolation applies to inventory, entity edits, history and exports', async () => {
    const f = await fixture();
    const other = await fixture();
    await other.post(other.input('receipt', [other.line('000123', 'A-01', 7)]));
    const before = await state(f.scope);
    const otherBefore = await state(other.scope);
    await assert.rejects(f.post(f.input('receipt', [other.line('000123', 'A-01', 1)])), error => error instanceof WarehouseError && [404, 409].includes(error.status));
    await assert.rejects(f.post(f.input('transfer', [f.line('000123', 'A-01', 1, { targetLocationId: other.locations['A-01'].id })])), error => error instanceof WarehouseError && [400, 404, 409].includes(error.status));
    await assert.rejects(setActive(pool, f.scope, 'product', other.products['000123'].id, 0), isError(404));
    await assert.rejects(upsertProducts(pool, f.scope, [productInput('000123', { id: other.products['000123'].id })], { single: true }), isError(404));
    await assert.rejects(upsertLocation(pool, f.scope, { id: other.locations['A-01'].id, code: 'A-01', name: '不得修改', kind: 'storage' }), isError(404));
    assert.deepEqual(await state(f.scope), before);
    assert.deepEqual(await state(other.scope), otherBefore);
    assert.equal((await f.snapshot()).stats.totalUnits, 0);
    assert.equal((await getHistory(pool, f.scope)).total, 0);
    assert.deepEqual(await exportData(pool, f.scope, 'ledger'), []);
    assert.equal((await getHistory(pool, other.scope)).total, 1);
    await assertReconciles(other.scope);
  });

  await t.test('stocked entities cannot be disabled; concurrent receipt/disable cannot leave inactive stock', async () => {
    for (const entity of ['product', 'location']) {
      const f = await fixture();
      const entityId = entity === 'product' ? f.products['000123'].id : f.locations['A-01'].id;
      const outcomes = await Promise.allSettled([
        f.post(f.input('receipt', [f.line('000123', 'A-01', 5)])),
        setActive(pool, f.scope, entity, entityId, 0),
      ]);
      assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
      assert.ok(isError(409)(outcomes.find(outcome => outcome.status === 'rejected').reason));
      const snapshot = await f.snapshot();
      const record = (entity === 'product' ? snapshot.products : snapshot.locations).find(row => row.id === entityId);
      if (outcomes[0].status === 'fulfilled') {
        assert.equal(record.active, 1);
        assert.equal(snapshot.stats.totalUnits, 5);
        await assert.rejects(setActive(pool, f.scope, entity, entityId, 0), isError(409));
      } else {
        assert.equal(record.active, 0);
        assert.equal(snapshot.stats.totalUnits, 0);
        await assert.rejects(f.post(f.input('receipt', [f.line('000123', 'A-01', 1)])), isError(409));
      }
      await assertReconciles(f.scope);
    }
  });

  await t.test('location type changes serialize with receipt and reject changes to stocked locations', async () => {
    const f = await fixture();
    const location = f.locations['A-01'];
    const outcomes = await Promise.allSettled([
      f.post(f.input('receipt', [f.line('000123', 'A-01', 5)])),
      upsertLocation(pool, f.scope, { ...location, name: '待检库位', kind: 'quarantine' }),
    ]);
    assert.equal(outcomes[0].status, 'fulfilled', outcomes[0].reason?.message);
    const snapshot = await f.snapshot();
    const saved = snapshot.locations.find(row => row.id === location.id);
    assert.equal(snapshot.stats.totalUnits, 5);
    if (outcomes[1].status === 'fulfilled') assert.equal(saved.kind, 'quarantine');
    else {
      assert.ok(isError(409)(outcomes[1].reason));
      assert.equal(saved.kind, 'storage');
    }
    const opposite = saved.kind === 'storage' ? 'quarantine' : 'storage';
    await assert.rejects(upsertLocation(pool, f.scope, { ...saved, kind: opposite }), isError(409));
    await upsertLocation(pool, f.scope, { ...saved, name: '允许正常改名' });
    await assertReconciles(f.scope);
  });

  await t.test('2,000-SKU import is repeatable and preserves stock, identities, and omitted metadata', async () => {
    const f = await fixture();
    await f.post(f.input('receipt', [f.line('000123', 'A-01', 17), f.line('000124', 'A-02', 9)]));
    const before = await state(f.scope);
    const products = Array.from({ length: 2000 }, (_, index) => productInput(String(index).padStart(6, '0'), {
      style: `STYLE-${String(Math.floor(index / 8)).padStart(4, '0')}`,
      color: index % 8 < 4 ? '黑色' : '白色', size: ['S', 'M', 'L', 'XL'][index % 4], barcode: '',
    }));
    assert.equal((await upsertProducts(pool, f.scope, products)).count, 2000);
    const first = await state(f.scope);
    assert.equal(first.products.length, 2000);
    assert.equal(first.products.find(product => product.sku === '000123').id, f.products['000123'].id);
    assert.ok(first.products.some(product => product.sku === '000000'));
    assert.ok(first.products.some(product => product.sku === '001999'));
    assert.deepEqual(first.stock, before.stock);
    assert.deepEqual(first.documents, before.documents);
    assert.deepEqual(first.movements, before.movements);
    await upsertProducts(pool, f.scope, products);
    assert.deepEqual(await state(f.scope), first);
    await upsertProducts(pool, f.scope, [productInput('000123', { style: 'KEEP', color: '藏青', size: 'XL', barcode: '00098765', minStock: 17 })]);
    const established = (await f.snapshot()).products.find(product => product.sku === '000123');
    await upsertProducts(pool, f.scope, [{ sku: '000123', name: '仅改名称' }]);
    const partial = (await f.snapshot()).products.find(product => product.sku === '000123');
    assert.deepEqual(partial, { ...established, name: '仅改名称' });
    await upsertProducts(pool, f.scope, [{ sku: '000123', name: '清空可选项', style: '', color: '', size: '', barcode: '', minStock: 0 }]);
    const cleared = (await f.snapshot()).products.find(product => product.sku === '000123');
    assert.equal(cleared.style, '');
    assert.equal(cleared.color, '');
    assert.equal(cleared.size, '');
    assert.equal(cleared.barcode, null);
    assert.equal(cleared.minStock, 0);
    await assert.rejects(upsertProducts(pool, f.scope, [{ sku: '000123', name: '不得写入', minStock: null }]), isError(400));
    assert.equal((await f.snapshot()).stats.totalUnits, 26);
    await assertReconciles(f.scope);
  });

  await t.test('concurrent single creation permits one winner without overwriting it; invalid imports are atomic', async () => {
    const f = await fixture();
    const candidates = [
      productInput('RACE-0001', { name: '第一份', style: 'A', barcode: '00000A', minStock: 7 }),
      productInput('RACE-0001', { name: '第二份', style: 'B', barcode: '00000B', minStock: 11 }),
    ];
    const outcomes = await Promise.allSettled(candidates.map(candidate => upsertProducts(pool, f.scope, [candidate], { single: true })));
    assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
    assert.ok(isError(409)(outcomes.find(outcome => outcome.status === 'rejected').reason));
    const winner = candidates[outcomes.findIndex(outcome => outcome.status === 'fulfilled')];
    const saved = (await f.snapshot()).products.filter(product => product.sku === 'RACE-0001');
    assert.equal(saved.length, 1);
    for (const field of ['sku', 'name', 'style', 'color', 'size', 'barcode', 'minStock']) assert.equal(saved[0][field], winner[field]);
    const before = await state(f.scope);
    await assert.rejects(upsertProducts(pool, f.scope, [productInput('NEW'), productInput('NEW')]), isError(400));
    await assert.rejects(upsertProducts(pool, f.scope, [productInput(123)]), isError(400));
    await assert.rejects(upsertProducts(pool, f.scope, [productInput('NEW'), productInput('000124', { barcode: winner.barcode })]), isError(409));
    assert.deepEqual(await state(f.scope), before);
  });

  await t.test('history filters keep totals and pages consistent and treat percent/underscore literally', async () => {
    const f = await fixture();
    await upsertProducts(pool, f.scope, ['RATE%_M', 'RATEABM', 'RATE%XM', 'RATEA_M'].map(sku => productInput(sku)));
    const ids = Object.fromEntries((await f.snapshot()).products.map(product => [product.sku, product.id]));
    const line = (sku, quantity = 5) => ({ productId: ids[sku], locationId: f.locations['A-01'].id, quantity });
    await f.post(f.input('receipt', [line('RATE%_M'), line('RATEABM')], { reference: 'PO%_A' }));
    await f.post(f.input('receipt', [line('RATE%XM')], { reference: 'PO%XA' }));
    await f.post(f.input('receipt', [line('RATEA_M')], { reference: 'POA_A' }));
    await f.post(f.input('shipment', [line('RATE%_M', 1)], { reference: 'OUT%_1' }));
    await f.post(f.input('shipment', [line('RATE%_M', 1)], { reference: 'OUT%_2' }));
    await f.post(f.input('shipment', [line('RATEABM', 1)], { reference: 'OUTAB3' }));
    for (const view of ['ledger', 'documents']) {
      const all = await getHistory(pool, f.scope, { view, type: 'shipment' });
      assert.equal(all.total, 3);
      assert.equal(all.rows.length, 3);
      const ids = [];
      for (let offset = 0; offset < 3; offset++) {
        const page = await getHistory(pool, f.scope, { view, type: 'shipment', offset, limit: 1 });
        assert.equal(page.total, 3);
        assert.equal(page.rows.length, 1);
        assert.equal(page.rows[0].type, 'shipment');
        ids.push(page.rows[0].id);
      }
      assert.deepEqual(ids, all.rows.map(row => row.id));
      const end = await getHistory(pool, f.scope, { view, type: 'shipment', offset: 3, limit: 1 });
      assert.equal(end.total, 3);
      assert.deepEqual(end.rows, []);
      for (const [q, expected] of [['%', 2], ['_', 2], ['%_', 1]]) {
        const result = await getHistory(pool, f.scope, { view, type: 'receipt', q });
        assert.equal(result.total, expected);
        assert.equal(result.rows.length, expected);
      }
    }
  });

  await t.test('demo initialization recovers a partial setup and stays separate from live inventory', async () => {
    const f = await fixture();
    const demoScope = f.scope.replace(/:live$/, ':demo');
    await upsertProducts(pool, demoScope, [productInput('TS101-BK-S', { style: 'TS101', size: 'S' })]);
    await upsertLocation(pool, demoScope, { code: 'A-01-01', name: '已有演示库位', zone: '成衣区', kind: 'storage' });
    await assert.rejects(seedDemo(pool, f.scope, ACTOR), isError(400));
    await seedDemo(pool, demoScope, ACTOR);
    const first = await state(demoScope);
    assert.equal(first.products.length, 24);
    assert.equal(first.locations.length, 6);
    assert.equal(first.documents.length, 2);
    await seedDemo(pool, demoScope, ACTOR);
    assert.deepEqual(await state(demoScope), first);
    assert.equal((await f.snapshot()).stats.totalUnits, 0);
    await assertReconciles(demoScope);
  });
});
