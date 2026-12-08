import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import vm from 'node:vm';

// Offline contract test (Node 24+): native Expo and Axios are replaced by a
// synchronous SQLite binding and a fake PDV. No app configuration or HTTP is used.
const paths = {
  db: 'src/data/storage/localDb.ts',
  adapter: 'src/integrations/adapters/mockPdvAdapter.ts',
  store: 'src/core/store.ts',
};
const files = Object.fromEntries(Object.entries(paths).map(([key, path]) => [key, readFileSync(new URL('../' + path, import.meta.url), 'utf8')]));
function compile(source) {
  return stripTypeScriptTypes(
    source.replace(/^import [\s\S]*? from ['"][^'"]+['"];\r?\n/gm, '').replace(/^export /gm, ''),
    { mode: 'transform' },
  );
}
const app = Object.fromEntries(Object.entries(files).map(([name, source]) => [name, compile(source)]));
const tenant = 'hortfruit_demo';
const distinctTenant = 'fixture-other';
const normalize = (value) => JSON.parse(JSON.stringify(value));

function rig(t, { legacyQueue = false } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  if (legacyQueue) {
    db.exec(`CREATE TABLE sync_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT, created_at TEXT NOT NULL, payload TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    )`);
    db.prepare('INSERT INTO sync_queue (tenant_id, created_at, payload, attempts) VALUES (?, ?, ?, ?)')
      .run(tenant, '2026-12-08T12:00:00Z', '{"broken":true}', 2);
  }
  const calls = [];
  const orders = new Map();
  const cfg = {
    enabled: true, environment: 'sandbox', sandboxBaseUrl: 'https://backend.invalid', baseUrl: '',
    authType: 'bearer', bearerToken: 'fixture-not-a-credential', timeoutMs: 1000,
    endpoints: { sendOrder: '/operacao/pedidos/sincronizar', orderStatus: '/unused-status' },
  };
  const sqlite = {
    execSync: (sql) => db.exec(sql),
    getFirstSync: (sql, params = []) => db.prepare(sql).get(...params) ?? null,
    getAllSync: (sql, params = []) => db.prepare(sql).all(...params),
    runSync: (sql, params = []) => {
      const { changes, lastInsertRowid } = db.prepare(sql).run(...params);
      return { changes, lastInsertRowId: lastInsertRowid };
    },
    withTransactionSync: (f) => {
      db.exec('BEGIN');
      try {
        f();
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const ack = ({ clientOrderId }) => {
    if (orders.has(clientOrderId)) return { data: { id: orders.get(clientOrderId), duplicate: true } };
    orders.set(clientOrderId, 'fixture-confirmation-' + orders.size);
    return { data: { id: orders.get(clientOrderId) } };
  };
  let onPost = ack;
  const axios = {
    post: async (url, body, options) => {
      assert.equal(url, 'https://backend.invalid/operacao/pedidos/sincronizar');
      assert.equal(options.headers.Authorization, 'Bearer fixture-not-a-credential');
      calls.push(normalize(body));
      return onPost(body);
    },
    get: () => { throw Error('unexpected order-status request'); },
    isAxiosError: (error) => error.fixtureAxios === true,
  };

  function start(initialize = false) {
    // Each boot gets new JS globals, store, and adapter cache. SQLite itself is
    // retained to model an existing local database without writing fixture files.
    const ctx = vm.createContext({
      SQLite: { openDatabaseSync: () => sqlite }, axios,
      setTimeout: (fn) => { queueMicrotask(fn); return 1; },
      addScannedItemsToCart: () => { throw Error('unexpected cart dispatch'); },
      lookupProductByAnyCode: () => { throw Error('unexpected product lookup'); },
      create: (factory) => {
        let value;
        const get = () => value;
        const set = (patch) => { value = { ...value, ...(typeof patch === 'function' ? patch(value) : patch) }; };
        value = factory(set, get);
        return { getState: get, setState: set };
      },
    });
    vm.runInContext(app.db, ctx);
    if (initialize) vm.runInContext('initDb()', ctx);
    ctx.fixtureProfile = cfg;
    vm.runInContext('defaultIntegrationConfig = () => fixtureProfile; listAdminTenantConfigs = () => [];', ctx);
    vm.runInContext(app.adapter, ctx);
    vm.runInContext(app.store + '\nthis.api = { useAppStore, getPendingCount, getReviewCount, listQueue, listHistory, enqueuePayload };', ctx);
    const store = ctx.api.useAppStore;
    store.setState({
      operator: { id: 'fixture-operator' }, session: { sessionId: 'fixture-session', storeId: 'fixture-store' },
      tenant: { tenantId: tenant, licenseStatus: 'active' }, mode: 'scanner',
      items: [{ barcode: 'fixture-code', productId: 'fixture-product', name: 'fixture-name', quantity: 0.75, unitPrice: 10, subtotal: 7.5 }],
      canUseFeature: () => true,
    });
    return { ...ctx.api, ...store };
  }

  return { db, calls, orders, cfg, ack, setPost: (fn) => { onPost = fn; }, first: start(true), restart: () => start() };
}

test('confirma usando a fila local persistida e remove o registro somente após o ID', async (t) => {
  const r = rig(t);
  r.setPost((body) => {
    const [row] = r.first.listQueue(tenant);
    const saved = JSON.parse(row.payload);
    assert.equal(saved.clientOrderId, body.clientOrderId);
    assert.deepEqual(normalize(body.items), [{ produtoId: 'fixture-product', quantidade: 0.75 }]);
    assert.equal(r.first.listHistory(tenant)[0].status, 'pending');
    assert.equal(r.first.getPendingCount(distinctTenant), 0);
    assert.equal(row.payload.includes(r.cfg.bearerToken), false);
    return r.ack(body);
  });
  assert.equal((await r.first.getState().sendCurrentOrder()).ok, true);
  assert.equal(r.calls.length, 1);
  assert.equal(r.first.getPendingCount(tenant), 0);
  assert.equal(r.first.listHistory(tenant).length, 1);
  assert.equal(r.first.listHistory(tenant)[0].status, 'sent');
});

test('falha no histórico dentro da gravação inicial reverte fila, não despacha e preserva a tela', async (t) => {
  const r = rig(t);
  r.db.exec("CREATE TRIGGER reject_pending BEFORE INSERT ON history WHEN NEW.status = 'pending' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;");
  const result = await r.first.getState().sendCurrentOrder();
  assert.equal(result.ok, false);
  assert.equal(r.calls.length, 0);
  assert.equal(r.first.getPendingCount(tenant), 0);
  assert.equal(r.first.getState().items.length, 1);
});

test('servidor confirma durante interrupção do app; nova instância reutiliza a mesma chave', async (t) => {
  const r = rig(t);
  let posted;
  const started = new Promise((resolve) => { posted = resolve; });
  r.setPost((body) => {
    r.ack(body); // Backend wrote, but the old runtime never receives a response.
    posted();
    return new Promise(() => {});
  });
  void r.first.getState().sendCurrentOrder();
  await started;
  assert.equal(r.first.getPendingCount(tenant), 1);
  assert.equal((await r.first.getState().sendCurrentOrder()).ok, false);
  assert.equal((await r.first.getState().syncPending()).synced, 0);
  assert.equal(r.calls.length, 1);

  const restarted = r.restart();
  r.setPost(r.ack);
  const result = await restarted.getState().syncPending();
  assert.equal(result.duplicates, 1);
  assert.equal(r.orders.size, 1);
  assert.deepEqual(r.calls[1], r.calls[0]);
  assert.equal(restarted.getPendingCount(tenant), 0);
  assert.equal(restarted.listHistory(tenant).length, 1);
  assert.equal(restarted.listHistory(tenant)[0].external_id, 'fixture-confirmation-0');
});

test('falha na baixa local após ID também mantém a mesma chave para reconciliar', async (t) => {
  const r = rig(t);
  r.db.exec("CREATE TRIGGER reject_confirm BEFORE UPDATE ON history WHEN NEW.status = 'sent' BEGIN SELECT RAISE(ABORT, 'fixture confirmation failure'); END;");
  const initial = await r.first.getState().sendCurrentOrder();
  assert.equal(initial.offlineQueued, true);
  assert.equal(r.first.getPendingCount(tenant), 1);
  assert.equal(r.first.listHistory(tenant)[0].status, 'pending');
  r.db.exec('DROP TRIGGER reject_confirm');

  const result = await r.restart().getState().syncPending();
  assert.equal(result.duplicates, 1);
  assert.deepEqual(r.calls[1], r.calls[0]);
  assert.equal(r.first.getPendingCount(tenant), 0);
  assert.equal(r.orders.size, 1);
});

function failedResponse(status) {
  throw Object.assign(new Error('fixture response'), {
    fixtureAxios: true, response: status ? { status } : undefined,
  });
}

test('resposta sem ID retenta; conflito preserva a mesma chave e vai para revisão após reinício', async (t) => {
  const r = rig(t);
  r.setPost(() => ({ data: { duplicate: true } }));
  assert.equal((await r.first.getState().sendCurrentOrder()).offlineQueued, true);
  assert.equal(r.first.getPendingCount(tenant), 1);
  assert.equal(r.first.getReviewCount(tenant), 0);
  r.setPost(() => failedResponse(409));
  const sync = await r.first.getState().syncPending();
  assert.equal(sync.failed, 0);
  assert.equal(sync.review, 1);
  assert.equal(r.first.getPendingCount(tenant), 0);
  assert.equal(r.first.getReviewCount(tenant), 1);
  assert.equal(r.first.getReviewCount(distinctTenant), 0);
  assert.deepEqual(r.calls[1], r.calls[0]);
  const [row] = r.db.prepare('SELECT payload, review_reason FROM sync_queue_review WHERE tenant_id = ?').all(tenant);
  assert.equal(JSON.parse(row.payload).clientOrderId, r.calls[0].clientOrderId);
  assert.equal(row.review_reason, 'conflict');
  assert.equal(r.db.prepare('SELECT COUNT(*) AS total FROM sync_queue WHERE tenant_id = ?').get(tenant).total, 0);
  assert.equal(r.first.listHistory(tenant)[0].status, 'review');
  assert.equal(r.first.listHistory(tenant)[0].review_reason, 'conflict');
  const restarted = r.restart();
  await restarted.getState().syncPending();
  assert.equal(restarted.getState().reviewCount, 1);
  assert.equal(r.calls.length, 2);
  r.setPost(r.ack);
  assert.equal((await restarted.getState().sendCurrentOrder()).ok, true);
  assert.equal(r.calls.length, 3);
  assert.equal(restarted.getReviewCount(tenant), 1);
  assert.equal(r.orders.size, 1);
});

for (const status of [400, 422]) {
  test(`retorno ${status} salva para revisão no primeiro envio sem reenvio automático`, async (t) => {
    const r = rig(t);
    r.setPost(() => failedResponse(status));
    const result = await r.first.getState().sendCurrentOrder();
    assert.match(result.message, /revisão/);
    assert.equal(result.offlineQueued, undefined);
    assert.equal(r.first.listHistory(tenant)[0].status, 'review');
    assert.equal(r.first.getState().reviewCount, 1);
    await r.first.getState().syncPending();
    assert.equal(r.calls.length, 1);
  });
}

for (const status of [null, 429, 503]) {
  test(`falha transitória ${status ?? 'sem rede'} mantém a mesma chave até retomar`, async (t) => {
    const r = rig(t);
    r.setPost(() => failedResponse(status));
    assert.equal((await r.first.getState().sendCurrentOrder()).offlineQueued, true);
    assert.equal(r.first.getPendingCount(tenant), 1);
    assert.equal(r.first.getReviewCount(tenant), 0);
    r.setPost(r.ack);
    assert.equal((await r.restart().getState().syncPending()).synced, 1);
    assert.deepEqual(r.calls[1], r.calls[0]);
  });
}

test('migra esquema legado e preserva registro inválido e isolamento de empresa', async (t) => {
  const r = rig(t, { legacyQueue: true });
  r.first.enqueuePayload(distinctTenant, { tenantId: distinctTenant, clientOrderId: 'fixture-other-id', items: [] });
  const sync = await r.first.getState().syncPending();
  assert.equal(sync.review, 1);
  assert.equal(r.calls.length, 0);
  assert.equal(r.first.getPendingCount(distinctTenant), 1);
  assert.equal(r.first.getReviewCount(distinctTenant), 0);
  const row = r.db.prepare('SELECT attempts, payload, review_reason FROM sync_queue_review WHERE tenant_id = ?').get(tenant);
  assert.equal(row.attempts, 3);
  assert.equal(row.payload, '{"broken":true}');
  assert.equal(row.review_reason, 'invalid_local_payload');
  assert.equal(r.first.listHistory(tenant)[0].status, 'review');
});

test('modo independente continua sem enviar ao Hortifruit', async (t) => {
  const r = rig(t);
  r.cfg.enabled = false;
  r.cfg.endpoints.sendOrder = '';
  assert.equal((await r.first.getState().sendCurrentOrder()).ok, true);
  assert.equal(r.calls.length, 0);
  assert.equal(r.first.getPendingCount(tenant), 0);
  assert.equal(r.first.getReviewCount(tenant), 0);
  assert.equal(r.first.listHistory(tenant)[0].status, 'sent');
});

test('fila cheia não descarta pedidos anteriores, não envia e mantém a tela', async (t) => {
  const r = rig(t);
  for (let i = 0; i < 200; i++) r.first.enqueuePayload(tenant, { clientOrderId: 'legacy-fixture-' + i });
  assert.equal((await r.first.getState().sendCurrentOrder()).ok, false);
  assert.equal(r.calls.length, 0);
  assert.equal(r.first.getState().items.length, 1);
  assert.equal(r.first.getPendingCount(tenant), 200);
});

test('reversão na revisão mantém o registro original pendente, sem perder ou duplicar', async (t) => {
  const r = rig(t);
  r.db.exec("CREATE TRIGGER reject_review BEFORE UPDATE ON history WHEN NEW.status = 'review' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;");
  r.setPost(() => failedResponse(409));
  const result = await r.first.getState().sendCurrentOrder();
  assert.equal(result.offlineQueued, true);
  assert.equal(r.first.getPendingCount(tenant), 1);
  assert.equal(r.first.getReviewCount(tenant), 0);
  assert.equal(r.first.listHistory(tenant)[0].status, 'pending');
  r.db.exec('DROP TRIGGER reject_review');
  assert.equal((await r.first.getState().syncPending()).review, 1);
  assert.deepEqual(r.calls[1], r.calls[0]);
  assert.equal(r.first.getReviewCount(tenant), 1);
});

test('200 registros para revisão não consomem vagas de reenvio nem somem', async (t) => {
  const r = rig(t);
  const insert = r.db.prepare('INSERT INTO sync_queue_review (id, tenant_id, created_at, payload, attempts, review_reason) VALUES (?, ?, ?, ?, ?, ?)');
  for (let i = 1; i <= 200; i++) insert.run(i, tenant, '2026-12-08T12:00:00Z', '{}', 1, 'conflict');
  r.db.exec("INSERT INTO sqlite_sequence(name, seq) VALUES ('sync_queue', 200)");
  assert.equal((await r.first.getState().sendCurrentOrder()).ok, true);
  assert.equal(r.calls.length, 1);
  assert.equal(r.first.getReviewCount(tenant), 200);
});
