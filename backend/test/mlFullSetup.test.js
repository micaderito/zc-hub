/** "Pasar a Full": sugerencia de reparto, armado del pedido y los pasos del job. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildOptionBody, suggestReserve, salesShare, planFullSetup, buildFullSetupPayload, fullSetupUnits, buildCopyBody, runFullSetup, fullReserves, planFullMove, planFullSent, planFullSplit, applyFullWrites } from '../src/services/mlFullSetup.js';
import { buildHubProducts } from '../src/services/hubProductsService.js';

test('suggestReserve: por la parte de ventas, mitad sin datos, al menos 1 de cada lado', () => {
  assert.equal(suggestReserve(4, null), 2);
  assert.equal(suggestReserve(4, 0.7), 3);
  assert.equal(suggestReserve(10, 0.7), 7);
  assert.equal(suggestReserve(4, 1), 3, 'la copia se queda con 1');
  assert.equal(suggestReserve(4, 0), 1, 'la original se queda con 1');
  assert.equal(suggestReserve(1, 0.9), 0, 'con 1 unidad va a la copia');
  assert.equal(suggestReserve(0, 0.5), 0);
});

test('salesShare: ventas de esta publi sobre ML + TN del SKU', () => {
  const sales = {
    ml: [
      { sku: 'A', itemId: 'MLA1', variationId: '10', qty: 7 },
      { sku: 'A', itemId: 'MLA5', variationId: null, qty: 1 },
    ],
    tn: new Map([['A', 2]]),
  };
  assert.equal(salesShare(sales, 'A', 'MLA1', '10'), 0.7);
  assert.equal(salesShare(sales, 'B', 'MLA1', '10'), null);
});

const legacyCatalog = () => ({
  mlRows: [
    { itemId: 'MLA1', variationId: '10', variationName: 'Rosa', sku: '39000', stock: 4, title: 'Mármol', format: 'legacy', soldQuantity: 300 },
    { itemId: 'MLA1', variationId: '11', variationName: 'Lila', sku: '39001', stock: 7, title: 'Mármol', format: 'legacy', soldQuantity: 300 },
  ],
  tnRows: [
    { productId: 5, variantId: 50, sku: '39000', stock: 4, productName: 'Mármol' },
    { productId: 5, variantId: 51, sku: '39001', stock: 7, productName: 'Mármol' },
  ],
});

test('planFullSetup + buildFullSetupPayload: clásica, solo Rosa va a Full; Lila se copia igual', () => {
  const [group] = buildHubProducts(legacyCatalog());
  const plan = planFullSetup(group, { ml: [{ sku: '39000', itemId: 'MLA1', variationId: '10', qty: 7 }], tn: new Map([['39000', 3]]) });
  assert.equal(plan.defaultId, 'MLA1');
  const pub = plan.publications[0];
  assert.equal(pub.variants.length, 2);
  assert.equal(pub.variants[0].suggestedReserve, 3, '70% de 4');
  assert.equal(pub.variants[1].suggestedReserve, 4, 'Lila sin ventas: la mitad de 7');

  const payload = buildFullSetupPayload(group, plan, {
    publicationId: 'MLA1',
    variants: [{ itemId: 'MLA1', variationId: '10', full: true, reserve: 2 }, { itemId: 'MLA1', variationId: '11', full: false }],
  });
  const rosa = payload.variants.find((v) => v.sku === '39000');
  const lila = payload.variants.find((v) => v.sku === '39001');
  assert.deepEqual([rosa.full, rosa.reserve, rosa.copyStock], [true, 2, 2]);
  assert.deepEqual([lila.full, lila.reserve, lila.copyStock], [false, 0, 7]);
  assert.deepEqual(payload.tn['39000'], { productId: 5, variantId: 50 });
  assert.deepEqual(fullSetupUnits(payload), ['copy:39000', 'copy:39001', 'rename:39000', 'stock:39000', 'stock:39001']);
});

test('buildFullSetupPayload: valida reserva y que haya algo para Full', () => {
  const [group] = buildHubProducts(legacyCatalog());
  const plan = planFullSetup(group);
  assert.throws(() => buildFullSetupPayload(group, plan, { publicationId: 'MLA1', variants: [] }), /al menos una/);
  assert.throws(() => buildFullSetupPayload(group, plan, { publicationId: 'MLA1', variants: [{ itemId: 'MLA1', variationId: '10', full: true, reserve: 9 }] }), /entre 0 y 4/);
  assert.throws(() => buildFullSetupPayload(group, plan, { publicationId: 'MLA9', variants: [] }), /no es de este producto/);
});

test('planFullSetup: los ítems de una ficha de User Products son una sola publicación', () => {
  const [group] = buildHubProducts({
    mlRows: [
      { itemId: 'MLA1', variationId: null, sku: 'A', stock: 4, title: 'Agenda Rosa', format: 'up', familyName: 'Agenda', domainId: 'D' },
      { itemId: 'MLA2', variationId: null, sku: 'B', stock: 2, title: 'Agenda Lila', format: 'up', familyName: 'Agenda', domainId: 'D' },
    ],
    tnRows: [],
  });
  const plan = planFullSetup(group);
  assert.equal(plan.publications.length, 1);
  assert.equal(plan.publications[0].id, 'fam:Agenda');
  const payload = buildFullSetupPayload(group, plan, { publicationId: 'fam:Agenda', variants: [{ itemId: 'MLA2', variationId: null, full: true, units: 1 }] });
  assert.deepEqual(payload.variants.map((v) => v.sku), ['B'], 'solo se toca el ítem elegido');
  assert.equal(payload.mode, 'option', 'una ficha de User Products suma una opción de venta, no se copia');
  assert.equal(payload.variants[0].units, 1);
  assert.deepEqual(fullSetupUnits(payload), ['option:B', 'plan:B']);
});

test('buildCopyBody: variación → ítem User Products con su color, fotos y SKU', () => {
  const item = {
    id: 'MLA1', title: 'Mármol A5', category_id: 'MLA1', price: 9000, currency_id: 'ARS', listing_type_id: 'gold_special',
    condition: 'new', buying_mode: 'buy_it_now', shipping: { mode: 'me2', free_shipping: true },
    attributes: [{ id: 'BRAND', value_id: '1', value_name: 'Rivadavia' }, { id: 'SELLER_SKU', value_name: 'x' }, { id: 'ITEM_CONDITION', value_name: 'Nuevo' }],
    sale_terms: [{ id: 'WARRANTY_TYPE', value_id: '2230280', value_name: 'Garantía del vendedor' }],
    pictures: [{ id: 'p1', secure_url: 'https://a/1.jpg' }, { id: 'p2', secure_url: 'https://a/2.jpg' }],
  };
  const variation = { id: 10, price: 9500, picture_ids: ['p2'], attribute_combinations: [{ id: 'COLOR', value_id: '52049', value_name: 'Rosa' }] };
  const body = buildCopyBody(item, variation, { sku: '39000', stock: 2, readOnly: new Set(['ITEM_CONDITION']) });
  assert.equal(body.family_name, 'Mármol A5');
  assert.equal(body.title, undefined);
  assert.equal(body.price, 9500);
  assert.equal(body.available_quantity, 2);
  assert.deepEqual(body.pictures, [{ source: 'https://a/2.jpg' }]);
  const ids = body.attributes.map((a) => a.id);
  assert.ok(ids.includes('COLOR') && ids.includes('BRAND'));
  assert.ok(!ids.includes('ITEM_CONDITION'), 'sin los de solo lectura');
  assert.deepEqual(body.attributes.find((a) => a.id === 'SELLER_SKU'), { id: 'SELLER_SKU', value_name: '39000' });
  assert.equal(body.shipping.free_shipping, true);
});

function fakeDeps(over = {}) {
  const calls = { created: [], skus: [], tasks: [], tn: [], desc: [] };
  const item = {
    id: 'MLA1', title: 'Mármol', category_id: 'C', price: 100, listing_type_id: 'gold_special', condition: 'new',
    pictures: [{ id: 'p', secure_url: 'https://x' }],
    variations: [{ id: 10, picture_ids: ['p'], attribute_combinations: [{ id: 'COLOR', value_name: 'Rosa' }] }, { id: 11, attribute_combinations: [{ id: 'COLOR', value_name: 'Lila' }] }],
  };
  let n = 0;
  const deps = {
    sellerId: 1,
    ml: {
      getItem: async () => item,
      getCategoryAttributes: async () => [],
      findItemIdsBySellerSku: async (_t, _s, sku) => (over.existing?.[sku] ? ['MLA1', over.existing[sku]] : ['MLA1']),
      createItem: async (_t, body) => { if (over.createFails) throw new Error('ML 400'); calls.created.push(body); return { id: `MLNEW${++n}` }; },
      getItemDescription: async () => 'Descripción',
      setItemDescription: async (_t, id, text) => calls.desc.push([id, text]),
      updateVariationSku: async (_t, itemId, vid, sku) => { calls.skus.push([itemId, vid, sku]); return true; },
      updateItemSku: async (_t, itemId, sku) => { calls.skus.push([itemId, null, sku]); return true; },
    },
    isUserProductSeller: async () => true,
    setTnStockManual: async (pid, vid, qty) => { calls.tn.push([pid, vid, qty]); return true; },
    enqueueMlTask: async (t) => { calls.tasks.push(t); return 1; },
    patchMlSku: async () => {},
    refreshMlItem: async () => {},
  };
  return { deps, calls };
}

function payloadOf() {
  const [group] = buildHubProducts(legacyCatalog());
  return buildFullSetupPayload(group, planFullSetup(group), {
    publicationId: 'MLA1',
    variants: [{ itemId: 'MLA1', variationId: '10', full: true, reserve: 2 }, { itemId: 'MLA1', variationId: '11', full: false }],
  });
}

test('runFullSetup: copia cada variante, renombra solo la que va a Full y reparte el stock', async () => {
  const { deps, calls } = fakeDeps();
  const reports = [];
  const res = await runFullSetup(payloadOf(), { token: 't', done: new Set(), report: async (k, r) => reports.push([k, r.status]) }, deps);
  assert.deepEqual(res, { ok: 5, total: 5 });
  assert.equal(calls.created.length, 2);
  assert.deepEqual(calls.created.map((b) => b.attributes.find((a) => a.id === 'SELLER_SKU').value_name), ['39000', '39001']);
  assert.deepEqual(calls.created.map((b) => b.available_quantity), [2, 7]);
  assert.equal(calls.desc.length, 2);
  assert.deepEqual(calls.skus, [['MLA1', '10', '39000-FULL']]);
  assert.deepEqual(calls.tasks.map((t) => [t.variationId, t.targetQty]), [['10', 2], ['11', 0]]);
  assert.deepEqual(calls.tn, [[5, 50, 2], [5, 51, 7]]);
});

test('runFullSetup: la reserva de la original viaja como reserva Full (ML ya puede marcarla para Full)', async () => {
  const { deps, calls } = fakeDeps();
  await runFullSetup(payloadOf(), { token: 't', done: new Set(), report: async () => {} }, deps);
  const ctxOf = (vid) => JSON.parse(calls.tasks.find((t) => t.kind === 'stock_ml_set' && t.variationId === vid).contextJson);
  assert.equal(ctxOf('10').fullReserve, true, 'la que va a Full');
  assert.equal(ctxOf('10').sku, '39000-FULL');
  assert.equal(ctxOf('11').fullReserve, undefined, 'la que no va a Full sigue con su SKU');
});

test('runFullSetup: el reparto espera a la Cola ML y falla si ML no aplicó la reserva', async () => {
  const { deps, calls } = fakeDeps();
  deps.enqueueMlTask = async (t) => { calls.tasks.push(t); return calls.tasks.length; };
  deps.getMlTaskStatus = async (id) => (calls.tasks[id - 1].variationId === '10'
    ? { status: 'failed', attempts: 5, lastError: 'La publicación está en Full: su stock lo maneja Mercado Libre' }
    : { status: 'done', attempts: 1 });
  deps.mlTaskWaitMs = 50;
  const reports = [];
  const res = await runFullSetup(payloadOf(), { token: 't', done: new Set(), report: async (k, r) => reports.push([k, r]) }, deps);
  const stock = (sku) => reports.find(([k]) => k === `stock:${sku}`)[1];
  assert.equal(stock('39000').status, 'error');
  assert.match(stock('39000').detail, /Cola ML no pudo.*maneja Mercado Libre/);
  assert.equal(stock('39001').status, 'ok');
  assert.equal(res.ok, res.total - 1);
});

test('runFullSetup: una copia que ya existe se adopta (reintento) y lo hecho se saltea', async () => {
  const { deps, calls } = fakeDeps({ existing: { '39000': 'MLCOPY' } });
  const reports = [];
  const res = await runFullSetup(payloadOf(), { token: 't', done: new Set(['copy:39001']), report: async (k, r) => reports.push([k, r]) }, deps);
  assert.equal(res.ok, 5);
  assert.equal(calls.created.length, 0, 'no duplica la copia');
  assert.equal(reports.find(([k]) => k === 'copy:39000')[1].externalId, 'MLCOPY');
});

test('runFullSetup: si falla la copia no renombra la original', async () => {
  const { deps, calls } = fakeDeps({ createFails: true });
  const reports = [];
  const res = await runFullSetup(payloadOf(), { token: 't', done: new Set(), report: async (k, r) => reports.push([k, r.status]) }, deps);
  assert.equal(res.ok, 0);
  assert.deepEqual(reports, [['copy:39000', 'error']]);
  assert.deepEqual(calls.skus, []);
  assert.deepEqual(calls.tasks, []);
});

test('runFullSetup: si ML cuelga la copia del mismo User Product que la original, no renombra nada', async () => {
  const { deps, calls } = fakeDeps();
  const original = await deps.ml.getItem();
  original.variations[0].user_product_id = 'MLAU1';
  original.variations[1].user_product_id = 'MLAU2';
  deps.ml.getItem = async (_t, id) => (id === 'MLNEW1' ? { id, user_product_id: 'MLAU1' } : id === 'MLNEW2' ? { id, user_product_id: 'MLAU9' } : original);
  const reports = [];
  const res = await runFullSetup(payloadOf(), { token: 't', done: new Set(), report: async (k, r) => reports.push([k, r]) }, deps);
  assert.equal(res.ok, 0);
  assert.equal(reports.length, 1);
  assert.equal(reports[0][0], 'copy:39000');
  assert.equal(reports[0][1].status, 'error');
  assert.match(reports[0][1].detail, /mismo producto que la original \(MLAU1\).*cerrá la copia MLNEW1/);
  assert.deepEqual(calls.skus, [], 'la original sigue con su SKU');
  assert.deepEqual(calls.tasks, []);
});

test('runFullSetup: una copia en su propio User Product sigue de largo', async () => {
  const { deps, calls } = fakeDeps();
  const original = await deps.ml.getItem();
  original.variations[0].user_product_id = 'MLAU1';
  original.variations[1].user_product_id = 'MLAU2';
  deps.ml.getItem = async (_t, id) => (id.startsWith('MLNEW') ? { id, user_product_id: `MLAU-${id}` } : original);
  const res = await runFullSetup(payloadOf(), { token: 't', done: new Set(), report: async () => {} }, deps);
  assert.deepEqual(res, { ok: 5, total: 5 });
  assert.deepEqual(calls.skus, [['MLA1', '10', '39000-FULL']]);
});

test('buildFullSetupPayload + runFullSetup: el precio Full va al final, por la Cola ML, solo para ítems que van a Full', async () => {
  const [group] = buildHubProducts(legacyCatalog());
  const plan = planFullSetup(group);
  const payload = buildFullSetupPayload(group, plan, {
    publicationId: 'MLA1',
    variants: [{ itemId: 'MLA1', variationId: '10', full: true, reserve: 2 }, { itemId: 'MLA1', variationId: '11', full: false }],
    prices: [{ itemId: 'MLA1', price: 12210.4 }, { itemId: 'MLA9', price: 1 }],
  });
  assert.deepEqual(payload.prices, [{ itemId: 'MLA1', price: 12210 }], 'redondea y descarta ítems ajenos');
  assert.equal(fullSetupUnits(payload).at(-1), 'price:MLA1');

  const { deps, calls } = fakeDeps();
  const res = await runFullSetup(payload, { token: 't', done: new Set(), report: async () => {} }, deps);
  assert.equal(res.ok, res.total);
  const priceTask = calls.tasks.find((t) => t.kind === 'price_ml');
  assert.deepEqual([priceTask.itemId, priceTask.targetPrice], ['MLA1', 12210]);
  assert.equal(JSON.parse(priceTask.contextJson).sku, '39000-FULL');

  assert.throws(() => buildFullSetupPayload(group, plan, {
    publicationId: 'MLA1', variants: [{ itemId: 'MLA1', variationId: '10', full: true, reserve: 1 }], prices: [{ itemId: 'MLA1', price: 0 }],
  }), /mayor a 0/);
});

/** Producto ya preparado: original MLA1 renombrada (-FULL, reserva 3) + copia MLA2 (2) + TN (2). */
const preparedCatalog = (over = {}) => ({
  mlRows: [
    { itemId: 'MLA1', variationId: '10', variationName: 'Rosa', sku: '39000-FULL', stock: over.reserve ?? 3, title: 'Mármol', format: 'legacy', ...(over.fullFlag ? { full: true } : {}) },
    { itemId: 'MLA2', variationId: null, variationName: null, sku: '39000', stock: over.normal ?? 2, title: 'Mármol', format: 'simple' },
  ],
  tnRows: [{ productId: 5, variantId: 50, sku: '39000', stock: over.tn ?? 2, productName: 'Mármol' }],
});

test('fullReserves: reserva de la Full vs. la copia + TN; con la marca de ML sigue apareciendo (mlMarked)', () => {
  const [group] = buildHubProducts(preparedCatalog());
  assert.deepEqual(fullReserves(group), [{
    sku: '39000', fullSku: '39000-FULL', name: 'Rosa', mlMarked: false,
    full: { itemId: 'MLA1', variationId: '10', stock: 3 },
    normal: { itemId: 'MLA2', variationId: null, stock: 2 },
    tn: { productId: 5, variantId: 50, stock: 2 },
  }]);
  // ML marca la publi apenas se arma el envío a Full, días antes del retiro: la reserva se sigue
  // pudiendo cambiar (incidente 2026-12-06).
  const [marked] = buildHubProducts(preparedCatalog({ fullFlag: true }));
  assert.equal(fullReserves(marked).length, 1);
  assert.equal(fullReserves(marked)[0].mlMarked, true);
});

test('planFullSplit: valores absolutos; repartir o a mano, solo escribe lo que cambia', () => {
  const [group] = buildHubProducts(preparedCatalog({ reserve: 12, normal: 3, tn: 3 }));
  // Mandar menos: de 12 en la Full a 5, el resto a la copia + TN (total 15).
  const split = planFullSplit(group, [{ sku: '39000', full: 5, shared: 10 }]);
  assert.deepEqual(split.writes.map((w) => [w.channel, w.itemId ?? w.variantId, w.qty, !!w.fullReserve]), [
    ['ml', 'MLA1', 5, true], ['ml', 'MLA2', 10, false], ['tn', 50, 10, false],
  ]);
  assert.deepEqual(split.summary, [{ sku: '39000', full: { before: 12, after: 5 }, shared: { before: 3, after: 10 } }]);
  // A mano: solo la Full cambia.
  const manual = planFullSplit(group, [{ sku: '39000', full: 8, shared: 3 }]);
  assert.deepEqual(manual.writes.map((w) => [w.itemId ?? w.variantId, w.qty]), [['MLA1', 8]]);
  // Copia y TN desparejas: las deja iguales.
  const [desync] = buildHubProducts(preparedCatalog({ reserve: 4, normal: 3, tn: 2 }));
  assert.deepEqual(planFullSplit(desync, [{ sku: '39000', full: 4, shared: 3 }]).writes.map((w) => [w.channel, w.qty]), [['tn', 3]]);
  assert.throws(() => planFullSplit(group, [{ sku: '39000', full: -1, shared: 3 }]), /enteros/);
  assert.throws(() => planFullSplit(group, [{ sku: '39000', full: 1.5, shared: 3 }]), /enteros/);
  assert.throws(() => planFullSplit(group, [{ sku: '41000', full: 1, shared: 1 }]), /no tiene una publi Full/);
  assert.throws(() => planFullSplit(group, []), /nada para guardar/);
});

test('planFullMove: pasa unidades sin cambiar el total y valida lo que hay', () => {
  const [group] = buildHubProducts(preparedCatalog());
  const toFull = planFullMove(group, '39000', 1);
  assert.deepEqual(toFull.writes.map((w) => [w.channel, w.itemId ?? w.variantId, w.qty]), [['ml', 'MLA1', 4], ['ml', 'MLA2', 1], ['tn', 50, 1]]);
  const back = planFullMove(group, '39000', -3);
  assert.deepEqual(back.writes.map((w) => w.qty), [0, 5, 5]);
  assert.throws(() => planFullMove(group, '39000', 3), /no alcanza para pasar 3/);
  assert.throws(() => planFullMove(group, '39000', -4), /no alcanza para devolver 4/);
  assert.throws(() => planFullMove(group, '41000', 1), /no tiene una publi Full/);
});

test('planFullSent: la reserva queda en 0 y la diferencia va a (o sale de) la copia + TN', () => {
  const [group] = buildHubProducts(preparedCatalog());
  const less = planFullSent(group, [{ sku: '39000', units: 2 }]);
  assert.deepEqual(less.writes.map((w) => w.qty), [0, 3, 3], 'sobró 1: vuelve');
  assert.deepEqual(less.summary, [{ sku: '39000', reserve: 3, units: 2, delta: 1 }]);
  const more = planFullSent(group, [{ sku: '39000', units: 5 }]);
  assert.deepEqual(more.writes.map((w) => w.qty), [0, 0, 0], 'mandó 2 más: salen de la copia');
  assert.throws(() => planFullSent(group, [{ sku: '39000', units: 6 }]), /no tienen 3 más/);
  assert.throws(() => planFullSent(group, []), /nada para registrar/);
});

test('applyFullWrites: ML por la Cola (stock_ml_set con el SKU de cada publi), TN directo', async () => {
  const [group] = buildHubProducts(preparedCatalog());
  const tasks = [];
  const tn = [];
  const res = await applyFullWrites(planFullMove(group, '39000', 1).writes, {
    enqueueMlTask: async (t) => { tasks.push(t); return tasks.length; },
    setTnStockManual: async (...a) => { tn.push(a); return true; },
  });
  assert.ok(res.every((r) => r.ok));
  assert.deepEqual(tasks.map((t) => [t.kind, t.itemId, t.targetQty, JSON.parse(t.contextJson).sku]), [
    ['stock_ml_set', 'MLA1', 4, '39000-FULL'], ['stock_ml_set', 'MLA2', 1, '39000'],
  ]);
  assert.equal(JSON.parse(tasks[0].contextJson).fullReserve, true, 'la de la reserva va marcada');
  assert.equal(JSON.parse(tasks[1].contextJson).fullReserve, undefined);
  assert.deepEqual(tn.map((a) => a.slice(0, 3)), [[5, 50, 1]]);
});

// ─── Modelo "opción de venta" (fichas de User Products) ───────────────────────

function optionPayload(units = 6, prices = []) {
  const [group] = buildHubProducts({
    mlRows: [
      { itemId: 'MLA1', variationId: null, sku: 'AURA-BEIGE', stock: 10, title: 'Aura Beige', format: 'up', familyName: 'Agenda Aura', domainId: 'D', upId: 'U1' },
    ],
    tnRows: [{ productId: 5, variantId: 50, sku: 'AURA-BEIGE', stock: 10 }],
  });
  return buildFullSetupPayload(group, planFullSetup(group), {
    publicationId: 'fam:Agenda Aura', variants: [{ itemId: 'MLA1', variationId: null, full: true, units }], prices,
  });
}

function optionDeps(over = {}) {
  const calls = { added: [], plans: [], tasks: [], desc: [], skus: [] };
  const item = {
    id: 'MLA1', user_product_id: 'U1', category_id: 'C', price: 100, currency_id: 'ARS', buying_mode: 'buy_it_now',
    listing_type_id: 'gold_special', shipping: { mode: 'me2', free_shipping: true, logistic_type: 'xd_drop_off' },
    sale_terms: [{ id: 'WARRANTY_TYPE', value_id: '2230280', value_name: 'Garantía del vendedor' }, { id: 'X' }],
    attributes: [{ id: 'SELLER_SKU', value_name: 'AURA-BEIGE' }],
  };
  const deps = {
    sellerId: 1,
    ml: {
      getItem: async (_t, id) => over.items?.[id] ?? item,
      findItemIdsByUserProduct: async () => ['MLA1', ...(over.closed ? [over.closed] : []), ...(over.existing ? [over.existing] : [])],
      addUserProductItem: async (_t, up, body) => { if (over.addFails) throw new Error('ML 400'); calls.added.push([up, body]); return { id: 'MLA9' }; },
      getItemDescription: async () => 'Descripción',
      setItemDescription: async (_t, id, text) => calls.desc.push([id, text]),
      updateItemSku: async (_t, id, sku) => { calls.skus.push([id, sku]); return true; },
      createItem: async () => { throw new Error('no tiene que copiar'); },
    },
    isUserProductSeller: async () => true,
    setTnStockManual: async () => { throw new Error('no tiene que tocar TN'); },
    enqueueMlTask: async (t) => { calls.tasks.push(t); return 1; },
    upsertFullPlan: async (p) => { calls.plans.push(p); return { id: 1, ...p }; },
    patchMlSku: async () => {},
    refreshMlItem: async () => {},
  };
  return { deps, calls };
}

test('buildOptionBody: solo lo de cada opción (sin título, atributos, fotos ni stock)', () => {
  const body = buildOptionBody({
    id: 'MLA1', title: 'T', category_id: 'C', price: 100, currency_id: 'ARS', buying_mode: 'buy_it_now', listing_type_id: 'gold_special',
    available_quantity: 5, attributes: [{ id: 'SELLER_SKU' }], pictures: [{ id: 'p' }], shipping: { mode: 'me2', free_shipping: true },
    sale_terms: [{ id: 'WARRANTY_TYPE', value_id: '1', value_name: 'x' }, { id: 'WARRANTY_TIME', value_name: '30 días' }, { id: 'VACIO' }],
  });
  assert.deepEqual(Object.keys(body).sort(), ['buying_mode', 'category_id', 'currency_id', 'listing_type_id', 'price', 'sale_terms', 'shipping']);
  assert.deepEqual(body.sale_terms, [{ id: 'WARRANTY_TYPE', value_id: '1' }, { id: 'WARRANTY_TIME', value_name: '30 días' }]);
  assert.deepEqual(body.shipping, { mode: 'me2', free_shipping: true }, 'sin local_pick_up: ML lo rechaza en una opción de venta');
});

test('runFullSetup (opción de venta): agrega la opción al mismo producto, anota las unidades y no renombra ni toca stock', async () => {
  const { deps, calls } = optionDeps();
  const reports = [];
  const res = await runFullSetup(optionPayload(6, [{ itemId: 'MLA1', price: 120 }]), { token: 't', done: new Set(), report: async (k, r) => reports.push([k, r.status]) }, deps);
  assert.deepEqual(res, { ok: 3, total: 3 });
  assert.equal(calls.added.length, 1);
  assert.equal(calls.added[0][0], 'U1');
  assert.deepEqual(calls.desc, [['MLA9', 'Descripción']]);
  assert.deepEqual(calls.skus, [], 'no se renombra nada');
  assert.equal(calls.plans.length, 1);
  assert.deepEqual(
    { sku: calls.plans[0].sku, upId: calls.plans[0].upId, full: calls.plans[0].fullItemId, normal: calls.plans[0].normalItemId, units: calls.plans[0].units },
    { sku: 'AURA-BEIGE', upId: 'U1', full: 'MLA1', normal: 'MLA9', units: 6 }
  );
  assert.equal(calls.tasks.length, 1, 'solo el precio Full');
  assert.equal(calls.tasks[0].kind, 'price_ml');
  const ctx = JSON.parse(calls.tasks[0].contextJson);
  assert.equal(ctx.sku, 'AURA-BEIGE-FULL', 'el historial del precio Full va a la pestaña Publi Full');
  assert.equal(ctx.productDisplay, 'Precio Full (opción de venta)');
});

test('runFullSetup (opción de venta): reintentar no crea otra opción si ya existe en el producto', async () => {
  const { deps, calls } = optionDeps({ existing: 'MLA9' });
  const res = await runFullSetup(optionPayload(), { token: 't', done: new Set(), report: async () => {} }, deps);
  assert.deepEqual(res, { ok: 2, total: 2 });
  assert.equal(calls.added.length, 0);
  assert.equal(calls.plans[0].normalItemId, 'MLA9');
});

test('runFullSetup (opción de venta): no adopta una copia cerrada ni la opción de Full; crea la nueva', async () => {
  const { deps, calls } = optionDeps({
    closed: 'MLA7',
    existing: 'MLA8',
    items: { MLA7: { id: 'MLA7', status: 'closed' }, MLA8: { id: 'MLA8', status: 'active', shipping: { logistic_type: 'fulfillment' } } },
  });
  const res = await runFullSetup(optionPayload(), { token: 't', done: new Set(), report: async () => {} }, deps);
  assert.deepEqual(res, { ok: 2, total: 2 });
  assert.equal(calls.added.length, 1, 'la copia cerrada (Aura) no cuenta como opción de venta');
  assert.equal(calls.plans[0].normalItemId, 'MLA9');
});

test('runFullSetup (opción de venta): si ML no lista las opciones del producto, no crea una a ciegas', async () => {
  const { deps, calls } = optionDeps();
  deps.ml.findItemIdsByUserProduct = async () => null;
  const reports = [];
  const res = await runFullSetup(optionPayload(), { token: 't', done: new Set(), report: async (k, r) => reports.push([k, r.status]) }, deps);
  assert.equal(res.ok, 0);
  assert.equal(calls.added.length, 0);
  assert.deepEqual(reports, [['option:AURA-BEIGE', 'error']]);
});

test('runFullSetup (opción de venta): si ML rechaza la opción nueva no anota nada', async () => {
  const { deps, calls } = optionDeps({ addFails: true });
  const reports = [];
  const res = await runFullSetup(optionPayload(), { token: 't', done: new Set(), report: async (k, r) => reports.push([k, r.status]) }, deps);
  assert.equal(res.ok, 0);
  assert.deepEqual(reports, [['option:AURA-BEIGE', 'error']]);
  assert.equal(calls.plans.length, 0);
});

test('planFullSetup: un User Product que ya tiene su opción de venta sale una vez y bloqueado', () => {
  const [group] = buildHubProducts({
    mlRows: [
      { itemId: 'MLA1', variationId: null, sku: 'RAYADA', stock: 50, title: 'Repuesto', format: 'up', upId: 'U1' },
      { itemId: 'MLA9', variationId: null, sku: 'RAYADA', stock: 50, title: 'Repuesto', format: 'up', upId: 'U1' },
    ],
    tnRows: [],
  });
  const plan = planFullSetup(group);
  assert.equal(plan.publications.length, 1, 'la opción no queda como publicación aparte');
  assert.equal(plan.publications[0].variants.length, 1);
  assert.match(plan.publications[0].variants[0].blocked, /opción de venta/);
});
