/**
 * Tests de routes/hubProducts.js: lista, detalle y "Vincular" (que iguala el SKU solo en el canal
 * que lo necesita). Mockea el snapshot (conflictsService) y la escritura (syncService).
 */
import { test, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const state = { mlItems: {}, mlClosed: [], mlCloseFails: false, refreshedItems: [], plans: [], planUpdates: [], tasks: [], tnStock: [], quoted: [], jobs: [], edits: {}, catalog: null, refreshed: 0, persisted: [], persistResult: { ml: true, tn: true }, tnPatches: [] };

let server, baseUrl;

before(async () => {
  mock.module('../src/services/conflictsService.js', {
    exports: {
      getCatalogRows: async () => state.catalog,
      refreshAnalysis: async () => { state.refreshed++; },
      patchTnSku: async (...a) => { state.tnPatches.push(a); },
      refreshMlItemInSnapshot: async (_t, id) => { state.refreshedItems.push(id); },
    },
  });
  mock.module('../src/lib/mercadolibre.js', {
    exports: {
      getItem: async (_t, id) => state.mlItems[id] ?? null,
      updateItem: async (_t, id, body) => {
        if (state.mlCloseFails) throw new Error('item.status.invalid');
        state.mlClosed.push([id, body.status]);
        return {};
      },
    },
  });
  mock.module('../src/store.js', { exports: { getMlToken: async () => 'tok' } });
  mock.module('../src/services/syncService.js', {
    exports: {
      isFullOptionSale: async () => null,
      persistSkuToChannels: async (entry) => { state.persisted.push(entry); return state.persistResult; },
    },
  });
  mock.module('../src/services/pricingService.js', {
    exports: {
      quoteFull: async (items) => { state.quoted.push(items); return { full: { defaultSize: 'medium' }, quotes: items.map((it) => ({ sku: it.sku, suggested: 999 })) }; },
    },
  });
  mock.module('../src/services/tnManualWrites.js', {
    exports: { setTnStockManual: async (...a) => { state.tnStock.push(a); return true; } },
  });
  mock.module('../src/db.js', {
    exports: {
      listActivePublicationEdits: async () => state.edits,
      getRecentSalesBySku: async () => ({ ml: [], tn: new Map() }),
      createPublishJob: async (job) => { state.jobs.push(job); return job.id; },
      enqueueMlTask: async (t) => { state.tasks.push(t); return state.tasks.length; },
      listFullPlans: async ({ skus = null } = {}) => state.plans.filter((p) => !skus || skus.includes(p.sku)),
      updateFullPlan: async (id, fields, { onlyStatus = null } = {}) => {
        const p = state.plans.find((x) => x.id === Number(id));
        if (!p || (onlyStatus && !onlyStatus.includes(p.status))) return null;
        state.planUpdates.push([Number(id), fields]);
        Object.assign(p, fields);
        return p;
      },
    },
  });
  const { hubProductsRoutes } = await import('../src/routes/hubProducts.js');
  const app = express();
  app.use(express.json());
  app.use('/api/hub-products', hubProductsRoutes);
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/hub-products`;
});

after(() => server.close());

beforeEach(() => {
  state.catalog = {
    mlConnected: true, tnConnected: true, at: 123,
    mlRows: [
      { itemId: 'MLA1', variationId: '1', title: 'Monoblock', variationName: 'Rayado', sku: 'LED-RAY', stock: 4, format: 'legacy' },
      { itemId: 'MLA1', variationId: '2', title: 'Monoblock', variationName: 'Cuadriculado', sku: null, stock: 9, format: 'legacy' },
    ],
    tnRows: [
      { productId: 7, variantId: 70, productName: 'Monoblock', sku: 'LED-RAY', stock: 4 },
      { productId: 7, variantId: 71, productName: 'Monoblock', sku: 'LED-CUA', stock: 9 },
    ],
  };
  state.refreshed = 0;
  state.persisted = [];
  state.persistResult = { ml: true, tn: true };
  state.tnPatches = [];
  state.edits = {};
  state.jobs = [];
  state.quoted = [];
  state.tasks = [];
  state.tnStock = [];
  state.plans = [];
  state.planUpdates = [];
});

const post = (path, body) => fetch(baseUrl + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('GET / lista los productos con conteos y no fuerza un crawl salvo con refresh=1', async () => {
  const r = await (await fetch(baseUrl)).json();
  assert.equal(r.total, 1);
  assert.equal(r.rows[0].status, 'orphan');
  assert.equal(r.counts.orphan, 1);
  assert.equal(state.refreshed, 0);
  await fetch(baseUrl + '?refresh=1');
  assert.equal(state.refreshed, 1);
});

test('GET /:key devuelve el detalle; 404 si el grupo ya no existe', async () => {
  const g = await (await fetch(baseUrl + '/' + encodeURIComponent('ml:MLA1'))).json();
  assert.equal(g.ml[0].itemId, 'MLA1');
  assert.equal(g.rows.length, 3);
  const miss = await fetch(baseUrl + '/' + encodeURIComponent('ml:NOPE'));
  assert.equal(miss.status, 404);
});

test('GET /link-candidates valida el canal y devuelve las variantes sin par', async () => {
  assert.equal((await fetch(baseUrl + '/link-candidates?channel=xx')).status, 400);
  const c = await (await fetch(baseUrl + '/link-candidates?channel=tn')).json();
  assert.deepEqual(c.map((x) => x.variantId), [71]);
});

test('POST /link escribe solo el canal cuyo SKU cambia', async () => {
  const res = await post('/link', { sku: 'LED-CUA', ml: { itemId: 'MLA1', variationId: '2' }, tn: { productId: 7, variantId: 71 } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.pendingMl, true);
  assert.equal(state.persisted.length, 1);
  assert.deepEqual(state.persisted[0].mercadolibre, { itemId: 'MLA1', variationId: '2' });
  assert.equal(state.persisted[0].tiendanube, undefined, 'TN ya tenía ese SKU: no se toca');
  assert.equal(state.tnPatches.length, 0);
});

test('POST /link con SKU nuevo escribe los dos canales y parchea la foto de TN', async () => {
  const res = await post('/link', { sku: 'LED-CUA-2', ml: { itemId: 'MLA1', variationId: '2' }, tn: { productId: 7, variantId: 71 } });
  assert.equal(res.status, 200);
  assert.ok(state.persisted[0].mercadolibre && state.persisted[0].tiendanube);
  assert.deepEqual(state.tnPatches, [[7, 71, 'LED-CUA-2']]);
});

test('POST /link rechaza un SKU que ya usa otra variante, datos faltantes y fallas del canal', async () => {
  const dup = await post('/link', { sku: 'LED-RAY', ml: { itemId: 'MLA1', variationId: '2' }, tn: { productId: 7, variantId: 71 } });
  assert.equal(dup.status, 409);
  assert.equal(state.persisted.length, 0);
  assert.equal((await post('/link', { sku: '', ml: { itemId: 'MLA1' }, tn: { productId: 7, variantId: 71 } })).status, 400);
  assert.equal((await post('/link', { sku: 'X', ml: { itemId: 'MLA9' }, tn: { productId: 7, variantId: 71 } })).status, 404);
  state.persistResult = { ml: true, tn: false };
  assert.equal((await post('/link', { sku: 'NUEVO', ml: { itemId: 'MLA1', variationId: '2' }, tn: { productId: 7, variantId: 71 } })).status, 502);
});

test('la lista y el detalle marcan el producto que tiene una edición sin guardar', async () => {
  state.edits = { 'ml:MLA1': { id: 'e1', status: 'editing', updatedAt: '2026-10-12T10:00:00Z' } };
  const r = await (await fetch(baseUrl)).json();
  assert.equal(r.rows[0].edit.id, 'e1');
  const g = await (await fetch(baseUrl + '/' + encodeURIComponent('ml:MLA1'))).json();
  assert.equal(g.edit.id, 'e1');
});

test('GET /:key/full-plan devuelve la publicación con la reserva sugerida', async () => {
  const r = await (await fetch(baseUrl + '/' + encodeURIComponent('ml:MLA1') + '/full-plan')).json();
  assert.equal(r.defaultId, 'MLA1');
  const v = r.publications[0].variants.find((x) => x.sku === 'LED-RAY');
  assert.equal(v.suggestedReserve, 2, 'sin ventas: la mitad de 4');
  assert.equal(v.fullSku, 'LED-RAY-FULL');
  assert.match(v.blocked, /clásica/i, 'una clásica no se pasa a Full: hay que migrarla en ML');
  assert.equal((await fetch(baseUrl + '/nada/full-plan')).status, 404);
});

test('POST /:key/full: una clásica da 400 y no encola nada (nunca se duplica)', async () => {
  const key = encodeURIComponent('ml:MLA1');
  const before = state.jobs.length;
  const bad = await post(`/${key}/full`, { publicationId: 'MLA1', variants: [{ itemId: 'MLA1', variationId: '1', full: true, reserve: 3 }] });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /clásica/i);
  assert.equal(state.jobs.length, before);
});

test('POST /:key/full-quote cotiza las variantes elegidas con su precio de hoy y las ventas por día', async () => {
  const key = encodeURIComponent('ml:MLA1');
  const r = await post(`/${key}/full-quote`, { variants: [{ itemId: 'MLA1', variationId: '1', units: 6, size: 'small' }, { itemId: 'MLA1', variationId: '2', units: 3 }] });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.quotes.length, 1, 'la variante sin SKU no se cotiza');
  assert.equal(body.quotes[0].suggested, 999);
  assert.equal(body.quotes[0].itemId, 'MLA1');
  const [items] = state.quoted;
  assert.deepEqual([items[0].sku, items[0].units, items[0].size, items[0].dailySales], ['LED-RAY', 6, 'small', 0]);
  assert.equal((await post('/nada/full-quote', { variants: [] })).status, 404);
});

test('reservas Full: el detalle las trae y move / sent escriben los dos lados', async () => {
  state.catalog = {
    mlConnected: true, tnConnected: true, at: 1,
    mlRows: [
      { itemId: 'MLA1', variationId: null, title: 'Mármol', sku: '39000-FULL', stock: 3, format: 'simple' },
      { itemId: 'MLA2', variationId: null, title: 'Mármol', sku: '39000', stock: 2, format: 'simple' },
    ],
    tnRows: [{ productId: 7, variantId: 70, productName: 'Mármol', sku: '39000', stock: 2 }],
  };
  const key = encodeURIComponent('ml:MLA1');
  const detail = await (await fetch(`${baseUrl}/${key}`)).json();
  assert.equal(detail.fullReserves.length, 1);
  assert.equal(detail.fullReserves[0].full.stock, 3);

  const moved = await post(`/${key}/full/move`, { sku: '39000', qty: 1 });
  assert.equal(moved.status, 200);
  assert.deepEqual(state.tasks.map((t) => [t.itemId, t.targetQty]), [['MLA1', 4], ['MLA2', 1]]);
  assert.deepEqual(state.tnStock.map((a) => [a[1], a[2]]), [[70, 1]]);

  const bad = await post(`/${key}/full/move`, { sku: '39000', qty: 5 });
  assert.equal(bad.status, 400);

  state.tasks = [];
  const sent = await post(`/${key}/full/sent`, { variants: [{ sku: '39000', units: 3 }] });
  assert.equal(sent.status, 200);
  assert.deepEqual((await sent.json()).summary, [{ sku: '39000', reserve: 3, units: 3, delta: 0 }]);
  assert.deepEqual(state.tasks.map((t) => [t.itemId, t.targetQty]), [['MLA1', 0], ['MLA2', 2]]);
});

test('reservas Full: split deja cada lado en el número elegido y /full-reserves las lista para Productos', async () => {
  state.catalog = {
    mlConnected: true, tnConnected: true, at: 1,
    mlRows: [
      { itemId: 'MLA1', variationId: null, title: 'Mármol', sku: '39000-FULL', stock: 12, format: 'simple', full: true },
      { itemId: 'MLA2', variationId: null, title: 'Mármol', sku: '39000', stock: 3, format: 'simple' },
    ],
    tnRows: [{ productId: 7, variantId: 70, productName: 'Mármol', sku: '39000', stock: 3 }],
  };
  const list = await (await fetch(`${baseUrl}/full-reserves`)).json();
  assert.equal(list.reserves.length, 1);
  assert.equal(list.reserves[0].key, 'ml:MLA1');
  assert.equal(list.reserves[0].mlMarked, true);

  state.tasks = [];
  state.tnStock = [];
  const key = encodeURIComponent('ml:MLA1');
  const r = await post(`/${key}/full/split`, { variants: [{ sku: '39000', full: 5, shared: 10 }] });
  assert.equal(r.status, 200);
  assert.deepEqual(state.tasks.map((t) => [t.itemId, t.targetQty]), [['MLA1', 5], ['MLA2', 10]]);
  assert.deepEqual(state.tnStock.map((a) => [a[1], a[2]]), [[70, 10]]);

  const bad = await post(`/${key}/full/split`, { variants: [{ sku: '39000', full: -2, shared: 1 }] });
  assert.equal(bad.status, 400);
});

test('envío a Full por opción de venta: el detalle trae el plan, la vista previa no escribe y confirmar resta en ML y TN', async () => {
  state.catalog = {
    mlConnected: true, tnConnected: true, at: 1,
    mlRows: [
      { itemId: 'MLA1', variationId: null, title: 'Aura Beige', sku: 'AURA-BEIGE', stock: 19, format: 'up', familyName: 'Aura', domainId: 'D', upId: 'U1' },
      { itemId: 'MLA9', variationId: null, title: 'Aura Beige', sku: 'AURA-BEIGE', stock: 19, format: 'up', familyName: 'Aura', domainId: 'D', upId: 'U1' },
    ],
    tnRows: [{ productId: 7, variantId: 70, productName: 'Aura', sku: 'AURA-BEIGE', stock: 18 }],
  };
  state.plans = [{ id: 1, sku: 'AURA-BEIGE', upId: 'U1', fullItemId: 'MLA1', normalItemId: 'MLA9', units: 9, status: 'planned', needsConfirm: false }];
  const key = encodeURIComponent('ml:MLA1');
  const detail = await (await fetch(`${baseUrl}/${key}`)).json();
  assert.equal(detail.status, 'desync', 'las dos opciones comparten SKU: no es SKU repetido (19 vs 18 sí es stock distinto)');
  assert.equal(detail.fullPlans.length, 1);
  assert.equal(detail.fullPlans[0].own, 19);
  assert.equal(detail.fullPlans[0].tn, 18);

  const prev = await post(`/${key}/full-plans/sent/preview`, { sent: [{ planId: 1, units: 9 }] });
  assert.equal(prev.status, 200);
  const { items } = await prev.json();
  assert.deepEqual([items[0].ml.before, items[0].ml.after, items[0].tn.before, items[0].tn.after], [19, 10, 18, 10]);
  assert.equal(state.tasks.length, 0, 'la vista previa no escribe');

  const stale = await post(`/${key}/full-plans/sent`, { sent: [{ planId: 1, units: 9 }], expected: [{ planId: 1, mlBefore: 20 }] });
  assert.equal(stale.status, 409, 'si el stock cambió desde la vista previa no escribe');
  assert.equal(state.tasks.length, 0);

  const ok = await post(`/${key}/full-plans/sent`, { sent: [{ planId: 1, units: 9 }], expected: [{ planId: 1, mlBefore: 19 }] });
  assert.equal(ok.status, 200);
  assert.deepEqual(state.tasks.map((t) => [t.kind, t.itemId, t.targetQty]), [['stock_ml_set', 'MLA1', 10]]);
  assert.deepEqual(state.tnStock.map((a) => [a[1], a[2]]), [[70, 10]]);
  assert.equal(state.plans[0].status, 'sent');

  const again = await post(`/${key}/full-plans/sent/preview`, { sent: [{ planId: 1 }] });
  assert.equal(again.status, 400, 'no se registra dos veces');
  const edit = await fetch(`${baseUrl}/${key}/full-plans/1`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ units: 3 }) });
  assert.equal(edit.status, 409, 'enviado: las unidades ya no se cambian');
});

/** Producto con dos opciones de venta (Aura) y un plan de Full sobre la original. */
function auraWithPlan(status) {
  state.catalog = {
    mlConnected: true, tnConnected: true, at: 1,
    mlRows: [
      { itemId: 'MLA1', variationId: null, title: 'Aura Beige', sku: 'AURA-BEIGE', stock: 19, format: 'up', familyName: 'Aura', domainId: 'D', upId: 'U1' },
      { itemId: 'MLA9', variationId: null, title: 'Aura Beige', sku: 'AURA-BEIGE', stock: 19, format: 'up', familyName: 'Aura', domainId: 'D', upId: 'U1' },
    ],
    tnRows: [{ productId: 7, variantId: 70, productName: 'Aura', sku: 'AURA-BEIGE', stock: 19 }],
  };
  state.plans = [{ id: 1, sku: 'AURA-BEIGE', upId: 'U1', fullItemId: 'MLA1', normalItemId: 'MLA9', units: 9, status, needsConfirm: false }];
  state.mlItems = { MLA9: { id: 'MLA9', status: 'active', user_product_id: 'U1', shipping: { logistic_type: 'xd_drop_off' } } };
  state.mlClosed = [];
  state.mlCloseFails = false;
  state.refreshedItems = [];
  state.planUpdates = [];
}
const cancelUrl = (id = 1) => `/${encodeURIComponent('ml:MLA1')}/full-plans/${id}/cancel`;

test('POST /full-plans/:id/cancel: planeado → finaliza la opción de venta agregada y cancela el plan', async () => {
  auraWithPlan('planned');
  const r = await post(cancelUrl(), {});
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.closedItemId, 'MLA9');
  assert.equal(body.plan.status, 'cancelled');
  assert.deepEqual(state.mlClosed, [['MLA9', 'closed']], 'solo la opción nueva, nunca la original');
  assert.deepEqual(state.refreshedItems, ['MLA9']);
});

test('POST /full-plans/:id/cancel: si ML no la finaliza, 502 y el plan sigue planeado', async () => {
  auraWithPlan('planned');
  state.mlCloseFails = true;
  const r = await post(cancelUrl(), {});
  assert.equal(r.status, 502);
  assert.match((await r.json()).error, /no se canceló nada/i);
  assert.equal(state.plans[0].status, 'planned');
  assert.deepEqual(state.planUpdates, []);
});

test('POST /full-plans/:id/cancel: enviado → cancela el plan sin tocar ML; activo → 409; ajeno → 404', async () => {
  auraWithPlan('sent');
  const sent = await post(cancelUrl(), {});
  assert.equal(sent.status, 200);
  assert.equal(state.plans[0].status, 'cancelled');
  assert.deepEqual(state.mlClosed, []);

  auraWithPlan('active');
  const active = await post(cancelUrl(), {});
  assert.equal(active.status, 409);
  assert.deepEqual(state.mlClosed, []);

  auraWithPlan('planned');
  assert.equal((await post(cancelUrl(99), {})).status, 404);
  assert.deepEqual(state.mlClosed, []);
});
