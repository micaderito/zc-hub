/**
 * Tests de services/dispatchService.js ("Para despachar"): qué paquetes de ML/TN se muestran, en
 * qué parte de la página (atrasado / hoy / próximos días / cancelado) y con qué estado. Mockea los
 * clientes de ML/TN, store y db — sin red ni base.
 */
import { test, before, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';

const state = {
  orders: [],
  shipments: {},
  slas: {},
  items: [],
  tnByShipping: { unpacked: [], unfulfilled: [] },
  tnCancelled: [],
  marks: new Map(),
  mlThrows: null,
  notes: {},
  notesThrow: null,
  calls: { getShipment: [], getShipmentSla: [], getItems: [], getOrderNotes: [] },
};

let svc;
before(async () => {
  mock.module('../src/lib/mercadolibre.js', {
    exports: {
      getOrdersWindow: async () => {
        if (state.mlThrows) throw state.mlThrows;
        return state.orders;
      },
      getShipment: async (_t, id) => {
        state.calls.getShipment.push(id);
        return state.shipments[id] ?? null;
      },
      getShipmentSla: async (_t, id) => {
        state.calls.getShipmentSla.push(id);
        return state.slas[id] ?? null;
      },
      getItems: async (_t, ids) => {
        state.calls.getItems.push(ids);
        if (state.itemsFn) return state.itemsFn(ids, state.calls.getItems.length);
        return state.items;
      },
      getOrderNotes: async (_t, id) => {
        state.calls.getOrderNotes.push(id);
        if (state.notesThrow) throw state.notesThrow;
        return state.notes[id] ?? [];
      },
    },
  });
  mock.module('../src/lib/tiendanube.js', {
    exports: {
      listOrders: async (_t, _s, params) => {
        if (params.status === 'cancelled') return state.tnCancelled;
        return state.tnByShipping[params.shipping_status] ?? [];
      },
    },
  });
  mock.module('../src/store.js', {
    exports: {
      tokens: { mercadolibre: { user_id: 1 }, tiendanube: { access_token: 'tn', store_id: '9' } },
      getMlToken: async () => 'ml',
    },
  });
  mock.module('../src/db.js', {
    exports: { getDispatchMarks: async () => state.marks },
  });
  svc = await import('../src/services/dispatchService.js');
});

beforeEach(() => {
  state.orders = [];
  state.shipments = {};
  state.slas = {};
  state.items = [];
  state.itemsFn = null;
  state.tnByShipping = { unpacked: [], unfulfilled: [] };
  state.tnCancelled = [];
  state.marks = new Map();
  state.mlThrows = null;
  state.notes = {};
  state.notesThrow = null;
  state.calls = { getShipment: [], getShipmentSla: [], getItems: [], getOrderNotes: [] };
  svc._resetDispatchCache();
});

// Jueves 9/10/2026 10:00 en Argentina (13:00 UTC).
const NOW = new Date('2026-10-09T13:00:00.000Z');

function mlOrder(id, { packId = null, shipId = 500, status = 'paid', items = [{ id: 'MLA1', sku: 'S1', qty: 1 }], ...rest } = {}) {
  return {
    id,
    pack_id: packId,
    status,
    date_created: '2026-10-08T15:00:00.000Z',
    buyer: { nickname: 'COMPRADORA' },
    shipping: shipId ? { id: shipId } : {},
    payments: [{ status: 'approved', date_approved: '2026-10-08T15:01:00.000Z' }],
    order_items: items.map((it) => ({
      item: { id: it.id, title: `Título ${it.sku}`, seller_sku: it.sku, variation_id: it.variationId ?? null, variation_attributes: it.attrs ?? [] },
      quantity: it.qty,
    })),
    ...rest,
  };
}

function shipment(id, { status = 'ready_to_ship', substatus = 'ready_to_print', logistic = 'drop_off', leadTime = {} } = {}) {
  return { id, status, substatus, logistic: { type: logistic }, lead_time: leadTime, destination: { shipping_address: { city: { name: 'Córdoba' } } } };
}

// ── funciones puras ──────────────────────────────────────────────────────────

test('isPendingShipment: handling y ready_to_ship sí; despachado y Full no', () => {
  assert.equal(svc.isPendingShipment(shipment(1, { status: 'handling' })), true);
  assert.equal(svc.isPendingShipment(shipment(1)), true);
  assert.equal(svc.isPendingShipment(shipment(1, { status: 'shipped' })), false);
  assert.equal(svc.isPendingShipment(shipment(1, { logistic: 'fulfillment' })), false);
  assert.equal(svc.isPendingShipment({ status: 'ready_to_ship', logistic_type: 'fulfillment' }), false);
  assert.equal(svc.isPendingShipment(null), false);
});

test('bucketFor: atrasado, hoy, próximos días y en espera', () => {
  const at = (iso) => new Date(iso);
  // Hoy 13:00 AR (16:00 UTC), son las 10:00 → hoy.
  assert.equal(svc.bucketFor({ deadline: at('2026-10-09T16:00:00Z'), deadlineHasTime: true }, NOW), 'today');
  // Hoy 9:00 AR, ya pasó → atrasado aunque sea el mismo día.
  assert.equal(svc.bucketFor({ deadline: at('2026-10-09T12:00:00Z'), deadlineHasTime: true }, NOW), 'overdue');
  // Ayer → atrasado.
  assert.equal(svc.bucketFor({ deadline: at('2026-10-08T16:00:00Z'), deadlineHasTime: true }, NOW), 'overdue');
  // ML dice delayed → atrasado.
  assert.equal(svc.bucketFor({ deadline: at('2026-10-09T16:00:00Z'), deadlineHasTime: true, slaStatus: 'delayed' }, NOW), 'overdue');
  // Mañana → próximos días.
  assert.equal(svc.bucketFor({ deadline: at('2026-10-10T16:00:00Z'), deadlineHasTime: true }, NOW), 'upcoming');
  // Solo fecha (sin hora): hoy a la medianoche UTC no vence a la mañana.
  assert.equal(svc.bucketFor({ deadline: at('2026-10-09T03:00:00Z'), deadlineHasTime: false }, NOW), 'today');
  // En espera hasta mañana → próximos días aunque el límite viejo sea hoy.
  assert.equal(svc.bucketFor({ deadline: at('2026-10-09T16:00:00Z'), deadlineHasTime: true, bufferedUntil: at('2026-10-10T11:00:00Z') }, NOW), 'upcoming');
  // Sin límite → hoy (mejor de más que escondido).
  assert.equal(svc.bucketFor({ deadline: null }, NOW), 'today');
});

test('arDayKey usa hora argentina, no UTC', () => {
  // 01:00 UTC del 10 = 22:00 del 9 en Argentina.
  assert.equal(svc.arDayKey(new Date('2026-10-10T01:00:00Z')), '2026-10-09');
});

test('stateLabel: estados de ML y TN', () => {
  assert.equal(svc.stateLabel({ channel: 'ml', shipStatus: 'ready_to_ship', substatus: 'ready_to_print', bucket: 'today' }).label, 'Imprimir etiqueta');
  assert.equal(svc.stateLabel({ channel: 'ml', shipStatus: 'ready_to_ship', substatus: 'printed', bucket: 'today' }).label, 'Etiqueta impresa');
  assert.equal(svc.stateLabel({ channel: 'ml', shipStatus: 'handling', substatus: null, bucket: 'today' }).label, 'Preparando etiqueta');
  assert.deepEqual(svc.stateLabel({ channel: 'ml', shipStatus: 'ready_to_ship', substatus: 'printed', bucket: 'overdue' }), { label: 'Atrasado', tone: 'err' });
  assert.equal(
    svc.stateLabel({ channel: 'ml', shipStatus: 'ready_to_ship', substatus: 'buffered', bufferedUntil: '2026-10-10T12:00:00Z', bucket: 'upcoming' }).label,
    'En espera hasta el 10/10'
  );
  assert.equal(svc.stateLabel({ channel: 'tn', shipStatus: 'unpacked' }).label, 'Sin empaquetar');
  assert.equal(svc.stateLabel({ channel: 'tn', shipStatus: 'unshipped' }).label, 'Empaquetado, sin enviar');
  assert.equal(svc.stateLabel({ channel: 'tn', cancelled: true }).tone, 'err');
});

test('mlPicturesFor: fotos de la variación en su orden, si no las del ítem', () => {
  const item = {
    pictures: [{ id: 'a', secure_url: 'https://x/a-O.jpg' }, { id: 'b', secure_url: 'https://x/b-O.jpg' }, { id: 'c', secure_url: 'https://x/c-O.jpg' }],
    variations: [{ id: 7, picture_ids: ['c', 'a'] }],
  };
  assert.deepEqual(svc.mlPicturesFor(item, 7), ['https://x/c-O.jpg', 'https://x/a-O.jpg']);
  assert.deepEqual(svc.mlPicturesFor(item, null), ['https://x/a-O.jpg', 'https://x/b-O.jpg', 'https://x/c-O.jpg']);
  assert.equal(svc.mlThumbFromUrl('https://x/a-O.jpg'), 'https://x/a-I.jpg');
});

// ── getDispatchList ──────────────────────────────────────────────────────────

test('un carrito de ML es un solo paquete con todos sus productos y el horario del SLA', async () => {
  state.orders = [
    mlOrder(1, { packId: 900, items: [{ id: 'MLA1', sku: 'S1', qty: 2 }] }),
    mlOrder(2, { packId: 900, items: [{ id: 'MLA2', sku: 'S2', qty: 1 }] }),
  ];
  state.shipments = { 500: shipment(500) };
  state.slas = { 500: { status: 'on_time', expected_date: '2026-10-09T13:00:00.000-03:00' } };
  state.items = [{ id: 'MLA1', pictures: [{ id: 'p', secure_url: 'https://x/p-O.jpg' }] }];

  const r = await svc.getDispatchList({ now: NOW });
  assert.equal(r.packages.length, 1);
  const pkg = r.packages[0];
  assert.equal(pkg.saleId, '900');
  assert.deepEqual(pkg.orderIds, ['1', '2']);
  assert.equal(pkg.items.length, 2);
  assert.equal(pkg.items[0].qty, 2);
  assert.deepEqual(pkg.items[0].pictures, ['https://x/p-O.jpg']);
  assert.equal(pkg.items[0].thumb, 'https://x/p-I.jpg');
  assert.equal(pkg.bucket, 'today');
  assert.equal(pkg.deadlineHasTime, true);
  assert.equal(pkg.state.label, 'Imprimir etiqueta');
  assert.equal(pkg.city, 'Córdoba');
  // Un solo envío consultado para las dos órdenes del carrito.
  assert.deepEqual(state.calls.getShipment, ['500']);
});

test('una orden de un carrito que ML devuelve dos veces no repite su producto en la venta', async () => {
  const o1 = mlOrder(1, { packId: 900, items: [{ id: 'MLA1', sku: 'S1', qty: 1 }] });
  state.orders = [o1, mlOrder(2, { packId: 900, items: [{ id: 'MLA2', sku: 'S2', qty: 1 }] }), o1];
  state.shipments = { 500: shipment(500) };
  state.slas = { 500: { status: 'on_time', expected_date: '2026-10-09T13:00:00.000-03:00' } };

  const r = await svc.getDispatchList({ now: NOW });
  assert.equal(r.packages.length, 1);
  assert.deepEqual(r.packages[0].orderIds, ['1', '2']);
  assert.deepEqual(r.packages[0].items.map((i) => i.sku), ['S1', 'S2']);
});

test('una venta de la publi Full en preparación (SKU -FULL, todavía drop_off) aparece marcada', async () => {
  state.orders = [mlOrder(3, { items: [{ id: 'MLA9', sku: '39000-FULL', qty: 1 }, { id: 'MLA2', sku: '39000', qty: 1 }] })];
  state.shipments = { 500: shipment(500) };
  state.slas = { 500: { status: 'on_time', expected_date: '2026-10-09T13:00:00.000-03:00' } };
  state.items = [];

  const r = await svc.getDispatchList({ now: NOW, refresh: true });
  const pkg = r.packages.find((p) => p.saleId === '3');
  assert.ok(pkg, 'se despacha: la logística del envío no es Full');
  assert.deepEqual(pkg.items.map((it) => it.full), [true, false]);
});

test('despachados, Full y entregados no aparecen; el envío despachado se memoriza', async () => {
  state.orders = [
    mlOrder(1, { shipId: 501 }),
    mlOrder(2, { shipId: 502 }),
    mlOrder(3, { shipId: 503, tags: ['delivered'] }),
  ];
  state.shipments = { 501: shipment(501, { status: 'shipped', substatus: null }), 502: shipment(502, { logistic: 'fulfillment' }) };
  let r = await svc.getDispatchList({ now: NOW });
  assert.equal(r.packages.length, 0);
  assert.deepEqual(state.calls.getShipment.sort(), ['501', '502']);
  assert.deepEqual(state.calls.getShipmentSla, []);

  state.calls.getShipment = [];
  r = await svc.getDispatchList({ now: NOW, refresh: true });
  assert.deepEqual(state.calls.getShipment, ['502'], 'el despachado no se vuelve a pedir');
});

test('mlDispatchInfo: entregado en el punto (ready_to_ship) o shipped, con la hora de la entrega', () => {
  assert.deepEqual(svc.mlDispatchInfo(shipment(1, { substatus: 'printed' })), { dispatched: false, dispatchedAt: null });
  const dropped = {
    ...shipment(1, { substatus: 'dropped_off' }),
    substatus_history: [
      { status: 'ready_to_ship', substatus: 'printed', date: '2026-10-08T10:00:00.000-03:00' },
      { status: 'ready_to_ship', substatus: 'dropped_off', date: '2026-10-08T17:01:00.000-03:00' },
      { status: 'ready_to_ship', substatus: 'in_hub', date: '2026-10-08T18:00:00.000-03:00' },
    ],
  };
  const info = svc.mlDispatchInfo(dropped);
  assert.equal(info.dispatched, true);
  assert.equal(info.dispatchedAt.toISOString(), '2026-10-08T20:01:00.000Z');
  assert.equal(svc.isPendingShipment(dropped), false, 'ya entregado: no es pendiente');
  const shipped = { ...shipment(2, { status: 'shipped', substatus: null }), status_history: { date_shipped: '2026-10-09T09:30:00.000-03:00' } };
  assert.equal(svc.mlDispatchInfo(shipped).dispatchedAt.toISOString(), '2026-10-09T12:30:00.000Z');
  assert.equal(svc.mlDispatchInfo(shipment(3, { substatus: 'in_hub' })).dispatchedAt, null);
});

test('stateLabel: despachado con la hora', () => {
  assert.deepEqual(
    svc.stateLabel({ channel: 'ml', bucket: 'dispatched', dispatchedAt: '2026-10-09T20:01:00.000Z' }),
    { label: 'Despachado 17:01', tone: 'ok' }
  );
  assert.equal(svc.stateLabel({ channel: 'ml', bucket: 'dispatched', dispatchedAt: null }).label, 'Despachado');
});

test('entregado en el punto con el horario vencido → "despachado", no atrasado; sin pedir el SLA', async () => {
  state.orders = [mlOrder(1, { shipId: 501 }), mlOrder(2, { shipId: 502 })];
  state.shipments = {
    501: { ...shipment(501, { substatus: 'dropped_off' }), substatus_history: [{ substatus: 'dropped_off', date: '2026-10-09T09:15:00.000-03:00' }] },
    502: shipment(502, { substatus: 'printed' }),
  };
  state.slas = { 502: { status: 'delayed', expected_date: '2026-10-08T16:00:00.000-03:00' } };
  state.items = [{ id: 'MLA1', pictures: [{ id: 'p', secure_url: 'https://x/p-O.jpg' }] }];
  const r = await svc.getDispatchList({ now: NOW });
  const bySale = Object.fromEntries(r.packages.map((p) => [p.saleId, p]));
  assert.equal(bySale['1'].bucket, 'dispatched');
  assert.equal(bySale['1'].state.label, 'Despachado 09:15');
  assert.deepEqual(bySale['1'].items[0].pictures, ['https://x/p-O.jpg'], 'trae las fotos igual');
  assert.equal(bySale['2'].bucket, 'overdue', 'vencido y sin entregar sigue atrasado');
  assert.deepEqual(state.calls.getShipmentSla, ['502']);
});

test('despachados de días anteriores no aparecen; los de hoy sí', async () => {
  state.orders = [mlOrder(1, { shipId: 501 }), mlOrder(2, { shipId: 502 }), mlOrder(3, { shipId: 503 })];
  state.shipments = {
    501: { ...shipment(501, { status: 'shipped', substatus: null }), status_history: { date_shipped: '2026-10-09T08:00:00.000-03:00' } },
    502: { ...shipment(502, { status: 'shipped', substatus: null }), status_history: { date_shipped: '2026-10-08T17:00:00.000-03:00' } },
    // Sigue en el punto pero ML no da la fecha: se muestra (es reciente).
    503: shipment(503, { substatus: 'in_hub' }),
  };
  const r = await svc.getDispatchList({ now: NOW });
  assert.deepEqual(r.packages.map((p) => [p.saleId, p.bucket]).sort(), [['1', 'dispatched'], ['3', 'dispatched']]);
});

test('datos reales de la cuenta: in_packing_list con drop off = despachado; pending/buffered = próximos días', async () => {
  state.orders = [mlOrder(1, { shipId: 501 }), mlOrder(2, { shipId: 502 }), mlOrder(3, { shipId: 503 }), mlOrder(4, { shipId: 504 })];
  state.shipments = {
    // Lo dejó en el punto ayer a la tarde y ML todavía no lo marcó "shipped".
    501: { ...shipment(501, { substatus: 'in_packing_list', logistic: 'xd_drop_off' }), substatus_history: [{ substatus: 'in_packing_list', date: '2026-10-09T08:40:00.000-03:00' }] },
    // En Colecta, in_packing_list es "entró en la lista de retiro": sigue pendiente.
    502: shipment(502, { substatus: 'in_packing_list', logistic: 'cross_docking' }),
    // "Despachá el lunes": la etiqueta todavía no se puede imprimir.
    503: shipment(503, { status: 'pending', substatus: 'buffered', logistic: 'xd_drop_off', leadTime: { buffering: { date: '2026-10-12T00:00:00.000-03:00' } } }),
    // Pendiente por otra cosa (no es "en espera de fecha"): no se muestra.
    504: shipment(504, { status: 'pending', substatus: 'creating_route' }),
  };
  state.slas = {
    502: { status: 'on_time', expected_date: '2026-10-09T16:00:00.000-03:00' },
    503: { status: 'on_time', expected_date: '2026-10-12T16:00:00.000-03:00' },
  };
  const r = await svc.getDispatchList({ now: NOW });
  const bySale = Object.fromEntries(r.packages.map((p) => [p.saleId, p]));
  assert.equal(bySale['1'].bucket, 'dispatched');
  assert.equal(bySale['2'].bucket, 'today');
  assert.equal(bySale['3'].bucket, 'upcoming');
  assert.equal(bySale['3'].bufferedDay, '2026-10-12');
  assert.equal(bySale['4'], undefined);
  assert.deepEqual(state.calls.getShipmentSla.sort(), ['502', '503']);
});

test('bucketFor: en espera sin fecha conocida va a próximos días, no a hoy', () => {
  assert.equal(svc.bucketFor({ deadline: null, buffered: true, bufferedUntil: null }, NOW), 'upcoming');
});

test('"Despachá el X día" (buffered) va a próximos días', async () => {
  state.orders = [mlOrder(1)];
  state.shipments = { 500: shipment(500, { substatus: 'buffered', leadTime: { buffering: { date: '2026-10-12T00:00:00.000-03:00' } } }) };
  state.slas = { 500: { status: 'on_time', expected_date: '2026-10-12T13:00:00.000-03:00' } };
  const r = await svc.getDispatchList({ now: NOW });
  assert.equal(r.packages[0].bucket, 'upcoming');
  assert.equal(r.packages[0].bufferedDay, '2026-10-12');
  assert.match(r.packages[0].state.label, /En espera hasta el 12\/10/);
});

test('buffered en feriado: si el SLA cae después de buffering.date, manda el SLA', async () => {
  // Lunes 12/10 feriado: ML habilita la etiqueta "el lunes" pero el límite real es el martes.
  const holidayNow = new Date('2026-10-12T10:00:00.000-03:00');
  state.orders = [mlOrder(1)];
  state.shipments = { 500: shipment(500, { status: 'pending', substatus: 'buffered', leadTime: { buffering: { date: '2026-10-12T00:00:00.000-03:00' } } }) };
  state.slas = { 500: { status: 'on_time', expected_date: '2026-10-13T16:00:00.000-03:00' } };
  const r = await svc.getDispatchList({ now: holidayNow });
  assert.equal(r.packages[0].bucket, 'upcoming');
  assert.equal(r.packages[0].bufferedDay, '2026-10-13');
  assert.match(r.packages[0].state.label, /En espera hasta el 13\/10/);
});

test('cancelada recién y nunca despachada → aviso "no despachar"; un pago rechazado no', async () => {
  state.orders = [
    mlOrder(1, { status: 'cancelled', shipId: 510, date_last_updated: '2026-10-09T12:00:00.000Z' }),
    mlOrder(2, { status: 'cancelled', shipId: 511, date_last_updated: '2026-10-09T12:00:00.000Z', payments: [{ status: 'rejected' }] }),
    mlOrder(3, { status: 'cancelled', shipId: 512, date_last_updated: '2026-10-01T12:00:00.000Z' }),
  ];
  state.shipments = { 510: shipment(510, { status: 'cancelled', substatus: null }) };
  const r = await svc.getDispatchList({ now: NOW });
  assert.equal(r.packages.length, 1);
  assert.equal(r.packages[0].saleId, '1');
  assert.equal(r.packages[0].bucket, 'cancelled');
  assert.equal(r.packages[0].state.label, 'Cancelado');
});

test('un cancelado con "Entendido" ya no se muestra; un preparado no cambia de lugar', async () => {
  state.orders = [
    mlOrder(1, { status: 'cancelled', shipId: null, date_last_updated: '2026-10-09T12:00:00.000Z' }),
    mlOrder(2, { shipId: 520 }),
    mlOrder(3, { shipId: 521 }),
  ];
  state.shipments = { 520: shipment(520), 521: shipment(521) };
  state.slas = {
    520: { status: 'on_time', expected_date: '2026-10-09T12:00:00.000-03:00' },
    521: { status: 'on_time', expected_date: '2026-10-09T13:00:00.000-03:00' },
  };
  state.marks = new Map([
    ['ml:1', { cancelSeenAt: '2026-10-09T12:30:00.000Z' }],
    ['ml:2', { preparedAt: '2026-10-09T12:40:00.000Z', preparedBy: 'mica' }],
  ]);
  const r = await svc.getDispatchList({ now: NOW });
  assert.deepEqual(r.packages.map((p) => p.saleId), ['2', '3']);
  assert.equal(r.packages[0].preparedBy, 'mica');
});

test('TN: pagadas sin enviar (sin duplicar entre filtros) y canceladas recientes', async () => {
  const open = (id, shipping) => ({
    id, number: 1000 + id, status: 'open', payment_status: 'paid', shipping_status: shipping,
    contact_name: 'María', shipping_address: { city: 'Rosario' }, shipping_option: 'Correo Argentino',
    shipping_pickup_type: 'ship', paid_at: '2026-10-08T20:00:00Z',
    products: [{ name: 'Planner', sku: 'PLN', quantity: 1, variant_values: ['Azul'], image: { src: 'http://cdn/x.jpg' } }],
  });
  state.tnByShipping = { unpacked: [open(1, 'unpacked')], unfulfilled: [open(1, 'unpacked'), open(2, 'unshipped'), open(3, 'shipped')] };
  state.tnCancelled = [
    { ...open(4, 'unpacked'), status: 'cancelled', payment_status: 'refunded' },
    { ...open(5, 'unpacked'), status: 'cancelled', payment_status: 'pending' },
  ];
  const r = await svc.getDispatchList({ now: NOW });
  const tn = r.packages.filter((p) => p.channel === 'tn');
  assert.deepEqual(tn.map((p) => p.saleId).sort(), ['1', '2', '4']);
  const p1 = tn.find((p) => p.saleId === '1');
  assert.equal(p1.orderNumber, '1001');
  assert.equal(p1.items[0].variation, 'Azul');
  assert.equal(p1.items[0].thumb, 'https://cdn/x.jpg');
  assert.equal(p1.shippingMethod, 'Correo Argentino');
  assert.equal(p1.state.label, 'Sin empaquetar');
  assert.equal(tn.find((p) => p.saleId === '4').bucket, 'cancelled');
});

test('si ML falla, TN se devuelve igual con el error de ML', async () => {
  state.mlThrows = Object.assign(new Error('429'), { statusCode: 429 });
  state.tnByShipping = { unpacked: [{ id: 1, status: 'open', payment_status: 'paid', shipping_status: 'unpacked', products: [] }], unfulfilled: [] };
  const r = await svc.getDispatchList({ now: NOW });
  assert.equal(r.packages.length, 1);
  assert.match(r.errors.ml, /no contestó/);
  assert.equal(r.errors.tn, undefined);
});

test('caché de 60 s: la segunda visita no le pega a ML, refresh sí', async () => {
  state.orders = [mlOrder(1)];
  state.shipments = { 500: shipment(500) };
  state.items = [{ id: 'MLA1', pictures: [{ id: 'p', secure_url: 'https://x/p-O.jpg' }] }];
  await svc.getDispatchList({ now: NOW });
  await svc.getDispatchList({ now: new Date(NOW.getTime() + 30_000) });
  assert.equal(state.calls.getShipment.length, 1);
  await svc.getDispatchList({ now: new Date(NOW.getTime() + 30_000), refresh: true });
  assert.equal(state.calls.getShipment.length, 2);
});

test('dos pedidos a la vez (abrir + "Actualizar") comparten la misma carga contra ML', async () => {
  state.orders = [mlOrder(1)];
  state.shipments = { 500: shipment(500) };
  const [a, b] = await Promise.all([
    svc.getDispatchList({ now: NOW }),
    svc.getDispatchList({ now: NOW, refresh: true }),
  ]);
  assert.equal(state.calls.getShipment.length, 1);
  assert.equal(a.packages.length, 1);
  assert.equal(b.packages.length, 1);
  // Terminada la carga, un "Actualizar" nuevo sí vuelve a pedir.
  await svc.getDispatchList({ now: NOW, refresh: true });
  assert.equal(state.calls.getShipment.length, 2);
});

test('la lista no pide notas: SLA solo de los pendientes', async () => {
  state.orders = [mlOrder(1, { shipId: 500 }), mlOrder(2, { shipId: 501 }), mlOrder(3, { shipId: 503 })];
  state.shipments = {
    500: shipment(500),
    501: shipment(501, { status: 'shipped', substatus: null }),
    503: shipment(503, { substatus: 'in_hub' }),
  };
  await svc.getDispatchList({ now: NOW });
  assert.deepEqual(state.calls.getShipmentSla, ['500']);
  assert.deepEqual(state.calls.getOrderNotes, []);
});

test('notas aparte: una por venta (ML repite la nota en todo el carrito), también despachados, no cancelados', async () => {
  state.orders = [
    mlOrder(1, { packId: 900 }),
    mlOrder(2, { packId: 900 }),
    mlOrder(4, { shipId: 503 }),
    mlOrder(3, { shipId: null, status: 'cancelled', date_last_updated: '2026-10-09T12:00:00.000Z' }),
  ];
  state.shipments = { 500: shipment(500), 503: shipment(503, { substatus: 'in_hub' }) };
  state.notes = { 1: ['Va con moño', 'Cambiar a azul'], 2: ['Va con moño', 'Cambiar a azul'], 4: ['Fragil'] };

  await svc.getDispatchList({ now: NOW });
  const r = await svc.getDispatchNotes({ now: NOW });
  assert.deepEqual(r.notes, {
    900: [{ text: 'Va con moño', author: 'seller' }, { text: 'Cambiar a azul', author: 'seller' }],
    4: [{ text: 'Fragil', author: 'seller' }],
  });
  assert.equal(r.failed, 0);
  assert.deepEqual(state.calls.getOrderNotes.sort(), ['1', '4']);
});

test('notas: se comparten mientras la lista es la misma y se vuelven a pedir con cada "Actualizar"', async () => {
  state.orders = [mlOrder(1)];
  state.shipments = { 500: shipment(500) };
  state.notes = { 1: ['Ojo'] };
  await svc.getDispatchList({ now: NOW });
  const [a, b] = await Promise.all([svc.getDispatchNotes({ now: NOW }), svc.getDispatchNotes({ now: NOW })]);
  assert.equal(state.calls.getOrderNotes.length, 1);
  assert.equal(a.generatedAt, b.generatedAt);
  state.notes = { 1: ['Ojo', 'Cambió'] };
  await svc.getDispatchList({ now: new Date(NOW.getTime() + 1000), refresh: true });
  const c = await svc.getDispatchNotes({ now: NOW });
  assert.equal(state.calls.getOrderNotes.length, 2);
  assert.deepEqual(c.notes[1].map((n) => n.text), ['Ojo', 'Cambió']);
});

test('notas sin lista en caché: primero arma la lista', async () => {
  state.orders = [mlOrder(1)];
  state.shipments = { 500: shipment(500) };
  state.notes = { 1: ['Ojo'] };
  const r = await svc.getDispatchNotes({ now: NOW });
  assert.equal(state.calls.getShipment.length, 1);
  assert.deepEqual(Object.keys(r.notes), ['1']);
});

test('notas de ML: si fallan, la lista sale igual y se informa cuántas fallaron', async () => {
  state.orders = [mlOrder(1)];
  state.shipments = { 500: shipment(500) };
  state.notesThrow = Object.assign(new Error('429'), { statusCode: 429 });
  const list = await svc.getDispatchList({ now: NOW });
  assert.equal(list.packages.length, 1);
  assert.equal(list.errors.ml, undefined);
  const r = await svc.getDispatchNotes({ now: NOW });
  assert.deepEqual(r.notes, {});
  assert.equal(r.failed, 1);
});

test('el SLA se recuerda 10 min aunque se apriete "Actualizar"; el envío se pide siempre', async () => {
  state.orders = [mlOrder(1, { shipId: 500 })];
  state.shipments = { 500: shipment(500) };
  state.slas = { 500: { status: 'on_time', expected_date: '2026-10-09T13:00:00.000-03:00' } };
  await svc.getDispatchList({ now: NOW });
  const r = await svc.getDispatchList({ now: new Date(NOW.getTime() + 5 * 60_000), refresh: true });
  assert.deepEqual(state.calls.getShipmentSla, ['500']);
  assert.equal(state.calls.getShipment.length, 2);
  assert.equal(r.packages[0].deadlineHasTime, true);
  await svc.getDispatchList({ now: new Date(NOW.getTime() + 11 * 60_000), refresh: true });
  assert.equal(state.calls.getShipmentSla.length, 2);
});

test('notas de TN: la de la vendedora y la del comprador', () => {
  const pkg = svc.buildTnPackage({ id: 5, owner_note: ' Regalo, sin factura ', note: 'Tocar timbre 2B', products: [] });
  assert.deepEqual(pkg.notes, [
    { text: 'Regalo, sin factura', author: 'seller' },
    { text: 'Tocar timbre 2B', author: 'buyer' },
  ]);
  assert.deepEqual(svc.buildTnPackage({ id: 6, note: '', products: [] }).notes, []);
});

// ── Campos para el buscador (la búsqueda se hace en el front sobre esta lista) ──

test('buscador: cada línea trae su SKU y el paquete el apodo y el nombre del comprador', async () => {
  state.orders = [
    mlOrder(1, { packId: 900, items: [{ id: 'MLA1', sku: 'S1', qty: 1 }], buyer: { nickname: 'JUANP', first_name: 'Juan', last_name: 'Pérez' } }),
    mlOrder(2, { packId: 900, items: [{ id: 'MLA2', sku: 'S2', qty: 1 }] }),
  ];
  state.shipments = { 500: shipment(500) };
  state.slas = { 500: { status: 'on_time', expected_date: '2026-10-09T13:00:00.000-03:00' } };
  const r = await svc.getDispatchList({ now: NOW });
  const pkg = r.packages[0];
  assert.equal(pkg.buyer, 'JUANP');
  assert.equal(pkg.buyerName, 'Juan Pérez');
  assert.deepEqual(pkg.items.map((i) => i.sku), ['S1', 'S2']);
  assert.deepEqual(pkg.orderIds, ['1', '2']);
});

test('mlBuyerName: nombre de la orden, si no el destinatario del envío, si no null', () => {
  assert.equal(svc.mlBuyerName({ buyer: { first_name: ' Ana ', last_name: 'Gómez' } }, null), 'Ana Gómez');
  assert.equal(svc.mlBuyerName({ buyer: { nickname: 'X' } }, { destination: { receiver_name: 'Luis Díaz' } }), 'Luis Díaz');
  assert.equal(svc.mlBuyerName({ buyer: {} }, { receiver_address: { receiver_name: 'Eva' } }), 'Eva');
  assert.equal(svc.mlBuyerName({ buyer: {} }, null), null);
});

test('TN: buyerName solo si quien paga no es quien recibe', () => {
  assert.equal(svc.buildTnPackage({ id: 1, contact_name: 'María', customer: { name: 'María' }, products: [] }).buyerName, null);
  assert.equal(svc.buildTnPackage({ id: 2, contact_name: 'María', customer: { name: 'Pedro Ruiz' }, products: [] }).buyerName, 'Pedro Ruiz');
});

// ── fotos de ML: memo, reintento y caché corta si faltan ────────────────────

const pic = (id) => ({ id, pictures: [{ id: `p${id}`, secure_url: `https://x/${id}-O.jpg` }] });
const twoItemOrders = () => [
  mlOrder(1, { shipId: 501, items: [{ id: 'MLA1', sku: 'S1', qty: 1 }] }),
  mlOrder(2, { shipId: 502, items: [{ id: 'MLA2', sku: 'S2', qty: 1 }] }),
];
const thumbsBySale = (r) => Object.fromEntries(r.packages.map((p) => [p.saleId, p.items[0].thumb]));

test('fotos: lo que una tanda de getItems perdió se pide de nuevo, solo eso', async () => {
  state.orders = twoItemOrders();
  state.shipments = { 501: shipment(501), 502: shipment(502) };
  // 1.ª llamada: ML perdió MLA2 (tanda con 429). 2.ª: la devuelve.
  state.itemsFn = (ids, n) => (n === 1 ? [pic('MLA1')] : ids.map(pic));
  const r = await svc.getDispatchList({ now: NOW });
  assert.deepEqual(state.calls.getItems.map((ids) => [...ids].sort()), [['MLA1', 'MLA2'], ['MLA2']]);
  assert.deepEqual(thumbsBySale(r), { 1: 'https://x/MLA1-I.jpg', 2: 'https://x/MLA2-I.jpg' });
});

test('fotos: una segunda carga no vuelve a pedir lo que ya está en memoria', async () => {
  state.orders = twoItemOrders();
  state.shipments = { 501: shipment(501), 502: shipment(502) };
  state.itemsFn = (ids) => ids.map(pic);
  await svc.getDispatchList({ now: NOW });
  state.calls.getItems = [];
  const r = await svc.getDispatchList({ refresh: true, now: new Date(NOW.getTime() + 60_000) });
  assert.deepEqual(state.calls.getItems, []);
  assert.equal(thumbsBySale(r)['2'], 'https://x/MLA2-I.jpg');
});

test('fotos: vencida la memoria y ML sin contestar, se usa la foto vieja', async () => {
  state.orders = twoItemOrders();
  state.shipments = { 501: shipment(501), 502: shipment(502) };
  state.itemsFn = (ids) => ids.map(pic);
  await svc.getDispatchList({ now: NOW });
  state.itemsFn = () => [];
  const later = new Date(NOW.getTime() + svc.ITEM_PHOTOS_TTL_MS + 60_000);
  const r = await svc.getDispatchList({ refresh: true, now: later });
  assert.equal(state.calls.getItems.length, 3, 'una carga + dos intentos');
  assert.deepEqual(thumbsBySale(r), { 1: 'https://x/MLA1-I.jpg', 2: 'https://x/MLA2-I.jpg' });
});

test('fotos: si quedaron productos sin foto, la caché dura segundos y no un minuto', async () => {
  state.orders = twoItemOrders();
  state.shipments = { 501: shipment(501), 502: shipment(502) };
  state.itemsFn = (ids) => ids.filter((id) => id === 'MLA1').map(pic);
  const r1 = await svc.getDispatchList({ now: NOW });
  assert.equal(thumbsBySale(r1)['2'], null);
  // A los 5 s sigue la caché.
  await svc.getDispatchList({ now: new Date(NOW.getTime() + 5_000) });
  assert.equal(state.calls.getItems.length, 2);
  // A los 15 s recarga y ahora ML la trae.
  state.itemsFn = (ids) => ids.map(pic);
  const r2 = await svc.getDispatchList({ now: new Date(NOW.getTime() + 15_000) });
  assert.deepEqual(state.calls.getItems.at(-1), ['MLA2'], 'solo pide la que faltaba');
  assert.equal(thumbsBySale(r2)['2'], 'https://x/MLA2-I.jpg');
});

test('fotos: con todas las fotos la caché dura el minuto de siempre', async () => {
  state.orders = twoItemOrders();
  state.shipments = { 501: shipment(501), 502: shipment(502) };
  state.itemsFn = (ids) => ids.map(pic);
  await svc.getDispatchList({ now: NOW });
  state.calls.getShipment = [];
  await svc.getDispatchList({ now: new Date(NOW.getTime() + 30_000) });
  assert.deepEqual(state.calls.getShipment, []);
});

test('authorized_by_carrier / in_transit = ya despachado (no "Atrasado" con el horario vencido)', async () => {
  state.orders = [mlOrder(1, { shipId: 501 }), mlOrder(2, { shipId: 502 })];
  state.shipments = {
    501: { ...shipment(501, { substatus: 'authorized_by_carrier', logistic: 'xd_drop_off' }), substatus_history: [{ substatus: 'authorized_by_carrier', date: '2026-10-09T08:30:00.000-03:00' }] },
    502: shipment(502, { substatus: 'in_transit' }),
  };
  state.slas = {
    501: { status: 'delayed', expected_date: '2026-10-08T16:00:00.000-03:00' },
    502: { status: 'delayed', expected_date: '2026-10-08T16:00:00.000-03:00' },
  };
  const r = await svc.getDispatchList({ now: NOW });
  assert.deepEqual(r.packages.map((p) => [p.saleId, p.bucket]).sort(), [['1', 'dispatched'], ['2', 'dispatched']]);
  assert.equal(svc.isPendingShipment(shipment(1, { substatus: 'authorized_by_carrier' })), false);
});

test('vencido con un substatus que no conocemos: se muestra en Hoy, no como atrasado', async () => {
  state.orders = [mlOrder(1, { shipId: 501 }), mlOrder(2, { shipId: 502 })];
  state.shipments = {
    501: shipment(501, { substatus: 'algo_nuevo_de_ml' }),
    502: shipment(502, { substatus: 'printed' }),
  };
  state.slas = {
    501: { status: 'delayed', expected_date: '2026-10-08T16:00:00.000-03:00' },
    502: { status: 'delayed', expected_date: '2026-10-08T16:00:00.000-03:00' },
  };
  const r = await svc.getDispatchList({ now: NOW });
  const bySale = Object.fromEntries(r.packages.map((p) => [p.saleId, p]));
  assert.equal(bySale['1'].bucket, 'today');
  assert.notEqual(bySale['1'].state.label, 'Atrasado');
  assert.equal(bySale['2'].bucket, 'overdue', 'con la etiqueta impresa y vencido sí es atrasado');
});
