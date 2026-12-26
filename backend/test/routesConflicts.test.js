/**
 * Tests de routes/conflicts.js: HTTP sobre /api/conflicts/* (análisis, update-sku, link,
 * update-prices, task/:id). Mismo patrón que routesSync.test.js: Express real en un puerto
 * libre, `fetch` nativo, todos los módulos de negocio mockeados con mock.module.
 *
 * Nota: POST /update-prices serializa llamadas con una pausa de 450ms (UPDATE_ML_DELAY_MS) para
 * no saturar la API de ML — los tests que la ejercitan son deliberadamente pocos.
 */
import { test, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const storeState = {
  tokens: { mercadolibre: {}, tiendanube: { access_token: null, store_id: null } },
  mlToken: 'ml-tok',
  addResolutionCalls: [],
};

const analysisState = {
  result: {
    matched: [], onlyML: [], onlyTN: [], noSkuML: [], noSkuTN: [], duplicateSkuML: [], duplicateSkuTN: [],
    mlConnected: true, tnConnected: true, summary: {},
  },
};

// Proveedores por SKU y SKUs que son modelo de un pack (filtros supplier/pack de GET /).
const facetsState = { suppliersBySku: {}, packSkus: [] };
const syncServiceState = { persistResult: { ml: true, tn: true } };
const dbState = { enqueueResult: 5, taskStatus: null, auditRows: [], priceAuditRows: [], enqueued: [], stockAlerts: [] };
// tnSnapshotRow: lo que readTnSnapshotRow devuelve como fila previa (null = no está en el snapshot).
// Se lee ANTES de escribir en TN — ver conflictsService.js — así que ya no depende de lo que
// devuelva patchTnStock (que ahora solo mantiene la foto al día, ignorado por el historial).
// tnSnapshotRows: todas las variantes del producto (readTnSnapshotRows), para el historial de precios.
const patchState = { calls: [], tnSnapshotRow: null, tnSnapshotRows: [] };
const mlState = {
  updateVariationSkuError: null,
  updateItemSkuError: null,
  updateStockResult: true,
};
const tnState = {
  updateVariantSkuError: null,
  updateVariantPriceResult: true,
  updateVariantStockResult: true,
};

let app, server, baseUrl;

// GET / arma un Promise.race con un setTimeout(120000) para acotar el análisis, pero nunca lo
// limpia (no hay clearTimeout) — el timer sigue vivo y mantiene el event loop despierto 2 minutos
// después de cada test. No es algo que toque el código de producción para arreglar acá: alcanza
// con marcar como unref() los timers largos que arma esta ruta, así el proceso de test no espera.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const t = realSetTimeout(fn, ms, ...args);
  if (ms >= 60000 && t?.unref) t.unref();
  return t;
};

before(async () => {
  mock.module('../src/store.js', {
    exports: {
      tokens: storeState.tokens,
      getMlToken: async () => storeState.mlToken,
      addResolution: (e) => storeState.addResolutionCalls.push(e),
      isFullMlItem: (id) => id === 'MLA-FULL',
      getMlItemBySku: (sku) => (sku === 'SKU-FULL' ? { itemId: 'MLA-FULL', full: true } : null),
    },
  });
  mock.module('../src/services/conflictsService.js', {
    exports: {
      getAnalysis: async () => analysisState.result,
      patchMlSku: async (...a) => { patchState.calls.push(['patchMlSku', ...a]); },
      patchTnSku: async (...a) => { patchState.calls.push(['patchTnSku', ...a]); },
      patchMlStock: async (...a) => { patchState.calls.push(['patchMlStock', ...a]); },
      patchTnPrice: async (...a) => { patchState.calls.push(['patchTnPrice', ...a]); },
      patchTnStock: async (...a) => { patchState.calls.push(['patchTnStock', ...a]); },
      readTnSnapshotRow: async (...a) => { patchState.calls.push(['readTnSnapshotRow', ...a]); return patchState.tnSnapshotRow; },
      readTnSnapshotRows: async (...a) => { patchState.calls.push(['readTnSnapshotRows', ...a]); return patchState.tnSnapshotRows; },
    },
  });
  mock.module('../src/services/pricingService.js', {
    exports: {
      getSkuFilterFacets: async () => ({
        suppliersOf: (sku) => facetsState.suppliersBySku[sku] || [],
        packSkus: new Set(facetsState.packSkus),
      }),
    },
  });
  mock.module('../src/services/syncService.js', {
    exports: { persistSkuToChannels: async () => syncServiceState.persistResult },
  });
  mock.module('../src/db.js', {
    exports: {
      enqueueMlTask: async (task) => { dbState.enqueued.push(task); return dbState.enqueueResult; },
      getMlTaskStatus: async () => dbState.taskStatus,
      insertAuditLog: async (row) => { dbState.auditRows.push(row); },
      insertPriceAudit: async (row) => { dbState.priceAuditRows.push(row); },
      listStockAlerts: async () => dbState.stockAlerts,
    },
  });
  mock.module('../src/lib/mercadolibre.js', {
    exports: {
      updateVariationSku: async () => { if (mlState.updateVariationSkuError) throw mlState.updateVariationSkuError; return true; },
      updateItemSku: async () => { if (mlState.updateItemSkuError) throw mlState.updateItemSkuError; return true; },
      updateItemOrVariationStock: async () => mlState.updateStockResult,
    },
  });
  mock.module('../src/lib/tiendanube.js', {
    exports: {
      updateVariantSku: async () => { if (tnState.updateVariantSkuError) throw tnState.updateVariantSkuError; return true; },
      updateVariantPrice: async () => tnState.updateVariantPriceResult,
      updateVariantPriceAllVariants: async () => tnState.updateVariantPriceResult,
      updateVariantStock: async () => tnState.updateVariantStockResult,
    },
  });

  const { conflictsRoutes } = await import('../src/routes/conflicts.js');
  app = express();
  app.use(express.json());
  app.use('/api/conflicts', conflictsRoutes);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/conflicts`;
});

after(() => { server.close(); });

beforeEach(() => {
  storeState.tokens.mercadolibre = {};
  storeState.tokens.tiendanube = { access_token: null, store_id: null };
  storeState.mlToken = 'ml-tok';
  storeState.addResolutionCalls = [];
  analysisState.result = {
    matched: [{ ml: { stock: 5, title: 'A' }, tn: { stock: 5, productName: 'A' }, sku: 'A' }],
    onlyML: [{ title: 'Solo ML', sku: 'B' }],
    onlyTN: [{ productName: 'Solo TN', sku: 'C' }],
    noSkuML: [], noSkuTN: [], duplicateSkuML: [], duplicateSkuTN: [],
    mlConnected: true, tnConnected: true, summary: {},
  };
  syncServiceState.persistResult = { ml: true, tn: true };
  patchState.calls = [];
  patchState.tnSnapshotRow = null;
  patchState.tnSnapshotRows = [];
  dbState.enqueueResult = 5;
  dbState.priceAuditRows = [];
  dbState.enqueued = [];
  dbState.taskStatus = null;
  dbState.auditRows = [];
  dbState.stockAlerts = [];
  mlState.updateVariationSkuError = null;
  mlState.updateItemSkuError = null;
  mlState.updateStockResult = true;
  tnState.updateVariantSkuError = null;
  tnState.updateVariantPriceResult = true;
  tnState.updateVariantStockResult = true;
});

// ─── GET / (análisis) ────────────────────────────────────────────────────

test('GET /: tab=coincidencias devuelve matched paginado y stockSummary', async () => {
  const res = await fetch(`${baseUrl}/?tab=coincidencias&page=1&limit=25`);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.matched.length, 1);
  assert.ok(body.stockSummary);
  assert.ok(body.paging);
  assert.deepEqual(body.stockTotal, { units: 5, products: 1 });
});

test('GET /: tab=solo-ml filtra por búsqueda', async () => {
  const res = await fetch(`${baseUrl}/?tab=solo-ml&search=Solo`);
  const body = await res.json();
  assert.equal(body.onlyML.length, 1);
});

test('GET /: tab=solo-tn devuelve onlyTN paginado', async () => {
  const res = await fetch(`${baseUrl}/?tab=solo-tn`);
  const body = await res.json();
  assert.equal(body.onlyTN.length, 1);
});

test('GET /: filter=mismatch filtra coincidencias con stock distinto', async () => {
  analysisState.result.matched.push({ ml: { stock: 3 }, tn: { stock: 9 }, sku: 'X' });
  const res = await fetch(`${baseUrl}/?tab=coincidencias&filter=mismatch`);
  const body = await res.json();
  assert.equal(body.matched.length, 1);
  assert.equal(body.matched[0].sku, 'X');
});

test('GET /: stockTotal suma el mínimo ML/TN por par y respeta el filtro activo', async () => {
  analysisState.result.matched.push({ ml: { stock: 3 }, tn: { stock: 9 }, sku: 'X' });
  const res = await fetch(`${baseUrl}/?tab=coincidencias&filter=mismatch`);
  const body = await res.json();
  // Solo el par 'X' (stock distinto) pasa el filtro; su stock vendible es el mínimo entre canales.
  assert.deepEqual(body.stockTotal, { units: 3, products: 1 });
});

test('GET /: un par en Full no cuenta como stock distinto y suma solo lo de TN', async () => {
  analysisState.result.matched = [{ ml: { stock: 24 }, tn: { stock: 19 }, sku: '39045', full: true }];
  const mismatch = await (await fetch(`${baseUrl}/?tab=coincidencias&filter=mismatch`)).json();
  assert.equal(mismatch.matched.length, 0);
  assert.deepEqual([mismatch.stockSummary.mismatch, mismatch.stockSummary.synced], [0, 1]);
  const all = await (await fetch(`${baseUrl}/?tab=coincidencias`)).json();
  assert.equal(all.stockTotal.units, 19);
});

test('POST /update-prices: en Full el stock de ML no se encola; TN sí se escribe', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  const res = await fetch(`${baseUrl}/update-prices`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemId: 'MLA-FULL', productId: 1, variantId: 2, stockML: 10, stockTN: 10 }),
  });
  const body = await res.json();
  assert.equal(body.mlStockTaskId, undefined);
  assert.equal(body.tn, true);
});

test('GET /: withoutAlertRule=1 saca los que ya tienen regla ANTES de paginar', async () => {
  // 3 coincidencias con "agenda": las 2 primeras ya tienen regla. Con limit=5 (el mínimo) y el
  // filtro aplicado después de paginar, la tercera quedaría afuera si hubiera más con regla.
  analysisState.result.matched = [
    { ml: { stock: 1, title: 'Agenda 1' }, tn: { stock: 1 }, sku: 'AG1' },
    { ml: { stock: 1, title: 'Agenda 2', sku: 'AG2' }, tn: { stock: 1 } },
    { ml: { stock: 1, title: 'Agenda 3' }, tn: { stock: 1 }, sku: 'AG3' },
    { ml: { stock: 1, title: 'Cuaderno' }, tn: { stock: 1 }, sku: 'CU1' },
  ];
  dbState.stockAlerts = [{ sku: 'AG1' }, { sku: 'AG2' }];
  const res = await fetch(`${baseUrl}/?tab=coincidencias&search=agenda&limit=5&withoutAlertRule=1`);
  const body = await res.json();
  assert.deepEqual(body.matched.map((p) => p.sku), ['AG3']);
  assert.equal(body.paging.total, 1);
});

test('GET /: sin withoutAlertRule no filtra por reglas', async () => {
  dbState.stockAlerts = [{ sku: 'A' }];
  const res = await fetch(`${baseUrl}/?tab=coincidencias`);
  const body = await res.json();
  assert.equal(body.matched.length, 1);
});

test('GET /: supplier=<key> deja los que se le compran a ese proveedor (no solo el vigente), antes de paginar', async () => {
  analysisState.result.matched = [
    { ml: { stock: 1 }, tn: { stock: 1 }, sku: 'A' },
    { ml: { stock: 1, sku: 'B' }, tn: { stock: 1 } },
    { ml: { stock: 1 }, tn: { stock: 1 }, sku: 'C' },
  ];
  facetsState.suppliersBySku = { A: ['punto_cero'], B: ['bic', 'punto_cero'], C: ['bic'] };
  const res = await fetch(`${baseUrl}/?tab=coincidencias&supplier=punto_cero`);
  const body = await res.json();
  assert.deepEqual(body.matched.map((p) => p.sku || p.ml.sku), ['A', 'B']);
  assert.equal(body.paging.total, 2);
});

test('GET /: supplier=none deja solo los que no tienen ningún proveedor', async () => {
  analysisState.result.matched = [
    { ml: { stock: 1 }, tn: { stock: 1 }, sku: 'A' },
    { ml: { stock: 1 }, tn: { stock: 1 }, sku: 'Z' },
  ];
  facetsState.suppliersBySku = { A: ['punto_cero'] };
  const body = await (await fetch(`${baseUrl}/?tab=coincidencias&supplier=none`)).json();
  assert.deepEqual(body.matched.map((p) => p.sku), ['Z']);
});

test('GET /: pack=with / pack=without según sea modelo de un pack del hub', async () => {
  analysisState.result.matched = [
    { ml: { stock: 1 }, tn: { stock: 1 }, sku: 'A' },
    { ml: { stock: 1 }, tn: { stock: 1 }, sku: 'B' },
  ];
  facetsState.packSkus = ['A'];
  const withPack = await (await fetch(`${baseUrl}/?tab=coincidencias&pack=with`)).json();
  assert.deepEqual(withPack.matched.map((p) => p.sku), ['A']);
  const without = await (await fetch(`${baseUrl}/?tab=coincidencias&pack=without`)).json();
  assert.deepEqual(without.matched.map((p) => p.sku), ['B']);
});

test('GET /: alert=with / alert=without según tenga regla de alerta de stock', async () => {
  analysisState.result.matched = [
    { ml: { stock: 1 }, tn: { stock: 1 }, sku: 'A' },
    { ml: { stock: 1 }, tn: { stock: 1 }, sku: 'B' },
  ];
  dbState.stockAlerts = [{ sku: 'B' }];
  const withAlert = await (await fetch(`${baseUrl}/?tab=coincidencias&alert=with`)).json();
  assert.deepEqual(withAlert.matched.map((p) => p.sku), ['B']);
  const without = await (await fetch(`${baseUrl}/?tab=coincidencias&alert=without`)).json();
  assert.deepEqual(without.matched.map((p) => p.sku), ['A']);
});

// ─── POST /update-sku ────────────────────────────────────────────────────

test('POST /update-sku: sin sku → 400', async () => {
  const res = await fetch(`${baseUrl}/update-sku`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'mercadolibre' }) });
  assert.equal(res.status, 400);
});

test('POST /update-sku: ML sin token → 401', async () => {
  storeState.mlToken = null;
  const res = await fetch(`${baseUrl}/update-sku`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'mercadolibre', sku: 'X', itemId: 'MLA1' }) });
  assert.equal(res.status, 401);
});

test('POST /update-sku: ML sin itemId → 400', async () => {
  const res = await fetch(`${baseUrl}/update-sku`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'mercadolibre', sku: 'X' }) });
  assert.equal(res.status, 400);
});

test('POST /update-sku: ML éxito sin variationId (updateItemSku)', async () => {
  const res = await fetch(`${baseUrl}/update-sku`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'mercadolibre', sku: 'X', itemId: 'MLA1' }) });
  const body = await res.json();
  assert.deepEqual(body, { ok: true });
  assert.deepEqual(patchState.calls[0], ['patchMlSku', 'MLA1', null, 'X']);
});

test('POST /update-sku: ML éxito con variationId (updateVariationSku)', async () => {
  const res = await fetch(`${baseUrl}/update-sku`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'mercadolibre', sku: 'X', itemId: 'MLA1', variationId: '111' }) });
  const body = await res.json();
  assert.deepEqual(body, { ok: true });
});

test('POST /update-sku: ML error has_bids → mensaje amigable, 502', async () => {
  mlState.updateItemSkuError = new Error('has_bids true');
  const res = await fetch(`${baseUrl}/update-sku`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'mercadolibre', sku: 'X', itemId: 'MLA1' }) });
  const body = await res.json();
  assert.equal(res.status, 502);
  assert.match(body.error, /panel de ML/);
});

test('POST /update-sku: ML error under_review → mensaje específico', async () => {
  mlState.updateItemSkuError = new Error('status under_review');
  const res = await fetch(`${baseUrl}/update-sku`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'mercadolibre', sku: 'X', itemId: 'MLA1' }) });
  const body = await res.json();
  assert.equal(res.status, 502);
  assert.match(body.error, /revisión/);
});

test('POST /update-sku: TN sin token → 401', async () => {
  const res = await fetch(`${baseUrl}/update-sku`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'tiendanube', sku: 'X', productId: 1, variantId: 2 }) });
  assert.equal(res.status, 401);
});

test('POST /update-sku: TN sin productId/variantId → 400', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  const res = await fetch(`${baseUrl}/update-sku`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'tiendanube', sku: 'X' }) });
  assert.equal(res.status, 400);
});

test('POST /update-sku: TN éxito', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  const res = await fetch(`${baseUrl}/update-sku`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'tiendanube', sku: 'X', productId: 1, variantId: 2 }) });
  const body = await res.json();
  assert.deepEqual(body, { ok: true });
});

test('POST /update-sku: TN error → 502', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  tnState.updateVariantSkuError = new Error('TN rechazó');
  const res = await fetch(`${baseUrl}/update-sku`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'tiendanube', sku: 'X', productId: 1, variantId: 2 }) });
  assert.equal(res.status, 502);
});

test('POST /update-sku: channel inválido → 400', async () => {
  const res = await fetch(`${baseUrl}/update-sku`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'otro', sku: 'X' }) });
  assert.equal(res.status, 400);
});

// ─── POST /link ──────────────────────────────────────────────────────────

test('POST /link: sin sku → 400', async () => {
  const res = await fetch(`${baseUrl}/link`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
  assert.equal(res.status, 400);
});

test('POST /link: sin mercadolibre.itemId → 400', async () => {
  const res = await fetch(`${baseUrl}/link`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sku: 'X' }) });
  assert.equal(res.status, 400);
});

test('POST /link: sin tiendanube.productId/variantId → 400', async () => {
  const res = await fetch(`${baseUrl}/link`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sku: 'X', mercadolibre: { itemId: 'MLA1' } }) });
  assert.equal(res.status, 400);
});

test('POST /link: sin token ML → 401', async () => {
  storeState.mlToken = null;
  const res = await fetch(`${baseUrl}/link`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sku: 'X', mercadolibre: { itemId: 'MLA1' }, tiendanube: { productId: 1, variantId: 2 } }) });
  assert.equal(res.status, 401);
});

test('POST /link: sin token TN → 401', async () => {
  const res = await fetch(`${baseUrl}/link`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sku: 'X', mercadolibre: { itemId: 'MLA1' }, tiendanube: { productId: 1, variantId: 2 } }) });
  assert.equal(res.status, 401);
});

test('POST /link: éxito vincula y persiste', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  const res = await fetch(`${baseUrl}/link`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sku: 'X', mercadolibre: { itemId: 'MLA1' }, tiendanube: { productId: 1, variantId: 2 } }) });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(storeState.addResolutionCalls.length, 1);
});

test('POST /link: persisted.ml false → 502', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  syncServiceState.persistResult = { ml: false, tn: true };
  const res = await fetch(`${baseUrl}/link`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sku: 'X', mercadolibre: { itemId: 'MLA1' }, tiendanube: { productId: 1, variantId: 2 } }) });
  assert.equal(res.status, 502);
});

// ─── GET /task/:taskId ─────────────────────────────────────────────────────

test('GET /task/:taskId: id inválido → 400', async () => {
  const res = await fetch(`${baseUrl}/task/abc`);
  assert.equal(res.status, 400);
});

test('GET /task/:taskId: no encontrada → 404', async () => {
  dbState.taskStatus = null;
  const res = await fetch(`${baseUrl}/task/1`);
  assert.equal(res.status, 404);
});

test('GET /task/:taskId: encontrada → 200', async () => {
  dbState.taskStatus = { id: 1, status: 'done' };
  const res = await fetch(`${baseUrl}/task/1`);
  const body = await res.json();
  assert.deepEqual(body, { id: 1, status: 'done' });
});

// ─── POST /update-prices (serializado, pocos tests por la pausa de 450ms) ──

test('POST /update-prices: sin itemId → 400', async () => {
  const res = await fetch(`${baseUrl}/update-prices`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
  assert.equal(res.status, 400);
});

test('POST /update-prices: encola precio ML y actualiza TN → ok', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  const res = await fetch(`${baseUrl}/update-prices`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemId: 'MLA1', productId: 1, variantId: 2, priceML: 100, priceTN: 100 }),
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.mlTaskId, 5);
});

test('POST /update-prices: el precio ML se encola marcado como cambio manual (para el historial)', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  await fetch(`${baseUrl}/update-prices`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemId: 'MLA1', productId: 1, variantId: 2, priceML: 100, priceTN: 0 }),
  });
  const task = dbState.enqueued.find((t) => t.kind === 'price_ml');
  assert.deepEqual(JSON.parse(task.contextJson), { source: 'manual' });
});

test('POST /update-prices: el precio TN queda en el historial de precios como cambio manual', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  patchState.tnSnapshotRows = [
    { variantId: 2, price: 1000, sku: 'SKU-1' },
    { variantId: 3, price: 1000, sku: 'SKU-2' },
  ];
  await fetch(`${baseUrl}/update-prices`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemId: 'MLA1', productId: 1, variantId: 2, priceML: 0, priceTN: 1200 }),
  });
  assert.deepEqual(dbState.priceAuditRows, [
    { sku: 'SKU-1', channel: 'tiendanube', priceBefore: 1000, priceAfter: 1200, source: 'manual', productLabel: null },
  ]);
  const names = patchState.calls.map((c) => c[0]);
  assert.ok(names.indexOf('readTnSnapshotRows') < names.indexOf('patchTnPrice'), 'el previo se lee antes de escribir');
});

test('POST /update-prices: precio TN a todas las variantes registra cada SKU que cambió', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  patchState.tnSnapshotRows = [
    { variantId: 2, price: 1000, sku: 'SKU-1' },
    { variantId: 3, price: 1200, sku: 'SKU-2' }, // ya estaba en 1200: no es un cambio
    { variantId: 4, price: 900, sku: 'SKU-3' },
  ];
  await fetch(`${baseUrl}/update-prices`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemId: 'MLA1', productId: 1, variantId: 2, priceML: 0, priceTN: 1200, applyTnToAllVariants: true }),
  });
  assert.deepEqual(dbState.priceAuditRows.map((r) => r.sku), ['SKU-1', 'SKU-3']);
});

test('POST /update-prices: si TN rechaza el precio no registra historial de precios', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  tnState.updateVariantPriceResult = false;
  patchState.tnSnapshotRows = [{ variantId: 2, price: 1000, sku: 'SKU-1' }];
  await fetch(`${baseUrl}/update-prices`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemId: 'MLA1', productId: 1, variantId: 2, priceML: 0, priceTN: 1200 }),
  });
  assert.deepEqual(dbState.priceAuditRows, []);
});

test('POST /update-prices: stock ML se encola (no se aplica inline) → ok con mlStockTaskId', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  const res = await fetch(`${baseUrl}/update-prices`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemId: 'MLA1', productId: 1, variantId: 2, priceML: 0, priceTN: 0, stockML: 10, stockTN: 10 }),
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.mlStockTaskId, 5);
  assert.equal(body.ml, true);
});

test('POST /update-prices: el stock TN se escribe inline y queda registrado como cambio manual', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  patchState.tnSnapshotRow = { stock: 10, price: null, sku: 'SKU-1' };
  await fetch(`${baseUrl}/update-prices`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemId: 'MLA1', productId: 1, variantId: 2, priceML: 0, priceTN: 0, stockTN: 4 }),
  });

  assert.equal(dbState.auditRows.length, 1);
  assert.deepEqual(dbState.auditRows[0], {
    source: 'manual',
    sku: 'SKU-1',
    productLabel: 'Cambio manual',
    updatedChannel: 'tiendanube',
    stockBefore: 10,
    stockAfter: 4,
  });
});

test('POST /update-prices: lee el valor previo de TN ANTES de escribir, no después', async () => {
  // El caso que rompía el historial: patchTnStock (que corre DESPUÉS del write) puede ver la foto
  // ya movida por el webhook de TN. readTnSnapshotRow tiene que leerse antes de llamar a
  // tn.updateVariantStock — lo verificamos por el orden de las llamadas registradas.
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  patchState.tnSnapshotRow = { stock: 10, price: null, sku: 'SKU-1' };
  patchState.calls = [];
  const originalUpdateStock = tnState.updateVariantStockResult;
  await fetch(`${baseUrl}/update-prices`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemId: 'MLA1', productId: 1, variantId: 2, priceML: 0, priceTN: 0, stockTN: 4 }),
  });
  tnState.updateVariantStockResult = originalUpdateStock;
  const names = patchState.calls.map((c) => c[0]);
  assert.ok(names.indexOf('readTnSnapshotRow') < names.indexOf('patchTnStock'),
    `readTnSnapshotRow debe llamarse antes que patchTnStock (orden real: ${names.join(', ')})`);
});

test('POST /update-prices: si el stock TN ya estaba en el valor pedido no registra nada', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  patchState.tnSnapshotRow = { stock: 4, price: null, sku: 'SKU-1' };
  await fetch(`${baseUrl}/update-prices`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemId: 'MLA1', productId: 1, variantId: 2, priceML: 0, priceTN: 0, stockTN: 4 }),
  });

  assert.deepEqual(dbState.auditRows, []);
});

test('POST /update-prices: sin fila en el snapshot de TN → no registra (no hay SKU que mostrar)', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  patchState.tnSnapshotRow = null;
  await fetch(`${baseUrl}/update-prices`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemId: 'MLA1', productId: 1, variantId: 2, priceML: 0, priceTN: 0, stockTN: 4 }),
  });

  assert.deepEqual(dbState.auditRows, []);
});

test('POST /update-prices: si tn.updateVariantStock falla no registra nada en el historial', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  patchState.tnSnapshotRow = { stock: 10, price: null, sku: 'SKU-1' };
  tnState.updateVariantStockResult = false;
  try {
    const res = await fetch(`${baseUrl}/update-prices`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemId: 'MLA1', productId: 1, variantId: 2, priceML: 0, priceTN: 0, stockTN: 4 }),
    });
    assert.equal(res.status, 502, 'sin ningún canal actualizado, la ruta responde error');
    assert.deepEqual(dbState.auditRows, []);
  } finally {
    tnState.updateVariantStockResult = true;
  }
});

test('POST /update-prices: no se pudo encolar el stock ML (sin DB) → 502, no ok:true', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  dbState.enqueueResult = null;
  try {
    const res = await fetch(`${baseUrl}/update-prices`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemId: 'MLA1', productId: 1, variantId: 2, priceML: 0, priceTN: 0, stockML: 10, stockTN: 10 }),
    });
    const body = await res.json();
    assert.equal(res.status, 502);
    assert.ok(body.error);
  } finally {
    dbState.enqueueResult = 5;
  }
});

test('POST /update-prices: con ML en Full el cambio de TN se rotula como no espejado', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  patchState.tnSnapshotRow = { stock: 10, price: null, sku: 'SKU-FULL' };
  await fetch(`${baseUrl}/update-prices`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemId: 'MLA-FULL', productId: 1, variantId: 2, stockTN: 4 }),
  });
  assert.equal(dbState.auditRows[0].productLabel, 'Cambio manual (ML en Full)');
});
