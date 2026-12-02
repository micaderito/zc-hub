/**
 * Precio de la publi Full: costo extra por unidad (depósito, stock antiguo, colecta) y la
 * comparación contra la publi normal. Ver lib/pricing.js y docs/plans/2026-12-01-ml-full-design.md.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SETTINGS, buildFullSettings, estimateFullDays, computeFullExtra, computeFullMlPrice,
  fullNetReceived, compareFullPrice, computeMlPrice, mlNetReceived,
} from '../src/lib/pricing.js';
import { quoteFullItem, buildFullBySku, fullPreview } from '../src/services/pricingService.js';

const settings = DEFAULT_SETTINGS;

test('buildFullSettings: funde lo guardado sobre los defaults, por tamaño', () => {
  const f = buildFullSettings({ storagePerDay: { medium: 3 }, pickupUnits: 0, defaultSize: 'nada' });
  assert.equal(f.storagePerDay.medium, 3);
  assert.equal(f.storagePerDay.small, 0.75, 'los demás tamaños quedan con el default');
  assert.equal(f.pickupUnits, 1, 'nunca divide por 0');
  assert.equal(f.defaultSize, 'medium');
  assert.deepEqual(buildFullSettings(null), buildFullSettings({}));
});

test('estimateFullDays: unidades ÷ ventas por día; sin ventas, null', () => {
  assert.equal(estimateFullDays(30, 1), 30);
  assert.equal(estimateFullDays(10, 0.3), 34);
  assert.equal(estimateFullDays(10, 0), null);
  assert.equal(estimateFullDays(0, 1), null);
});

test('computeFullExtra: depósito por la mitad de los días + colecta repartida', () => {
  const e = computeFullExtra({ size: 'medium', days: 30 });
  assert.equal(e.avgDays, 15);
  assert.equal(e.storage, 36, '2,40 × 15 días');
  assert.equal(e.pickup, 108, '10.813 ÷ 100 unidades');
  assert.equal(e.oldStock, 0);
  assert.equal(e.total, 144);
  assert.equal(computeFullExtra({ size: 'small', days: 30, selfDelivery: true }).total, 11, 'chico y llevado a mano');
});

test('computeFullExtra: pasando los 120 días promedio suma el recargo de stock antiguo', () => {
  const e = computeFullExtra({ size: 'medium', days: 300 }); // promedio 150 días
  assert.equal(e.oldStock, 470, '1 mes del tramo 4-6');
  assert.ok(e.total > 470);
});

test('computeFullMlPrice: el extra entra antes de dividir por (1 − comisión) y netea lo mismo', () => {
  const vf = 8000;
  const price = computeFullMlPrice(vf, 200, settings);
  assert.equal(price, computeMlPrice(vf + 200, settings));
  assert.ok(fullNetReceived(price, 200, settings) >= vf, 'después de pagar Full le queda al menos el valor final');
  assert.equal(fullNetReceived(price, 200, settings), mlNetReceived(price, settings) - 200);
});

test('compareFullPrice: hoy vs. Full con la ganancia configurada, ganando lo mismo y con el mismo precio', () => {
  const c = compareFullPrice({ unitCost: 4000, marginPct: 100, currentPrice: 12000, extra: 144 }, settings);
  assert.equal(c.current.price, 12000);
  assert.equal(c.current.profit, c.current.net - 4000);
  assert.ok(c.keepProfit.price > 12000, 'para ganar lo mismo, Full sale más caro');
  assert.ok(c.keepProfit.profit >= c.current.profit);
  assert.equal(c.samePrice.price, 12000);
  assert.equal(c.samePrice.net, c.current.net - 144, 'mismo precio: le queda menos por lo que cuesta Full');
  assert.ok(c.target.net >= 8000, 'valor final de costo × 2');
  assert.deepEqual(c.jumps, []);
});

test('compareFullPrice: sin costo no hay ganancia ni objetivo; avisa los saltos de cargo fijo y envío gratis', () => {
  const c = compareFullPrice({ currentPrice: 14900, extra: 3000 }, settings);
  assert.equal(c.target, null);
  assert.equal(c.current.profit, null);
  assert.ok(c.jumps.some((j) => j.kind === 'tier' && j.at === 15000));
  const big = compareFullPrice({ currentPrice: 32000, extra: 2000 }, settings);
  assert.ok(big.jumps.some((j) => j.kind === 'free_shipping'));
});

test('quoteFullItem: costo de Precios, días por ventas o por default', () => {
  const full = buildFullSettings({});
  const cost = { sku: 'A', source: 'manual', unitCost: 4000, marginOverride: null };
  const q = quoteFullItem({ sku: 'A', currentPrice: 12000, units: 30, dailySales: 1 }, { settings, dbSettings: { defaultMarginPct: 100 }, full, cost });
  assert.equal(q.unitCost, 4000);
  assert.equal(q.marginPct, 100);
  assert.equal(q.days, 30);
  assert.equal(q.estimatedDays, true);
  assert.equal(q.suggested, Math.max(q.target.price, q.keepProfit.price), 'nunca menos que ganar lo de hoy');

  const noSales = quoteFullItem({ sku: 'A', currentPrice: 12000, units: 30, dailySales: 0 }, { settings, dbSettings: null, full, cost: null });
  assert.equal(noSales.days, full.defaultDays);
  assert.equal(noSales.estimatedDays, false);
  assert.equal(noSales.unitCost, null);
  assert.equal(noSales.suggested, noSales.keepProfit.price, 'sin costo sugiere ganar lo mismo que hoy');
});

test('buildFullBySku + fullPreview: la publi -FULL toma el valor final del SKU base más el extra', () => {
  const map = buildFullBySku([
    { itemId: 'MLA1', variationId: '1', sku: '39000-FULL', price: 12000 },
    { itemId: 'MLA2', variationId: null, sku: '39000', price: 11000 },
    { itemId: 'MLA3', variationId: null, sku: '41000', price: 9000, full: true },
  ]);
  assert.deepEqual(map.get('39000'), { itemId: 'MLA1', variationId: '1', price: 12000 });
  assert.equal(map.get('41000').itemId, 'MLA3', 'la marca de ML con el mismo SKU también cuenta');
  assert.equal(map.size, 2);

  const fs = buildFullSettings({});
  const p = fullPreview(8000, map.get('39000'), settings, fs);
  assert.equal(p.itemId, 'MLA1');
  assert.equal(p.suggested, computeFullMlPrice(8000, computeFullExtra({ days: fs.defaultDays }, fs).total, settings));
  assert.equal(p.pending, p.suggested !== 12000);
  assert.equal(fullPreview(8000, undefined, settings, fs), null);
});
