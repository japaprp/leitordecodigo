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

function rig(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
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
    vm.runInContext(app.store + '\nthis.api = { useAppStore, getPendingCount, listQueue, listHistory, enqueuePayload };', ctx);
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

test('resposta sem ID ou conflito não remove a pendência nem muda sua chave', async (t) => {
  const r = rig(t);
  r.setPost(() => ({ data: { duplicate: true } }));
  assert.equal((await r.first.getState().sendCurrentOrder()).offlineQueued, true);
  r.setPost(() => { throw Object.assign(new Error('fixture conflict'), { fixtureAxios: true, response: { status: 409 } }); });
  const sync = await r.first.getState().syncPending();
  assert.equal(sync.failed, 1);
  assert.equal(r.first.getPendingCount(tenant), 1);
  assert.deepEqual(r.calls[1], r.calls[0]);
  assert.equal(r.first.listHistory(tenant)[0].status, 'pending');
});

test('fila cheia não descarta pedidos anteriores, não envia e mantém a tela', async (t) => {
  const r = rig(t);
  for (let i = 0; i < 200; i++) r.first.enqueuePayload(tenant, { clientOrderId: 'legacy-fixture-' + i });
  assert.equal((await r.first.getState().sendCurrentOrder()).ok, false);
  assert.equal(r.calls.length, 0);
  assert.equal(r.first.getState().items.length, 1);
  assert.equal(r.first.getPendingCount(tenant), 200);
});
