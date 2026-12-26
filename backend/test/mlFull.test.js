/** lib/mlFull.js: qué publicaciones están en Full. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mlItemInFull, isFullRow, mlRowSku, orderLogistic, isFullLogistic } from '../src/lib/mlFull.js';

test('mlItemInFull: decide la logística del ítem, no el inventory_id ni el SKU', () => {
  assert.equal(mlItemInFull({ shipping: { logistic_type: 'fulfillment' } }), true);
  assert.equal(mlItemInFull({ inventory_id: 'X', seller_sku: 'A-FULL', shipping: { logistic_type: 'drop_off' } }), false);
  assert.equal(mlItemInFull(null), false);
});

test('mlRowSku: saca el sufijo -FULL solo mientras está en Full', () => {
  assert.equal(mlRowSku({ sku: '70001-FULL', fulfillment: true }), '70001');
  assert.equal(mlRowSku({ sku: '70001-FULL' }), '70001-FULL');
  assert.equal(mlRowSku({ sku: '39045', fulfillment: true }), '39045');
  assert.equal(isFullRow({ full: true }), false);
});

test('orderLogistic: los dos formatos de la orden, o null', () => {
  assert.equal(isFullLogistic(orderLogistic({ shipping: { logistic_type: 'FULFILLMENT' } })), true);
  assert.equal(orderLogistic({ shipping: { logistic: { type: 'drop_off' } } }), 'drop_off');
  assert.equal(orderLogistic({ shipping: { id: 1 } }), null);
});
