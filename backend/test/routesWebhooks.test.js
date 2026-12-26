/**
 * Tests de routes/webhooks.js: POST /api/webhooks/mercadolibre y /api/webhooks/tiendanube.
 * Mismo patrón que los otros tests de rutas: Express real + fetch nativo, todo lo demás mockeado.
 *
 * Nota: el archivo arma un setInterval(…, 60_000) a nivel de módulo para reprocesar órdenes ML
 * pendientes por 429; ya viene con `.unref()` en el código de producción, así que no hace falta
 * nada especial acá para que el proceso de test termine solo.
 *
 * processClaimToPendingReturns se importa desde './sync.js' (mismo router de /api/sync). En vez
 * de levantar todas las dependencias de sync.js, mockeamos ese named export directo — webhooks.js
 * solo usa esa función del módulo.
 */
import { test, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const storeState = {
  tokens: { mercadolibre: { user_id: 999 }, tiendanube: { access_token: null, store_id: null } },
  resolvedSkus: ['X'],
  mlToken: 'ml-tok',
  setMlInvalidCalls: [],
};

const dbState = {
  hasDb: true,
  claimCalls: [],
  claimed: true,
  /** hasOrderProcessingClaimed('deduct'): la orden llegó a descontar stock. */
  hasProcessed: false,
  /** hasOrderProcessingClaimed('return_restore'): ya se aprobó una devolución de esta orden. */
  hasReturnRestored: false,
  hasPendingReturn: false,
  salesUpserts: [],
  upsertSaleError: null,
};

const mlState = {
  order: null,
  ordersSearchResult: { results: [] },
  claim: null,
  getOrderError: null,
  shipment: null,
  getShipmentCalls: [],
  getShipmentError: null,
};
const tnState = { order: null };

const syncServiceState = {
  onMlPaidResults: [],
  onMlCancelledResults: [],
  onMlCancelledCalls: [],
  onTnPaidCalls: [],
  onTnCancelledCalls: [],
  /** Lo que devuelve planMlCancellationMirror: los stocks leídos de ML y TN para el espejo. */
  mirrorPlan: { ok: true, items: [] },
  mirrorCalls: 0,
  logisticKnown: true,
  onMlPaidCalls: 0,
};

const syncRouteState = { processClaimResult: { created: 0, skipped: 0 }, pendingReturnCalls: [] };
const conflictsServiceState = { getAnalysisCalls: 0, refreshItemCalls: [], refreshTnProductCalls: [] };

let app, server, baseUrl, resetShipmentCache, processNextPendingMlOrder;

before(async () => {
  mock.module('../src/store.js', {
    exports: {
      tokens: storeState.tokens,
      getResolvedSkus: () => storeState.resolvedSkus,
      getMlToken: async () => storeState.mlToken,
      setMlTokenKnownInvalid: (v) => storeState.setMlInvalidCalls.push(v),
    },
  });
  mock.module('../src/lib/mercadolibre.js', {
    exports: {
      getOrder: async () => {
        if (mlState.getOrderError) throw mlState.getOrderError;
        return mlState.order;
      },
      getOrdersSearch: async () => mlState.ordersSearchResult,
      getClaim: async () => mlState.claim,
      getClaimsSearch: async () => ({ data: [] }),
      claimHasReturn: (claim) => {
        if (!claim) return false;
        if (Array.isArray(claim.related_entities) && claim.related_entities.includes('return')) return true;
        return (claim.type || '').toLowerCase() === 'return';
      },
      getShipment: async (_tok, id) => {
        mlState.getShipmentCalls.push(String(id));
        if (mlState.getShipmentError) throw mlState.getShipmentError;
        return mlState.shipment;
      },
    },
  });
  mock.module('../src/lib/tiendanube.js', {
    exports: { getOrder: async () => tnState.order },
  });
  mock.module('../src/services/conflictsService.js', {
    exports: {
      getAnalysis: async () => { conflictsServiceState.getAnalysisCalls++; return {}; },
      refreshMlItemInSnapshot: async (...a) => { conflictsServiceState.refreshItemCalls.push(a); },
      refreshTnProductInSnapshot: async (...a) => { conflictsServiceState.refreshTnProductCalls.push(a); },
    },
  });
  mock.module('../src/db.js', {
    exports: {
      tryClaimOrderProcessing: async (...args) => { dbState.claimCalls.push(['tryClaim', ...args]); return dbState.claimed; },
      hasOrderProcessingClaimed: async (_channel, _orderId, op) => (
        op === 'return_restore' ? dbState.hasReturnRestored : dbState.hasProcessed
      ),
      releaseOrderProcessingClaim: async (...args) => { dbState.claimCalls.push(['release', ...args]); return true; },
      hasDatabase: () => dbState.hasDb,
      hasPendingReturnForOrder: async () => dbState.hasPendingReturn,
      upsertSale: async (row) => {
        if (dbState.upsertSaleError) throw dbState.upsertSaleError;
        dbState.salesUpserts.push(row);
        return true;
      },
    },
  });
  mock.module('../src/services/syncService.js', {
    exports: {
      onMercadoLibreOrderPaid: async () => { syncServiceState.onMlPaidCalls++; return syncServiceState.onMlPaidResults; },
      isOrderLogisticKnown: async () => syncServiceState.logisticKnown,
      onMercadoLibreOrderCancelled: async (...args) => {
        syncServiceState.onMlCancelledCalls.push(args);
        return syncServiceState.onMlCancelledResults;
      },
      planMlCancellationMirror: async () => {
        syncServiceState.mirrorCalls++;
        return syncServiceState.mirrorPlan;
      },
      onTiendaNubeOrderPaid: async (...args) => { syncServiceState.onTnPaidCalls.push(args); return []; },
      onTiendaNubeOrderCancelled: async (...args) => { syncServiceState.onTnCancelledCalls.push(args); return []; },
    },
  });
  mock.module('../src/routes/sync.js', {
    exports: {
      processClaimToPendingReturns: async () => syncRouteState.processClaimResult,
      insertPendingReturnsForOrder: async (_tok, order, opts) => {
        syncRouteState.pendingReturnCalls.push({ orderId: order?.id, opts });
        return { created: (order?.order_items ?? []).length, skipped: 0, rows: [] };
      },
    },
  });

  const mod = await import('../src/routes/webhooks.js');
  const { webhookRoutes } = mod;
  resetShipmentCache = mod.__resetShipmentCacheForTests;
  processNextPendingMlOrder = mod.processNextPendingMlOrder;
  app = express();
  app.use(express.json());
  app.use('/api/webhooks', webhookRoutes);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/webhooks`;
});

after(() => { server.close(); });

beforeEach(() => {
  storeState.tokens.mercadolibre = { user_id: 999 };
  storeState.tokens.tiendanube = { access_token: null, store_id: null };
  storeState.resolvedSkus = ['X'];
  storeState.mlToken = 'ml-tok';
  storeState.setMlInvalidCalls = [];
  dbState.hasDb = true;
  dbState.claimCalls = [];
  dbState.claimed = true;
  dbState.hasProcessed = false;
  dbState.hasReturnRestored = false;
  dbState.hasPendingReturn = false;
  dbState.salesUpserts = [];
  dbState.upsertSaleError = null;
  syncServiceState.logisticKnown = true;
  syncServiceState.onMlPaidCalls = 0;
  mlState.order = null;
  mlState.ordersSearchResult = { results: [] };
  mlState.claim = null;
  mlState.getOrderError = null;
  mlState.shipment = null;
  mlState.getShipmentCalls = [];
  mlState.getShipmentError = null;
  resetShipmentCache();
  tnState.order = null;
  syncServiceState.onMlPaidResults = [];
  syncServiceState.onMlCancelledResults = [];
  syncServiceState.onMlCancelledCalls = [];
  syncServiceState.mirrorPlan = { ok: true, items: [] };
  syncServiceState.mirrorCalls = 0;
  syncServiceState.onTnPaidCalls = [];
  syncServiceState.onTnCancelledCalls = [];
  syncRouteState.processClaimResult = { created: 0, skipped: 0 };
  syncRouteState.pendingReturnCalls = [];
  conflictsServiceState.getAnalysisCalls = 0;
  conflictsServiceState.refreshItemCalls = [];
  conflictsServiceState.refreshTnProductCalls = [];
  delete process.env.TN_CLIENT_SECRET;
});

function postJson(path, body) {
  return fetch(`${baseUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

/** El registro de venta para el dashboard es fire-and-forget: espera un toque a que aparezca. */
async function waitFor(predicate, timeoutMs = 500) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) return false;
    await new Promise((r) => setTimeout(r, 5));
  }
  return true;
}

// ─── POST /mercadolibre ─────────────────────────────────────────────────────

test('topic distinto de orders/claims responde 200 sin hacer nada', async () => {
  const res = await postJson('/mercadolibre', { topic: 'items', resource: '123' });
  assert.equal(res.status, 200);
});

test('topic orders sin resource válido responde 200', async () => {
  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '' });
  assert.equal(res.status, 200);
});

test('topic orders sin token ML responde 200', async () => {
  storeState.mlToken = null;
  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/555' });
  assert.equal(res.status, 200);
});

test('topic orders: orden paid dentro de la ventana de tiempo, descuenta stock', async () => {
  mlState.order = {
    id: 555, status: 'paid', date_closed: new Date().toISOString(),
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  syncServiceState.onMlPaidResults = [{ ok: true }];
  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/555' });
  assert.equal(res.status, 200);
  assert.ok(dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'deduct'));
});

test('topic orders: orden paid registra la venta para el dashboard (capa 1 de sincronización)', async () => {
  mlState.order = {
    id: 900555, status: 'paid', date_created: '2026-07-10T12:00:00.000-03:00',
    order_items: [{ item: { id: 'MLA1', title: 'Cuaderno A4', seller_sku: 'CUAD-A4' }, quantity: 2, unit_price: 1000 }],
  };
  syncServiceState.onMlPaidResults = [{ ok: true }];
  await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/900555' });
  const found = await waitFor(() => dbState.salesUpserts.some((r) => r.orderId === '900555'));
  assert.ok(found, 'debería haber registrado la venta');
  const row = dbState.salesUpserts.find((r) => r.orderId === '900555');
  assert.equal(row.computedStatus, 'facturada');
  assert.equal(row.itemsAmount, 2000);
});

test('topic orders: si falla el registro de la venta, el descuento de stock igual se completa', async () => {
  dbState.upsertSaleError = new Error('boom');
  mlState.order = {
    id: 900556, status: 'paid', date_closed: new Date().toISOString(),
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  syncServiceState.onMlPaidResults = [{ ok: true }];
  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/900556' });
  assert.equal(res.status, 200);
  const claimed = await waitFor(() => dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'deduct'));
  assert.ok(claimed, 'el descuento de stock no debe verse afectado por el fallo al registrar la venta');
});

test('topic orders: orden paid pero ya procesada (idempotencia) no vuelve a descontar', async () => {
  mlState.order = {
    id: 556, status: 'paid', date_closed: new Date().toISOString(),
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  dbState.hasProcessed = true;
  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/556' });
  assert.equal(res.status, 200);
  assert.ok(!dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'deduct'));
});

test('topic orders: orden cancelada antes del despacho que sí se había descontado, restaura stock', async () => {
  mlState.order = {
    id: 557, status: 'cancelled', shipping: { id: 44557 },
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  mlState.shipment = { id: 44557, status: 'ready_to_ship', substatus: 'printed' };
  dbState.hasProcessed = true; // simula que la orden llegó a pagarse y descontar stock antes de cancelarse
  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/557' });
  assert.equal(res.status, 200);
  assert.ok(dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'restore'));
  assert.equal(syncRouteState.pendingReturnCalls.length, 0);
});

test('topic orders: orden cancelada que nunca se descontó (el pago ni entró) no restaura ni queda pendiente', async () => {
  mlState.order = {
    id: 557, status: 'cancelled', shipping: { id: 44557 },
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/557' });
  assert.equal(res.status, 200);
  assert.ok(!dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'restore'));
  // No hay nada que restaurar ni nada que confirmar a mano: se resuelve sola, sin ruido en la UI.
  assert.equal(syncRouteState.pendingReturnCalls.length, 0);
  assert.equal(mlState.getShipmentCalls.length, 0, 'ni siquiera hace falta consultar el envío');
});

test('topic orders: orden cancelada con devolución pendiente en DB no restaura automáticamente', async () => {
  mlState.order = {
    id: 558, status: 'cancelled',
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  dbState.hasProcessed = true;
  dbState.hasPendingReturn = true;
  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/558' });
  assert.equal(res.status, 200);
  assert.ok(!dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'restore'));
});

// ─── Entrega fallida: el caso de prod del 2026-07-21 ────────────────────────
// ML no abre ningún claim cuando no puede entregar: cancela la orden y devuelve el paquete al
// vendedor. Antes de este fix el stock se restauraba al toque, con la mercadería todavía en viaje.

test('topic orders: cancelada por entrega fallida (not_delivered) NO restaura, deja devolución pendiente', async () => {
  mlState.order = {
    id: 2000017283879110, status: 'cancelled', shipping: { id: 99001 },
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  mlState.shipment = { id: 99001, status: 'not_delivered', substatus: 'returning_to_sender' };
  dbState.hasProcessed = true;
  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/2000017283879110' });
  assert.equal(res.status, 200);
  assert.ok(!dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'restore'));
  assert.equal(syncRouteState.pendingReturnCalls.length, 1);
});

test('topic orders: cancelada con envío ya despachado tampoco restaura', async () => {
  mlState.order = {
    id: 560, status: 'cancelled', shipping: { id: 99002 },
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  mlState.shipment = { id: 99002, status: 'shipped', substatus: null };
  dbState.hasProcessed = true;
  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/560' });
  assert.equal(res.status, 200);
  assert.ok(!dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'restore'));
  assert.equal(syncRouteState.pendingReturnCalls.length, 1);
});

test('topic orders: envío que ML no devuelve (404, no es 429) → devolución pendiente', async () => {
  mlState.order = {
    id: 561, status: 'cancelled', shipping: { id: 99003 },
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  mlState.shipment = null; // getShipment devolvió null: no es un problema pasajero de rate limit
  dbState.hasProcessed = true;
  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/561' });
  assert.equal(res.status, 200);
  assert.ok(!dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'restore'));
  assert.equal(syncRouteState.pendingReturnCalls.length, 1);
});

// Una cancelación previa al despacho tiene que restaurar sola. Un 429 al consultar el envío no
// dice nada sobre la mercadería, así que se reintenta en vez de mandarla a pendientes.

test('topic orders: 429 al consultar el envío no decide nada todavía, reintenta', async () => {
  mlState.order = {
    id: 564, status: 'cancelled', shipping: { id: 99007 },
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  mlState.getShipmentError = Object.assign(new Error('429'), { statusCode: 429 });
  dbState.hasProcessed = true;

  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/564' });
  assert.equal(res.status, 200);
  assert.ok(!dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'restore'));
  assert.equal(syncRouteState.pendingReturnCalls.length, 0, 'no debe crear devolución pendiente por un rate limit');
});

test('topic orders: cancelación sin despachar que arrancó con 429 termina restaurando en el reintento', async () => {
  mlState.order = {
    id: 565, status: 'cancelled', shipping: { id: 99008 },
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  mlState.getShipmentError = Object.assign(new Error('429'), { statusCode: 429 });
  dbState.hasProcessed = true;
  await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/565' });

  // ML se recupera y el worker vuelve a tomar la orden: el envío nunca se despachó.
  mlState.getShipmentError = null;
  mlState.shipment = { id: 99008, status: 'ready_to_ship', substatus: 'printed' };
  await processNextPendingMlOrder();

  assert.ok(dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'restore'), 'debe restaurar sola');
  assert.equal(syncRouteState.pendingReturnCalls.length, 0);
});

test('topic orders: si el 429 no cede, tras agotar los reintentos queda como devolución pendiente', async () => {
  mlState.order = {
    id: 566, status: 'cancelled', shipping: { id: 99009 },
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  mlState.getShipmentError = Object.assign(new Error('429'), { statusCode: 429 });
  dbState.hasProcessed = true;

  await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/566' });
  for (let i = 0; i < 3; i++) await processNextPendingMlOrder();

  assert.ok(!dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'restore'));
  assert.equal(syncRouteState.pendingReturnCalls.length, 1, 'no puede quedar en el limbo: se registra para revisar a mano');
});

test('topic orders: orden cancelada sin envío asociado restaura sola (no hay paquete en viaje)', async () => {
  mlState.order = {
    id: 562, status: 'cancelled',
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  dbState.hasProcessed = true;
  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/562' });
  assert.equal(res.status, 200);
  assert.ok(dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'restore'));
  assert.equal(syncRouteState.pendingReturnCalls.length, 0);
  assert.equal(mlState.getShipmentCalls.length, 0, 'no hay envío que consultar');
});

// ─── Cancelaciones que NO pueden restaurar solas: motivo y espejo contra ML ───

test('topic orders: cancelada por el vendedor (sin stock) no restaura y queda para confirmar', async () => {
  // Incidente 2026-08-11: ML no devuelve la unidad a la publicación cuando la cancelás vos por
  // falta de stock, así que sumarla en TN desalinea los canales.
  mlState.order = {
    id: 570, status: 'cancelled', shipping: { id: 99010 },
    cancel_detail: { group: 'seller', code: 'out_of_stock', description: 'No tengo stock', requested_by: 'seller' },
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  mlState.shipment = { id: 99010, status: 'ready_to_ship' };
  dbState.hasProcessed = true;

  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/570' });

  assert.equal(res.status, 200);
  assert.ok(!dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'restore'));
  assert.equal(syncRouteState.pendingReturnCalls.length, 1);
  assert.match(syncRouteState.pendingReturnCalls[0].opts.reason, /vendedor/);
  assert.equal(mlState.getShipmentCalls.length, 0, 'el motivo ya decide: no hace falta consultar el envío');
  assert.equal(syncServiceState.mirrorCalls, 0);
  assert.ok(
    dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'manual_review'),
    'deja marca para que otra notificación de la misma orden no recree la pendiente'
  );
});

test('topic orders: si la orden ya se marcó para revisión manual, no se recrea la pendiente', async () => {
  mlState.order = {
    id: 573, status: 'cancelled',
    cancel_detail: { requested_by: 'seller', description: 'No tengo stock' },
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  dbState.hasProcessed = true;
  dbState.claimed = false; // la marca manual_review ya existe (p. ej. la usuaria la descartó)

  await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/573' });

  assert.equal(syncRouteState.pendingReturnCalls.length, 0);
});

test('topic orders: si no se puede leer el stock de ML, reintenta antes de decidir', async () => {
  mlState.order = {
    id: 571, status: 'cancelled', shipping: { id: 99011 },
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  mlState.shipment = { id: 99011, status: 'ready_to_ship' };
  dbState.hasProcessed = true;
  syncServiceState.mirrorPlan = { ok: false, reason: 'no se pudo leer el ítem MLA1 en ML' };

  await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/571' });

  assert.ok(!dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'restore'));
  assert.equal(syncRouteState.pendingReturnCalls.length, 0, 'un ML que no contesta no es motivo para trabajo manual');

  // Agotados los reintentos, no puede quedar en el limbo: se registra para revisar a mano.
  for (let i = 0; i < 3; i++) await processNextPendingMlOrder();
  assert.equal(syncRouteState.pendingReturnCalls.length, 1);
  assert.match(syncRouteState.pendingReturnCalls[0].opts.reason, /no se pudo verificar el stock/);
});

test('topic orders: los ítems donde ML no devolvió stock quedan pendientes, los otros no', async () => {
  mlState.order = {
    id: 572, status: 'cancelled', shipping: { id: 99012 },
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }, { item: { id: 'MLA2' }, quantity: 1 }],
  };
  mlState.shipment = { id: 99012, status: 'ready_to_ship' };
  dbState.hasProcessed = true;
  syncServiceState.onMlCancelledResults = [
    { itemId: 'MLA1', variationId: null, ok: true },
    { itemId: 'MLA2', variationId: null, ok: false, mlNotRestored: true },
  ];

  await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/572' });

  assert.ok(dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'restore'));
  assert.equal(syncServiceState.onMlCancelledCalls[0][3].ok, true, 'el espejo se le pasa a syncService');
  assert.equal(syncRouteState.pendingReturnCalls.length, 1);
  assert.deepEqual(syncRouteState.pendingReturnCalls[0].opts.only, [{ itemId: 'MLA2', variationId: null }]);
});

test('topic orders: en un pack, el SKU que ya espejó la primera orden no abre pendientes de más', async () => {
  // ML devuelve el stock de todas las órdenes del pack de una: la primera orden deja TN en el
  // número final y las siguientes encuentran TN == ML, que no es "ML no devolvió el stock".
  const orderPack = (id) => ({
    id, status: 'cancelled', pack_id: 2000009999, shipping: { id: 99013 },
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  });
  mlState.shipment = { id: 99013, status: 'ready_to_ship' };
  dbState.hasProcessed = true;

  mlState.order = orderPack(580);
  syncServiceState.onMlCancelledResults = [{ itemId: 'MLA1', variationId: null, sku: 'LLUVIA', ok: true }];
  await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/580' });

  mlState.order = orderPack(581);
  syncServiceState.onMlCancelledResults = [{ itemId: 'MLA1', variationId: null, sku: 'LLUVIA', ok: false, mlNotRestored: true }];
  await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/581' });

  assert.equal(syncRouteState.pendingReturnCalls.length, 0);
});

test('topic orders: la devolución pendiente se guarda contra el pack, no contra la orden suelta', async () => {
  mlState.order = {
    id: 2000017283879110, pack_id: 2000009999, status: 'cancelled', shipping: { id: 99004 },
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  mlState.shipment = { id: 99004, status: 'not_delivered', substatus: 'returning_to_sender' };
  dbState.hasProcessed = true;
  await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/2000017283879110' });
  assert.equal(syncRouteState.pendingReturnCalls[0].opts.displayOrderId, '2000009999');
});

test('topic orders: dos órdenes del mismo pack consultan el envío una sola vez', async () => {
  mlState.shipment = { id: 99005, status: 'not_delivered', substatus: 'returning_to_sender' };
  dbState.hasProcessed = true;
  for (const id of [701, 702]) {
    mlState.order = {
      id, pack_id: 700, status: 'cancelled', shipping: { id: 99005 },
      order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
    };
    await postJson('/mercadolibre', { topic: 'orders', resource: `/orders/${id}` });
  }
  assert.equal(mlState.getShipmentCalls.length, 1);
  assert.equal(syncRouteState.pendingReturnCalls.length, 2);
});

test('topic orders: si ya se aprobó una devolución de esa orden, no restaura ni recrea la pendiente', async () => {
  mlState.order = {
    id: 563, status: 'cancelled', shipping: { id: 99006 },
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  dbState.hasProcessed = true;
  dbState.hasReturnRestored = true;
  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/563' });
  assert.equal(res.status, 200);
  assert.ok(!dbState.claimCalls.some((c) => c[0] === 'tryClaim' && c[3] === 'restore'));
  assert.equal(syncRouteState.pendingReturnCalls.length, 0);
});

test('topic orders: sin order_items intenta fallback getOrdersSearch, si no hay nada responde 200', async () => {
  mlState.order = null;
  mlState.ordersSearchResult = { results: [] };
  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/559' });
  assert.equal(res.status, 200);
});

test('topic orders: getOrder lanza 429 → encola pendiente y responde 200', async () => {
  mlState.getOrderError = Object.assign(new Error('rate limited'), { statusCode: 429 });
  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/560' });
  assert.equal(res.status, 200);
});

test('topic orders: getOrder lanza error genérico → responde 200 igual (no hace loop)', async () => {
  mlState.getOrderError = new Error('boom');
  const res = await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/561' });
  assert.equal(res.status, 200);
});

test('topic claims: sin claimId parseable no hace nada (200 ya enviado)', async () => {
  const res = await postJson('/mercadolibre', { topic: 'claims', resource: '' });
  assert.equal(res.status, 200);
});

test('topic claims: sin token ML no llama a processClaimToPendingReturns', async () => {
  storeState.mlToken = null;
  const res = await postJson('/mercadolibre', { topic: 'claims', resource: '/claims/1' });
  assert.equal(res.status, 200);
});

test('topic claims: claim tipo return procesa devoluciones pendientes', async () => {
  mlState.claim = { id: 1, type: 'return' };
  syncRouteState.processClaimResult = { created: 1, skipped: 0 };
  const res = await postJson('/mercadolibre', { topic: 'claims', resource: '/claims/1' });
  assert.equal(res.status, 200);
});

test('topic claims: claim que no es return se ignora', async () => {
  mlState.claim = { id: 2, type: 'mediations' };
  const res = await postJson('/mercadolibre', { topic: 'claims', resource: '/claims/2' });
  assert.equal(res.status, 200);
});

// ML migró el topic de reclamos a 'post_purchase' con subtópicos en `actions` (confirmado con
// logs reales de producción); estos tests cubren que el hub reconoce el formato nuevo.

test('topic post_purchase con actions=[claims]: procesa igual que el topic legacy claims', async () => {
  mlState.claim = { id: 3, type: 'return' };
  syncRouteState.processClaimResult = { created: 1, skipped: 0 };
  const res = await postJson('/mercadolibre', {
    topic: 'post_purchase',
    resource: '/post-purchase/v1/claims/3',
    actions: ['claims'],
  });
  assert.equal(res.status, 200);
});

test('topic post_purchase con actions=[claims_actions] y resource de historial: no hay claimId parseable, no hace nada', async () => {
  const res = await postJson('/mercadolibre', {
    topic: 'post_purchase',
    resource: '/post-purchase/v1/claims/3/actions-history',
    actions: ['claims_actions'],
  });
  assert.equal(res.status, 200);
});

test('topic post_purchase con actions vacío/ausente: se ignora (no es notificación de reclamos)', async () => {
  const res = await postJson('/mercadolibre', { topic: 'post_purchase', resource: '/post-purchase/v1/claims/3' });
  assert.equal(res.status, 200);
});

test('topic post_purchase: claim con type=mediations pero related_entities incluye return, procesa devoluciones', async () => {
  mlState.claim = { id: 4, type: 'mediations', related_entities: ['return'] };
  syncRouteState.processClaimResult = { created: 1, skipped: 0 };
  const res = await postJson('/mercadolibre', {
    topic: 'post_purchase',
    resource: '/post-purchase/v1/claims/4',
    actions: ['claims'],
  });
  assert.equal(res.status, 200);
});

// ─── POST /tiendanube ────────────────────────────────────────────────────

test('sin id en el body, se ignora', async () => {
  const res = await postJson('/tiendanube', { event: 'order/paid' });
  assert.equal(res.status, 200);
});

test('evento no soportado se ignora', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  const res = await postJson('/tiendanube', { event: 'category/updated', id: 1 });
  assert.equal(res.status, 200);
  assert.equal(conflictsServiceState.refreshTnProductCalls.length, 0);
});

test('product/updated: refresca ese producto en el snapshot (no re-baja el catálogo)', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  const res = await postJson('/tiendanube', { event: 'product/updated', id: 42 });
  assert.equal(res.status, 200);
  assert.deepEqual(conflictsServiceState.refreshTnProductCalls, [['tn-tok', '5', 42]]);
});

test('sin token TN no procesa', async () => {
  const res = await postJson('/tiendanube', { event: 'order/paid', id: 1 });
  assert.equal(res.status, 200);
});

test('order/paid: refresca mapeo si está vacío y descuenta en ML', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  storeState.resolvedSkus = [];
  tnState.order = { id: 10, number: 205, products: [{ variant_id: 1, quantity: 1 }] };
  const res = await postJson('/tiendanube', { event: 'order/paid', id: 10 });
  assert.equal(res.status, 200);
  assert.equal(conflictsServiceState.getAnalysisCalls, 1);
  assert.equal(syncServiceState.onTnPaidCalls.length, 1);
});

test('order/paid ya procesada (idempotencia) no vuelve a descontar', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  dbState.claimed = false;
  tnState.order = { id: 11, number: 206, products: [{ variant_id: 1, quantity: 1 }] };
  const res = await postJson('/tiendanube', { event: 'order/paid', id: 11 });
  assert.equal(res.status, 200);
  assert.equal(syncServiceState.onTnPaidCalls.length, 0);
});

test('order/cancelled: nunca se descontó, no restaura', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  dbState.hasProcessed = false; // hasOrderProcessingClaimed('deduct') false
  tnState.order = { id: 12, number: 207, products: [{ variant_id: 1, quantity: 1 }] };
  const res = await postJson('/tiendanube', { event: 'order/cancelled', id: 12 });
  assert.equal(res.status, 200);
  assert.equal(syncServiceState.onTnCancelledCalls.length, 0);
});

test('order/cancelled: se había descontado, restaura', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  dbState.hasProcessed = true;
  dbState.claimed = true;
  tnState.order = { id: 13, number: 208, products: [{ variant_id: 1, quantity: 1 }] };
  const res = await postJson('/tiendanube', { event: 'order/cancelled', id: 13 });
  assert.equal(res.status, 200);
  assert.equal(syncServiceState.onTnCancelledCalls.length, 1);
});

test('orden TN no encontrada (getOrder null) no lanza', async () => {
  storeState.tokens.tiendanube = { access_token: 'tn-tok', store_id: '5' };
  tnState.order = null;
  const res = await postJson('/tiendanube', { event: 'order/paid', id: 14 });
  assert.equal(res.status, 200);
});

test('orden paga y ML no contesta el envío: se reintenta sin marcar ni descontar; agotados los reintentos, sigue', async () => {
  resetShipmentCache();
  mlState.order = {
    id: 7801, status: 'paid', date_closed: new Date().toISOString(), shipping: { id: 1 },
    order_items: [{ item: { id: 'MLA1' }, quantity: 1 }],
  };
  syncServiceState.onMlPaidResults = [{ ok: true }];
  syncServiceState.logisticKnown = false;
  const claims = () => dbState.claimCalls.filter((c) => c[0] === 'tryClaim' && c[2] === '7801').length;
  await postJson('/mercadolibre', { topic: 'orders', resource: '/orders/7801' });
  await waitFor(() => dbState.salesUpserts.some((r) => r.orderId === '7801'));
  await new Promise((r) => setTimeout(r, 20));
  await processNextPendingMlOrder();
  await processNextPendingMlOrder();
  assert.deepEqual([claims(), syncServiceState.onMlPaidCalls], [0, 0]);
  await processNextPendingMlOrder();
  assert.deepEqual([claims(), syncServiceState.onMlPaidCalls], [1, 1]);
});
