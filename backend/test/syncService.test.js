/**
 * Tests de syncService.js.
 *
 * 1) ensureSkuResolved: si el mapeo SKU→canal (store.js) está vacío (ej. tras reiniciar el
 *    backend, antes de visitar Conflictos/Precio y Stock), las funciones de descuento/restauración
 *    deben refrescarlo automáticamente vía getAnalysis() en vez de fallar con "SKU no vinculado".
 * 2) onTiendaNubeOrderPaid / onTiendaNubeOrderCancelled ya no cortan antes de tiempo con un chequeo
 *    redundante de getMlItemBySku — dejan que deductStockMercadoLibre/restoreStockMercadoLibre (que
 *    tienen el fallback de (1)) decidan si el SKU está resuelto o no.
 * 3) El espejo de una cancelación de ML: TN se iguala al stock real de ML en vez de sumarle la
 *    cantidad cancelada a ciegas (incidente 2026-08-11, ver CLAUDE.md).
 *
 * Mockeamos:
 * - '../src/db.js' (getSyncEnabled, insertAuditLog, attributeStockChangeToSale, enqueueMlTask,
 *   waitForMlTask) — no hay Postgres real.
 * - '../src/services/conflictsService.js' (getAnalysis, refresh*InSnapshot) — ensureSkuResolved lo
 *   importa dinámicamente; los refresh los usa el registro del lado del canal donde se vendió.
 * - '../src/lib/mercadolibre.js' (getItem) — el espejo de cancelación lee el stock de la publicación.
 * - global fetch + 'node-fetch' — deductStockTiendaNube/restoreStockTiendaNube pegan directo a la
 *   API de TN (fetch global para el GET, tiendanube.js/node-fetch para el PUT vía updateVariant*).
 */
import { test, before, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { setResolutionFromAnalysis, tokens } from '../src/store.js';

const dbState = {
  syncEnabled: true,
  auditLogs: [],
  enqueuedTasks: [],
  taskStatuses: new Map(),
  pendingReturns: new Map(),
  approvedReturns: [],
  /** Claves `canal|orderId|operacion` de sync_processed_orders. */
  orderClaims: new Set(),
  /** Llamadas a attributeStockChangeToSale (el paso que le pone "Venta ML"/"Venta TN" al movimiento del canal). */
  attributions: [],
  attributionMatches: true,
};

/** Refrescos de snapshot que dispara el registro del lado del canal donde se vendió. */
const snapshotState = { mlRefreshes: [], tnRefreshes: [], mlRefreshOk: true, tnRefreshOk: true };

const claimKey = (channel, orderId, op) => `${channel}|${orderId}|${op}`;

const analysisState = { mappings: [] };

function makeRes({ status = 200, json = null } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => json,
    text: async () => JSON.stringify(json ?? {}),
  };
}

const tnFetchState = { responder: null };

/**
 * Ítems de ML por id, para el espejo de cancelaciones (planMlCancellationMirror lee el stock real
 * de la publicación). Se mockea el módulo entero y no node-fetch porque store.js importa
 * mercadolibre.js de forma estática: para cuando corre mock.module('node-fetch'), ese módulo ya
 * quedó instanciado con el fetch real — y los tests terminarían pegándole a la API de verdad.
 */
const mlState = { items: {}, bySku: {}, skuSearches: [] };

let syncService;
before(async () => {
  mock.module('../src/db.js', {
    exports: {
      getSyncEnabled: async () => dbState.syncEnabled,
      insertAuditLog: async (row) => { dbState.auditLogs.push(row); },
      insertPriceAudit: async () => true,
      attributeStockChangeToSale: async (args) => {
        dbState.attributions.push(args);
        return dbState.attributionMatches;
      },
      getPendingReturnById: async (id) => dbState.pendingReturns.get(Number(id)) ?? null,
      setReturnApproved: async (id) => { dbState.approvedReturns.push(Number(id)); return true; },
      hasOrderProcessingClaimed: async (channel, orderId, op) => dbState.orderClaims.has(claimKey(channel, orderId, op)),
      tryClaimOrderProcessing: async (channel, orderId, op) => {
        const k = claimKey(channel, orderId, op);
        if (dbState.orderClaims.has(k)) return false;
        dbState.orderClaims.add(k);
        return true;
      },
      enqueueMlTask: async (task) => {
        const id = dbState.enqueuedTasks.length + 1;
        dbState.enqueuedTasks.push({ id, ...task });
        return id;
      },
      waitForMlTask: async (taskId) => dbState.taskStatuses.get(taskId) ?? null,
      // store.js también importa estas tres desde db.js (persistencia de tokens OAuth); no las
      // usamos en estos tests pero deben existir como named export para que el import no rompa.
      getOAuthTokens: async () => null,
      setOAuthTokens: async () => {},
      hasDatabase: () => false,
    },
  });
  mock.module('../src/services/conflictsService.js', {
    exports: {
      getAnalysis: async () => ({ mappings: analysisState.mappings }),
      patchTnStock: async () => {},
      patchTnPrice: async () => {},
      readTnSnapshotRow: async () => null,
      refreshMlItemInSnapshot: async (...a) => { snapshotState.mlRefreshes.push(a); snapshotState.onMlRefresh?.(...a); return { ok: snapshotState.mlRefreshOk }; },
      refreshTnProductInSnapshot: async (...a) => { snapshotState.tnRefreshes.push(a); return { ok: snapshotState.tnRefreshOk }; },
    },
  });
  mock.module('../src/lib/mercadolibre.js', {
    exports: {
      getItem: async (_token, itemId) => mlState.items[itemId] ?? null,
      extractSkuFromItem: (item) => item?.seller_sku ?? null,
      findItemIdsBySellerSku: async (_token, _seller, sku) => { mlState.skuSearches.push(sku); return mlState.bySku[sku] ?? []; },
      getShipment: async (_t, id) => mlState.shipments?.[id] ?? null,
    },
  });
  mock.module('node-fetch', { exports: { default: (url, opts) => Promise.resolve(tnFetchState.responder(url, opts)) } });
  // deductStockTiendaNube/restoreStockTiendaNube usan el fetch global (no node-fetch) para el GET previo.
  mock.method(globalThis, 'fetch', (url, opts) => Promise.resolve(tnFetchState.responder(url, opts)));

  syncService = await import('../src/services/syncService.js');
});

beforeEach(() => {
  setResolutionFromAnalysis([], []);
  dbState.syncEnabled = true;
  dbState.auditLogs = [];
  dbState.enqueuedTasks = [];
  dbState.taskStatuses = new Map();
  dbState.pendingReturns = new Map();
  dbState.approvedReturns = [];
  dbState.orderClaims = new Set();
  dbState.attributions = [];
  dbState.attributionMatches = true;
  snapshotState.mlRefreshes = [];
  snapshotState.tnRefreshes = [];
  snapshotState.mlRefreshOk = true;
  snapshotState.tnRefreshOk = true;
  analysisState.mappings = [];
  Object.assign(tokens.mercadolibre, { access_token: null, user_id: null });
  Object.assign(tokens.tiendanube, { access_token: null, store_id: null });
  tnFetchState.responder = null;
  mlState.items = {};
  mlState.bySku = {};
  mlState.skuSearches = [];
  snapshotState.onMlRefresh = null;
});

// ─── ensureSkuResolved (fallback cuando el mapeo en memoria está vacío) ───────

test('deductStockMercadoLibre: SKU ya resuelto en el mapeo → encola sin refrescar análisis', async () => {
  setResolutionFromAnalysis([{ sku: 'CREANDO', itemId: 'MLA1', variationId: '111' }], []);
  const out = await syncService.deductStockMercadoLibre('CREANDO', 2);
  assert.equal(out.ok, true);
  assert.equal(out.queued, true);
  assert.equal(dbState.enqueuedTasks[0].itemId, 'MLA1');
});

test('deductStockMercadoLibre: mapeo vacío pero el SKU existe en el análisis → se refresca solo y funciona', async () => {
  // Simula el backend recién reiniciado: nada en memoria todavía.
  analysisState.mappings = [
    { sku: 'CREANDO', mercadolibre: { itemId: 'MLA1', variationId: '111' }, tiendanube: { productId: 1, variantId: 2 } },
  ];
  const out = await syncService.deductStockMercadoLibre('CREANDO', 2);
  assert.equal(out.ok, true, 'debe resolver el SKU vía getAnalysis() en vez de fallar');
  assert.equal(dbState.enqueuedTasks[0].itemId, 'MLA1');
});

test('deductStockMercadoLibre: mapeo vacío y el SKU tampoco está en el análisis → falla (no está vinculado de verdad)', async () => {
  analysisState.mappings = [];
  const out = await syncService.deductStockMercadoLibre('NO-EXISTE', 2);
  assert.equal(out.ok, false);
  assert.equal(dbState.enqueuedTasks.length, 0);
});

test('deductStockMercadoLibre: el SKU falta en la foto → se busca en ML por SKU, se mete en la foto y descuenta', async () => {
  // Incidente 2026-12-05: un crawl al que ML no le contestó todo dejó la foto sin el ítem.
  Object.assign(tokens.mercadolibre, { access_token: 'ml-tok', user_id: 999, expires_at: Date.now() + 3_600_000 });
  mlState.bySku.CREANDO = ['MLA7'];
  snapshotState.onMlRefresh = (_token, itemId) => {
    analysisState.mappings = [{ sku: 'CREANDO', mercadolibre: { itemId, variationId: '5' }, tiendanube: { productId: 1, variantId: 2 } }];
  };
  const out = await syncService.deductStockMercadoLibre('CREANDO', 1);
  assert.equal(out.ok, true);
  assert.deepEqual(mlState.skuSearches, ['CREANDO']);
  assert.equal(snapshotState.mlRefreshes[0][1], 'MLA7');
  assert.equal(dbState.enqueuedTasks[0].itemId, 'MLA7');
});

test('deductStockMercadoLibre: si el SKU ya está en la foto no le pregunta a ML', async () => {
  Object.assign(tokens.mercadolibre, { access_token: 'ml-tok', user_id: 999, expires_at: Date.now() + 3_600_000 });
  setResolutionFromAnalysis([{ sku: 'CREANDO', itemId: 'MLA1', variationId: '111' }], []);
  await syncService.deductStockMercadoLibre('CREANDO', 1);
  assert.deepEqual(mlState.skuSearches, []);
});

test('deductStockTiendaNube: mapeo vacío pero resoluble vía análisis → refresca y descuenta en TN', async () => {
  analysisState.mappings = [
    { sku: 'LLUVIA', mercadolibre: { itemId: 'MLA2' }, tiendanube: { productId: 10, variantId: 20 } },
  ];
  Object.assign(tokens.tiendanube, { access_token: 'tn-token', store_id: '777' });
  tnFetchState.responder = (url, opts) => {
    if (!opts?.method || opts.method === 'GET') return makeRes({ json: { stock: 5 } });
    return makeRes({ status: 200, json: {} }); // PUT updateVariantStock
  };

  const out = await syncService.deductStockTiendaNube('LLUVIA', 2);
  assert.equal(out.ok, true);
  assert.equal(out.stockBefore, 5);
  assert.equal(out.stockAfter, 3);
});

// ─── onTiendaNubeOrderPaid / onTiendaNubeOrderCancelled: sin bail prematuro ───

test('onTiendaNubeOrderPaid: aunque el mapeo ML esté vacío, no corta antes de tiempo — deja que el fallback resuelva', async () => {
  // El SKU está resuelto del lado TN (para encontrar el SKU a partir del variant_id) pero el lado
  // ML todavía no está en el mapeo en memoria — antes, un chequeo redundante cortaba acá mismo.
  setResolutionFromAnalysis([], [{ sku: 'CREANDO', productId: 1, variantId: 42 }]);
  analysisState.mappings = [
    { sku: 'CREANDO', mercadolibre: { itemId: 'MLA1' }, tiendanube: { productId: 1, variantId: 42 } },
  ];

  const results = await syncService.onTiendaNubeOrderPaid(
    [{ variant_id: 42, quantity: 1, product_id: 1 }],
    '102',
    null
  );

  assert.equal(results.length, 1, 'debe intentar el ítem en vez de saltarlo');
  assert.equal(results[0].ok, true, 'debe terminar encolando la tarea en ML gracias al fallback');
  assert.equal(dbState.enqueuedTasks[0].itemId, 'MLA1');
});

test('onTiendaNubeOrderPaid: sincronización desactivada no descuenta nada', async () => {
  dbState.syncEnabled = false;
  const results = await syncService.onTiendaNubeOrderPaid([{ variant_id: 42, quantity: 1 }], '102', null);
  assert.deepEqual(results, []);
  assert.equal(dbState.enqueuedTasks.length, 0);
});

test('onTiendaNubeOrderCancelled: mismo fix — no corta antes de intentar restoreStockMercadoLibre', async () => {
  setResolutionFromAnalysis([], [{ sku: 'CREANDO', productId: 1, variantId: 42 }]);
  analysisState.mappings = [
    { sku: 'CREANDO', mercadolibre: { itemId: 'MLA1' }, tiendanube: { productId: 1, variantId: 42 } },
  ];

  const results = await syncService.onTiendaNubeOrderCancelled(
    [{ variant_id: 42, quantity: 1, product_id: 1 }],
    '102',
    null
  );

  assert.equal(results.length, 1);
  assert.equal(results[0].ok, true);
});

// ─── revertSyncAudit: espera a que la tarea encolada en ML termine ───────────

test('revertSyncAudit (canal mercadolibre): tarea encolada termina "done" → ok true', async () => {
  setResolutionFromAnalysis([{ sku: 'CREANDO', itemId: 'MLA1' }], []);
  // enqueueMlTask asigna id 1 a la primera tarea encolada en este test.
  dbState.taskStatuses.set(1, { status: 'done' });

  const result = await syncService.revertSyncAudit({ sku: 'CREANDO', quantity: 2, updatedChannel: 'mercadolibre' });
  assert.equal(result.ok, true);
});

test('revertSyncAudit (canal mercadolibre): tarea encolada termina "failed" → ok false con el error real', async () => {
  setResolutionFromAnalysis([{ sku: 'CREANDO', itemId: 'MLA1' }], []);
  dbState.taskStatuses.set(1, { status: 'failed', lastError: 'ML devolvió 500' });

  const result = await syncService.revertSyncAudit({ sku: 'CREANDO', quantity: 2, updatedChannel: 'mercadolibre' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'ML devolvió 500');
});

test('revertSyncAudit: SKU o cantidad inválidos no llega a resolver nada', async () => {
  const result = await syncService.revertSyncAudit({ sku: '', quantity: 2, updatedChannel: 'mercadolibre' });
  assert.equal(result.ok, false);
  assert.equal(dbState.enqueuedTasks.length, 0);
});

test('revertSyncAudit: canal no reconocido devuelve error explícito', async () => {
  const result = await syncService.revertSyncAudit({ sku: 'X', quantity: 1, updatedChannel: 'otro' });
  assert.equal(result.ok, false);
  assert.match(result.error, /canal/i);
});

// ─── revertSyncAudit: la dirección de la reversión depende del movimiento original ──

test('revertSyncAudit (tiendanube, venta — el movimiento original restó stock): revertir SUMA', async () => {
  analysisState.mappings = [
    { sku: 'LLUVIA', mercadolibre: { itemId: 'MLA2' }, tiendanube: { productId: 10, variantId: 20 } },
  ];
  Object.assign(tokens.tiendanube, { access_token: 'tn-token', store_id: '777' });
  let putBody = null;
  tnFetchState.responder = (url, opts) => {
    if (!opts?.method || opts.method === 'GET') return makeRes({ json: { stock: 5 } });
    putBody = JSON.parse(opts.body);
    return makeRes({ status: 200, json: {} });
  };

  const result = await syncService.revertSyncAudit({
    sku: 'LLUVIA', quantity: 2, updatedChannel: 'tiendanube', stockBefore: 10, stockAfter: 8
  });

  assert.equal(result.ok, true);
  assert.equal(putBody.stock, 7, 'GET devolvió stock=5; al sumar 2 (revertir una venta) debe quedar en 7');
});

test('revertSyncAudit (tiendanube, cancelación — el movimiento original sumó stock): revertir DESCUENTA', async () => {
  analysisState.mappings = [
    { sku: 'LLUVIA', mercadolibre: { itemId: 'MLA2' }, tiendanube: { productId: 10, variantId: 20 } },
  ];
  Object.assign(tokens.tiendanube, { access_token: 'tn-token', store_id: '777' });
  let putBody = null;
  tnFetchState.responder = (url, opts) => {
    if (!opts?.method || opts.method === 'GET') return makeRes({ json: { stock: 5 } });
    putBody = JSON.parse(opts.body);
    return makeRes({ status: 200, json: {} });
  };

  const result = await syncService.revertSyncAudit({
    sku: 'LLUVIA', quantity: 2, updatedChannel: 'tiendanube', stockBefore: 8, stockAfter: 10
  });

  assert.equal(result.ok, true);
  assert.equal(putBody.stock, 3, 'GET devolvió stock=5; al descontar 2 (revertir una cancelación) debe quedar en 3');
});

test('revertSyncAudit (mercadolibre, venta — el movimiento original restó stock): encola delta positivo (suma)', async () => {
  setResolutionFromAnalysis([{ sku: 'CREANDO', itemId: 'MLA1' }], []);
  dbState.taskStatuses.set(1, { status: 'done' });

  const result = await syncService.revertSyncAudit({
    sku: 'CREANDO', quantity: 2, updatedChannel: 'mercadolibre', stockBefore: 10, stockAfter: 8
  });

  assert.equal(result.ok, true);
  assert.equal(dbState.enqueuedTasks[0].targetQty, 2);
});

test('revertSyncAudit (mercadolibre, cancelación — el movimiento original sumó stock): encola delta negativo (descuenta)', async () => {
  setResolutionFromAnalysis([{ sku: 'CREANDO', itemId: 'MLA1' }], []);
  dbState.taskStatuses.set(1, { status: 'done' });

  const result = await syncService.revertSyncAudit({
    sku: 'CREANDO', quantity: 2, updatedChannel: 'mercadolibre', stockBefore: 8, stockAfter: 10
  });

  assert.equal(result.ok, true);
  assert.equal(dbState.enqueuedTasks[0].targetQty, -2);
});

// ─── approvePendingReturn: que el flujo manual y el automático no sumen stock dos veces ──────

test('approvePendingReturn: si el webhook ya restauró esa orden, se niega en vez de sumar de nuevo', async () => {
  setResolutionFromAnalysis([{ sku: 'CREANDO', itemId: 'MLA1' }], []);
  dbState.pendingReturns.set(1, {
    id: 1, orderId: '2000009999', saleOrderId: '2000017283879110',
    itemId: 'MLA1', variationId: null, sku: 'CREANDO', quantity: 1, status: 'pending',
  });
  // La cancelación de esa orden ya pasó por la restauración automática.
  dbState.orderClaims.add(claimKey('mercadolibre', '2000017283879110', 'restore'));

  const result = await syncService.approvePendingReturn(1);

  assert.equal(result.ok, false);
  assert.match(result.error, /ya se había restaurado/);
  assert.equal(dbState.enqueuedTasks.length, 0, 'no debería encolar ninguna actualización de stock');
  assert.deepEqual(dbState.approvedReturns, [], 'la devolución debe seguir pendiente');
});

test('approvePendingReturn: el chequeo usa sale_order_id, no el nro de venta (pack)', async () => {
  setResolutionFromAnalysis([{ sku: 'CREANDO', itemId: 'MLA1' }], []);
  dbState.pendingReturns.set(2, {
    id: 2, orderId: '2000009999', saleOrderId: '2000017283879110',
    itemId: 'MLA1', variationId: null, sku: 'CREANDO', quantity: 1, status: 'pending',
  });
  // Claim tomado contra el pack: NO es la orden individual, así que no debe frenar la aprobación.
  dbState.orderClaims.add(claimKey('mercadolibre', '2000009999', 'restore'));
  dbState.taskStatuses.set(1, { status: 'done' });

  const result = await syncService.approvePendingReturn(2);

  assert.equal(result.ok, true);
  assert.equal(dbState.enqueuedTasks.length, 1);
});

test('approvePendingReturn: al aprobar deja la marca return_restore para frenar al webhook', async () => {
  setResolutionFromAnalysis([{ sku: 'CREANDO', itemId: 'MLA1' }], []);
  dbState.pendingReturns.set(3, {
    id: 3, orderId: '2000009999', saleOrderId: '2000017283879110',
    itemId: 'MLA1', variationId: null, sku: 'CREANDO', quantity: 1, status: 'pending',
  });
  dbState.taskStatuses.set(1, { status: 'done' });

  const result = await syncService.approvePendingReturn(3);

  assert.equal(result.ok, true);
  assert.ok(dbState.orderClaims.has(claimKey('mercadolibre', '2000017283879110', 'return_restore')));
  assert.deepEqual(dbState.approvedReturns, [3]);
});

test('approvePendingReturn: una orden con dos ítems se puede aprobar dos veces (no se auto-bloquea)', async () => {
  setResolutionFromAnalysis([{ sku: 'CREANDO', itemId: 'MLA1' }], []);
  for (const id of [4, 5]) {
    dbState.pendingReturns.set(id, {
      id, orderId: '2000009999', saleOrderId: '2000017283879110',
      itemId: 'MLA1', variationId: null, sku: 'CREANDO', quantity: 1, status: 'pending',
    });
  }
  dbState.taskStatuses.set(1, { status: 'done' });
  dbState.taskStatuses.set(2, { status: 'done' });

  assert.equal((await syncService.approvePendingReturn(4)).ok, true);
  assert.equal((await syncService.approvePendingReturn(5)).ok, true, 'la marca return_restore del primero no debe frenar al segundo');
  assert.deepEqual(dbState.approvedReturns, [4, 5]);
});

// ─── El otro lado del historial: el movimiento que hace el canal donde se vendió ──────────────

test('onTiendaNubeOrderPaid: refresca el producto en TN y atribuye ese movimiento a la venta', async () => {
  setResolutionFromAnalysis([{ sku: 'CREANDO', itemId: 'MLA1' }], [{ sku: 'CREANDO', productId: 1, variantId: 42 }]);
  Object.assign(tokens.tiendanube, { access_token: 'tn-tok', store_id: 7 });

  await syncService.onTiendaNubeOrderPaid(
    [{ variant_id: 42, quantity: 2, product_id: 1, name: 'Cuaderno', variant_name: 'A4' }],
    '102',
    null
  );

  assert.deepEqual(snapshotState.tnRefreshes, [['tn-tok', 7, 1]], 'baja el producto para ver el stock real');
  assert.equal(dbState.attributions.length, 1);
  const attr = dbState.attributions[0];
  assert.equal(attr.channel, 'tiendanube');
  assert.equal(attr.sku, 'CREANDO');
  assert.equal(attr.delta, -2, 'la venta descontó 2 en TN');
  assert.equal(attr.productLabel, 'Venta TN');
  assert.equal(attr.orderId, '102');
  assert.equal(attr.source, undefined, 'una venta no manda source: attributeStockChangeToSale la default a "venta"');
});

test('onTiendaNubeOrderCancelled: atribuye la restitución con delta positivo', async () => {
  setResolutionFromAnalysis([{ sku: 'CREANDO', itemId: 'MLA1' }], [{ sku: 'CREANDO', productId: 1, variantId: 42 }]);
  Object.assign(tokens.tiendanube, { access_token: 'tn-tok', store_id: 7 });

  await syncService.onTiendaNubeOrderCancelled([{ variant_id: 42, quantity: 3, product_id: 1 }], '102', null);

  assert.equal(dbState.attributions.length, 1);
  assert.equal(dbState.attributions[0].delta, 3);
  assert.equal(dbState.attributions[0].productLabel, 'Cancelación TN');
  assert.equal(dbState.attributions[0].source, 'cancelacion');
});

test('onMercadoLibreOrderPaid: registra el movimiento de ML aunque el descuento en TN falle', async () => {
  // Sin el SKU resuelto del lado TN, deductStockTiendaNube devuelve { ok: false } y antes no
  // quedaba rastro de la venta. El lado ML —el que sí se movió— tiene que quedar registrado igual:
  // esa fila sola en el historial es la desincronización.
  setResolutionFromAnalysis([{ sku: 'CREANDO', itemId: 'MLA1', variationId: '10' }], []);

  const results = await syncService.onMercadoLibreOrderPaid(
    [{ item: { id: 'MLA1', variation_id: '10', seller_sku: 'CREANDO', title: 'Cuaderno' }, quantity: 1 }],
    '900',
    { id: '900', pack_id: '900' }
  );

  assert.equal(results[0].ok, false, 'el espejo en TN no se pudo hacer');
  assert.deepEqual(dbState.auditLogs, [], 'no hay fila del lado TN porque no se descontó nada');
  assert.equal(dbState.attributions.length, 1, 'pero sí se registra el lado ML');
  const attr = dbState.attributions[0];
  assert.equal(attr.channel, 'mercadolibre');
  assert.equal(attr.sku, 'CREANDO');
  assert.equal(attr.delta, -1);
  assert.equal(attr.productLabel, 'Venta ML');
  assert.equal(attr.packId, '900');
});

test('si no se puede leer el canal (429 de ML), el movimiento queda encolado para reintentar', async () => {
  // Un 429 sostenido no puede dejar la venta sin registrar: sería un agujero justo en el dato que
  // sirve para detectar inconsistencias.
  setResolutionFromAnalysis([{ sku: 'CREANDO', itemId: 'MLA1', variationId: '10' }], []);
  snapshotState.mlRefreshOk = false;
  dbState.attributionMatches = false; // tampoco había una fila previa del webhook `items`

  await syncService.onMercadoLibreOrderPaid(
    [{ item: { id: 'MLA1', variation_id: '10', seller_sku: 'CREANDO', title: 'Cuaderno' }, quantity: 1 }],
    '900',
    { id: '900', pack_id: '900' }
  );

  const probe = dbState.enqueuedTasks.find((t) => t.kind === 'stock_probe');
  assert.ok(probe, 'debe encolar la relectura');
  assert.equal(probe.itemId, 'MLA1');
  const ctx = JSON.parse(probe.contextJson);
  assert.equal(ctx.probe.channel, 'mercadolibre');
  assert.equal(ctx.probe.sku, 'CREANDO');
  assert.equal(ctx.probe.delta, -1);
});

test('si la lectura falló pero el webhook del canal ya había registrado el movimiento, no se encola nada', async () => {
  setResolutionFromAnalysis([{ sku: 'CREANDO', itemId: 'MLA1', variationId: '10' }], []);
  snapshotState.mlRefreshOk = false;
  dbState.attributionMatches = true; // la fila 'externo' ya existía y se atribuyó

  await syncService.onMercadoLibreOrderPaid(
    [{ item: { id: 'MLA1', variation_id: '10', seller_sku: 'CREANDO', title: 'Cuaderno' }, quantity: 1 }],
    '900',
    { id: '900', pack_id: '900' }
  );

  assert.equal(dbState.enqueuedTasks.filter((t) => t.kind === 'stock_probe').length, 0);
});

test('lectura OK: no se encola ninguna relectura', async () => {
  setResolutionFromAnalysis([{ sku: 'CREANDO', itemId: 'MLA1', variationId: '10' }], []);

  await syncService.onMercadoLibreOrderPaid(
    [{ item: { id: 'MLA1', variation_id: '10', seller_sku: 'CREANDO', title: 'Cuaderno' }, quantity: 1 }],
    '900',
    { id: '900', pack_id: '900' }
  );

  assert.equal(dbState.enqueuedTasks.filter((t) => t.kind === 'stock_probe').length, 0);
});

// ─── Espejo de cancelación ML: TN se iguala a ML, no suma a ciegas ───────────

/** Responder de TN: GET devuelve el stock pedido, PUT registra lo que se escribió. */
function tnResponder(stock, puts) {
  return (url, opts) => {
    if (!opts?.method || opts.method === 'GET') return makeRes({ json: { stock } });
    puts.push(JSON.parse(opts.body));
    return makeRes({ status: 200, json: {} });
  };
}

const cancelledItems = [{ item: { id: 'MLA1' }, quantity: 1 }];

test('espejo: ML devolvió la unidad (ML 3, TN 2) → TN queda en 3, el número de ML', async () => {
  setResolutionFromAnalysis([{ sku: 'LLUVIA', itemId: 'MLA1' }], [{ sku: 'LLUVIA', productId: 10, variantId: 20 }]);
  Object.assign(tokens.tiendanube, { access_token: 'tn-token', store_id: '777' });
  mlState.items = { MLA1: { id: 'MLA1', available_quantity: 3, seller_sku: 'LLUVIA' } };
  const puts = [];
  tnFetchState.responder = tnResponder(2, puts);

  const plan = await syncService.planMlCancellationMirror(cancelledItems, 'ml-tok');
  assert.equal(plan.ok, true);
  assert.deepEqual(
    plan.items.map(i => ({ sku: i.sku, mlStock: i.mlStock, tnStock: i.tnStock })),
    [{ sku: 'LLUVIA', mlStock: 3, tnStock: 2 }]
  );

  const results = await syncService.onMercadoLibreOrderCancelled(cancelledItems, '557', null, plan);

  assert.equal(results[0].ok, true);
  assert.deepEqual(puts, [{ stock: 3 }], 'TN se fija al stock de ML, no se le suma la cantidad');
  assert.equal(dbState.auditLogs.length, 1);
  assert.equal(dbState.auditLogs[0].stockBefore, 2);
  assert.equal(dbState.auditLogs[0].stockAfter, 3);
});

test('espejo: cuando ML devolvió la unidad, también se registra y atribuye el lado ML del historial', async () => {
  // La fila que arma insertAuditLog más arriba es la del espejo en TN; el otro lado —lo que hizo
  // ML por su cuenta al cancelar— lo cubre recordMlSideMovement (refresca el ítem y atribuye).
  // Necesita su propio token ML (getMlToken lee tokens.mercadolibre, no el que recibió el plan).
  Object.assign(tokens.mercadolibre, { access_token: 'ml-tok', user_id: 1 });
  setResolutionFromAnalysis([{ sku: 'LLUVIA', itemId: 'MLA1' }], [{ sku: 'LLUVIA', productId: 10, variantId: 20 }]);
  Object.assign(tokens.tiendanube, { access_token: 'tn-token', store_id: '777' });
  mlState.items = { MLA1: { id: 'MLA1', available_quantity: 3, seller_sku: 'LLUVIA' } };
  tnFetchState.responder = tnResponder(2, []);

  const plan = await syncService.planMlCancellationMirror(cancelledItems, 'ml-tok');
  await syncService.onMercadoLibreOrderCancelled(cancelledItems, '557', null, plan);

  assert.deepEqual(snapshotState.mlRefreshes[0], ['ml-tok', 'MLA1']);
  assert.equal(dbState.attributions.length, 1);
  assert.equal(dbState.attributions[0].delta, 1, 'la cantidad cancelada, no la diferencia mlStock-tnStock');
  assert.equal(dbState.attributions[0].productLabel, 'Cancelación ML');
  // No 'venta': el filtro "Cancelaciones" del historial tiene que encontrar también este lado.
  assert.equal(dbState.attributions[0].source, 'cancelacion');
});

test('espejo: si falla la escritura en TN, el lado ML del historial se registra igual', async () => {
  setResolutionFromAnalysis([{ sku: 'LLUVIA', itemId: 'MLA1' }], [{ sku: 'LLUVIA', productId: 10, variantId: 20 }]);
  Object.assign(tokens.tiendanube, { access_token: 'tn-token', store_id: '777' });
  mlState.items = { MLA1: { id: 'MLA1', available_quantity: 3, seller_sku: 'LLUVIA' } };
  // El GET (lectura previa, para el plan) responde bien; el PUT (la escritura del espejo) falla.
  tnFetchState.responder = (url, opts) => (!opts?.method || opts.method === 'GET')
    ? makeRes({ json: { stock: 2 } })
    : makeRes({ status: 500, json: {} });

  const plan = await syncService.planMlCancellationMirror(cancelledItems, 'ml-tok');
  const results = await syncService.onMercadoLibreOrderCancelled(cancelledItems, '557', null, plan);

  assert.equal(results[0].ok, false, 'el espejo en TN falló');
  assert.equal(dbState.attributions.length, 1, 'pero ML sí restauró, y eso queda registrado');
});

test('espejo: ML NO devolvió la unidad (ML 2, TN 2) → no se toca TN y queda para confirmar a mano', async () => {
  // El incidente 2026-08-11: la venta se canceló porque no había stock. ML dejó su 2 y el hub
  // sumaba en TN igual, dejándolo en 3 contra 2 de ML, con stock real 2.
  setResolutionFromAnalysis([{ sku: 'LLUVIA', itemId: 'MLA1' }], [{ sku: 'LLUVIA', productId: 10, variantId: 20 }]);
  Object.assign(tokens.tiendanube, { access_token: 'tn-token', store_id: '777' });
  mlState.items = { MLA1: { id: 'MLA1', available_quantity: 2, seller_sku: 'LLUVIA' } };
  const puts = [];
  tnFetchState.responder = tnResponder(2, puts);

  const plan = await syncService.planMlCancellationMirror(cancelledItems, 'ml-tok');
  const results = await syncService.onMercadoLibreOrderCancelled(cancelledItems, '557', null, plan);

  assert.equal(results[0].mlNotRestored, true);
  assert.equal(results[0].ok, false);
  assert.deepEqual(puts, [], 'no se escribe nada en TN');
  assert.deepEqual(dbState.auditLogs, [], 'y no se registra un movimiento que no ocurrió');
});

test('espejo: sin plan (no se pudo leer ML o TN) no se toca Tienda Nube', async () => {
  setResolutionFromAnalysis([{ sku: 'LLUVIA', itemId: 'MLA1' }], [{ sku: 'LLUVIA', productId: 10, variantId: 20 }]);
  Object.assign(tokens.tiendanube, { access_token: 'tn-token', store_id: '777' });
  mlState.items = { MLA1: { id: 'MLA1', available_quantity: 3, seller_sku: 'LLUVIA' } };
  const puts = [];
  tnFetchState.responder = tnResponder(2, puts);

  const results = await syncService.onMercadoLibreOrderCancelled(cancelledItems, '557', null, { ok: false, reason: 'x' });

  assert.deepEqual(results, []);
  assert.deepEqual(puts, []);
});

test('planMlCancellationMirror: si ML no devuelve el ítem, no hay espejo (el llamador reintenta)', async () => {
  setResolutionFromAnalysis([{ sku: 'LLUVIA', itemId: 'MLA1' }], [{ sku: 'LLUVIA', productId: 10, variantId: 20 }]);
  Object.assign(tokens.tiendanube, { access_token: 'tn-token', store_id: '777' });
  mlState.items = {}; // getItem → null (429 agotado, ítem borrado, etc.)
  tnFetchState.responder = tnResponder(2, []);

  const plan = await syncService.planMlCancellationMirror(cancelledItems, 'ml-tok');
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /no se pudo leer el ítem MLA1/);
});

test('planMlCancellationMirror: si TN no responde el stock tampoco hay espejo', async () => {
  setResolutionFromAnalysis([{ sku: 'LLUVIA', itemId: 'MLA1' }], [{ sku: 'LLUVIA', productId: 10, variantId: 20 }]);
  Object.assign(tokens.tiendanube, { access_token: 'tn-token', store_id: '777' });
  mlState.items = { MLA1: { id: 'MLA1', available_quantity: 3, seller_sku: 'LLUVIA' } };
  tnFetchState.responder = () => makeRes({ status: 500, json: {} });

  const plan = await syncService.planMlCancellationMirror(cancelledItems, 'ml-tok');
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /Tienda Nube/);
});

test('planMlCancellationMirror: SKU que no está en Tienda Nube se saltea, no rompe el espejo', async () => {
  setResolutionFromAnalysis([{ sku: 'LLUVIA', itemId: 'MLA1' }], []);
  Object.assign(tokens.tiendanube, { access_token: 'tn-token', store_id: '777' });
  mlState.items = { MLA1: { id: 'MLA1', available_quantity: 3, seller_sku: 'LLUVIA' } };
  tnFetchState.responder = tnResponder(2, []);

  const plan = await syncService.planMlCancellationMirror(cancelledItems, 'ml-tok');
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.items, []);
});

test('espejo con variaciones: lee el stock de la variación vendida, no el del ítem', async () => {
  setResolutionFromAnalysis(
    [{ sku: 'LLUVIA-A', itemId: 'MLA1', variationId: '111' }],
    [{ sku: 'LLUVIA-A', productId: 10, variantId: 20 }]
  );
  Object.assign(tokens.tiendanube, { access_token: 'tn-token', store_id: '777' });
  mlState.items = {
    MLA1: {
      id: 'MLA1',
      available_quantity: 99,
      variations: [
        { id: 111, available_quantity: 4, seller_sku: 'LLUVIA-A' },
        { id: 222, available_quantity: 7, seller_sku: 'LLUVIA-B' },
      ],
    },
  };
  const puts = [];
  tnFetchState.responder = tnResponder(3, puts);

  const items = [{ item: { id: 'MLA1', variation_id: 111 }, quantity: 1 }];
  const plan = await syncService.planMlCancellationMirror(items, 'ml-tok');
  assert.equal(plan.items[0].mlStock, 4);

  await syncService.onMercadoLibreOrderCancelled(items, '558', null, plan);
  assert.deepEqual(puts, [{ stock: 4 }]);
});

test('orderShipmentLogistic: usa la de la orden; si no, el envío (con memo); sin datos null', async () => {
  let calls = 0;
  const getShipment = async () => { calls++; return { logistic: { type: 'FULFILLMENT' } }; };
  assert.equal(await syncService.orderShipmentLogistic({ shipping: { logistic_type: 'drop_off' } }, { token: 't', getShipment }), 'drop_off');
  assert.equal(await syncService.orderShipmentLogistic({ shipping: { id: 777 } }, { token: 't', getShipment }), 'fulfillment');
  assert.equal(await syncService.orderShipmentLogistic({ shipping: { id: 777 } }, { token: 't', getShipment }), 'fulfillment');
  assert.equal(calls, 1, 'el envío se pide una vez');
  assert.equal(await syncService.orderShipmentLogistic({}, { token: 't', getShipment }), null);
});

// ─── Publicaciones en Full: el hub no toca su stock (lib/mlFull.js) ──────────────────────

const FULL_ROW = { sku: '39045', itemId: 'MLA1', variationId: null, fulfillment: true };
const TN_ROW = { sku: '39045', productId: 1, variantId: 11 };
const paid = (order) => syncService.onMercadoLibreOrderPaid([{ item: { id: 'MLA1', title: 'Separadores' }, quantity: 2 }], order.id, order);

function tnAt(stock) {
  Object.assign(tokens.tiendanube, { access_token: 'tn-token', store_id: '777' });
  const puts = [];
  tnFetchState.responder = tnResponder(stock, puts);
  return puts;
}

test('Full: una venta que despacha Full no toca TN y queda como "Venta ML Full"', async () => {
  setResolutionFromAnalysis([FULL_ROW], [TN_ROW]);
  const puts = tnAt(5);
  const results = await paid({ id: '950', shipping: { id: 1, logistic_type: 'fulfillment' } });
  assert.equal(results[0].full, true);
  assert.deepEqual(puts, []);
  assert.equal(dbState.attributions[0].productLabel, 'Venta ML Full');
  assert.equal(dbState.attributions[0].delta, -2);
});

test('Full: manda el envío, no la publicación: con envío propio descuenta TN', async () => {
  setResolutionFromAnalysis([FULL_ROW], [TN_ROW]);
  const puts = tnAt(5);
  const results = await paid({ id: '951', shipping: { id: 2, logistic_type: 'xd_drop_off' } });
  assert.equal(results[0].full, undefined);
  assert.deepEqual(puts, [{ stock: 3 }]);
});

test('Full: sin dato del envío vale la foto del catálogo', async () => {
  setResolutionFromAnalysis([FULL_ROW], [TN_ROW]);
  const puts = tnAt(5);
  assert.equal((await paid({ id: '952' }))[0].full, true);
  assert.deepEqual(puts, []);
});

test('Full: una venta o cancelación de TN no encola nada en ML (era la tarea que quedaba trabada)', async () => {
  setResolutionFromAnalysis([FULL_ROW], [TN_ROW]);
  assert.deepEqual(await syncService.deductStockMercadoLibre('39045', 1), { ok: true, full: true });
  assert.deepEqual(await syncService.restoreStockMercadoLibre('39045', 1), { ok: true, full: true });
  assert.equal(dbState.enqueuedTasks.length, 0);
});

test('Full: si otra publicación normal vende el SKU, se descuenta esa', async () => {
  const normal = { sku: '39045', itemId: 'MLA2', variationId: null };
  for (const rows of [[FULL_ROW, normal], [normal, FULL_ROW]]) {
    dbState.enqueuedTasks.length = 0;
    setResolutionFromAnalysis(rows, [TN_ROW]);
    await syncService.deductStockMercadoLibre('39045', 1);
    assert.equal(dbState.enqueuedTasks[0].itemId, 'MLA2');
  }
});

test('Full, espejo de cancelación: la despachó Full → se saltea; envío propio y ahora en Full → revisión manual', async () => {
  setResolutionFromAnalysis([FULL_ROW], [TN_ROW]);
  tnAt(5);
  mlState.items = { MLA1: { id: 'MLA1', available_quantity: 20, seller_sku: '39045', shipping: { logistic_type: 'fulfillment' } } };
  const lines = [{ item: { id: 'MLA1', title: 'Separadores' }, quantity: 1 }];
  const byFull = await syncService.planMlCancellationMirror(lines, 'tok', { id: '960', shipping: { logistic_type: 'fulfillment' } });
  assert.deepEqual([byFull.ok, byFull.items], [true, []]);
  const own = await syncService.planMlCancellationMirror(lines, 'tok', { id: '961', shipping: { logistic_type: 'drop_off' } });
  assert.equal(own.ok, false);
});

test('isOrderLogisticKnown: distingue "sin envío" de "ML no contestó"', async () => {
  const known = (order, getShipment) => syncService.isOrderLogisticKnown(order, { token: 't', getShipment });
  assert.equal(await known({}, async () => null), true);
  assert.equal(await known({ shipping: { id: 8801 } }, async () => { throw new Error('429'); }), false);
  assert.equal(await known({ shipping: { id: 8801 } }, async () => null), false);
  assert.equal(await known({ shipping: { id: 8801 } }, async () => ({ logistic: { type: 'drop_off' } })), true);
});

test('Full: la venta y la cancelación de TN quedan rotuladas en el historial (no hay espejo)', async () => {
  setResolutionFromAnalysis([FULL_ROW], [TN_ROW]);
  tnAt(5);
  const lines = [{ product_id: 1, variant_id: 11, quantity: 1 }];
  await syncService.onTiendaNubeOrderPaid(lines, '970');
  await syncService.onTiendaNubeOrderCancelled(lines, '970');
  assert.deepEqual(dbState.attributions.map((a) => a.productLabel), ['Venta TN (ML en Full)', 'Cancelación TN (ML en Full)']);
});

const pendingFull = (id) => ({ id, orderId: '1', saleOrderId: `90${id}`, itemId: 'MLA1', variationId: null, sku: '39045', quantity: 1, status: 'pending' });

test('Full, devolución aprobada: con TN caída sigue pendiente, porque en ML no se restauró nada', async () => {
  setResolutionFromAnalysis([FULL_ROW], [TN_ROW]);
  Object.assign(tokens.tiendanube, { access_token: 'tn-token', store_id: '777' });
  tnFetchState.responder = () => makeRes({ status: 400 });
  dbState.pendingReturns.set(71, pendingFull(71));
  await syncService.approvePendingReturn(71);
  assert.deepEqual(dbState.approvedReturns, []);
  assert.equal(dbState.orderClaims.has(claimKey('mercadolibre', '9071', 'return_restore')), false);
});

test('Full, devolución aprobada: suma en TN y queda rotulada (no hay espejo en ML)', async () => {
  setResolutionFromAnalysis([FULL_ROW], [TN_ROW]);
  const puts = tnAt(5);
  dbState.pendingReturns.set(72, pendingFull(72));
  assert.equal((await syncService.approvePendingReturn(72)).ok, true);
  assert.deepEqual(puts, [{ stock: 6 }]);
  assert.deepEqual(dbState.auditLogs.map((a) => a.productLabel), ['Devolución aprobada (ML en Full)']);
});

test('Full: revertir un movimiento de ML da error en vez de marcarlo revertido', async () => {
  setResolutionFromAnalysis([FULL_ROW], [TN_ROW]);
  const result = await syncService.revertSyncAudit({ sku: '39045', quantity: 1, updatedChannel: 'mercadolibre' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Full/);
});

test('Full: la venta de un SKU terminado en -FULL queda en el historial del producto', async () => {
  setResolutionFromAnalysis([{ ...FULL_ROW, sku: '39045-FULL' }], [TN_ROW]);
  tnAt(5);
  await paid({ id: '980', shipping: { id: 1, logistic_type: 'fulfillment' } });
  assert.equal(dbState.attributions[0].sku, '39045');
});
