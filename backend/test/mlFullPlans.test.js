/** Envíos Full por opción de venta: vista previa de "Mandé unidades" y detección de Full activo. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewFullSent, applyFullSent, checkFullActivations, plansForGroup, cancelFullPlanWithOption } from '../src/services/mlFullPlans.js';

const group = {
  rows: [
    { sku: 'A', ml: { itemId: 'MLA1', variationId: null, stock: 10, title: 'Aura' }, tn: { productId: 1, variantId: 2, stock: 10 } },
    { sku: 'A', ml: { itemId: 'MLA9', variationId: null, stock: 10 }, tn: null, sameUpOption: true },
  ],
};
const plan = (over = {}) => ({ id: 1, sku: 'A', upId: 'U1', units: 4, status: 'planned', needsConfirm: false, ...over });

test('previewFullSent: resta lo mandado del stock de ML y deja TN en ese número', () => {
  const { items } = previewFullSent(group, [plan()], [{ planId: 1 }]);
  assert.equal(items[0].units, 4, 'sin número, usa lo planeado');
  assert.deepEqual(items[0].ml, { itemId: 'MLA1', variationId: null, before: 10, after: 6 });
  assert.deepEqual(items[0].tn, { productId: 1, variantId: 2, before: 10, after: 6 });
});

test('previewFullSent: más de lo que hay, plan ya enviado o de otro producto → 400', () => {
  assert.throws(() => previewFullSent(group, [plan()], [{ planId: 1, units: 11 }]), /hay 10/);
  assert.throws(() => previewFullSent(group, [plan({ status: 'sent' })], [{ planId: 1 }]), /ya se registró/);
  assert.throws(() => previewFullSent(group, [plan()], [{ planId: 2 }]), /no es de este producto/);
});

test('plansForGroup: stock propio y de TN de hoy para mostrar', () => {
  const [p] = plansForGroup(group, [plan(), { ...plan({ id: 2, sku: 'OTRO' }) }]);
  assert.deepEqual([p.own, p.tn, p.fullStock], [10, 10, null]);
});

test('checkFullActivations: con stock en Full, enviado → activo con aviso; planeado → solo aviso; sin Full no toca nada', async () => {
  const plans = [plan({ id: 1, status: 'sent' }), plan({ id: 2, sku: 'B', upId: 'U2' }), plan({ id: 3, sku: 'C', upId: 'U3' })];
  const updates = [];
  const stockCalls = [];
  const changed = await checkFullActivations({
    token: 't',
    listFullPlans: async () => plans,
    updateFullPlan: async (id, fields) => updates.push([id, fields]),
    getUserProductStock: async (_t, up) => {
      stockCalls.push(up);
      return up === 'U3'
        ? { locations: [{ type: 'selling_address', quantity: 5 }] }
        : { locations: [{ type: 'meli_facility', quantity: 4 }, { type: 'selling_address', quantity: 6 }] };
    },
  });
  assert.deepEqual([...changed].sort(), ['U1', 'U2']);
  assert.equal(updates.length, 2);
  assert.equal(updates[0][1].status, 'active');
  assert.equal(updates[0][1].needsConfirm, true);
  assert.deepEqual(updates[1], [2, { needsConfirm: true }]);
  assert.deepEqual(stockCalls, ['U1', 'U2', 'U3']);
});

test('checkFullActivations: el precio Full del plan se encola al activarse Full, una sola vez', async () => {
  const plans = [
    plan({ id: 1, status: 'sent', fullItemId: 'MLA1', fullPrice: 54100 }),
    plan({ id: 2, sku: 'B', status: 'sent', fullItemId: 'MLA2', fullPrice: 54100, priceAppliedAt: '2026-12-08T00:00:00Z' }),
    plan({ id: 3, sku: 'C', status: 'sent', fullItemId: 'MLA3', fullPrice: null }),
  ];
  const tasks = [];
  const updates = [];
  await checkFullActivations({
    token: 't',
    listFullPlans: async () => plans,
    updateFullPlan: async (id, fields) => updates.push([id, fields]),
    getUserProductStock: async () => ({ locations: [{ type: 'meli_facility', quantity: 4 }] }),
    enqueueMlTask: async (t) => tasks.push(t),
  });
  assert.equal(tasks.length, 1, 'ni el ya aplicado ni el que no tiene precio');
  assert.deepEqual([tasks[0].kind, tasks[0].itemId, tasks[0].targetPrice], ['price_ml', 'MLA1', 54100]);
  assert.equal(JSON.parse(tasks[0].contextJson).sku, 'A-FULL');
  assert.ok(updates.some(([id, f]) => id === 1 && f.priceAppliedAt));
});

test('previewFullSent: un plan en 0 no se registra (sigue pendiente); todos en 0 → 400', () => {
  const plans = [plan(), plan({ id: 2, sku: 'A', units: 3 })];
  const { items } = previewFullSent(group, plans, [{ planId: 1, units: 4 }, { planId: 2, units: 0 }]);
  assert.deepEqual(items.map((i) => i.planId), [1]);
  assert.throws(() => previewFullSent(group, [plan()], [{ planId: 1, units: 0 }]), /No hay envíos/);
});

test('applyFullSent: si TN falla, el envío queda registrado (ML ya restó) y avisa TN', async () => {
  const { items } = previewFullSent(group, [plan()], [{ planId: 1 }]);
  const updates = [];
  const results = await applyFullSent({ items }, [{ planId: 1, mlBefore: 10 }], {
    enqueueMlTask: async () => 7,
    setTnStockManual: async () => { throw new Error('TN 500'); },
    updateFullPlan: async (id, f) => updates.push([id, f.status]),
  });
  assert.deepEqual(results[0].tn, { ok: false, qty: 6 });
  assert.equal(results[0].ml.queued, true);
  assert.deepEqual(updates, [[1, 'sent']]);
});

test('applyFullSent: sin la tarea de ML encolada no se marca enviado', async () => {
  const { items } = previewFullSent(group, [plan()], [{ planId: 1 }]);
  const updates = [];
  await applyFullSent({ items }, [], {
    enqueueMlTask: async () => null,
    setTnStockManual: async () => true,
    updateFullPlan: async (id, f) => updates.push([id, f.status]),
  });
  assert.deepEqual(updates, []);
});

function cancelDeps(item, { closeFails = false } = {}) {
  const calls = { closed: [], updated: [], refreshed: [] };
  return {
    calls,
    deps: {
      token: 't',
      getItem: async () => item,
      closeItem: async (t, id) => { if (closeFails) throw new Error('400'); calls.closed.push(id); },
      updateFullPlan: async (id, fields) => { calls.updated.push([id, fields.status]); return { id, status: fields.status }; },
      refreshItem: async (id) => { calls.refreshed.push(id); },
    },
  };
}
const cancelPlan = { id: 5, status: 'planned', upId: 'U1', fullItemId: 'MLA1', normalItemId: 'MLA9' };

test('cancelar envío: finaliza la opción de venta agregada y cancela el plan', async () => {
  const { calls, deps } = cancelDeps({ id: 'MLA9', status: 'active', user_product_id: 'U1', shipping: { logistic_type: 'xd_drop_off' } });
  const out = await cancelFullPlanWithOption(cancelPlan, deps);
  assert.deepEqual(calls.closed, ['MLA9']);
  assert.deepEqual(calls.updated, [[5, 'cancelled']]);
  assert.deepEqual(calls.refreshed, ['MLA9']);
  assert.equal(out.closedItemId, 'MLA9');
});

test('cancelar envío: si ML no la finaliza, el plan no se cancela', async () => {
  const { calls, deps } = cancelDeps({ id: 'MLA9', status: 'active', user_product_id: 'U1' }, { closeFails: true });
  await assert.rejects(cancelFullPlanWithOption(cancelPlan, deps), (e) => e.status === 502);
  assert.deepEqual(calls.updated, []);
});

test('cancelar envío: no cierra una ya finalizada, de otro producto ni con logística Full', async () => {
  for (const item of [
    { status: 'closed', user_product_id: 'U1' },
    { status: 'active', user_product_id: 'U2' },
    { status: 'active', user_product_id: 'U1', shipping: { logistic_type: 'fulfillment' } },
  ]) {
    const { calls, deps } = cancelDeps(item);
    const out = await cancelFullPlanWithOption(cancelPlan, deps);
    assert.deepEqual(calls.closed, []);
    assert.deepEqual(calls.updated, [[5, 'cancelled']]);
    assert.equal(out.closedItemId, null);
  }
  // Nunca la original.
  const { calls, deps } = cancelDeps({ status: 'active', user_product_id: 'U1' });
  await cancelFullPlanWithOption({ ...cancelPlan, normalItemId: 'MLA1' }, deps);
  assert.deepEqual(calls.closed, []);
});

test('cancelar envío ya enviado: cancela el plan pero no finaliza la opción con envío propio', async () => {
  const { calls, deps } = cancelDeps({ id: 'MLA9', status: 'active', user_product_id: 'U1' });
  const out = await cancelFullPlanWithOption({ ...cancelPlan, status: 'sent' }, deps);
  assert.deepEqual(calls.closed, []);
  assert.deepEqual(calls.updated, [[5, 'cancelled']]);
  assert.equal(out.closedItemId, null);
});
