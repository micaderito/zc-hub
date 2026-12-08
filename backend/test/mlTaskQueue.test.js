/**
 * Tests de mlTaskQueue.js: worker que procesa tareas encoladas en Postgres (stock_ml,
 * stock_ml_set, sku_ml, price_ml, sku_tn) sobre ML/TN, con reintentos vía backoff (ver
 * updateMlTaskStatus en db.js).
 *
 * `processTask` y `tick` no se exportaban originalmente (solo start/stopMlTaskWorker, pensados
 * para producción con setInterval). Se agregaron como named exports adicionales (cambio mínimo,
 * aditivo) para poder testear la lógica de negocio sin pelear con temporizadores reales.
 *
 * Mockeamos '../db.js', '../store.js', './mercadolibre.js' y './tiendanube.js' (rutas resueltas
 * desde src/lib/mlTaskQueue.js), usando las mismas rutas que el resto de los tests para que
 * mock.module apunte al mismo módulo resuelto.
 */
import { test, before, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as stockEcho from '../src/lib/stockEcho.js';

const dbState = { claimedTask: null, statusUpdates: [], auditLogs: [], priceAudits: [], hasDb: true, heartbeats: [] };
// mlSnapshotRow: lo que readMlSnapshotRow devuelve como fila previa (null = no está en el
// snapshot). Se lee ANTES del PUT a ML — ver conflictsService.js — así que ya no depende de lo
// que devuelva patchMlStock/patchMlPrice (que ahora solo mantienen la foto al día, corren DESPUÉS
// del PUT y su valor de retorno se ignora para el historial).
// mlSnapshotRows: todas las filas del ítem (readMlSnapshotRows), lo que price_ml lee antes del PUT.
const patchState = { calls: [], mlSnapshotRow: null, mlSnapshotRows: [] };
// stock_probe: relee el canal (refresh*) y atribuye el movimiento a la venta (attribute*).
const probeState = { refreshMlOk: true, refreshTnOk: true, refreshCalls: [], attributions: [], attributionMatches: true };
const storeState = { fullUps: new Set(), resolved: ['X'], mlToken: 'ml-tok', tokens: { tiendanube: { access_token: 'tn-tok', store_id: '55' } } };
const mlState = {
  item: { id: 'MLA1', available_quantity: 10, variations: [] },
  updateStockResult: true,
  updateVariationSkuResult: true,
  updateItemSkuResult: true,
  updatePriceError: null,
};
const tnState = { updateVariantSkuResult: true };

let mlTaskQueue;
before(async () => {
  mock.module('../src/db.js', {
    exports: {
      claimNextMlTask: async () => dbState.claimedTask,
      updateMlTaskStatus: async (id, status, err) => { dbState.statusUpdates.push({ id, status, err }); return true; },
      hasDatabase: () => dbState.hasDb,
      touchMlTaskLock: async (id) => { dbState.heartbeats.push(id); return true; },
      MLTASK_HEARTBEAT_MS: 30_000,
      insertAuditLog: async (row) => { dbState.auditLogs.push(row); dbState.statusesAtAudit = dbState.statusUpdates.length; },
      insertPriceAudit: async (row) => { dbState.priceAudits.push(row); },
      attributeStockChangeToSale: async (args) => {
        probeState.attributions.push(args);
        return probeState.attributionMatches;
      },
    },
  });
  mock.module('../src/services/conflictsService.js', {
    exports: {
      readMlSnapshotRow: async (...a) => { patchState.calls.push(['readMlSnapshotRow', ...a]); return patchState.mlSnapshotRow; },
      readMlSnapshotRows: async (...a) => { patchState.calls.push(['readMlSnapshotRows', ...a]); return patchState.mlSnapshotRows; },
      patchMlPrice: async (...a) => { patchState.calls.push(['patchMlPrice', ...a]); },
      patchMlStock: async (...a) => { patchState.calls.push(['patchMlStock', ...a]); patchState.statusesAtPatch = dbState.statusUpdates.length; },
      patchMlSku: async (...a) => { patchState.calls.push(['patchMlSku', ...a]); },
      patchTnSku: async (...a) => { patchState.calls.push(['patchTnSku', ...a]); },
      refreshMlItemInSnapshot: async (...a) => {
        probeState.refreshCalls.push(['ml', ...a]);
        return { ok: probeState.refreshMlOk };
      },
      refreshTnProductInSnapshot: async (...a) => {
        probeState.refreshCalls.push(['tn', ...a]);
        return { ok: probeState.refreshTnOk };
      },
    },
  });
  mock.module('../src/store.js', {
    exports: {
      getMlToken: async () => storeState.mlToken,
      tokens: storeState.tokens,
      upHasFullOption: (up) => storeState.fullUps.has(up),
      getResolvedSkus: () => storeState.resolved,
    },
  });
  mock.module('../src/lib/mercadolibre.js', {
    exports: {
      getItem: async () => mlState.item,
      updateItemOrVariationStock: async () => {
        // Hook sincrónico: corre ANTES del await, así un test puede chequear que el eco ya está
        // anotado (o que el snapshot todavía no se leyó) mientras el PUT está en vuelo.
        if (mlState.onUpdateStock) mlState.onUpdateStock();
        return mlState.updateStockResult;
      },
      updateVariationSku: async () => mlState.updateVariationSkuResult,
      getUserProductStock: async () => mlState.upStock,
      setUserProductSellingStock: async (_t, up, qty, version) => {
        mlState.upWrites.push({ up, qty, version });
        const r = mlState.upWriteResults.shift() ?? { ok: true };
        if (r.throw) throw r.throw;
        return r;
      },
      updateItemSku: async () => mlState.updateItemSkuResult,
      updateItemOrVariationPrice: async () => {
        if (mlState.onUpdatePrice) mlState.onUpdatePrice();
        if (mlState.updatePriceError) throw mlState.updatePriceError;
        return true;
      },
    },
  });
  mock.module('../src/lib/tiendanube.js', {
    exports: {
      updateVariantSku: async () => tnState.updateVariantSkuResult,
    },
  });
  mlTaskQueue = await import('../src/lib/mlTaskQueue.js');
});

beforeEach(() => {
  dbState.claimedTask = null;
  dbState.statusUpdates = [];
  dbState.auditLogs = [];
  dbState.priceAudits = [];
  dbState.heartbeats = [];
  patchState.calls = [];
  patchState.mlSnapshotRow = null;
  patchState.mlSnapshotRows = [];
  mlState.onUpdatePrice = null;
  probeState.refreshMlOk = true;
  probeState.refreshTnOk = true;
  probeState.refreshCalls = [];
  probeState.attributions = [];
  probeState.attributionMatches = true;
  dbState.hasDb = true;
  storeState.mlToken = 'ml-tok';
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '55' };
  mlState.item = { id: 'MLA1', available_quantity: 10, variations: [] };
  mlState.updateStockResult = true;
  mlState.updateVariationSkuResult = true;
  mlState.updateItemSkuResult = true;
  mlState.updatePriceError = null;
  mlState.onUpdateStock = null;
  mlState.upStock = null;
  mlState.upWrites = [];
  mlState.upWriteResults = [];
  storeState.fullUps = new Set();
  storeState.resolved = ['X'];
  tnState.updateVariantSkuResult = true;
  stockEcho.__resetStockEchoesForTests();
});

// ─── processTask: stock_ml ────────────────────────────────────────────────

test('stock_ml: sin variación aplica el delta sobre available_quantity del ítem', async () => {
  mlState.item = { id: 'MLA1', available_quantity: 10, variations: [] };
  await mlTaskQueue.processTask({ id: 1, kind: 'stock_ml', itemId: 'MLA1', variationId: null, targetQty: -3, attempts: 0 });
  assert.deepEqual(dbState.statusUpdates, [{ id: 1, status: 'done', err: undefined }]);
});

test('stock_ml: con variación toma el stock de esa variación como base', async () => {
  mlState.item = { id: 'MLA1', available_quantity: 10, variations: [{ id: 111, available_quantity: 5 }] };
  await mlTaskQueue.processTask({ id: 2, kind: 'stock_ml', itemId: 'MLA1', variationId: '111', targetQty: 2, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'done');
});

test('stock_ml: con contexto de auditoría, inserta el audit log con stockBefore/After', async () => {
  mlState.item = { id: 'MLA1', available_quantity: 10, variations: [] };
  await mlTaskQueue.processTask({
    id: 3, kind: 'stock_ml', itemId: 'MLA1', variationId: null, targetQty: -4, attempts: 0,
    contextJson: JSON.stringify({ audit: { channelSale: 'tiendanube', orderId: '1', sku: 'X', updatedChannel: 'mercadolibre' } })
  });
  assert.equal(dbState.auditLogs.length, 1);
  assert.equal(dbState.auditLogs[0].stockBefore, 10);
  assert.equal(dbState.auditLogs[0].stockAfter, 6);
});

test('stock_ml: sin token ML → falla con "Sin token ML"', async () => {
  storeState.mlToken = null;
  await mlTaskQueue.processTask({ id: 4, kind: 'stock_ml', itemId: 'MLA1', targetQty: -1, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'failed');
  assert.match(dbState.statusUpdates[0].err, /Sin token ML/);
});

test('stock_ml: GET item falla (null) → failed', async () => {
  mlState.item = null;
  await mlTaskQueue.processTask({ id: 5, kind: 'stock_ml', itemId: 'MLA1', targetQty: -1, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'failed');
  assert.match(dbState.statusUpdates[0].err, /GET item/);
});

test('stock_ml: updateItemOrVariationStock devuelve false → failed', async () => {
  mlState.updateStockResult = false;
  await mlTaskQueue.processTask({ id: 6, kind: 'stock_ml', itemId: 'MLA1', targetQty: -1, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'failed');
});

test('stock_ml: variación que ML marca Full pero con el SKU de siempre (no se pasó a Full) → se escribe', async () => {
  mlState.item = { id: 'MLA1', available_quantity: 10, variations: [{ id: 111, available_quantity: 5, inventory_id: 'INV1', seller_sku: '39000-ROSAS' }] };
  await mlTaskQueue.processTask({ id: 7, kind: 'stock_ml', itemId: 'MLA1', variationId: '111', targetQty: -1, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'done');
});

test('stock_ml: variación -FULL que ML ya tiene en Full → falla sin escribir', async () => {
  mlState.item = { id: 'MLA1', available_quantity: 10, variations: [{ id: 111, available_quantity: 5, inventory_id: 'INV1', seller_sku: '39000-ROSAS-FULL' }] };
  await mlTaskQueue.processTask({ id: 8, kind: 'stock_ml', itemId: 'MLA1', variationId: '111', targetQty: -1, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'failed');
  assert.match(dbState.statusUpdates[0].err, /está en Full/);
});

test('stock_ml_set: fila que ML marca Full con el SKU de siempre → se escribe', async () => {
  patchState.mlSnapshotRow = { stock: 3, price: null, sku: '39000-ROSAS', full: true };
  await mlTaskQueue.processTask({ id: 9, kind: 'stock_ml_set', itemId: 'MLA1', variationId: null, targetQty: 2, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'done');
});

test('stock_ml_set: fila -FULL ya en Full → falla; en preparación (sin marca de ML) se escribe', async () => {
  patchState.mlSnapshotRow = { stock: 3, price: null, sku: '39000-FULL', full: true };
  await mlTaskQueue.processTask({ id: 10, kind: 'stock_ml_set', itemId: 'MLA1', variationId: null, targetQty: 2, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'failed');
  dbState.statusUpdates = [];
  patchState.mlSnapshotRow = { stock: 3, price: null, sku: '39000-FULL' };
  await mlTaskQueue.processTask({ id: 11, kind: 'stock_ml_set', itemId: 'MLA1', variationId: null, targetQty: 2, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'done');
});

test('stock_ml_set: fila -FULL con la marca de ML, desde la reserva (fullReserve) → se intenta y decide ML', async () => {
  patchState.mlSnapshotRow = { stock: 12, price: null, sku: '39000-FULL', full: true };
  const ctx = JSON.stringify({ sku: '39000-FULL', fullReserve: true });
  await mlTaskQueue.processTask({ id: 12, kind: 'stock_ml_set', itemId: 'MLA1', variationId: null, targetQty: 5, contextJson: ctx, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'done');
  dbState.statusUpdates = [];
  mlState.updateStockResult = false;
  await mlTaskQueue.processTask({ id: 13, kind: 'stock_ml_set', itemId: 'MLA1', variationId: null, targetQty: 5, contextJson: ctx, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'failed');
  assert.match(dbState.statusUpdates[0].err, /no dejó cambiar el stock de la publi Full/);
});

// ─── processTask: stock_ml_set ─────────────────────────────────────────────

test('stock_ml_set: fija el valor absoluto (no depende del stock previo) → done y parcha el snapshot', async () => {
  await mlTaskQueue.processTask({ id: 20, kind: 'stock_ml_set', itemId: 'MLA1', variationId: null, targetQty: 7, attempts: 0 });
  assert.deepEqual(dbState.statusUpdates, [{ id: 20, status: 'done', err: undefined }]);
  assert.ok(patchState.calls.some((c) => c[0] === 'patchMlStock' && c[1] === 'MLA1' && c[2] === null && c[3] === 7));
});

test('stock_ml_set: con variación pasa el variationId a updateItemOrVariationStock', async () => {
  await mlTaskQueue.processTask({ id: 21, kind: 'stock_ml_set', itemId: 'MLA1', variationId: '111', targetQty: 3, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'done');
});

test('stock_ml_set: lee el valor previo ANTES del PUT (readMlSnapshotRow antes que patchMlStock)', async () => {
  await mlTaskQueue.processTask({ id: 34, kind: 'stock_ml_set', itemId: 'MLA1', variationId: null, targetQty: 7, attempts: 0 });
  const names = patchState.calls.map((c) => c[0]);
  assert.ok(names.indexOf('readMlSnapshotRow') < names.indexOf('patchMlStock'),
    `readMlSnapshotRow debe llamarse antes que patchMlStock (orden real: ${names.join(', ')})`);
});

test('stock_ml_set: parcha la foto y escribe el historial ANTES de marcar la tarea como hecha', async () => {
  // El front relee el catálogo y el historial apenas la tarea sale de la cola: si "done" llegaba
  // primero, leía el stock viejo (Repartir stock con Full dejaba el chip Full viejo hasta un F5).
  patchState.mlSnapshotRow = { stock: 9, price: null, sku: 'SKU-1' };
  await mlTaskQueue.processTask({ id: 35, kind: 'stock_ml_set', itemId: 'MLA1', variationId: null, targetQty: 4, attempts: 0 });
  assert.equal(patchState.statusesAtPatch, 0);
  assert.equal(dbState.statusesAtAudit, 0);
  assert.deepEqual(dbState.statusUpdates, [{ id: 35, status: 'done', err: undefined }]);
});

// ─── processTask: stock_ml_set → historial de cambios manuales ─────────────

test('stock_ml_set: registra el cambio en el historial como manual, con el stock previo del snapshot', async () => {
  patchState.mlSnapshotRow = { stock: 9, price: null, sku: 'SKU-1' };
  await mlTaskQueue.processTask({ id: 30, kind: 'stock_ml_set', itemId: 'MLA1', variationId: '111', targetQty: 4, attempts: 0 });

  assert.equal(dbState.auditLogs.length, 1);
  assert.deepEqual(dbState.auditLogs[0], {
    source: 'manual',
    sku: 'SKU-1',
    productLabel: 'Cambio manual',
    productDisplay: null,
    updatedChannel: 'mercadolibre',
    stockBefore: 9,
    stockAfter: 4,
  });
});

/**
 * El caso del incidente 2026-09-05: para cuando el worker llegaba a mirar "de cuánto venía" (antes,
 * leyendo el snapshot DESPUÉS del PUT vía patchMlStock), el webhook `items` de ML ya había movido
 * la foto al valor nuevo — el cambio parecía un no-op y la fila del historial se perdía. El fix lee
 * el valor previo ANTES del PUT (readMlSnapshotRow); lo que devuelva patchMlStock (que sigue
 * corriendo después, solo para mantener la foto al día) ya no importa para el historial.
 */
test('stock_ml_set: usa el valor leído ANTES del PUT para el historial, no lo que devuelva el parche posterior', async () => {
  // El snapshot, leído ANTES de escribir, todavía dice 0 (el valor real previo).
  patchState.mlSnapshotRow = { stock: 0, price: null, sku: 'SKU-1' };
  await mlTaskQueue.processTask({ id: 35, kind: 'stock_ml_set', itemId: 'MLA1', variationId: '111', targetQty: 2, attempts: 0 });

  assert.equal(dbState.auditLogs.length, 1, 'tiene que quedar registrada la fila de ML');
  assert.equal(dbState.auditLogs[0].stockBefore, 0);
  assert.equal(dbState.auditLogs[0].stockAfter, 2);
});

test('stock_ml_set: si el stock ya estaba en el valor pedido no registra nada (no fue un cambio)', async () => {
  patchState.mlSnapshotRow = { stock: 4, price: null, sku: 'SKU-1' };
  await mlTaskQueue.processTask({ id: 31, kind: 'stock_ml_set', itemId: 'MLA1', variationId: null, targetQty: 4, attempts: 0 });

  assert.equal(dbState.statusUpdates[0].status, 'done');
  assert.deepEqual(dbState.auditLogs, []);
});

test('stock_ml_set: sin snapshot previo no inventa un stock anterior — no registra', async () => {
  patchState.mlSnapshotRow = null;
  await mlTaskQueue.processTask({ id: 32, kind: 'stock_ml_set', itemId: 'MLA1', variationId: null, targetQty: 4, attempts: 0 });

  assert.equal(dbState.statusUpdates[0].status, 'done');
  assert.deepEqual(dbState.auditLogs, []);
});

test('stock_ml_set: si ML rechaza el write no se registra el cambio (nunca pasó)', async () => {
  patchState.mlSnapshotRow = { stock: 9, price: null, sku: 'SKU-1' };
  mlState.updateStockResult = false;
  await mlTaskQueue.processTask({ id: 33, kind: 'stock_ml_set', itemId: 'MLA1', variationId: null, targetQty: 4, attempts: 0 });

  assert.equal(dbState.statusUpdates[0].status, 'failed');
  assert.deepEqual(dbState.auditLogs, []);
});

test('stock_ml_set: sin token ML → failed', async () => {
  storeState.mlToken = null;
  await mlTaskQueue.processTask({ id: 22, kind: 'stock_ml_set', itemId: 'MLA1', targetQty: 5, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'failed');
  assert.match(dbState.statusUpdates[0].err, /Sin token ML/);
});

test('stock_ml_set: updateItemOrVariationStock devuelve false (429 con reintentos agotados) → failed', async () => {
  mlState.updateStockResult = false;
  await mlTaskQueue.processTask({ id: 23, kind: 'stock_ml_set', itemId: 'MLA1', targetQty: 5, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'failed');
  assert.equal(patchState.calls.filter((c) => c[0] === 'patchMlStock').length, 0, 'si ML no aplicó el stock, no se parcha el snapshot');
});

// ─── processTask: stock_ml_set → eco (rememberStockWrite / forgetStockWrite) ────

/**
 * El eco tiene que anotarse ANTES del PUT, no en patchMlStock (que corre después): si el webhook
 * `items` de ML llegara en la ventana entre el PUT y patchMlStock sin el eco ya puesto, registraría
 * la escritura propia como "Cambio en ML" (externo) — ver conflictsService.js / stockEcho.js.
 */
test('stock_ml_set: el eco ya está anotado mientras el PUT está en vuelo', async () => {
  let echoDuringPut = null;
  mlState.onUpdateStock = () => {
    echoDuringPut = stockEcho.consumeStockEcho(stockEcho.mlStockEchoKey('MLA1', null), 6);
  };
  await mlTaskQueue.processTask({ id: 36, kind: 'stock_ml_set', itemId: 'MLA1', variationId: null, targetQty: 6, attempts: 0 });
  assert.equal(echoDuringPut, true, 'el eco tiene que estar anotado antes de que el PUT termine');
});

test('stock_ml_set: si el PUT falla (lanza), el eco se olvida — no debe tapar un cambio externo real', async () => {
  mlState.onUpdateStock = () => { throw new Error('ML caído'); };
  await mlTaskQueue.processTask({ id: 37, kind: 'stock_ml_set', itemId: 'MLA1', variationId: null, targetQty: 6, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'failed');
  const stillEchoed = stockEcho.consumeStockEcho(stockEcho.mlStockEchoKey('MLA1', null), 6);
  assert.equal(stillEchoed, false, 'el eco de un PUT que falló no debe seguir en pie');
});

test('stock_ml_set: si el PUT devuelve false, el eco también se olvida', async () => {
  mlState.updateStockResult = false;
  await mlTaskQueue.processTask({ id: 38, kind: 'stock_ml_set', itemId: 'MLA1', variationId: null, targetQty: 6, attempts: 0 });
  const stillEchoed = stockEcho.consumeStockEcho(stockEcho.mlStockEchoKey('MLA1', null), 6);
  assert.equal(stillEchoed, false);
});

// ─── processTask: latido del lock ──────────────────────────────────────────

/**
 * El latido es lo que hace distinguible "tarea lenta" de "worker muerto": mientras la tarea corre
 * refresca locked_at, así claimNextMlTask puede recuperar las trabadas sin pisar una viva. Si el
 * latido siguiera después de terminar, una tarea ya cerrada mantendría vivo un lock fantasma.
 */
test('el lock late mientras la tarea corre y deja de latir cuando termina', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let finishMlCall;
  mlState.updateStockResult = new Promise(resolve => { finishMlCall = resolve; });

  const running = mlTaskQueue.processTask({ id: 42, kind: 'stock_ml_set', itemId: 'MLA1', targetQty: 3, attempts: 0 });
  t.mock.timers.tick(90_000);
  assert.deepEqual(dbState.heartbeats, [42, 42, 42], 'un latido cada 30s sobre la tarea en curso');

  finishMlCall(true);
  await running;

  t.mock.timers.tick(90_000);
  assert.equal(dbState.heartbeats.length, 3, 'terminada la tarea, el latido se corta');
});

// ─── processTask: sku_ml ───────────────────────────────────────────────────

test('sku_ml: con variationId usa updateVariationSku', async () => {
  await mlTaskQueue.processTask({ id: 7, kind: 'sku_ml', itemId: 'MLA1', variationId: '111', targetSku: 'NEW-SKU', attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'done');
});

test('sku_ml: sin variationId usa updateItemSku', async () => {
  await mlTaskQueue.processTask({ id: 8, kind: 'sku_ml', itemId: 'MLA1', variationId: null, targetSku: 'NEW-SKU', attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'done');
});

test('sku_ml: si el update devuelve false → failed', async () => {
  mlState.updateItemSkuResult = false;
  await mlTaskQueue.processTask({ id: 9, kind: 'sku_ml', itemId: 'MLA1', variationId: null, targetSku: 'X', attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'failed');
});

// ─── processTask: price_ml ─────────────────────────────────────────────────

test('price_ml: precio válido → done y parcha el precio en el snapshot', async () => {
  await mlTaskQueue.processTask({ id: 10, kind: 'price_ml', itemId: 'MLA1', variationId: null, targetPrice: 150, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'done');
  assert.ok(patchState.calls.some((c) => c[0] === 'patchMlPrice' && c[1] === 'MLA1' && c[2] === 150));
});

test('price_ml: lee el valor previo ANTES del PUT (readMlSnapshotRows antes que patchMlPrice)', async () => {
  await mlTaskQueue.processTask({ id: 18, kind: 'price_ml', itemId: 'MLA1', variationId: null, targetPrice: 150, attempts: 0 });
  const names = patchState.calls.map((c) => c[0]);
  assert.ok(names.indexOf('readMlSnapshotRows') >= 0 && names.indexOf('readMlSnapshotRows') < names.indexOf('patchMlPrice'),
    `readMlSnapshotRows debe llamarse antes que patchMlPrice (orden real: ${names.join(', ')})`);
});

test('price_ml: precio inválido (<=0) → failed sin llamar a ML', async () => {
  await mlTaskQueue.processTask({ id: 11, kind: 'price_ml', itemId: 'MLA1', variationId: null, targetPrice: 0, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'failed');
  assert.match(dbState.statusUpdates[0].err, /precio inválido/);
});

test('price_ml: ML rechaza el precio (lanza) → failed con el mensaje real', async () => {
  mlState.updatePriceError = Object.assign(new Error('Found different prices in variations'), { mlStatus: 400 });
  await mlTaskQueue.processTask({ id: 12, kind: 'price_ml', itemId: 'MLA1', variationId: '111', targetPrice: 150, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'failed');
  assert.match(dbState.statusUpdates[0].err, /different prices/);
});

test('price_ml: registra el cambio en el historial de precios con el valor previo', async () => {
  patchState.mlSnapshotRows = [{ variationId: null, price: 120, sku: 'SKU-1' }];
  await mlTaskQueue.processTask({
    id: 14, kind: 'price_ml', itemId: 'MLA1', variationId: null, targetPrice: 150, attempts: 0,
    contextJson: JSON.stringify({ sku: 'SKU-1', source: 'bulk' }),
  });
  assert.equal(dbState.priceAudits.length, 1);
  const row = dbState.priceAudits[0];
  assert.equal(row.sku, 'SKU-1');
  assert.equal(row.channel, 'mercadolibre');
  assert.equal(row.priceBefore, 120);
  assert.equal(row.priceAfter, 150);
  assert.equal(row.source, 'bulk');
});

test('price_ml: si el precio no cambió, no ensucia el historial', async () => {
  patchState.mlSnapshotRows = [{ variationId: null, price: 150, sku: 'SKU-1' }];
  await mlTaskQueue.processTask({ id: 15, kind: 'price_ml', itemId: 'MLA1', variationId: null, targetPrice: 150, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'done');
  assert.equal(dbState.priceAudits.length, 0);
});

test('price_ml: sin fila en el snapshot ni SKU en el contexto no registra historial (no hay dónde mostrarlo)', async () => {
  await mlTaskQueue.processTask({ id: 16, kind: 'price_ml', itemId: 'MLA1', variationId: null, targetPrice: 150, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'done');
  assert.equal(dbState.priceAudits.length, 0);
});

test('price_ml: sin fila en el snapshot pero con SKU en el contexto registra el "a cuánto quedó" (sin previo)', async () => {
  await mlTaskQueue.processTask({
    id: 19, kind: 'price_ml', itemId: 'MLA1', variationId: null, targetPrice: 150, attempts: 0,
    contextJson: JSON.stringify({ sku: 'SKU-1', source: 'bulk' }),
  });
  assert.equal(dbState.priceAudits.length, 1);
  assert.equal(dbState.priceAudits[0].sku, 'SKU-1');
  assert.equal(dbState.priceAudits[0].priceBefore, null);
  assert.equal(dbState.priceAudits[0].priceAfter, 150);
});

test('price_ml: ítem legacy con variaciones registra el cambio de CADA SKU del ítem (ML aplica el precio a todas)', async () => {
  patchState.mlSnapshotRows = [
    { variationId: '1', price: 120, sku: 'SKU-ROJO' },
    { variationId: '2', price: 120, sku: 'SKU-AZUL' },
    { variationId: '3', price: 120, sku: 'SKU-AZUL' }, // mismo SKU repetido: cuenta una vez
    { variationId: '4', price: 120, sku: null },      // sin SKU: no hay dónde mostrarlo
  ];
  await mlTaskQueue.processTask({ id: 20, kind: 'price_ml', itemId: 'MLA1', variationId: '1', targetPrice: 150, attempts: 0 });
  assert.deepEqual(dbState.priceAudits.map((r) => r.sku).sort(), ['SKU-AZUL', 'SKU-ROJO']);
  assert.ok(dbState.priceAudits.every((r) => r.priceBefore === 120 && r.priceAfter === 150));
});

test('price_ml: el origen viene del contexto (cambio manual desde Precio y stock)', async () => {
  patchState.mlSnapshotRows = [{ variationId: null, price: 120, sku: 'SKU-1' }];
  await mlTaskQueue.processTask({
    id: 21, kind: 'price_ml', itemId: 'MLA1', variationId: null, targetPrice: 150, attempts: 0,
    contextJson: JSON.stringify({ source: 'manual' }),
  });
  assert.equal(dbState.priceAudits[0].source, 'manual');
});

test('price_ml: el eco de precio se anota ANTES del PUT (el webhook no lo registra como "Cambio en ML")', async () => {
  let echoedDuringPut = null;
  mlState.onUpdatePrice = () => {
    echoedDuringPut = stockEcho.matchPriceEcho(stockEcho.mlPriceEchoKey('MLA1'), 150);
  };
  await mlTaskQueue.processTask({ id: 22, kind: 'price_ml', itemId: 'MLA1', variationId: null, targetPrice: 150, attempts: 0 });
  assert.equal(echoedDuringPut, true);
});

test('price_ml: si ML rechaza, no registra historial y olvida el eco', async () => {
  patchState.mlSnapshotRows = [{ variationId: null, price: 120, sku: 'SKU-1' }];
  mlState.updatePriceError = new Error('rechazado');
  await mlTaskQueue.processTask({ id: 17, kind: 'price_ml', itemId: 'MLA1', variationId: null, targetPrice: 150, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'failed');
  assert.equal(dbState.priceAudits.length, 0);
  assert.equal(stockEcho.matchPriceEcho(stockEcho.mlPriceEchoKey('MLA1'), 150), false);
});

// ─── processTask: sku_tn ────────────────────────────────────────────────────

test('sku_tn: actualiza SKU en TN → done', async () => {
  await mlTaskQueue.processTask({ id: 13, kind: 'sku_tn', itemId: 111, variationId: 222, targetSku: 'NEW', attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'done');
});

test('sku_tn: sin token TN → failed', async () => {
  storeState.tokens.tiendanube = { access_token: null };
  await mlTaskQueue.processTask({ id: 14, kind: 'sku_tn', itemId: 111, variationId: 222, targetSku: 'NEW', attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'failed');
  assert.match(dbState.statusUpdates[0].err, /Sin token TN/);
});

test('sku_tn: updateVariantSku devuelve false → failed', async () => {
  tnState.updateVariantSkuResult = false;
  await mlTaskQueue.processTask({ id: 15, kind: 'sku_tn', itemId: 111, variationId: 222, targetSku: 'NEW', attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'failed');
});

// ─── processTask: tipo desconocido ──────────────────────────────────────────

test('tipo de tarea desconocido → failed con mensaje explícito', async () => {
  await mlTaskQueue.processTask({ id: 16, kind: 'otro', itemId: 'MLA1', attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'failed');
  assert.match(dbState.statusUpdates[0].err, /desconocido/);
});

// ─── tick ────────────────────────────────────────────────────────────────

test('tick: sin tarea reclamada, no hace nada', async () => {
  dbState.claimedTask = null;
  await mlTaskQueue.tick();
  assert.equal(dbState.statusUpdates.length, 0);
});

test('tick: con tarea reclamada, la procesa', async () => {
  dbState.claimedTask = { id: 20, kind: 'sku_ml', itemId: 'MLA1', variationId: null, targetSku: 'X', attempts: 0 };
  await mlTaskQueue.tick();
  assert.equal(dbState.statusUpdates[0].id, 20);
});

// ─── start/stopMlTaskWorker: no debe explotar y respeta hasDatabase() ──────

test('startMlTaskWorker: sin base de datos no arranca el timer (no lanza)', () => {
  dbState.hasDb = false;
  mlTaskQueue.startMlTaskWorker();
  mlTaskQueue.stopMlTaskWorker();
});

test('startMlTaskWorker/stopMlTaskWorker: con base de datos arranca y para sin lanzar', () => {
  dbState.hasDb = true;
  mlTaskQueue.startMlTaskWorker();
  mlTaskQueue.startMlTaskWorker(); // segunda llamada es no-op (workerTimer ya seteado)
  mlTaskQueue.stopMlTaskWorker();
  mlTaskQueue.stopMlTaskWorker(); // segunda llamada es no-op (workerTimer ya null)
});

// ─── processTask: stock_probe (reintento de la lectura del canal que se vendió) ───────────────

test('stock_probe ML: relee el ítem y atribuye el movimiento a la venta', async () => {
  await mlTaskQueue.processTask({
    id: 30, kind: 'stock_probe', itemId: 'MLA1', variationId: null, attempts: 0,
    contextJson: JSON.stringify({
      probe: { channel: 'mercadolibre', sku: 'SKU-1', delta: -2, orderId: '900', packId: '900', productLabel: 'Venta ML' },
    }),
  });

  assert.deepEqual(probeState.refreshCalls[0], ['ml', 'ml-tok', 'MLA1']);
  assert.equal(dbState.statusUpdates[0].status, 'done');
  assert.equal(probeState.attributions.length, 1);
  assert.equal(probeState.attributions[0].sku, 'SKU-1');
  assert.equal(probeState.attributions[0].delta, -2);
});

test('stock_probe TN: relee el producto en la tienda, no en ML', async () => {
  await mlTaskQueue.processTask({
    id: 31, kind: 'stock_probe', itemId: '1234', variationId: null, attempts: 0,
    contextJson: JSON.stringify({
      probe: { channel: 'tiendanube', sku: 'SKU-1', delta: -1, orderId: '102', productLabel: 'Venta TN' },
    }),
  });

  assert.deepEqual(probeState.refreshCalls[0], ['tn', 'tn-tok', '55', '1234']);
  assert.equal(dbState.statusUpdates[0].status, 'done');
});

test('stock_probe: si la lectura vuelve a fallar, la tarea falla y la cola la reintenta', async () => {
  probeState.refreshMlOk = false;
  await mlTaskQueue.processTask({
    id: 32, kind: 'stock_probe', itemId: 'MLA1', variationId: null, attempts: 1,
    contextJson: JSON.stringify({ probe: { channel: 'mercadolibre', sku: 'SKU-1', delta: -2, orderId: '900' } }),
  });

  assert.equal(dbState.statusUpdates[0].status, 'failed');
  assert.match(dbState.statusUpdates[0].err, /No se pudo leer el stock/);
  assert.deepEqual(probeState.attributions, [], 'sin lectura buena no se atribuye nada');
});

test('stock_probe: que no haya nada que atribuir NO es un error (el canal no movió stock)', async () => {
  // Es el caso que hay que poder ver en el historial: la venta se procesó pero ML nunca descontó.
  probeState.attributionMatches = false;
  await mlTaskQueue.processTask({
    id: 33, kind: 'stock_probe', itemId: 'MLA1', variationId: null, attempts: 0,
    contextJson: JSON.stringify({ probe: { channel: 'mercadolibre', sku: 'SKU-1', delta: -2, orderId: '900' } }),
  });

  assert.equal(dbState.statusUpdates[0].status, 'done', 'no se reintenta para siempre algo que ya sabemos');
});

test('stock_probe sin contexto: falla explícito en vez de leer cualquier cosa', async () => {
  await mlTaskQueue.processTask({ id: 34, kind: 'stock_probe', itemId: 'MLA1', variationId: null, attempts: 0 });
  assert.equal(dbState.statusUpdates[0].status, 'failed');
  assert.match(dbState.statusUpdates[0].err, /sin contexto/);
});

// ─── Modelo "opción de venta" Full: stock propio del User Product (selling_address) ─────────

test('stock_ml: ítem de un User Product con stock en Full → el delta va al stock propio', async () => {
  storeState.fullUps = new Set(['MLAU1']);
  mlState.item = { id: 'MLA1', available_quantity: 15, user_product_id: 'MLAU1', variations: [] };
  mlState.upStock = { version: '7', locations: [{ type: 'meli_facility', quantity: 10 }, { type: 'selling_address', quantity: 5 }] };
  mlState.onUpdateStock = () => { throw new Error('no tiene que usar PUT /items'); };
  await mlTaskQueue.processTask({ id: 1, kind: 'stock_ml', itemId: 'MLA1', variationId: null, targetQty: -2, attempts: 0, contextJson: JSON.stringify({ audit: { sku: 'S' } }) });
  assert.deepEqual(mlState.upWrites, [{ up: 'MLAU1', qty: 3, version: '7' }]);
  assert.equal(dbState.statusUpdates[0].status, 'done');
});

test('stock_ml: con el índice vacío (backend recién reiniciado) igual le pregunta a ML y escribe el stock propio', async () => {
  storeState.resolved = [];
  mlState.item = { id: 'MLA1', available_quantity: 15, user_product_id: 'MLAU1', variations: [] };
  mlState.upStock = { version: '7', locations: [{ type: 'meli_facility', quantity: 10 }, { type: 'selling_address', quantity: 5 }] };
  mlState.onUpdateStock = () => { throw new Error('no tiene que usar PUT /items'); };
  await mlTaskQueue.processTask({ id: 1, kind: 'stock_ml', itemId: 'MLA1', variationId: null, targetQty: -2, attempts: 0 });
  assert.deepEqual(mlState.upWrites, [{ up: 'MLAU1', qty: 3, version: '7' }]);
});

test('stock_ml: User Product con opción Full pero sin stock en Full todavía → PUT /items de siempre', async () => {
  storeState.fullUps = new Set(['MLAU1']);
  mlState.item = { id: 'MLA1', available_quantity: 15, user_product_id: 'MLAU1', variations: [] };
  mlState.upStock = { version: '7', locations: [{ type: 'selling_address', quantity: 15 }] };
  await mlTaskQueue.processTask({ id: 1, kind: 'stock_ml', itemId: 'MLA1', variationId: null, targetQty: -2, attempts: 0 });
  assert.deepEqual(mlState.upWrites, []);
  assert.equal(dbState.statusUpdates[0].status, 'done');
});

test('stock_ml_set: con stock en Full fija el stock propio y reintenta una vez ante un 409', async () => {
  storeState.fullUps = new Set(['MLAU1']);
  patchState.mlSnapshotRow = { stock: 4, sku: 'S', upId: 'MLAU1' };
  mlState.upStock = { version: '7', locations: [{ type: 'meli_facility', quantity: 10 }, { type: 'selling_address', quantity: 4 }] };
  mlState.upWriteResults = [{ ok: false, conflict: true }, { ok: true }];
  mlState.onUpdateStock = () => { throw new Error('no tiene que usar PUT /items'); };
  await mlTaskQueue.processTask({ id: 1, kind: 'stock_ml_set', itemId: 'MLA1', variationId: null, targetQty: 8, attempts: 0 });
  assert.equal(mlState.upWrites.length, 2);
  assert.ok(mlState.upWrites.every((w) => w.qty === 8));
  assert.equal(dbState.statusUpdates[0].status, 'done');
});

test('stock_ml_set: User Product sin opción Full → no consulta el stock del producto', async () => {
  patchState.mlSnapshotRow = { stock: 4, sku: 'S', upId: 'MLAU9' };
  mlState.upStock = { version: '7', locations: [{ type: 'meli_facility', quantity: 10 }] };
  await mlTaskQueue.processTask({ id: 1, kind: 'stock_ml_set', itemId: 'MLA1', variationId: null, targetQty: 8, attempts: 0 });
  assert.deepEqual(mlState.upWrites, []);
  assert.equal(dbState.statusUpdates[0].status, 'done');
});

test('stock_ml_set: si ML rechaza el stock propio (400, p. ej. sin Flex) prueba el PUT /items de siempre', async () => {
  storeState.fullUps = new Set(['MLAU1']);
  patchState.mlSnapshotRow = { stock: 4, sku: 'S', upId: 'MLAU1' };
  mlState.upStock = { version: '7', locations: [{ type: 'meli_facility', quantity: 10 }, { type: 'selling_address', quantity: 4 }] };
  let puts = 0;
  mlState.onUpdateStock = () => { puts++; };
  const rejected = Object.assign(new Error('You cannot modify selling address stock'), { mlStatus: 400 });
  mlState.upWriteResults = [{ throw: rejected }];
  await mlTaskQueue.processTask({ id: 1, kind: 'stock_ml_set', itemId: 'MLA1', variationId: null, targetQty: 8, attempts: 0 });
  assert.equal(puts, 1);
  assert.equal(dbState.statusUpdates[0].status, 'done');
});

test('stock_ml: cuenta multi-origen (seller_warehouse) → falla con un mensaje claro, sin escribir', async () => {
  storeState.fullUps = new Set(['MLAU1']);
  mlState.item = { id: 'MLA1', available_quantity: 15, user_product_id: 'MLAU1', variations: [] };
  mlState.upStock = { version: '7', locations: [{ type: 'meli_facility', quantity: 10 }, { type: 'seller_warehouse', quantity: 5 }] };
  let puts = 0;
  mlState.onUpdateStock = () => { puts++; };
  await mlTaskQueue.processTask({ id: 1, kind: 'stock_ml', itemId: 'MLA1', variationId: null, targetQty: -1, attempts: 0 });
  assert.equal(puts, 0);
  assert.equal(dbState.statusUpdates[0].status, 'failed');
  assert.match(dbState.statusUpdates[0].err, /multi-origen/);
});
