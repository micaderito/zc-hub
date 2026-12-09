/**
 * Envíos Full por "opción de venta" (lib/mlFull.js, CLAUDE.md "Envíos Full").
 *
 * El User Product tiene dos opciones de venta que comparten SKU y stock: la original (que se manda a
 * Full desde ML) y la nueva con envío propio. La usuaria carga en la publicación TODO su stock (lo que
 * va a Full + lo que se queda) y anota acá cuántas unidades manda (`ml_full_plans`).
 *
 * - **"Mandé unidades a Full"**: muestra el stock propio de hoy (ML y TN) y en cuánto queda restando
 *   lo mandado; con la confirmación de la usuaria se escribe en ML (Cola ML) y en TN. Nunca se descuenta
 *   solo: ML podría descontarlo también al recibir la mercadería (sin confirmar en su doc), y restar
 *   dos veces deja stock de menos.
 * - **Activación**: `checkFullActivations` mira el stock del User Product; cuando aparece la ubicación
 *   `meli_facility` (la mercadería llegó a ML) el plan enviado pasa a `active`. En los dos casos
 *   (enviado o no) queda `needsConfirm` para que la usuaria revise su stock propio: nunca se toca
 *   stock solo.
 */
import { locationQty, hasFullStockLocation } from '../lib/mlFull.js';

const err400 = (msg) => Object.assign(new Error(msg), { status: 400 });

/** Fila de variante del grupo con la publicación normal de ese SKU (la que sincroniza con TN). */
function normalRowOf(group, sku) {
  return (group?.rows || []).find((r) => r.sku === sku && r.ml && !r.full && !r.sameUpOption) || null;
}

/**
 * Los planes de Full de un producto del hub, con el stock de hoy para mostrar: `own` = stock propio
 * en ML (la opción normal; con Full activo, lo que hay en tu depósito) y `tn`.
 */
export function plansForGroup(group, plans) {
  const skus = new Set((group?.rows || []).map((r) => r.sku).filter(Boolean));
  return (plans || []).filter((p) => skus.has(p.sku)).map((p) => {
    const row = normalRowOf(group, p.sku);
    const fullRow = (group?.rows || []).find((r) => r.sku === p.sku && r.ml?.fullOption) || null;
    return {
      ...p,
      name: row?.ml?.variationName || row?.ml?.title || row?.tn?.variantName || null,
      own: row?.ml ? Number(row.ml.stock) || 0 : null,
      tn: row?.tn ? Number(row.tn.stock) || 0 : null,
      fullStock: fullRow ? Number(fullRow.ml.stock) || 0 : null,
      // Detalle de cada opción de venta: precio de hoy en ML (el Full, el guardado del plan, se pone
      // recién al activarse Full).
      fullItemPrice: fullRow ? Number(fullRow.ml.price) || null : null,
      normalItemId: p.normalItemId || row?.ml?.itemId || null,
      normalPrice: row?.ml ? Number(row.ml.price) || null : null,
    };
  });
}

/**
 * Vista previa de "Mandé unidades a Full". `sent` = `[{ planId, units }]` (lo que salió de verdad,
 * puede no coincidir con lo planeado). Para cada uno: el stock de hoy y en cuánto queda.
 * La base es el stock de ML de la opción normal; TN se iguala a ese número (vuelven a quedar
 * sincronizados aunque estuvieran distintos).
 */
export function previewFullSent(group, plans, sent) {
  const byId = new Map((plans || []).map((p) => [Number(p.id), p]));
  const items = [];
  for (const s of Array.isArray(sent) ? sent : []) {
    const plan = byId.get(Number(s?.planId));
    if (!plan) throw err400('Ese envío a Full no es de este producto.');
    if (plan.status !== 'planned') throw err400(`El envío de ${plan.sku} ya se registró.`);
    const units = Math.floor(Number(s?.units ?? plan.units));
    if (!Number.isFinite(units) || units < 0) throw err400(`${plan.sku}: las unidades mandadas tienen que ser 0 o más.`);
    // 0 = no salió en este retiro: el plan sigue pendiente para registrarlo cuando se mande.
    if (units === 0) continue;
    const row = normalRowOf(group, plan.sku);
    if (!row?.ml) throw err400(`No encontramos la publicación normal de ${plan.sku} en Mercado Libre.`);
    const before = Number(row.ml.stock) || 0;
    const tnBefore = row.tn ? Number(row.tn.stock) || 0 : null;
    if (units > before) throw err400(`${plan.sku}: mandaste ${units} y en Mercado Libre hay ${before}. Revisá el número.`);
    items.push({
      planId: plan.id,
      sku: plan.sku,
      name: row.ml.variationName || row.ml.title || null,
      units,
      ml: { itemId: row.ml.itemId, variationId: row.ml.variationId || null, before, after: before - units },
      tn: row.tn ? { productId: row.tn.productId, variantId: row.tn.variantId, before: tnBefore, after: before - units } : null,
    });
  }
  if (!items.length) throw err400('No hay envíos para registrar: poné cuántas unidades mandaste.');
  return { items };
}

/**
 * Aplica "Mandé unidades a Full" ya confirmado: ML por la Cola (con historial) y TN directo, y el
 * plan pasa a `sent`. Si el stock de ML cambió desde la vista previa (`expected`), no escribe nada y
 * pide volver a mirar: la usuaria confirmó otros números.
 * `deps` = `{ enqueueMlTask, setTnStockManual, updateFullPlan }`.
 */
export async function applyFullSent(preview, expected, deps) {
  const exp = new Map((Array.isArray(expected) ? expected : []).map((e) => [Number(e?.planId), Number(e?.mlBefore)]));
  for (const it of preview.items) {
    if (exp.has(it.planId) && exp.get(it.planId) !== it.ml.before) {
      throw Object.assign(new Error(`El stock de ${it.sku} cambió mientras confirmabas (ahora hay ${it.ml.before}). Volvé a revisar los números.`), { status: 409 });
    }
  }
  const results = [];
  for (const it of preview.items) {
    const taskId = await deps.enqueueMlTask({
      kind: 'stock_ml_set',
      itemId: it.ml.itemId,
      variationId: it.ml.variationId,
      targetQty: Math.max(0, it.ml.after),
      idempotencyKey: `stock_ml_set:${it.ml.itemId}:${it.ml.variationId || ''}`,
      contextJson: JSON.stringify({ sku: it.sku, productDisplay: 'Envío a Full' }),
    });
    let tnOk = true;
    if (it.tn) {
      tnOk = !!(await deps.setTnStockManual(it.tn.productId, it.tn.variantId, Math.max(0, it.tn.after), { logPrefix: '[Full]' })
        .catch((e) => { console.warn('[Full] %s: TN no tomó el stock: %s', it.sku, e.message); return false; }));
    }
    const queued = taskId != null;
    // Con la resta de ML encolada el envío queda registrado aunque TN falle: repetir "Mandé unidades"
    // leería el stock de ML ya restado y restaría dos veces. Lo de TN vuelve en `tn.ok = false` con el
    // número a poner, y la pantalla lo avisa.
    if (queued) {
      await deps.updateFullPlan(it.planId, { status: 'sent', sentUnits: it.units, sentAt: new Date().toISOString(), needsConfirm: false }, { onlyStatus: ['planned'] });
    }
    results.push({ planId: it.planId, sku: it.sku, ml: { queued, qty: it.ml.after }, tn: it.tn ? { ok: tnOk, qty: it.tn.after } : null });
  }
  return results;
}

/** Pone el precio Full guardado en el plan en la opción Full (una vez). */
async function applyPlanFullPrice(plan, deps) {
  if (!(plan.fullPrice > 0) || plan.priceAppliedAt || !plan.fullItemId || !deps.enqueueMlTask) return;
  try {
    await deps.enqueueMlTask({
      kind: 'price_ml',
      itemId: plan.fullItemId,
      variationId: null,
      targetPrice: plan.fullPrice,
      idempotencyKey: `price_ml:${plan.fullItemId}:${plan.fullPrice}`,
      contextJson: JSON.stringify({ sku: `${plan.sku}-FULL`, source: 'manual', productDisplay: 'Precio Full (al activarse Full)' }),
    });
    await deps.updateFullPlan(plan.id, { priceAppliedAt: new Date().toISOString() });
    console.log('[Full] %s: precio Full $%s encolado en %s.', plan.sku, plan.fullPrice, plan.fullItemId);
  } catch (e) {
    console.warn('[Full] %s: no se pudo encolar el precio Full: %s', plan.sku, e.message);
  }
}

/**
 * Revisa los planes abiertos contra el stock del User Product en ML. Con `meli_facility` (la
 * mercadería ya está en Full): `sent` → `active`; `planned` → `needsConfirm` (se avisa, no se toca
 * stock). Devuelve los User Products que cambiaron, para refrescar sus ítems en la foto.
 * Si el plan trae precio Full (`fullPrice`, del asistente) se aplica a la opción Full al activarse,
 * por la Cola ML (queda en el historial de precios). `deps.enqueueMlTask` es opcional.
 * `deps` = `{ token, listFullPlans, updateFullPlan, getUserProductStock, enqueueMlTask? }`.
 */
export async function checkFullActivations(deps) {
  const plans = await deps.listFullPlans({ open: true });
  const changed = new Set();
  const stockByUp = new Map();
  for (const plan of plans) {
    if (!plan.upId) continue;
    if (!stockByUp.has(plan.upId)) {
      stockByUp.set(plan.upId, await deps.getUserProductStock(deps.token, plan.upId).catch(() => null));
    }
    const stock = stockByUp.get(plan.upId);
    if (!stock || !hasFullStockLocation(stock.locations)) continue;
    const inFull = locationQty(stock.locations, 'meli_facility');
    if (plan.status === 'sent') {
      // needsConfirm: no sabemos si ML además descuenta lo recibido del stock propio (no está en su
      // doc). Se avisa para que la usuaria mire el número y lo corrija si quedó de menos.
      await deps.updateFullPlan(plan.id, { status: 'active', activeAt: new Date().toISOString(), needsConfirm: true }, { onlyStatus: ['sent'] });
      console.log('[Full] %s: Full activo (%s u. en el depósito de ML).', plan.sku, inFull);
      await applyPlanFullPrice(plan, deps);
      changed.add(plan.upId);
    } else if (plan.status === 'planned' && !plan.needsConfirm) {
      await deps.updateFullPlan(plan.id, { needsConfirm: true }, { onlyStatus: ['planned'] });
      console.log('[Full] %s: ML ya tiene %s u. en Full y el envío no se registró en el hub: falta confirmar.', plan.sku, inFull);
      await applyPlanFullPrice(plan, deps);
      changed.add(plan.upId);
    }
  }
  return changed;
}

/**
 * "Cancelar envío": finaliza en ML la opción de venta que agregó el asistente (`normalItemId`) y
 * recién entonces marca el plan como cancelado. La original (`fullItemId`, la que posiciona) queda
 * sola y vuelve a ser la publicación normal, sincronizada con TN. Sin finalizarla, el User Product
 * quedaba con dos opciones vendiendo el mismo stock con el mismo SKU (2026-12-08).
 *
 * Con el envío ya `sent` NO se finaliza nada (la opción con envío propio sigue vendiendo lo que no se
 * mandó): solo se cancela el plan.
 * Solo se cierra un ítem que es de verdad la opción agregada: otro ítem que la original, del mismo
 * User Product y sin logística Full. Si ML no contesta o no la cierra, el plan NO se cancela (tira
 * con `status` 502): así se puede reintentar. Una opción ya finalizada (a mano en ML) no se toca.
 * `deps`: `{ token, getItem, closeItem, updateFullPlan, refreshItem }`.
 */
export async function cancelFullPlanWithOption(plan, deps) {
  const fail = (msg) => Object.assign(new Error(msg), { status: 502 });
  let closed = null;
  const id = plan.normalItemId ? String(plan.normalItemId) : null;
  // Solo con el envío todavía planeado: con uno ya enviado la mercadería puede estar yendo a Full, y
  // cerrar la opción con envío propio dejaría el stock propio sin publicación que lo venda.
  if (plan.status === 'planned' && id && id !== String(plan.fullItemId || '')) {
    const item = await deps.getItem(deps.token, id).catch(() => null);
    if (!item) throw fail(`No se pudo leer la opción de venta ${id} en Mercado Libre. No se canceló nada.`);
    const sameUp = !plan.upId || !item.user_product_id || item.user_product_id === plan.upId;
    const isFull = String(item.shipping?.logistic_type || '').toLowerCase() === 'fulfillment';
    if (item.status !== 'closed' && sameUp && !isFull) {
      try {
        await deps.closeItem(deps.token, id);
      } catch (e) {
        throw fail(`Mercado Libre no dejó finalizar la opción de venta ${id} (${e.message}). No se canceló nada.`);
      }
      closed = id;
    }
  }
  const updated = await deps.updateFullPlan(plan.id, { status: 'cancelled', needsConfirm: false }, { onlyStatus: ['planned', 'sent'] });
  if (closed) await deps.refreshItem?.(closed).catch(() => {});
  return { plan: updated, closedItemId: closed };
}
