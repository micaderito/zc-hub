/**
 * Tests de conflictsService.js (getAnalysis): cruza publicaciones de ML y TN por SKU para
 * detectar coincidencias, solo-ML, solo-TN, sin SKU y SKU duplicados.
 *
 * Mockeamos:
 * - '../src/store.js' (tokens, getMlToken, tryRefreshMlToken, setMlTokenKnownInvalid,
 *   setTnTokenKnownInvalid, setResolutionFromAnalysis) — no hay tokens reales.
 * - '../src/db.js' (hasDatabase, getAnalysisSnapshot, setAnalysisSnapshot) — no hay Postgres real.
 * - '../src/lib/mercadolibre.js' (fetchWith429Retry) — conflictsService pega directo a la API
 *   de búsqueda/multiget de ML con esta función, sin pasar por getItem/getItems.
 * - '../src/lib/tiendanube.js' (getProducts) — TN devuelve productos con variants/images embebidos.
 * - '../src/services/alertsService.js' (evaluateStockAlerts) — storeSnapshot() la llama
 *   fire-and-forget en cada escritura; acá no es lo que se testea (ver alertsService.test.js).
 */
import { test, before, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as stockEcho from '../src/lib/stockEcho.js';

const storeState = {
  tokens: {
    mercadolibre: { access_token: null, user_id: null },
    tiendanube: { access_token: null, store_id: null }
  },
  mlToken: null,
  refreshedToken: null,
  setMlInvalidCalls: [],
  setTnInvalidCalls: [],
  resolutionCalls: [],
};

const dbState = { hasDb: false, snapshot: null, setSnapshotCalls: [], auditLogs: [], priceAudits: [], renames: [] };
const alertCalls = [];

const mlState = { responder: null, getItemImpl: null, getItemStatusOverride: null };
const tnState = { getProductsImpl: null, getProductImpl: null };

function makeRes({ status = 200, json = null } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => json,
    text: async () => JSON.stringify(json ?? {}),
  };
}

let conflictsService;
before(async () => {
  mock.module('../src/store.js', {
    exports: {
      tokens: storeState.tokens,
      getMlToken: async () => storeState.mlToken,
      tryRefreshMlToken: async () => storeState.refreshedToken,
      setMlTokenKnownInvalid: (v) => storeState.setMlInvalidCalls.push(v),
      setTnTokenKnownInvalid: (v) => storeState.setTnInvalidCalls.push(v),
      setResolutionFromAnalysis: (ml, tn) => storeState.resolutionCalls.push({ ml, tn }),
      getMlItemBySku: (sku) => storeState.mlBySku?.[sku] ?? null,
    },
  });
  mock.module('../src/db.js', {
    exports: {
      hasDatabase: () => dbState.hasDb,
      getAnalysisSnapshot: async () => dbState.snapshot,
      setAnalysisSnapshot: async (d) => { dbState.setSnapshotCalls.push(d); dbState.snapshot = { at: Date.now(), data: d }; },
      invalidateAnalysisCache: async () => { dbState.snapshot = null; },
      insertAuditLog: async (row) => { dbState.auditLogs.push(row); },
      insertPriceAudit: async (row) => { dbState.priceAudits.push(row); },
      renameSkuEverywhere: async (from, to, source) => { dbState.renames.push({ from, to, source }); return { moved: { product_costs: 1 }, discarded: {} }; },
    },
  });
  mock.module('../src/lib/mercadolibre.js', {
    exports: {
      fetchWith429Retry: async (url, opts, ctx) => mlState.responder(url, opts, ctx),
      getItem: async (token, itemId) => (mlState.getItemImpl ? mlState.getItemImpl(itemId) : null),
      // getItemOrStatus: por default se deriva de getItemImpl (200 si devuelve algo, 404 si no);
      // los tests de fallas transitorias (429/5xx) usan el override para simular el status real.
      getItemOrStatus: async (token, itemId) => {
        if (mlState.getItemStatusOverride) return mlState.getItemStatusOverride(itemId);
        const item = mlState.getItemImpl ? mlState.getItemImpl(itemId) : null;
        return { item, status: item ? 200 : 404 };
      },
    },
  });
  mock.module('../src/lib/tiendanube.js', {
    exports: {
      getProducts: async (token, storeId) => tnState.getProductsImpl(token, storeId),
      getProduct: async (token, storeId, productId) => (tnState.getProductImpl ? tnState.getProductImpl(productId) : null),
    },
  });
  mock.module('../src/services/alertsService.js', {
    exports: { evaluateStockAlerts: async () => { alertCalls.push(dbState.renames.length); } },
  });
  conflictsService = await import('../src/services/conflictsService.js');
  conflictsService.__setMultigetRetryDelayForTests(0);
});

beforeEach(() => {
  storeState.tokens.mercadolibre = { access_token: null, user_id: null };
  storeState.tokens.tiendanube = { access_token: null, store_id: null };
  storeState.mlToken = null;
  storeState.refreshedToken = null;
  storeState.setMlInvalidCalls = [];
  storeState.setTnInvalidCalls = [];
  storeState.resolutionCalls = [];
  dbState.hasDb = false;
  dbState.snapshot = null;
  dbState.setSnapshotCalls = [];
  dbState.auditLogs = [];
  dbState.priceAudits = [];
  dbState.renames = [];
  alertCalls.length = 0;
  mlState.responder = null;
  conflictsService.__resetStockEchoesForTests();
  mlState.getItemImpl = null;
  mlState.getItemStatusOverride = null;
  tnState.getProductsImpl = null;
  tnState.getProductImpl = null;
  conflictsService.__resetSnapshotCacheForTests();
});

test('ni ML ni TN conectados: mlConnected/tnConnected false, listas vacías', async () => {
  const result = await conflictsService.getAnalysis();
  assert.equal(result.mlConnected, false);
  assert.equal(result.tnConnected, false);
  assert.deepEqual(result.matched, []);
  assert.deepEqual(result.summary.totalML, 0);
});

test('ML conectado sin user_id: no intenta buscar, mlRows vacío', async () => {
  storeState.mlToken = 'tok';
  storeState.tokens.mercadolibre.user_id = null;
  let called = false;
  mlState.responder = () => { called = true; return makeRes({ json: {} }); };
  const result = await conflictsService.getAnalysis();
  assert.equal(result.mlConnected, true);
  assert.equal(called, false);
  assert.deepEqual(result.mlRows, undefined); // no se expone directo, solo vía summary
  assert.equal(result.summary.totalML, 0);
});

test('ML: trae ítems (uno con variantes, otro simple) vía search + multiget', async () => {
  storeState.mlToken = 'tok';
  storeState.tokens.mercadolibre.user_id = 999;
  mlState.responder = (url) => {
    if (url.includes('/items/search')) {
      return makeRes({ json: { results: ['MLA1', 'MLA2'], paging: { total: 2 } } });
    }
    if (url.includes('/items/bulk?ids=')) {
      return makeRes({
        json: [
          {
            code: 200,
            body: {
              id: 'MLA1',
              title: 'Cuaderno',
              catalog_listing: false,
              variations: [
                { id: 10, seller_sku: 'SKU-A', price: 100, available_quantity: 5 },
              ],
            },
          },
          {
            code: 200,
            body: { id: 'MLA2', title: 'Lapicera', catalog_listing: false, seller_sku: 'SKU-B', price: 50, available_quantity: 2 },
          },
        ],
      });
    }
    throw new Error('URL inesperada ' + url);
  };
  const result = await conflictsService.getAnalysis();
  assert.equal(result.summary.totalML, 2);
  assert.equal(result.onlyML.length, 2); // sin TN conectado, todo cae en onlyML
});

test('ML: paginación scan sigue el scroll_id hasta agotar resultados', async () => {
  storeState.mlToken = 'tok';
  storeState.tokens.mercadolibre.user_id = 999;
  const scrollsSeen = [];
  let call = 0;
  mlState.responder = (url) => {
    if (url.includes('/items/search')) {
      assert.ok(url.includes('search_type=scan'), 'debe usar search_type=scan');
      const u = new URL(url);
      scrollsSeen.push(u.searchParams.get('scroll_id'));
      call++;
      if (call === 1) return makeRes({ json: { results: Array.from({ length: 100 }, (_, i) => `MLA${i}`), paging: { total: 150 }, scroll_id: 'SCROLL-1' } });
      if (call === 2) return makeRes({ json: { results: Array.from({ length: 50 }, (_, i) => `MLB${i}`), scroll_id: 'SCROLL-1' } });
      return makeRes({ json: { results: [], scroll_id: 'SCROLL-1' } });
    }
    if (url.includes('/items/bulk?ids=')) return makeRes({ json: [] });
    throw new Error('URL inesperada ' + url);
  };
  await conflictsService.getAnalysis();
  assert.equal(scrollsSeen[0], null, 'la primera llamada no manda scroll_id');
  assert.equal(scrollsSeen[1], 'SCROLL-1', 'la segunda reenvía el scroll_id');
  assert.ok(call >= 3, 'sigue paginando hasta que results viene vacío');
});

test('ML: 401 en la búsqueda dispara refresh de token y reintenta', async () => {
  storeState.mlToken = 'old-tok';
  storeState.tokens.mercadolibre.user_id = 999;
  storeState.refreshedToken = 'new-tok';
  let usedTokens = [];
  mlState.responder = (url, opts) => {
    const auth = opts.headers.Authorization;
    usedTokens.push(auth);
    if (url.includes('/items/search')) {
      if (auth.includes('old-tok')) return makeRes({ status: 401, json: { message: 'invalid token' } });
      return makeRes({ json: { results: [], paging: { total: 0 } } });
    }
    return makeRes({ json: [] });
  };
  const result = await conflictsService.getAnalysis();
  assert.equal(result.mlAuthError, false);
  assert.ok(usedTokens.some((t) => t.includes('new-tok')));
});

test('ML: 401 persiste incluso tras refrescar → mlAuthError true y marca token inválido', async () => {
  storeState.mlToken = 'old-tok';
  storeState.tokens.mercadolibre.user_id = 999;
  storeState.refreshedToken = null; // no se pudo refrescar
  mlState.responder = (url) => {
    if (url.includes('/items/search')) return makeRes({ status: 401, json: { message: 'invalid token' } });
    return makeRes({ json: [] });
  };
  const result = await conflictsService.getAnalysis();
  assert.equal(result.mlAuthError, true);
  assert.deepEqual(storeState.setMlInvalidCalls, [true]);
});

test('TN: conectado trae productos con variantes e imágenes', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '55' };
  tnState.getProductsImpl = async () => [
    {
      id: 1,
      name: { es: 'Cuaderno' },
      images: [{ id: 1, src: 'http://img/1.jpg' }],
      variants: [{ id: 10, sku: 'SKU-A', price: '100', stock: 3, image_id: 1, values: [{ es: 'Grande' }] }],
    },
  ];
  const result = await conflictsService.getAnalysis();
  assert.equal(result.summary.totalTN, 1);
  assert.equal(result.onlyTN.length, 1);
  assert.equal(result.onlyTN[0].thumbnail, 'https://img/1.jpg', 'debe forzar https');
});

test('TN: error con status 401 marca token TN inválido y no lanza', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '55' };
  tnState.getProductsImpl = async () => { const e = new Error('unauthorized'); e.status = 401; throw e; };
  const result = await conflictsService.getAnalysis();
  assert.equal(result.summary.totalTN, 0);
  assert.deepEqual(storeState.setTnInvalidCalls, [true]);
});

test('ML y TN con el mismo SKU quedan matched; SKU duplicado en ML se agrupa aparte', async () => {
  storeState.mlToken = 'tok';
  storeState.tokens.mercadolibre.user_id = 999;
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '55' };
  mlState.responder = (url) => {
    if (url.includes('/items/search')) return makeRes({ json: { results: ['MLA1', 'MLA2', 'MLA3'], paging: { total: 3 } } });
    if (url.includes('/items/bulk?ids=')) {
      return makeRes({
        json: [
          { code: 200, body: { id: 'MLA1', title: 'A', catalog_listing: false, seller_sku: 'SKU-MATCH', price: 10, available_quantity: 1 } },
          { code: 200, body: { id: 'MLA2', title: 'B', catalog_listing: false, seller_sku: 'DUP', price: 10, available_quantity: 1 } },
          { code: 200, body: { id: 'MLA3', title: 'C', catalog_listing: false, seller_sku: 'DUP', price: 10, available_quantity: 1 } },
        ],
      });
    }
    throw new Error('URL inesperada ' + url);
  };
  tnState.getProductsImpl = async () => [
    { id: 1, name: 'X', images: [], variants: [{ id: 10, sku: 'SKU-MATCH', price: 10, stock: 1 }] },
  ];
  const result = await conflictsService.getAnalysis();
  assert.equal(result.matched.length, 1);
  assert.equal(result.matched[0].sku, 'SKU-MATCH');
  assert.equal(result.duplicateSkuML.length, 1);
  assert.equal(result.duplicateSkuML[0].sku, 'DUP');
  assert.equal(result.mappings.length, 1);
  assert.equal(storeState.resolutionCalls.length, 2, 'al guardar la foto y al calcular el análisis');
});

test('varias publicaciones de catálogo creadas juntas no se cuelan por caer en la misma tanda de 20', async () => {
  // Simula crear ~20 publicaciones de catálogo de una: el scan de ML las devuelve seguidas, así
  // que ocupan una tanda entera del multiget (batchSize=20) sin ningún ítem propio mezclado.
  const catalogIds = Array.from({ length: 20 }, (_, i) => `MLC${i + 1}`);
  const allIds = [...catalogIds, 'MLA-ORIG'];
  storeState.mlToken = 'tok';
  storeState.tokens.mercadolibre.user_id = 999;
  mlState.responder = (url) => {
    if (url.includes('/items/search')) return makeRes({ json: { results: allIds, paging: { total: allIds.length } } });
    if (url.includes('/items/bulk?ids=')) {
      const idsParam = new URL(url).searchParams.get('ids').split(',');
      const bodies = idsParam.map((id) => (id === 'MLA-ORIG'
        ? { id: 'MLA-ORIG', title: 'Original', catalog_listing: false, seller_sku: 'DUP-SKU', price: 10, available_quantity: 1 }
        : { id, title: 'Catálogo', catalog_listing: true, seller_sku: 'DUP-SKU', price: 10, available_quantity: 1 }));
      return makeRes({ json: bodies.map((body) => ({ code: 200, body })) });
    }
    throw new Error('URL inesperada ' + url);
  };
  const result = await conflictsService.getAnalysis();
  assert.equal(result.summary.totalML, 1, 'las 20 publicaciones de catálogo no entran al snapshot');
  assert.equal(result.onlyML.length, 1);
  assert.equal(result.onlyML[0].itemId, 'MLA-ORIG');
  assert.equal(result.duplicateSkuML.length, 0, 'sin publicaciones de catálogo no hay SKU duplicado que armar');
});

test('ítems sin SKU van a noSkuML / noSkuTN', async () => {
  storeState.mlToken = 'tok';
  storeState.tokens.mercadolibre.user_id = 999;
  mlState.responder = (url) => {
    if (url.includes('/items/search')) return makeRes({ json: { results: ['MLA1'], paging: { total: 1 } } });
    if (url.includes('/items/bulk?ids=')) {
      return makeRes({ json: [{ code: 200, body: { id: 'MLA1', title: 'Sin sku', catalog_listing: false, price: 1, available_quantity: 1 } }] });
    }
    throw new Error('URL inesperada ' + url);
  };
  const result = await conflictsService.getAnalysis();
  assert.equal(result.noSkuML.length, 1);
});

test('las filas de ML traen el formato de la publicación (legacy / User Products / simple) para Publicaciones', async () => {
  storeState.mlToken = 'tok';
  storeState.tokens.mercadolibre.user_id = 999;
  mlState.responder = (url) => {
    if (url.includes('/items/search')) return makeRes({ json: { results: ['MLA1', 'MLA2', 'MLA3'], paging: { total: 3 } } });
    return makeRes({
      json: [
        { code: 200, body: { id: 'MLA1', title: 'Cuaderno', sold_quantity: 37, status: 'active', variations: [{ id: 10, seller_sku: 'A', price: 1, available_quantity: 1 }] } },
        { code: 200, body: { id: 'MLA2', title: 'Agenda Lila', user_product_id: 'MLAU1', family_name: 'Agenda', domain_id: 'MLA-AGENDAS', seller_sku: 'B', price: 1, available_quantity: 1 } },
        { code: 200, body: { id: 'MLA3', title: 'Lapicera', seller_sku: 'C', price: 1, available_quantity: 1 } },
      ],
    });
  };
  const { mlRows } = await conflictsService.getCatalogRows();
  const byId = Object.fromEntries(mlRows.map((r) => [r.itemId, r]));
  assert.equal(byId.MLA1.format, 'legacy');
  assert.equal(byId.MLA1.soldQuantity, 37);
  assert.equal(byId.MLA1.familyName, undefined, 'los campos de ficha solo van en User Products (egress)');
  assert.equal(byId.MLA2.format, 'up');
  assert.equal(byId.MLA2.familyName, 'Agenda');
  assert.equal(byId.MLA2.domainId, 'MLA-AGENDAS');
  assert.equal(byId.MLA3.format, 'simple');
});

test('getCatalogRows con snapshot devuelve todas las filas crudas (también sin SKU) sin llamar a ML', async () => {
  dbState.hasDb = true;
  dbState.snapshot = {
    at: Date.now(),
    data: { mlRows: [{ itemId: 'MLA1', sku: null }, { itemId: 'MLA2', sku: 'X' }], tnRows: [], mlConnected: true, tnConnected: false },
  };
  let called = false;
  mlState.responder = () => { called = true; return makeRes({ json: {} }); };
  const r = await conflictsService.getCatalogRows();
  assert.equal(r.mlRows.length, 2);
  assert.equal(called, false);
});

test('getAnalysis con snapshot: computa desde las filas del snapshot sin llamar a ML/TN', async () => {
  dbState.hasDb = true;
  dbState.snapshot = {
    at: Date.now(),
    data: {
      mlRows: [{ type: 'ml', itemId: 'MLA1', variationId: null, title: 'X', sku: 'S1', hasSku: true, price: 1, stock: 1 }],
      tnRows: [],
      mlConnected: true,
      tnConnected: false,
    },
  };
  storeState.mlToken = 'tok';
  storeState.tokens.mercadolibre.user_id = 999;
  let called = false;
  mlState.responder = () => { called = true; return makeRes({ json: {} }); };
  const result = await conflictsService.getAnalysis();
  assert.equal(result.summary.totalML, 1);
  assert.equal(result.onlyML.length, 1);
  assert.equal(called, false, 'no debe pegarle a ML si hay snapshot');
});

test('getAnalysis sin snapshot pero con DB: corre el crawl y guarda el snapshot', async () => {
  dbState.hasDb = true;
  dbState.snapshot = null;
  const result = await conflictsService.getAnalysis();
  assert.equal(result.mlConnected, false);
  assert.equal(dbState.setSnapshotCalls.length, 1);
  assert.ok(Array.isArray(dbState.setSnapshotCalls[0].mlRows), 'el snapshot guarda filas crudas mlRows');
});

test('getAnalysis({ force }) ignora el snapshot y vuelve a crawlear', async () => {
  dbState.hasDb = true;
  dbState.snapshot = { at: Date.now(), data: { mlRows: [{ type: 'ml', itemId: 'OLD', variationId: null, title: 'viejo', sku: 'S', hasSku: true, price: 1, stock: 1 }], tnRows: [], mlConnected: true } };
  let searchCalled = false;
  storeState.mlToken = 'tok';
  storeState.tokens.mercadolibre.user_id = 999;
  mlState.responder = (url) => {
    if (url.includes('/items/search')) { searchCalled = true; return makeRes({ json: { results: [], paging: { total: 0 } } }); }
    return makeRes({ json: [] });
  };
  await conflictsService.getAnalysis({ force: true });
  assert.equal(searchCalled, true, 'con force debe re-crawlear aunque haya snapshot');
});

test('getAnalysis: llamadas concurrentes sin caché comparten la misma ejecución (dedup in-flight)', async () => {
  storeState.mlToken = 'tok';
  storeState.tokens.mercadolibre.user_id = 999;
  let searchCalls = 0;
  mlState.responder = async (url) => {
    if (url.includes('/items/search')) {
      searchCalls++;
      await new Promise((r) => setTimeout(r, 20));
      return makeRes({ json: { results: [], paging: { total: 0 } } });
    }
    return makeRes({ json: [] });
  };
  const [a, b] = await Promise.all([conflictsService.getAnalysis(), conflictsService.getAnalysis()]);
  assert.equal(searchCalls, 1, 'las dos llamadas concurrentes deben compartir el mismo crawl en curso');
  assert.deepEqual(a, b);
});

// ─── Parches puntuales del snapshot ──────────────────────────────────────────

function snapshotWithMlVariations() {
  return {
    at: Date.now(),
    data: {
      mlRows: [
        { type: 'ml', itemId: 'MLA1', variationId: '10', title: 'X', sku: 'A', hasSku: true, price: 100, stock: 5 },
        { type: 'ml', itemId: 'MLA1', variationId: '11', title: 'X', sku: 'B', hasSku: true, price: 100, stock: 3 },
      ],
      tnRows: [],
      mlConnected: true,
    },
  };
}

test('patchMlPrice: aplica el precio a TODAS las filas del ítem (variaciones legacy)', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  await conflictsService.patchMlPrice('MLA1', 250);
  const result = await conflictsService.getAnalysis();
  assert.deepEqual(result.onlyML.map((r) => r.price), [250, 250]);
});

test('patchMlStock: actualiza solo la variación indicada', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  await conflictsService.patchMlStock('MLA1', '10', 99);
  const result = await conflictsService.getAnalysis();
  const byVar = Object.fromEntries(result.onlyML.map((r) => [r.variationId, r.stock]));
  assert.equal(byVar['10'], 99);
  assert.equal(byVar['11'], 3, 'la otra variación no cambia');
});

test('patchMlStock: devuelve el stock previo y el SKU, para que el historial cuente el cambio', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  const before = await conflictsService.patchMlStock('MLA1', '10', 99);
  assert.deepEqual(before, { stockBefore: 5, sku: 'A' });
});

test('patchMlStock: devuelve el previo aunque el stock no cambie (mismo valor)', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  const before = await conflictsService.patchMlStock('MLA1', '10', 5);
  assert.deepEqual(before, { stockBefore: 5, sku: 'A' });
});

test('patchMlStock: fila inexistente en el snapshot → null (no inventa un stock previo)', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  const before = await conflictsService.patchMlStock('MLA-INEXISTENTE', null, 7);
  assert.equal(before, null);
});

test('patchMlSku: cambiar el SKU re-clasifica en la próxima lectura (matchea con TN)', async () => {
  dbState.hasDb = true;
  dbState.snapshot = {
    at: Date.now(),
    data: {
      mlRows: [{ type: 'ml', itemId: 'MLA1', variationId: null, title: 'X', sku: 'VIEJO', hasSku: true, price: 1, stock: 1 }],
      tnRows: [{ type: 'tn', productId: 5, variantId: 50, productName: 'X', sku: 'NUEVO', hasSku: true, price: 1, stock: 1 }],
      mlConnected: true, tnConnected: true,
    },
  };
  let r = await conflictsService.getAnalysis();
  assert.equal(r.matched.length, 0, 'antes del patch no matchean');
  await conflictsService.patchMlSku('MLA1', null, 'NUEVO');
  r = await conflictsService.getAnalysis();
  assert.equal(r.matched.length, 1, 'tras igualar el SKU quedan matched');
});

test('patchTnSku no se pierde si un crawl de reconcile termina después del parche', async () => {
  // Reproduce el bug: el snapshot está viejo (> SNAPSHOT_STALE_MS), así que getAnalysis()
  // dispara un reconcile en background. fetchRawRows() tarda (sin lock) y devuelve el estado
  // DE ANTES de la edición del usuario. Si el parche no espera ese crawl, el crawl termina
  // después y pisa el SKU recién editado con el valor viejo.
  dbState.hasDb = true;
  const staleAt = Date.now() - 7 * 60 * 60 * 1000; // > 6h
  dbState.snapshot = {
    at: staleAt,
    data: {
      mlRows: [{ type: 'ml', itemId: 'MLA1', variationId: null, title: 'X', sku: 'NUEVO', hasSku: true, price: 1, stock: 1 }],
      tnRows: [{ type: 'tn', productId: 5, variantId: 50, productName: 'X', sku: 'VIEJO', hasSku: true, price: 1, stock: 1 }],
      mlConnected: true, tnConnected: true,
    },
  };
  storeState.mlToken = 'tok';
  storeState.tokens.mercadolibre.user_id = 999;
  mlState.responder = async (url) => {
    if (url.includes('/items/search')) {
      await new Promise((r) => setTimeout(r, 30));
      return makeRes({ json: { results: ['MLA1'], paging: { total: 1 } } });
    }
    if (url.includes('/items/bulk?ids=')) {
      return makeRes({
        json: [{ code: 200, body: { id: 'MLA1', title: 'X', catalog_listing: false, seller_sku: 'NUEVO', price: 1, available_quantity: 1 } }],
      });
    }
    return makeRes({ json: [] });
  };
  tnState.getProductsImpl = async () => {
    await new Promise((r) => setTimeout(r, 30));
    // El crawl "ve" el catálogo de TN de antes de la edición del usuario.
    return [{ id: 5, name: { es: 'X' }, variants: [{ id: 50, sku: 'VIEJO', stock: 1, price: '1' }], images: [] }];
  };
  storeState.tokens.tiendanube = { access_token: 'tok', store_id: 1 };

  // getAnalysis() sirve del snapshot viejo y dispara el reconcile en background (no lo espera).
  await conflictsService.getAnalysis();
  // El usuario edita el SKU de TN mientras el crawl de arriba sigue en vuelo.
  await conflictsService.patchTnSku(5, 50, 'NUEVO');
  // Deja tiempo de sobra a que el crawl en background (delay de 30ms simulado arriba) termine
  // de escribir, para comprobar el estado FINAL (no si el parche ganó una carrera de timing).
  await new Promise((r) => setTimeout(r, 100));

  const result = await conflictsService.getAnalysis();
  assert.equal(result.matched.length, 1, 'el parche debe ganarle al crawl que empezó antes');
  assert.equal(result.matched[0].tn.sku, 'NUEVO');
});

test('invalidateSnapshot: descarta el snapshot (memoria + DB)', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  await conflictsService.invalidateSnapshot();
  assert.equal(dbState.snapshot, null);
});

test('refreshMlItemInSnapshot: reemplaza las filas del ítem con lo que trae getItem', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  mlState.getItemImpl = (id) => (id === 'MLA1'
    ? { id: 'MLA1', title: 'X', catalog_listing: false, seller_sku: 'SOLO', price: 999, available_quantity: 7 }
    : null);
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  const result = await conflictsService.getAnalysis();
  // Las 2 variaciones viejas se reemplazan por 1 fila simple con el nuevo precio/stock.
  assert.equal(result.onlyML.length, 1);
  assert.equal(result.onlyML[0].price, 999);
  assert.equal(result.onlyML[0].stock, 7);
});

test('refreshMlItemInSnapshot: una publicación de catálogo (catalog_listing: true) no entra al snapshot', async () => {
  dbState.hasDb = true;
  // MLA1 ya tiene 2 variaciones propias en el snapshot; MLA-CAT es una publicación nueva de
  // catálogo que ML obligó a crear y que se actualiza sola — no debe aparecer como producto.
  dbState.snapshot = snapshotWithMlVariations();
  mlState.getItemImpl = (id) => (id === 'MLA-CAT'
    ? { id: 'MLA-CAT', title: 'Cuaderno (catálogo)', catalog_listing: true, seller_sku: 'SOLO', price: 999, available_quantity: 7 }
    : null);
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA-CAT');
  const result = await conflictsService.getAnalysis();
  assert.equal(result.onlyML.length, 2, 'no se agregó ninguna fila nueva por la publicación de catálogo');
  assert.ok(!result.onlyML.some((r) => r.itemId === 'MLA-CAT'));
});

test('refreshMlItemInSnapshot: si una fila existente pasa a catalog_listing: true, se saca del snapshot', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  mlState.getItemImpl = (id) => (id === 'MLA1'
    ? { id: 'MLA1', title: 'X', catalog_listing: true, seller_sku: 'SOLO', price: 999, available_quantity: 7 }
    : null);
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  const result = await conflictsService.getAnalysis();
  assert.equal(result.onlyML.length, 0);
});

test('refreshMlItemInSnapshot: una publicación finalizada en ML (closed) sale del snapshot', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  mlState.getItemImpl = (id) => (id === 'MLA1'
    ? { id: 'MLA1', title: 'X', status: 'closed', catalog_listing: false, seller_sku: 'SOLO-FULL', price: 999, available_quantity: 7 }
    : null);
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  const result = await conflictsService.getAnalysis();
  assert.equal(result.onlyML.length, 0);
});

test('dropGoneMlRows: la inactiva sale solo si otra publicación vende su SKU; cerrada siempre; pausada nunca', () => {
  const rows = [
    { itemId: 'OLD', variationId: '1', sku: 'A', status: 'inactive' },
    { itemId: 'NEW', variationId: null, sku: 'A', status: 'active' },
    { itemId: 'MOD', variationId: null, sku: 'B', status: 'inactive' },
    { itemId: 'CLO', variationId: null, sku: 'C', status: 'closed' },
    { itemId: 'PAU', variationId: null, sku: 'D', status: 'paused' },
  ];
  assert.deepEqual(conflictsService.dropGoneMlRows(rows).map((r) => r.itemId), ['NEW', 'MOD', 'PAU']);
});

// ─── Historial de los dos canales: el diff del refresh registra lo que hizo la plataforma ────

/** Ítem MLA1 con sus dos variaciones (10 y 11), con el stock que se le pase. */
function mlItemWithStocks(stock10, stock11) {
  return {
    id: 'MLA1',
    title: 'X',
    catalog_listing: false,
    variations: [
      { id: 10, seller_sku: 'A', price: 100, available_quantity: stock10 },
      { id: 11, seller_sku: 'B', price: 100, available_quantity: stock11 },
    ],
  };
}

test('refreshMlItemInSnapshot: un cambio de stock que hizo ML entra al historial como externo', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations(); // variación 10 en 5, variación 11 en 3
  mlState.getItemImpl = () => mlItemWithStocks(4, 3);
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  assert.equal(dbState.auditLogs.length, 1, 'solo la variación que se movió');
  assert.deepEqual(
    (({ sku, source, actor, updatedChannel, stockBefore, stockAfter }) =>
      ({ sku, source, actor, updatedChannel, stockBefore, stockAfter }))(dbState.auditLogs[0]),
    { sku: 'A', source: 'externo', actor: 'plataforma', updatedChannel: 'mercadolibre', stockBefore: 5, stockAfter: 4 },
  );
});

test('refreshMlItemInSnapshot: lo que escribió el hub no se registra dos veces (eco)', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  // El hub baja la variación 10 a 4: patchMlStock deja el eco y el flujo que lo pidió ya escribió
  // su propia línea del historial.
  await conflictsService.patchMlStock('MLA1', '10', 4);
  // ML avisa del mismo cambio por el webhook `items`. El snapshot ya está en 4, pero simulamos el
  // caso peor: que el diff vea la diferencia igual (el webhook podría haber llegado antes).
  conflictsService.__resetSnapshotCacheForTests();
  dbState.snapshot = snapshotWithMlVariations();
  mlState.getItemImpl = () => mlItemWithStocks(4, 3);
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  assert.deepEqual(dbState.auditLogs, [], 'el eco tapa el cambio propio');
});

test('refreshMlItemInSnapshot: el eco solo tapa el valor que escribió el hub', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  await conflictsService.patchMlStock('MLA1', '10', 4);
  conflictsService.__resetSnapshotCacheForTests();
  dbState.snapshot = snapshotWithMlVariations();
  // ML terminó con otro número (2, no 4): eso NO lo escribimos nosotros y tiene que verse.
  mlState.getItemImpl = () => mlItemWithStocks(2, 3);
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  assert.equal(dbState.auditLogs.length, 1);
  assert.equal(dbState.auditLogs[0].stockAfter, 2);
});

test('refreshMlItemInSnapshot: una variación nueva no cuenta como movimiento de stock', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  mlState.getItemImpl = () => ({
    id: 'MLA1',
    title: 'X',
    catalog_listing: false,
    variations: [
      { id: 10, seller_sku: 'A', price: 100, available_quantity: 5 },
      { id: 11, seller_sku: 'B', price: 100, available_quantity: 3 },
      { id: 12, seller_sku: 'C', price: 100, available_quantity: 9 },
    ],
  });
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  assert.deepEqual(dbState.auditLogs, [], 'sin fila vieja no hay antes/después que contar');
});

test('refreshMlItemInSnapshot: un cambio en una fila sin SKU no se registra (no se podría mostrar)', async () => {
  dbState.hasDb = true;
  dbState.snapshot = {
    at: Date.now(),
    data: {
      mlRows: [{ type: 'ml', itemId: 'MLA9', variationId: null, title: 'Sin SKU', sku: null, hasSku: false, price: 1, stock: 5 }],
      tnRows: [],
      mlConnected: true,
    },
  };
  mlState.getItemImpl = () => ({ id: 'MLA9', title: 'Sin SKU', catalog_listing: false, price: 1, available_quantity: 2 });
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA9');
  assert.deepEqual(dbState.auditLogs, []);
});

test('refreshTnProductInSnapshot: el cambio que hizo TN entra al historial del lado TN', async () => {
  dbState.hasDb = true;
  dbState.snapshot = {
    at: Date.now(),
    data: {
      mlRows: [],
      tnRows: [{ type: 'tn', productId: 5, variantId: 50, productName: 'X', variantName: 'Rojo', sku: 'A', hasSku: true, price: 1, stock: 5 }],
      tnConnected: true,
    },
  };
  tnState.getProductImpl = () => ({
    id: 5,
    name: { es: 'X' },
    images: [],
    variants: [{ id: 50, sku: 'A', price: 1, stock: 4, values: [{ es: 'Rojo' }] }],
  });
  await conflictsService.refreshTnProductInSnapshot('tok', 1, 5);
  assert.equal(dbState.auditLogs.length, 1);
  assert.deepEqual(
    (({ sku, source, actor, updatedChannel, stockBefore, stockAfter }) =>
      ({ sku, source, actor, updatedChannel, stockBefore, stockAfter }))(dbState.auditLogs[0]),
    { sku: 'A', source: 'externo', actor: 'plataforma', updatedChannel: 'tiendanube', stockBefore: 5, stockAfter: 4 },
  );
});

// ─── Historial de precios: el diff del refresh registra lo que se cambió desde el panel ────────

/** Ítem MLA1 con sus dos variaciones (stock 5 y 3, como el snapshot) y el precio que se le pase. */
function mlItemWithPrice(price) {
  return {
    id: 'MLA1',
    title: 'X',
    catalog_listing: false,
    variations: [
      { id: 10, seller_sku: 'A', price, available_quantity: 5 },
      { id: 11, seller_sku: 'B', price, available_quantity: 3 },
    ],
  };
}

test('refreshMlItemInSnapshot: un cambio de precio hecho desde ML entra al historial de precios como externo', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations(); // las dos variaciones en $100
  mlState.getItemImpl = () => mlItemWithPrice(130);
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  assert.deepEqual(dbState.auditLogs, [], 'el stock no se movió');
  assert.deepEqual(
    dbState.priceAudits.map(({ sku, channel, priceBefore, priceAfter, source }) => ({ sku, channel, priceBefore, priceAfter, source })),
    [
      { sku: 'A', channel: 'mercadolibre', priceBefore: 100, priceAfter: 130, source: 'externo' },
      { sku: 'B', channel: 'mercadolibre', priceBefore: 100, priceAfter: 130, source: 'externo' },
    ],
  );
  assert.equal(dbState.priceAudits[0].productLabel, 'Cambio en ML');
});

test('refreshMlItemInSnapshot: un precio que escribió el hub no se registra como externo (eco, todas las variaciones)', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  stockEcho.rememberPriceWrite(stockEcho.mlPriceEchoKey('MLA1'), 130);
  mlState.getItemImpl = () => mlItemWithPrice(130);
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  assert.deepEqual(dbState.priceAudits, [], 'el eco tapa las DOS variaciones, no solo la primera');
});

test('refreshMlItemInSnapshot: el eco de precio solo tapa el valor que escribió el hub', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  stockEcho.rememberPriceWrite(stockEcho.mlPriceEchoKey('MLA1'), 130);
  mlState.getItemImpl = () => mlItemWithPrice(140);
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  assert.equal(dbState.priceAudits.length, 2);
  assert.ok(dbState.priceAudits.every((r) => r.priceAfter === 140));
});

test('refreshMlItemInSnapshot: un precio 0 (desconocido) no cuenta como cambio de precio', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  mlState.getItemImpl = () => mlItemWithPrice(0);
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  assert.deepEqual(dbState.priceAudits, []);
});

test('refreshTnProductInSnapshot: un cambio de precio hecho desde TN entra al historial de precios', async () => {
  dbState.hasDb = true;
  dbState.snapshot = {
    at: Date.now(),
    data: {
      mlRows: [],
      tnRows: [
        { type: 'tn', productId: 5, variantId: 50, productName: 'X', variantName: 'Rojo', sku: 'A', hasSku: true, price: 1000, stock: 5 },
        { type: 'tn', productId: 5, variantId: 51, productName: 'X', variantName: 'Azul', sku: 'B', hasSku: true, price: 1000, stock: 5 },
      ],
      tnConnected: true,
    },
  };
  // El hub había cambiado la variante 51 a 1200 (eco); la 50 la cambiaron desde el panel de TN.
  stockEcho.rememberPriceWrite(stockEcho.tnPriceEchoKey(5, 51), 1200);
  tnState.getProductImpl = () => ({
    id: 5,
    name: { es: 'X' },
    images: [],
    variants: [
      { id: 50, sku: 'A', price: '1100.00', stock: 5, values: [{ es: 'Rojo' }] },
      { id: 51, sku: 'B', price: '1200.00', stock: 5, values: [{ es: 'Azul' }] },
    ],
  });
  await conflictsService.refreshTnProductInSnapshot('tok', 1, 5);
  assert.deepEqual(
    dbState.priceAudits.map(({ sku, channel, priceBefore, priceAfter, source, productLabel }) =>
      ({ sku, channel, priceBefore, priceAfter, source, productLabel })),
    [{ sku: 'A', channel: 'tiendanube', priceBefore: 1000, priceAfter: 1100, source: 'externo', productLabel: 'Cambio en TN' }],
  );
});

test('refreshTnProductInSnapshot: "aplicar a todas las variantes" del hub tapa todas (eco del producto)', async () => {
  dbState.hasDb = true;
  dbState.snapshot = {
    at: Date.now(),
    data: {
      mlRows: [],
      tnRows: [
        { type: 'tn', productId: 5, variantId: 50, productName: 'X', variantName: 'Rojo', sku: 'A', hasSku: true, price: 1000, stock: 5 },
        { type: 'tn', productId: 5, variantId: 51, productName: 'X', variantName: 'Azul', sku: 'B', hasSku: true, price: 1000, stock: 5 },
      ],
      tnConnected: true,
    },
  };
  stockEcho.rememberPriceWrite(stockEcho.tnPriceEchoKey(5, null), 1300);
  tnState.getProductImpl = () => ({
    id: 5,
    name: { es: 'X' },
    images: [],
    variants: [
      { id: 50, sku: 'A', price: '1300.00', stock: 5, values: [{ es: 'Rojo' }] },
      { id: 51, sku: 'B', price: '1300.00', stock: 5, values: [{ es: 'Azul' }] },
    ],
  });
  await conflictsService.refreshTnProductInSnapshot('tok', 1, 5);
  assert.deepEqual(dbState.priceAudits, []);
});

// ─── refreshMlItemInSnapshot: no confundir "el ítem se borró" con "ML no contestó" ────────────

test('refreshMlItemInSnapshot: un 429 agotado NO toca el snapshot ni el historial', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  mlState.getItemStatusOverride = () => ({ item: null, status: 429 });

  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');

  const result = await conflictsService.getAnalysis();
  assert.equal(result.onlyML.length, 2, 'las filas del ítem se conservan tal cual estaban');
  assert.deepEqual(dbState.auditLogs, [], 'no se inventa un movimiento de stock que no pudimos observar');
});

test('refreshMlItemInSnapshot: un 5xx tampoco toca el snapshot', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  mlState.getItemStatusOverride = () => ({ item: null, status: 500 });

  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');

  const result = await conflictsService.getAnalysis();
  assert.equal(result.onlyML.length, 2);
});

test('refreshMlItemInSnapshot: un 404 real SÍ vacía las filas (el ítem se borró de verdad)', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  mlState.getItemStatusOverride = () => ({ item: null, status: 404 });

  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');

  const result = await conflictsService.getAnalysis();
  assert.equal(result.onlyML.length, 0);
});

// ─── readMlSnapshotRow / readTnSnapshotRow ───────────────────────────────────
// Se leen ANTES de escribir en el canal (a diferencia de patch* que devuelven el previo DESPUÉS
// del parche): incidente 2026-09-05, el webhook `items` de ML movía la foto al valor nuevo antes
// de que el worker mirara "de cuánto venía", y el cambio manual quedaba sin registrar.

function snapshotWithTnVariant() {
  return {
    at: Date.now(),
    data: {
      mlRows: [],
      tnRows: [{ type: 'tn', productId: 5, variantId: 50, productName: 'X', sku: 'TN-SKU', hasSku: true, price: 200, stock: 7 }],
      mlConnected: true,
    },
  };
}

test('readMlSnapshotRow: devuelve stock/precio/sku de la variación pedida', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  const row = await conflictsService.readMlSnapshotRow('MLA1', '10');
  assert.deepEqual(row, { stock: 5, price: 100, sku: 'A' });
});

test('readMlSnapshotRow: ítem sin variación (variationId null) matchea la fila sin variación', async () => {
  dbState.hasDb = true;
  dbState.snapshot = {
    at: Date.now(),
    data: {
      mlRows: [{ type: 'ml', itemId: 'MLA-SIMPLE', variationId: null, title: 'X', sku: 'S', hasSku: true, price: 50, stock: 2 }],
      tnRows: [],
      mlConnected: true,
    },
  };
  const row = await conflictsService.readMlSnapshotRow('MLA-SIMPLE', null);
  assert.deepEqual(row, { stock: 2, price: 50, sku: 'S' });
});

test('readMlSnapshotRow: fila inexistente en el snapshot → null', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  const row = await conflictsService.readMlSnapshotRow('MLA-INEXISTENTE', null);
  assert.equal(row, null);
});

test('readMlSnapshotRow: sin snapshot todavía → null', async () => {
  dbState.hasDb = true;
  dbState.snapshot = null;
  const row = await conflictsService.readMlSnapshotRow('MLA1', '10');
  assert.equal(row, null);
});

test('readMlSnapshotRow: no espera un crawl en curso (a diferencia de patchMlStock)', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  storeState.mlToken = 'tok';
  storeState.tokens.mercadolibre.user_id = 999;
  let releaseCrawl;
  mlState.responder = (url) => {
    if (url.includes('/items/search')) {
      return new Promise((resolve) => { releaseCrawl = () => resolve(makeRes({ json: { results: [], paging: { total: 0 } } })); });
    }
    return makeRes({ json: [] });
  };
  const crawlPromise = conflictsService.getAnalysis({ force: true });
  // readMlSnapshotRow no debería quedar colgado esperando al crawl.
  const row = await Promise.race([
    conflictsService.readMlSnapshotRow('MLA1', '10'),
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout: quedó esperando el crawl')), 200)),
  ]);
  assert.deepEqual(row, { stock: 5, price: 100, sku: 'A' });
  releaseCrawl();
  await crawlPromise;
});

test('readTnSnapshotRow: devuelve stock/precio/sku de la variante pedida', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithTnVariant();
  const row = await conflictsService.readTnSnapshotRow(5, 50);
  assert.deepEqual(row, { stock: 7, price: 200, sku: 'TN-SKU' });
});

test('readTnSnapshotRow: fila inexistente en el snapshot → null', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithTnVariant();
  const row = await conflictsService.readTnSnapshotRow(999, 999);
  assert.equal(row, null);
});

// ── Cambio de SKU: se propaga a todo el hub (skuRename.js + storeSnapshot) ──────────────────────

function snapshotSkuPair(mlSku, tnSku) {
  return {
    at: Date.now(),
    data: {
      mlRows: [{ type: 'ml', itemId: 'MLA1', variationId: null, title: 'X', sku: mlSku, hasSku: true, price: 1, stock: 1 }],
      tnRows: [{ type: 'tn', productId: 5, variantId: 50, productName: 'X', sku: tnSku, hasSku: true, price: 1, stock: 1 }],
      mlConnected: true, tnConnected: true,
    },
  };
}
const flush = () => new Promise((r) => setTimeout(r, 10));

test('cambio de SKU: con la otra punta todavía en el viejo no se mueve nada; al cambiarla, sí (una vez)', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotSkuPair('A', 'A');
  await conflictsService.patchMlSku('MLA1', null, 'B');
  await flush();
  assert.deepEqual(dbState.renames, [], 'TN sigue usando A: no es huérfano');
  await conflictsService.patchTnSku(5, 50, 'B');
  await flush();
  assert.deepEqual(dbState.renames, [{ from: 'A', to: 'B', source: 'parche' }]);
  // Las alertas se evalúan DESPUÉS de mover los datos al SKU nuevo.
  assert.equal(alertCalls.at(-1), 1);
});

test('cambio de SKU desde el panel de ML: el webhook lo detecta y lo propaga', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotSkuPair('A', 'B');
  mlState.getItemImpl = (id) => (id === 'MLA1'
    ? { id: 'MLA1', title: 'X', catalog_listing: false, seller_sku: 'B', price: 1, available_quantity: 1 }
    : null);
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  await flush();
  assert.deepEqual(dbState.renames, [{ from: 'A', to: 'B', source: 'webhook' }]);
  // El webhook que llega después ya encuentra B: no se repite.
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  await flush();
  assert.equal(dbState.renames.length, 1);
});

test('cambio de SKU: sacar la publicación del catálogo no es un renombre', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotSkuPair('A', 'B');
  mlState.getItemImpl = () => null; // 404: el ítem se borró
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  await flush();
  assert.deepEqual(dbState.renames, []);
});

// ─── Crawl incompleto (incidente 2026-12-05: ML contestó 403 a la mitad de las tandas) ─────────

const mlItem = (id, sku, stock = 5) => ({ id, title: id, catalog_listing: false, seller_sku: sku, price: 100, available_quantity: stock });
const bulkOk = (items) => makeRes({ json: items.map((it) => ({ id: it.id, status_code: 200, body: it })) });
const idsOf = (url) => new URL(url).searchParams.get('ids').split(',');

function connectMl(ids) {
  storeState.mlToken = 'tok';
  storeState.tokens.mercadolibre.user_id = 999;
  return (url, onBulk) => {
    if (url.includes('/items/search')) return makeRes({ json: { results: ids, paging: { total: ids.length } } });
    if (url.includes('/items/bulk?ids=')) return onBulk(idsOf(url));
    throw new Error('URL inesperada ' + url);
  };
}

function prevSnapshot(mlRows, tnRows = []) {
  dbState.hasDb = true;
  dbState.snapshot = { at: Date.now() - 7 * 60 * 60 * 1000, data: { mlRows, tnRows, mlConnected: true, tnConnected: true, mlAuthError: false } };
}

const mlRowOf = (id, sku, stock = 5) => ({ type: 'ml', itemId: id, variationId: null, sku, hasSku: true, stock, price: 100, title: id });

test('crawl: usa /items/bulk y lee status_code', async () => {
  const route = connectMl(['MLA1', 'MLA2']);
  mlState.responder = (url) => route(url, (ids) => bulkOk(ids.map((id, i) => mlItem(id, `S${i}`))));
  const result = await conflictsService.getAnalysis({ force: true });
  assert.equal(result.summary.totalML, 2);
  assert.equal(result.mlStaleItems, 0);
});

test('crawl: una tanda con 403 se reintenta y entra a la foto', async () => {
  const route = connectMl(['MLA1', 'MLA2']);
  let calls = 0;
  mlState.responder = (url) => route(url, (ids) => (++calls === 1 ? makeRes({ status: 403, json: { message: 'forbidden' } }) : bulkOk(ids.map((id) => mlItem(id, id)))));
  const result = await conflictsService.getAnalysis({ force: true });
  assert.equal(result.summary.totalML, 2);
  assert.equal(result.mlStaleItems, 0);
  assert.equal(calls, 2);
});

test('crawl: lo que sigue fallando conserva sus filas de la foto anterior (y no queda "solo en TN")', async () => {
  prevSnapshot([mlRowOf('MLA1', 'A'), mlRowOf('MLA2', 'B')], [{ type: 'tn', productId: 1, variantId: 11, sku: 'B', hasSku: true, stock: 5 }]);
  const route = connectMl(['MLA1', 'MLA2']);
  mlState.responder = (url) => route(url, (ids) => (ids.includes('MLA2') && ids.length === 1
    ? makeRes({ status: 403, json: {} })
    : makeRes({ json: ids.map((id) => (id === 'MLA2' ? { id, status_code: 403, body: null } : { id, status_code: 200, body: mlItem(id, 'A', 9) })) })));
  storeState.tokens.tiendanube = { access_token: 'tn', store_id: 1 };
  tnState.getProductsImpl = async () => [{ id: 1, name: { es: 'B' }, images: [], variants: [{ id: 11, sku: 'B', price: '100', stock: 5 }] }];
  const result = await conflictsService.getAnalysis({ force: true });
  assert.equal(result.summary.totalML, 2);
  assert.equal(result.mlStaleItems, 1);
  assert.equal(result.onlyTN.length, 0, 'B sigue con su par de ML');
  assert.equal(result.matched.length, 1);
  const saved = dbState.snapshot.data;
  assert.equal(saved.mlRows.find((r) => r.itemId === 'MLA1').stock, 9, 'lo que sí llegó se actualiza');
  assert.equal(saved.mlStaleItems, 1);
});

test('crawl: un ítem que ML ya no lista sale de la foto aunque otro haya fallado', async () => {
  prevSnapshot([mlRowOf('MLA1', 'A'), mlRowOf('MLA9', 'Z')]);
  const route = connectMl(['MLA1']);
  mlState.responder = (url) => route(url, () => makeRes({ status: 403, json: {} }));
  await conflictsService.getAnalysis({ force: true });
  assert.deepEqual(dbState.snapshot.data.mlRows.map((r) => r.itemId), ['MLA1']);
});

test('crawl: un 404 dentro del bulk es un ítem borrado, no una falla', async () => {
  prevSnapshot([mlRowOf('MLA1', 'A'), mlRowOf('MLA2', 'B')]);
  const route = connectMl(['MLA1', 'MLA2']);
  mlState.responder = (url) => route(url, () => makeRes({ json: [{ id: 'MLA1', status_code: 200, body: mlItem('MLA1', 'A') }, { id: 'MLA2', status_code: 404, body: null }] }));
  const result = await conflictsService.getAnalysis({ force: true });
  assert.equal(result.summary.totalML, 1);
  assert.equal(result.mlStaleItems, 0);
});

test('crawl: un timeout en una tanda no deja ML vacío', async () => {
  prevSnapshot([mlRowOf('MLA1', 'A')]);
  const route = connectMl(['MLA1']);
  mlState.responder = (url) => route(url, () => { throw Object.assign(new Error('ML request timeout'), { timeout: true }); });
  const result = await conflictsService.getAnalysis({ force: true });
  assert.equal(result.summary.totalML, 1);
  assert.equal(result.mlStaleItems, 1);
});

test('crawl: si el listado de ML se corta, ML queda como estaba', async () => {
  prevSnapshot([mlRowOf('MLA1', 'A'), mlRowOf('MLA2', 'B')]);
  storeState.mlToken = 'tok';
  storeState.tokens.mercadolibre.user_id = 999;
  let page = 0;
  mlState.responder = (url) => {
    if (url.includes('/items/search')) {
      page++;
      return page === 1 ? makeRes({ json: { results: ['MLA1'], scroll_id: 'S' } }) : makeRes({ status: 500, json: {} });
    }
    return bulkOk([mlItem('MLA1', 'A', 1)]);
  };
  const result = await conflictsService.getAnalysis({ force: true });
  assert.equal(result.summary.totalML, 2);
});

test('crawl: si TN falla, TN queda como estaba y ML se actualiza', async () => {
  prevSnapshot([mlRowOf('MLA1', 'A')], [{ type: 'tn', productId: 1, variantId: 11, sku: 'A', hasSku: true, stock: 5 }]);
  const route = connectMl(['MLA1']);
  mlState.responder = (url) => route(url, (ids) => bulkOk(ids.map((id) => mlItem(id, 'A', 3))));
  storeState.tokens.tiendanube = { access_token: 'tn', store_id: 1 };
  tnState.getProductsImpl = async () => { throw Object.assign(new Error('500'), { status: 500 }); };
  const result = await conflictsService.getAnalysis({ force: true });
  assert.equal(result.matched.length, 1);
  assert.equal(result.tnStale, true);
});

test('crawl: sin foto anterior, un crawl incompleto guarda lo que llegó', async () => {
  dbState.hasDb = true;
  const route = connectMl(['MLA1', 'MLA2']);
  mlState.responder = (url) => route(url, () => makeRes({ json: [{ id: 'MLA1', status_code: 200, body: mlItem('MLA1', 'A') }, { id: 'MLA2', status_code: 403, body: null }] }));
  const result = await conflictsService.getAnalysis({ force: true });
  assert.equal(result.summary.totalML, 1);
  assert.equal(result.mlStaleItems, 1);
});

// ─── Publicaciones en Full (lib/mlFull.js): solo se muestran ─────────────────────────────

const tnRowOf = (id, sku, stock = 5) => ({ type: 'tn', productId: id, variantId: id * 10, sku, hasSku: true, stock });

async function analysisOf(mlRows, tnRows) {
  dbState.hasDb = true;
  dbState.snapshot = { at: Date.now(), data: { mlRows, tnRows, mlConnected: true, tnConnected: true, mlAuthError: false } };
  return conflictsService.getAnalysis();
}

test('Full: se empareja con TN marcado `full`, también con el SKU terminado en -FULL, y no va a mappings', async () => {
  const r = await analysisOf(
    [{ ...mlRowOf('MLA1', '39045', 24), fulfillment: true }, { ...mlRowOf('MLA2', '70001-FULL', 7), fulfillment: true }, mlRowOf('MLA3', 'N')],
    [tnRowOf(1, '39045', 19), tnRowOf(2, '70001', 3), tnRowOf(3, 'N')],
  );
  assert.deepEqual(r.matched.map((p) => [p.sku, p.full === true]).sort(), [['39045', true], ['70001', true], ['N', false]]);
  assert.deepEqual(r.mappings.map((m) => m.sku), ['N']);
  assert.equal(r.onlyTN.length + r.onlyML.length + r.duplicateSkuML.length, 0);
});

test('Full: con una publicación normal del mismo SKU, el par es la normal y no hay SKU repetido', async () => {
  const r = await analysisOf([{ ...mlRowOf('MLA1', 'A'), fulfillment: true }, mlRowOf('MLA2', 'A')], [tnRowOf(1, 'A')]);
  assert.equal(r.matched.length, 1);
  assert.equal(r.matched[0].ml.itemId, 'MLA2');
  assert.equal(r.matched[0].full, undefined);
  assert.equal(r.duplicateSkuML.length, 0);
});

test('dos opciones de venta del mismo User Product son un solo par, en Full o no', async () => {
  for (const extra of [{}, { fulfillment: true }]) {
    const r = await analysisOf([{ ...mlRowOf('MLA1', 'A'), upId: 'U1', ...extra }, { ...mlRowOf('MLA2', 'A'), upId: 'U1', ...extra }], [tnRowOf(1, 'A')]);
    assert.equal(r.matched.length, 1);
    assert.equal(r.duplicateSkuML.length, 0);
  }
});

test('Full: sin par en TN va a "solo en ML"', async () => {
  const r = await analysisOf([{ ...mlRowOf('MLA1', 'A'), fulfillment: true }], []);
  assert.equal(r.onlyML.length, 1);
});

test('refreshMlItemInSnapshot: la marca de Full sale de la logística, no del inventory_id, y se va sola', async () => {
  dbState.hasDb = true;
  dbState.snapshot = snapshotWithMlVariations();
  const item = (type) => ({ id: 'MLA1', title: 'X', seller_sku: 'S', price: 1, available_quantity: 1, inventory_id: 'INV', shipping: { logistic_type: type } });
  mlState.getItemImpl = () => item('fulfillment');
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  assert.equal(dbState.snapshot.data.mlRows.find((r) => r.itemId === 'MLA1').fulfillment, true);
  mlState.getItemImpl = () => item('xd_drop_off');
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  assert.equal(dbState.snapshot.data.mlRows.find((r) => r.itemId === 'MLA1').fulfillment, undefined);
});

test('Full: el par con la publicación normal lleva aparte las unidades en Full (`fullStock`)', async () => {
  const full = (id, sku, stock, extra) => ({ ...mlRowOf(id, sku, stock), fulfillment: true, ...extra });
  for (const rows of [
    [mlRowOf('MLA1', 'A', 5), full('MLA2', 'A-FULL', 9)],
    [{ ...mlRowOf('MLA1', 'A', 5), upId: 'U1' }, full('MLA2', 'A', 9, { upId: 'U1' }), full('MLA3', 'A', 9, { upId: 'U1' })],
  ]) {
    const r = await analysisOf(rows, [tnRowOf(1, 'A', 5)]);
    assert.equal(r.matched.length, 1);
    assert.deepEqual([r.matched[0].ml.itemId, r.matched[0].full, r.matched[0].fullStock], ['MLA1', undefined, 9]);
    assert.equal(r.mappings.length, 1, 'sigue sincronizando');
  }
});

test('Full: rótulo de los cambios externos según qué publicación sincroniza el SKU', async () => {
  const labelFor = async (main, refresh) => {
    storeState.mlBySku = { A: main };
    dbState.hasDb = true;
    dbState.auditLogs.length = 0;
    dbState.snapshot = { at: Date.now(), data: {
      mlRows: [{ ...mlRowOf('MLA1', 'A', 5), fulfillment: true }], tnRows: [tnRowOf(5, 'A', 5)], mlConnected: true, tnConnected: true,
    } };
    await refresh();
    storeState.mlBySku = {};
    return dbState.auditLogs.map((a) => a.productLabel);
  };
  mlState.getItemImpl = () => ({ id: 'MLA1', title: 'X', seller_sku: 'A', price: 1, available_quantity: 9, shipping: { logistic_type: 'fulfillment' } });
  const mlRefresh = () => conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  assert.deepEqual(await labelFor({ itemId: 'MLA1', full: true }, mlRefresh), ['Cambio en ML Full']);
  assert.deepEqual(await labelFor({ itemId: 'MLA2' }, mlRefresh), ['Cambio en ML Full (otra publicación)']);

  const variantId = tnRowOf(5, 'A', 5).variantId;
  tnState.getProductImpl = () => ({ id: 5, name: { es: 'X' }, images: [], variants: [{ id: variantId, sku: 'A', price: 1, stock: 4, values: [] }] });
  const tnRefresh = () => conflictsService.refreshTnProductInSnapshot('tok', 1, 5);
  assert.deepEqual(await labelFor({ itemId: 'MLA1', full: true }, tnRefresh), ['Cambio en TN (ML en Full)']);
  assert.deepEqual(await labelFor({ itemId: 'MLA2' }, tnRefresh), ['Cambio en TN']);
});

test('Full: dos publicaciones en Full del mismo SKU son un solo par, con las unidades de las dos', async () => {
  const r = await analysisOf(
    [{ ...mlRowOf('MLA1', 'A', 4), fulfillment: true }, { ...mlRowOf('MLA2', 'A-FULL', 3), fulfillment: true }],
    [tnRowOf(1, 'A')],
  );
  assert.deepEqual([r.matched.length, r.matched[0].full, r.matched[0].fullStock, r.onlyML.length], [1, true, 7, 0]);
});

test('Full: los movimientos de un SKU terminado en -FULL se guardan con el SKU del producto', async () => {
  dbState.hasDb = true;
  dbState.auditLogs.length = 0;
  dbState.snapshot = { at: Date.now(), data: {
    mlRows: [{ ...mlRowOf('MLA1', 'A-FULL', 5), fulfillment: true }], tnRows: [], mlConnected: true, tnConnected: true,
  } };
  assert.equal((await conflictsService.readMlSnapshotRows('MLA1'))[0].sku, 'A');
  mlState.getItemImpl = () => ({ id: 'MLA1', title: 'X', seller_sku: 'A-FULL', price: 1, available_quantity: 9, shipping: { logistic_type: 'fulfillment' } });
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  assert.deepEqual(dbState.auditLogs.map((a) => a.sku), ['A']);
});

test('una publicación que sale de Full por webhook actualiza la resolución sin esperar al análisis', async () => {
  dbState.hasDb = true;
  dbState.snapshot = { at: Date.now(), data: {
    mlRows: [{ ...mlRowOf('MLA1', 'A', 5), fulfillment: true }], tnRows: [tnRowOf(1, 'A')], mlConnected: true, tnConnected: true,
  } };
  storeState.resolutionCalls.length = 0;
  mlState.getItemImpl = () => ({ id: 'MLA1', title: 'X', seller_sku: 'A', price: 1, available_quantity: 5, shipping: { logistic_type: 'xd_drop_off' } });
  await conflictsService.refreshMlItemInSnapshot('tok', 'MLA1');
  const { ml, tn } = storeState.resolutionCalls.at(-1);
  assert.deepEqual([ml[0].itemId, ml[0].fulfillment, tn.length], ['MLA1', undefined, 1]);
});
