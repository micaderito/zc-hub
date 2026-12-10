/** "Pasar a Full": sugerencia de reparto, armado del pedido y los pasos del job. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildOptionBody, packageAttrsOf, suggestReserve, salesShare, planFullSetup, buildFullSetupPayload, fullSetupUnits, buildCopyBody, runFullSetup, fullReserves, planFullMove, planFullSent, planFullSplit, applyFullWrites } from '../src/services/mlFullSetup.js';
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
      addUserProductItem: async (_t, up, body) => {
        if (over.addFails) throw new Error('ML 400');
        calls.added.push([up, body]);
        if (over.needsPackage && !body.attributes) throw new Error('Attribute [UNITS_PER_PACKAGE] ignored because it is not modifiable.; The attributes [seller_package_height, seller_package_width, seller_package_length, seller_package_weight] are all required');
        return { id: 'MLA9' };
      },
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

test('packageAttrsOf: medidas del paquete de los atributos o de shipping.dimensions', () => {
  assert.deepEqual(packageAttrsOf({ attributes: [
    { id: 'SELLER_PACKAGE_HEIGHT', value_name: '2.5 cm', value_struct: { number: 2.5, unit: 'cm' } },
    { id: 'SELLER_PACKAGE_WIDTH', value_name: '15 cm' },
    { id: 'SELLER_PACKAGE_LENGTH', value_name: '21 cm' },
    { id: 'SELLER_PACKAGE_WEIGHT', value_name: '300 g' },
  ] }), [
    { id: 'SELLER_PACKAGE_HEIGHT', value_name: '3 cm' },
    { id: 'SELLER_PACKAGE_WIDTH', value_name: '15 cm' },
    { id: 'SELLER_PACKAGE_LENGTH', value_name: '21 cm' },
    { id: 'SELLER_PACKAGE_WEIGHT', value_name: '300 g' },
  ]);
  assert.deepEqual(packageAttrsOf({ shipping: { dimensions: '3x15x21,300' } }).map((a) => a.value_name), ['3 cm', '15 cm', '21 cm', '300 g']);
  assert.equal(packageAttrsOf({ attributes: [{ id: 'SELLER_PACKAGE_HEIGHT', value_name: '3 cm' }] }), null, 'sin las cuatro no se manda nada');
  const kg = packageAttrsOf({ attributes: [
    { id: 'SELLER_PACKAGE_HEIGHT', value_name: '30 mm' },
    { id: 'SELLER_PACKAGE_WIDTH', value_name: '15 cm' },
    { id: 'SELLER_PACKAGE_LENGTH', value_name: '21 cm' },
    { id: 'SELLER_PACKAGE_WEIGHT', value_name: '0.3 kg', value_struct: { number: 0.3, unit: 'kg' } },
  ] });
  assert.deepEqual(kg.map((a) => a.value_name), ['3 cm', '15 cm', '21 cm', '300 g'], 'se pasa a cm y g antes de redondear');
  const miles = packageAttrsOf({ attributes: [
    { id: 'SELLER_PACKAGE_HEIGHT', value_name: '3 cm' }, { id: 'SELLER_PACKAGE_WIDTH', value_name: '15 cm' },
    { id: 'SELLER_PACKAGE_LENGTH', value_name: '21 cm' }, { id: 'SELLER_PACKAGE_WEIGHT', value_name: '1.500 g' },
  ] });
  assert.equal(miles[3].value_name, '1500 g', 'el punto es separador de miles');
});

test('runFullSetup (opción de venta): si ML pide las medidas del paquete, reintenta con las de la original', async () => {
  const { deps, calls } = optionDeps({ needsPackage: true, items: { MLA1: {
    id: 'MLA1', user_product_id: 'U1', category_id: 'C', price: 100, listing_type_id: 'gold_special', shipping: { mode: 'me2', dimensions: '3x15x21,300' }, attributes: [],
  } } });
  const reports = [];
  const res = await runFullSetup(optionPayload(4), { token: 't', done: new Set(), report: async (k, r) => reports.push([k, r.status]) }, deps);
  assert.deepEqual(res, { ok: 2, total: 2 });
  assert.equal(calls.added.length, 2);
  assert.equal(calls.added[0][1].attributes, undefined, 'el primer intento va sin atributos');
  assert.deepEqual(calls.added[1][1].attributes.map((a) => a.id), ['SELLER_PACKAGE_HEIGHT', 'SELLER_PACKAGE_WIDTH', 'SELLER_PACKAGE_LENGTH', 'SELLER_PACKAGE_WEIGHT']);
});

test('runFullSetup (opción de venta): sin medidas en la original, error claro y no se anota nada', async () => {
  const { deps, calls } = optionDeps({ needsPackage: true });
  const reports = [];
  const res = await runFullSetup(optionPayload(4), { token: 't', done: new Set(), report: async (k, r) => reports.push([k, r.status, r.detail]) }, deps);
  assert.equal(res.ok, 0);
  assert.equal(calls.added.length, 1);
  assert.equal(calls.plans.length, 0);
  assert.match(reports[0][2], /medidas del paquete/);
});

test('runFullSetup (opción de venta): agrega la opción al mismo producto, anota las unidades y no renombra ni toca stock', async () => {
  const { deps, calls } = optionDeps();
  const reports = [];
  const res = await runFullSetup(optionPayload(6, [{ itemId: 'MLA1', price: 120 }]), { token: 't', done: new Set(), report: async (k, r) => reports.push([k, r.status]) }, deps);
  assert.deepEqual(res, { ok: 2, total: 2 });
  assert.equal(calls.added.length, 1);
  assert.equal(calls.added[0][0], 'U1');
  assert.deepEqual(calls.desc, [['MLA9', 'Descripción']]);
  assert.deepEqual(calls.skus, [], 'no se renombra nada');
  assert.equal(calls.plans.length, 1);
  assert.deepEqual(
    { sku: calls.plans[0].sku, upId: calls.plans[0].upId, full: calls.plans[0].fullItemId, normal: calls.plans[0].normalItemId, units: calls.plans[0].units },
    { sku: 'AURA-BEIGE', upId: 'U1', full: 'MLA1', normal: 'MLA9', units: 6 }
  );
  assert.equal(calls.plans[0].fullPrice, 120, 'el precio Full queda en el plan');
  assert.deepEqual(calls.tasks, [], 'el precio Full se aplica recién cuando ML recibe la mercadería');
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

test('clásica (variations[]): el asistente la muestra bloqueada y nunca arma una copia', () => {
  const [group] = buildHubProducts(legacyCatalog());
  const plan = planFullSetup(group);
  const pub = plan.publications[0];
  assert.ok(pub.variants.every((v) => /clásica/i.test(v.blocked || '')));
  assert.throws(
    () => buildFullSetupPayload(group, plan, { publicationId: 'MLA1', variants: [{ itemId: 'MLA1', variationId: '10', full: true, reserve: 2 }] }),
    (e) => e.status === 400 && /clásica/i.test(e.message),
  );
});

test('runFullSetup: un job viejo de copia (reintento) falla sin crear ni renombrar nada', async () => {
  const payload = {
    kind: 'full', mode: 'copy', groupKey: 'ml:MLA1', originalItemIds: ['MLA1'], prices: [], tn: {},
    variants: [{ itemId: 'MLA1', variationId: '10', sku: '39000', full: true, reserve: 2, copyStock: 2 }],
  };
  const { deps, calls } = fakeDeps();
  const reports = [];
  const res = await runFullSetup(payload, { token: 't', done: new Set(), report: async (k, r) => reports.push([k, r.status]) }, deps);
  assert.equal(res.ok, 0);
  assert.deepEqual(calls.created, []);
  assert.deepEqual(calls.skus, []);
  assert.deepEqual(calls.tasks, []);
  assert.ok(reports.length && reports.every(([, st]) => st === 'error'));
});
