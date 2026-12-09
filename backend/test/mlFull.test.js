/**
 * Envíos Full de ML: marcas (sufijo -FULL y logística de ML) y cómo las publis Full quedan afuera
 * de la sincronización y de los agregados de stock propio. Ver lib/mlFull.js.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isFullSku, fullBaseSku, fullSkuOf, mlItemIsFulfillment, mlItemIsInFull, isFullRow, mlOrderIsFulfillment, markFullLeftovers, markFullOptions } from '../src/lib/mlFull.js';
import { buildHubProducts, linkCandidates } from '../src/services/hubProductsService.js';
import { buildStockBySku, effectiveStock } from '../src/services/alertsService.js';

test('isFullSku: solo el sufijo exacto -FULL, sin importar mayúsculas', () => {
  assert.equal(isFullSku('39000-FULL'), true);
  assert.equal(isFullSku(' 39000-full '), true);
  assert.equal(isFullSku('39000-CORAZONES'), false);
  assert.equal(isFullSku('39000FULL'), false);
  assert.equal(isFullSku('-FULL'), false);
  assert.equal(isFullSku(null), false);
});

test('fullBaseSku / fullSkuOf', () => {
  assert.equal(fullBaseSku('39000-FULL'), '39000');
  assert.equal(fullBaseSku('39000'), '39000');
  assert.equal(fullSkuOf('39000'), '39000-FULL');
  assert.equal(fullSkuOf('39000-FULL'), '39000-FULL');
});

test('mlItemIsFulfillment: inventory_id de la variación o del ítem, o logística fulfillment', () => {
  assert.equal(mlItemIsFulfillment({ inventory_id: 'LCQI1' }), true);
  assert.equal(mlItemIsFulfillment({ shipping: { logistic_type: 'fulfillment' } }), true);
  assert.equal(mlItemIsFulfillment({ shipping: { logistic_type: 'drop_off' } }), false);
  const item = { shipping: { logistic_type: 'drop_off' }, variations: [] };
  assert.equal(mlItemIsFulfillment(item, { id: 1, inventory_id: 'X' }), true);
  assert.equal(mlItemIsFulfillment(item, { id: 2 }), false);
  assert.equal(mlItemIsFulfillment(null), false);
});

test('isFullRow y mlOrderIsFulfillment', () => {
  assert.equal(isFullRow({ sku: 'A', full: true }), false, 'la marca de ML sola no la hace Full');
  assert.equal(isFullRow({ sku: 'A-FULL' }), true);
  assert.equal(isFullRow({ sku: 'A' }), false);
  assert.equal(mlOrderIsFulfillment({ shipping: { logistic_type: 'fulfillment' } }), true);
  assert.equal(mlOrderIsFulfillment({ shipping: { id: 1 } }), false);
});

test('Publicaciones: la publi -FULL va en el mismo producto que la normal, sin par de TN a propósito', () => {
  const mlRows = [
    { itemId: 'MLA1', variationId: null, sku: '39000-FULL', stock: 3, title: 'Mármol (original)', format: 'simple' },
    { itemId: 'MLA2', variationId: null, sku: '39000', stock: 2, title: 'Mármol', format: 'simple' },
  ];
  const tnRows = [{ productId: 7, variantId: 70, sku: '39000', stock: 2, productName: 'Mármol' }];
  const groups = buildHubProducts({ mlRows, tnRows });
  assert.equal(groups.length, 1);
  const g = groups[0];
  assert.equal(g.status, 'linked', 'la fila Full no cuenta como "sin par"');
  assert.equal(g.hasFull, true);
  assert.equal(g.fullStock, 3);
  assert.equal(g.mlStock, 2, 'el stock de ML del producto es el de la publi normal');
  assert.equal(g.name, 'Mármol', 'el nombre sale de la publi normal');
  assert.equal(g.ml.find((p) => p.itemId === 'MLA1').full, true);
  assert.equal(g.ml.find((p) => p.itemId === 'MLA2').full, undefined);
  const fullRow = g.rows.find((r) => r.full);
  assert.equal(fullRow.tn, null);
  assert.equal(g.rows.find((r) => !r.full).tn.variantId, 70);
  assert.deepEqual(linkCandidates({ mlRows, tnRows }, 'ml').map((c) => c.itemId), []);
});

test('mlItemIsInFull: hace falta la logística de ML y el SKU -FULL', () => {
  assert.equal(mlItemIsInFull({ inventory_id: 'X', seller_sku: '39000' }), false, 'elegida para la colecta, sin pasar a Full');
  assert.equal(mlItemIsInFull({ inventory_id: 'X', seller_sku: '39000-FULL' }), true);
  assert.equal(mlItemIsInFull({ seller_sku: '39000-FULL' }), false, 'en preparación: todavía no está en el depósito');
  const item = { variations: [] };
  assert.equal(mlItemIsInFull(item, { id: 1, inventory_id: 'X', attributes: [{ id: 'SELLER_SKU', value_name: 'A-FULL' }] }), true);
  assert.equal(mlItemIsInFull(item, { id: 1, inventory_id: 'X', seller_sku: 'A' }), false);
  assert.equal(mlItemIsInFull(item, { id: 1, inventory_id: 'X' }, 'A-FULL'), true, 'el SKU que se pasa manda');
});

test('Publicaciones: variantes que ML marca Full con el SKU de siempre siguen vinculadas con TN', () => {
  const mlRows = [
    { itemId: 'MLA1', variationId: '1', sku: '39000-ROSAS', stock: 3, title: 'Cuaderno', format: 'classic', full: true },
    { itemId: 'MLA1', variationId: '2', sku: '39000-NOTAS', stock: 3, title: 'Cuaderno', format: 'classic' },
  ];
  const tnRows = [
    { productId: 7, variantId: 70, sku: '39000-ROSAS', stock: 3, productName: 'Cuaderno' },
    { productId: 7, variantId: 71, sku: '39000-NOTAS', stock: 3, productName: 'Cuaderno' },
  ];
  const groups = buildHubProducts({ mlRows, tnRows });
  assert.equal(groups.length, 1);
  const g = groups[0];
  assert.equal(g.status, 'linked');
  assert.equal(g.hasFull, false);
  assert.equal(g.mlStock, 6);
  assert.equal(g.ml[0].full, undefined);
  assert.equal(g.rows.find((r) => r.sku === '39000-ROSAS').tn.variantId, 70);
});

test('Publicaciones: una publi Full sin publi normal queda sola con estado "full"', () => {
  const groups = buildHubProducts({
    mlRows: [{ itemId: 'MLA1', variationId: null, sku: '41000-FULL', stock: 3, title: 'Agenda', format: 'simple' }],
    tnRows: [],
  });
  assert.equal(groups[0].status, 'full');
});

test('alertas/Pedidos: lo que está en el depósito de ML no es stock propio; la reserva en preparación sí', () => {
  const map = buildStockBySku({
    mlRows: [
      { sku: '39000', stock: 2 },
      { sku: '39000', stock: 30, full: true },
      { sku: '39000-FULL', stock: 5 },
      { sku: '41000-FULL', stock: 9, full: true },
    ],
    tnRows: [{ sku: '39000', stock: 2 }],
  });
  assert.deepEqual(map.get('39000'), { ml: 2, tn: 2, reserve: 5 });
  assert.equal(effectiveStock(map.get('39000')), 7, '2 compartidas + 5 reservadas');
  assert.equal(map.has('39000-FULL'), false);
  assert.equal(map.has('41000'), false, 'ya en Full: no suma');
});

test('clásica pasada a Full sin todas las variantes: las que quedan en la original no son "SKU repetido"', () => {
  const mlRows = [
    // Original (clásica): Cuadrille fue a Full, Lila no (quedó en 0 con el SKU de siempre).
    { itemId: 'MLA1', variationId: 11, sku: '39000-CUADRILLE-FULL', stock: 1, title: 'Agenda', format: 'legacy' },
    { itemId: 'MLA1', variationId: 12, sku: '39000-LILA', stock: 0, title: 'Agenda', format: 'legacy' },
    // Copia (ficha UP): todas las variantes con el SKU de siempre.
    { itemId: 'MLA2', variationId: null, sku: '39000-CUADRILLE', stock: 2, title: 'Agenda', format: 'up', upId: 'U2' },
    { itemId: 'MLA3', variationId: null, sku: '39000-LILA', stock: 4, title: 'Agenda', format: 'up', upId: 'U3' },
  ];
  markFullLeftovers(mlRows);
  assert.equal(mlRows[1].fullLeftover, true);
  assert.equal(isFullRow(mlRows[1]), true);
  assert.equal(mlRows[3].fullLeftover, undefined, 'la copia sigue siendo la normal');
  const tnRows = [
    { productId: 7, variantId: 71, sku: '39000-CUADRILLE', stock: 2, productName: 'Agenda' },
    { productId: 7, variantId: 72, sku: '39000-LILA', stock: 4, productName: 'Agenda' },
  ];
  const rows = buildHubProducts({ mlRows, tnRows }).flatMap((g) => g.rows);
  assert.ok(rows.every((r) => !r.duplicate), 'ninguna fila repetida');
  assert.equal(rows.find((r) => !r.full && r.sku === '39000-LILA').ml.itemId, 'MLA3', 'TN va con la copia');
});

test('markFullLeftovers: sin copia en otra publicación, la variante sin -FULL no se toca', () => {
  const mlRows = [
    { itemId: 'MLA1', variationId: 11, sku: 'A-FULL', stock: 1 },
    { itemId: 'MLA1', variationId: 12, sku: 'B', stock: 3 },
  ];
  markFullLeftovers(mlRows);
  assert.equal(mlRows[1].fullLeftover, undefined);
  // Y se recalcula: si la copia desaparece, la marca se va.
  mlRows.push({ itemId: 'MLA2', variationId: null, sku: 'B', stock: 3 });
  markFullLeftovers(mlRows);
  assert.equal(mlRows[1].fullLeftover, true);
  markFullLeftovers(mlRows.slice(0, 2));
  assert.equal(mlRows[1].fullLeftover, undefined);
});

test('markFullOptions: el plan cancelado sigue diciendo cuál opción es la Full', () => {
  // Las dos opciones con la marca de ML (la tiene todo el User Product): sin el plan, ninguna.
  const rows = () => [
    { itemId: 'MLA1', sku: 'BP2630', upId: 'U1', full: true, stock: 10 },
    { itemId: 'MLA9', sku: 'BP2630', upId: 'U1', full: true, stock: 10 },
  ];
  const none = rows();
  markFullOptions(none, new Set());
  assert.ok(none.every((r) => !r.fullOption));
  const withPlan = rows();
  markFullOptions(withPlan, new Set(['MLA1']));
  assert.equal(withPlan[0].fullOption, true);
  assert.equal(withPlan[1].fullOption, undefined);
});
