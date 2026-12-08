/**
 * Lógica de sincronización: al descontar stock en un canal, actualizar el otro.
 * Si la sincronización está activada, se registra cada cambio en la auditoría (Postgres).
 */

import { tokens, getMlToken, addResolution } from '../store.js';
import { getSkuByMlItem, getSkuByTnVariant, getMlItemBySku, getTnVariantBySku, isFullMlItem, isFullOptionMlItem, upHasFullOption, getResolvedSkus } from '../store.js';
import { mlItemIsInFull, mlOrderIsFulfillment, hasFullStockLocation, locationQty } from '../lib/mlFull.js';
import * as ml from '../lib/mercadolibre.js';
import * as tn from '../lib/tiendanube.js';
import { getSyncEnabled, insertAuditLog, insertPriceAudit, attributeStockChangeToSale, getPendingReturnById, setReturnApproved, enqueueMlTask, waitForMlTask, tryClaimOrderProcessing, hasOrderProcessingClaimed } from '../db.js';
import { patchTnStock, patchTnPrice, refreshMlItemInSnapshot, refreshTnProductInSnapshot, readTnSnapshotRow } from './conflictsService.js';
import { rememberPriceWrite, forgetPriceWrite, tnPriceEchoKey } from '../lib/stockEcho.js';
import { markSaleReturned } from './salesService.js';

/**
 * El mapeo SKU↔canal (`store.js`) vive solo en memoria y se llena al correr el análisis de
 * Conflictos/Precio y Stock. Si el backend se reinició y todavía no se visitó esa pantalla,
 * el mapeo está vacío aunque el SKU siga vinculado. Antes de dar por perdido un SKU, se
 * refresca el análisis (getAnalysis, con su propio cache) y se reintenta la resolución.
 */
async function ensureSkuResolved(sku, side) {
  const resolve = () => (side === 'tn' ? getTnVariantBySku(sku) : getMlItemBySku(sku));
  if (resolve()) return;
  try {
    const { getAnalysis } = await import('./conflictsService.js');
    const analysis = await getAnalysis();
    for (const m of analysis.mappings || []) addResolution(m);
  } catch (e) {
    console.error('[Sync] No se pudo refrescar el mapeo SKU→canal:', e.message);
  }
  if (side === 'ml' && !resolve()) await findMlItemForSku(sku);
}

/**
 * Último recurso del lado ML: la foto del catálogo no tiene el SKU (un crawl al que ML no le
 * contestó todo, incidente 2026-12-05), así que se le pregunta a ML directo por `seller_sku` y se
 * meten esas publicaciones en la foto. Una venta de TN nunca tiene que quedarse sin descontar en ML
 * porque a la foto le falte una fila.
 */
async function findMlItemForSku(sku) {
  const s = String(sku || '').trim();
  const sellerId = tokens.mercadolibre?.user_id;
  if (!s || !sellerId) return;
  try {
    const token = await getMlToken();
    if (!token) return;
    const ids = await ml.findItemIdsBySellerSku(token, sellerId, s);
    if (!ids?.length) {
      console.warn(`[Sync] SKU ${s}: no está en la foto y ML no devolvió ninguna publicación con ese SKU${ids === null ? ' (falló la búsqueda)' : ''}.`);
      return;
    }
    for (const id of ids) await refreshMlItemInSnapshot(token, id);
    const { getAnalysis } = await import('./conflictsService.js');
    const analysis = await getAnalysis();
    for (const m of analysis.mappings || []) addResolution(m);
    console.log(`[Sync] SKU ${s}: faltaba en la foto, se buscó en ML por SKU (${ids.join(', ')}) → ${getMlItemBySku(s) ? 'resuelto' : 'sigue sin resolver'}.`);
  } catch (e) {
    console.error(`[Sync] SKU ${s}: la búsqueda en ML por SKU falló:`, e.message);
  }
}

/**
 * true si la línea de una orden de ML es de una publi Full (por la foto del catálogo, el SKU
 * resuelto o el `seller_sku` que trae la orden). No le pega a ML.
 */
export function isFullMlOrderLine(oi) {
  const itemId = oi?.item?.id;
  if (!itemId) return false;
  const variationId = oi?.item?.variation_id ?? oi?.variation_id ?? null;
  // La opción Full de un User Product compartido también vende con envío propio mientras ML no
  // recibe la mercadería: por la publicación no se sabe, lo dice el envío (isFullOptionSale).
  if (isFullOptionMlItem(itemId, variationId)) return false;
  const sku = getSkuByMlItem(itemId, variationId) ?? (oi?.item?.seller_sku ? String(oi.item.seller_sku).trim() : null);
  return isFullMlItem(itemId, variationId, sku);
}

const shipmentLogisticMemo = new Map();

/**
 * Logística del envío de una orden de ML (`fulfillment`, `drop_off`, …), o null si no se pudo saber.
 * Usa la de la orden si la trae; si no, GET /shipments/{id} (memo por envío: no cambia).
 */
export async function orderShipmentLogistic(order, deps = {}) {
  const fromOrder = order?.shipping?.logistic_type ?? order?.shipping?.logistic?.type;
  if (fromOrder) return String(fromOrder).toLowerCase();
  const shipId = order?.shipping?.id;
  if (!shipId) return null;
  if (shipmentLogisticMemo.has(String(shipId))) return shipmentLogisticMemo.get(String(shipId));
  const token = deps.token ?? await getMlToken();
  if (!token) return null;
  const getShipment = deps.getShipment ?? ml.getShipment;
  const ship = await getShipment(token, shipId).catch(() => null);
  const t = ship?.logistic?.type ?? ship?.logistic_type ?? null;
  const out = t ? String(t).toLowerCase() : null;
  if (out) shipmentLogisticMemo.set(String(shipId), out);
  return out;
}

/**
 * Venta de la opción de venta Full de un User Product compartido: ¿salió de Full? (modelo "opción de
 * venta", lib/mlFull.js). Cada venta descuenta del stock de su logística: una de Full no toca TN, una
 * con envío propio sí (del stock que comparte con TN). Devuelve null si la línea no es de una opción
 * Full; si no se puede saber la logística, false (envío propio) y lo avisa en el log: mientras ML no
 * recibe la mercadería es lo que pasa siempre.
 */
export async function isFullOptionSale(order, oi, deps = {}) {
  const itemId = oi?.item?.id;
  const variationId = oi?.item?.variation_id ?? oi?.variation_id ?? null;
  if (!itemId || !isFullOptionMlItem(itemId, variationId)) return null;
  if (mlOrderIsFulfillment(order)) return true;
  const logistic = await orderShipmentLogistic(order, deps);
  if (!logistic) {
    console.warn('[Sync] ML orden %s: no se pudo saber la logística del envío de %s (opción Full); se toma como envío propio.', order?.id, itemId);
    return false;
  }
  return logistic === 'fulfillment';
}

/**
 * Stock propio (`selling_address`) de un ítem de un User Product que ya tiene stock en Full, o null
 * si no aplica (sin User Product, sin Full todavía, o ML no contestó). Antes de que ML reciba la
 * mercadería las opciones comparten un solo stock y vale el `available_quantity` del ítem.
 */
export async function ownStockOfUpItem(token, item) {
  const up = item?.user_product_id;
  // Con el índice vacío (backend recién reiniciado) no se sabe: se le pregunta a ML.
  if (!up || item?.variations?.length || (!upHasFullOption(up) && getResolvedSkus().length > 0)) return null;
  const stock = await ml.getUserProductStock(token, up).catch(() => null);
  if (!stock || !hasFullStockLocation(stock.locations)) return null;
  return locationQty(stock.locations, 'selling_address') ?? 0;
}

/** ID real de la orden ML (order.id); si no vino el payload completo, usa el fallback recibido. */
function resolveMlOrderId(orderPayload, fallback) {
  return String(orderPayload?.id ?? fallback ?? '');
}

/** Nro de venta real (pack_id) de una orden ML; si la orden no forma parte de un pack, ML no trae pack_id y se usa el fallback (el propio order id). */
function resolveMlPackId(orderPayload, fallback) {
  return String(orderPayload?.pack_id ?? fallback ?? '');
}

/** Arma "descripción | variante" desde el ítem de una orden ML (item.title + variation_attributes). */
function mlOrderItemDisplay(oi) {
  const title = oi?.item?.title ?? '';
  const attrs = oi?.item?.variation_attributes ?? [];
  const variantPart = attrs.map(a => `${a.name || a.id || ''}: ${a.value_name || a.value || ''}`).filter(Boolean).join(', ');
  if (!title && !variantPart) return null;
  return variantPart ? `${title} | ${variantPart}` : title;
}

/** Arma "descripción · variante" desde el ítem de una orden TN. */
function tnOrderItemDisplay(item) {
  const name = item?.name || item?.title || '';
  const variant = item?.variant_name || item?.variant || item?.option || '';
  if (!name && !variant) return null;
  return variant ? `${name} · ${variant}` : name;
}

/**
 * Registra en el historial el movimiento que hizo el canal DONDE se vendió.
 *
 * El hub solo escribe el canal espejo (vende ML → descuenta TN), así que hasta acá el historial
 * contaba media historia. Este paso completa la otra mitad, que es la que permite ver si los dos
 * canales quedaron en el mismo número o se desincronizaron.
 *
 * Son dos pasos a propósito:
 *   1) refrescar el ítem/producto en el snapshot → el diff anota el cambio real de stock que hizo
 *      la plataforma (ver `recordStockChanges` en conflictsService). Es un valor OBSERVADO, no el
 *      que suponemos: si ML descontó otra cosa, se ve.
 *   2) atribuirlo a esta venta → la fila deja de ser un "cambio externo" y pasa a decir "Venta ML".
 * Separarlos hace que dé igual el orden de llegada: si el webhook del ítem ya había registrado el
 * cambio, el refresh no encuentra diferencia y el paso 2 igual reetiqueta la fila que ya existía.
 *
 * Cuesta 1 GET por ítem vendido. Es el precio de tener el dato observado en vez de inventado, y las
 * ventas son pocas comparadas con el crawl del catálogo.
 */
async function recordMlSideMovement({ itemId, sku, delta, orderId, packId, saleItemId, productLabel, productDisplay, source }) {
  let refreshed = { ok: false };
  try {
    const accessToken = await getMlToken();
    if (accessToken && itemId) refreshed = await refreshMlItemInSnapshot(accessToken, itemId);
  } catch (e) {
    console.error('[Sync] refreshMlItemInSnapshot:', e.message);
  }
  await finishSideMovement(refreshed, {
    channel: 'mercadolibre', probeId: itemId,
    sku, delta, orderId, packId, saleItemId, productLabel, productDisplay, source,
  });
}

/** Igual que recordMlSideMovement pero del lado de Tienda Nube (ver ahí el porqué de los dos pasos). */
async function recordTnSideMovement({ productId, sku, delta, orderId, saleItemId, productLabel, productDisplay, source }) {
  let refreshed = { ok: false };
  try {
    const { access_token, store_id } = tokens.tiendanube || {};
    if (access_token && productId != null) refreshed = await refreshTnProductInSnapshot(access_token, store_id, productId);
  } catch (e) {
    console.error('[Sync] refreshTnProductInSnapshot:', e.message);
  }
  await finishSideMovement(refreshed, {
    channel: 'tiendanube', probeId: productId,
    sku, delta, orderId, packId: orderId, saleItemId, productLabel, productDisplay, source,
  });
}

/**
 * Atribuye el movimiento a la venta y, si la lectura del canal falló, deja el reintento encolado.
 *
 * Un 429 sostenido de ML (o una caída de TN) no puede significar "esta venta no quedó registrada":
 * sería un agujero silencioso justo en la información que sirve para detectar inconsistencias. La
 * tarea `stock_probe` reintenta la lectura con el backoff de la cola (10s, 40s, 90s…) y, agotados
 * los 5 intentos, queda visible en la tab "Cola ML" con botón Reintentar.
 *
 * Se intenta atribuir SIEMPRE, incluso si la lectura falló: el webhook `items`/`product/updated`
 * del canal puede haber registrado el movimiento antes, y en ese caso ya no hace falta reintentar.
 */
async function finishSideMovement(refreshed, ctx) {
  const { channel, probeId, sku, delta, orderId, packId, saleItemId, productLabel, productDisplay, source } = ctx;
  const attributed = await attributeStockChangeToSale({
    channel, channelSale: channel,
    sku, delta, orderId, packId, saleItemId, productLabel, productDisplay, source,
  }).catch(e => {
    console.error(`[Sync] attributeStockChangeToSale ${channel}:`, e.message);
    return false;
  });

  if (refreshed?.ok || attributed || probeId == null) return;

  const taskId = await enqueueMlTask({
    kind: 'stock_probe',
    itemId: String(probeId),
    contextJson: JSON.stringify({
      probe: { channel, sku, delta, orderId, packId, saleItemId, productLabel, productDisplay, source },
    }),
    idempotencyKey: `stock_probe:${channel}:${orderId ?? ''}:${sku}:${delta}`,
  });
  console.warn(
    '[Sync] No se pudo leer el stock en %s para el SKU %s (venta %s). Encolado para reintentar (taskId %s).',
    channel, sku, orderId, taskId
  );
}

/**
 * Enqueue SKU update en ML y escribe SKU en TN directo.
 * ML va a la cola para garantizar durabilidad (no se pierde si el proceso cae).
 * TN queda directo porque no tiene problema de 429.
 * Devuelve { ml: boolean, tn: boolean, mlTaskId? } — ml=true significa "encolado", no "completado".
 */
export async function persistSkuToChannels(entry) {
  const sku = (entry.sku || '').trim();
  if (!sku) return { ml: false, tn: false };

  let mlTaskId = null;
  let tnOk = false;

  if (entry.mercadolibre?.itemId) {
    const { itemId, variationId } = entry.mercadolibre;
    const idKey = `sku_ml:${itemId}:${variationId || 'item'}`;
    mlTaskId = await enqueueMlTask({
      kind: 'sku_ml',
      itemId,
      variationId: variationId || null,
      targetSku: sku,
      idempotencyKey: idKey,
    });
  }

  if (entry.tiendanube?.productId != null && entry.tiendanube?.variantId != null && tokens.tiendanube?.access_token) {
    tnOk = await tn.updateVariantSku(
      tokens.tiendanube.access_token,
      tokens.tiendanube.store_id,
      entry.tiendanube.productId,
      entry.tiendanube.variantId,
      sku
    );
  }

  return { ml: !!mlTaskId, tn: tnOk, mlTaskId: mlTaskId ?? undefined };
}

/**
 * Lee el stock actual de una variante en TN, o null si no se pudo leer. La diferencia importa:
 * 0 es un stock, null es "no sabemos" — y con null no se puede decidir nada sobre el stock.
 */
async function readTnVariantStock(productId, variantId) {
  const storeId = tokens.tiendanube?.store_id;
  const res = await fetch(
    `https://api.tiendanube.com/v1/${storeId}/products/${productId}/variants/${variantId}`,
    {
      headers: {
        Authentication: `bearer ${tokens.tiendanube.access_token}`,
        'User-Agent': 'ZonacuadernoSync/1.0'
      }
    }
  );
  if (!res.ok) return null;
  const variant = await res.json();
  return variant.stock ?? variant.inventory_levels?.[0]?.stock ?? 0;
}

/** Descontar stock en Tienda Nube para el SKU dado. Devuelve { ok, stockBefore, stockAfter }. */
export async function deductStockTiendaNube(sku, quantity) {
  await ensureSkuResolved(sku, 'tn');
  const tnVariant = getTnVariantBySku(sku);
  if (!tnVariant?.productId || !tokens.tiendanube?.access_token) return { ok: false };
  const { productId, variantId } = tnVariant;
  const storeId = tokens.tiendanube.store_id;
  const stockBefore = await readTnVariantStock(productId, variantId);
  if (stockBefore == null) return { ok: false };
  const newStock = Math.max(0, stockBefore - quantity);
  const ok = await tn.updateVariantStock(
    tokens.tiendanube.access_token,
    storeId,
    productId,
    variantId,
    newStock
  );
  if (ok) await patchTnStock(productId, variantId, newStock).catch(e => console.error('[Sync] patchTnStock:', e.message));
  return { ok, stockBefore, stockAfter: newStock };
}

/**
 * Descuenta stock en ML encolando la tarea en Postgres.
 * target_qty es negativo (delta relativo). El worker hace GET → computa → PUT.
 * auditCtx: datos para insertAuditLog que el worker ejecuta al completar.
 * Devuelve { ok, queued: true, taskId } — ok=true significa "encolado con éxito".
 */
export async function deductStockMercadoLibre(sku, quantity, auditCtx = null) {
  await ensureSkuResolved(sku, 'ml');
  const mlItem = getMlItemBySku(sku);
  if (!mlItem?.itemId) return { ok: false };
  const { itemId, variationId: rawVid } = mlItem;
  const variationId = rawVid != null && rawVid !== '' ? String(rawVid) : null;
  const delta = -Math.max(0, Math.floor(quantity));
  const taskId = await enqueueMlTask({
    kind: 'stock_ml',
    itemId,
    variationId,
    targetQty: delta,
    contextJson: auditCtx ? JSON.stringify({ audit: auditCtx }) : null,
    idempotencyKey: null, // sin idempotency — cada deducción es un evento único
  });
  if (!taskId) return { ok: false };
  return { ok: true, queued: true, taskId };
}

/** Restaurar stock en Tienda Nube (sumar cantidad). Devuelve { ok, stockBefore, stockAfter }. */
export async function restoreStockTiendaNube(sku, quantity) {
  await ensureSkuResolved(sku, 'tn');
  const tnVariant = getTnVariantBySku(sku);
  if (!tnVariant?.productId || !tokens.tiendanube?.access_token) return { ok: false };
  const { productId, variantId } = tnVariant;
  const storeId = tokens.tiendanube.store_id;
  const stockBefore = await readTnVariantStock(productId, variantId);
  if (stockBefore == null) return { ok: false };
  const newStock = stockBefore + Math.max(0, Math.floor(quantity));
  const ok = await tn.updateVariantStock(
    tokens.tiendanube.access_token,
    storeId,
    productId,
    variantId,
    newStock
  );
  if (ok) await patchTnStock(productId, variantId, newStock).catch(e => console.error('[Sync] patchTnStock:', e.message));
  return { ok, stockBefore, stockAfter: newStock };
}

/**
 * Restaura stock en ML encolando la tarea en Postgres.
 * target_qty es positivo (delta relativo). El worker hace GET → computa → PUT.
 * Devuelve { ok, queued: true, taskId }.
 */
export async function restoreStockMercadoLibre(sku, quantity, auditCtx = null) {
  await ensureSkuResolved(sku, 'ml');
  const mlItem = getMlItemBySku(sku);
  if (!mlItem?.itemId) return { ok: false };
  const { itemId, variationId: rawVid } = mlItem;
  const variationId = rawVid != null && rawVid !== '' ? String(rawVid) : null;
  const delta = Math.max(0, Math.floor(quantity));
  const taskId = await enqueueMlTask({
    kind: 'stock_ml',
    itemId,
    variationId,
    targetQty: delta,
    contextJson: auditCtx ? JSON.stringify({ audit: auditCtx }) : null,
    idempotencyKey: null,
  });
  if (!taskId) return { ok: false };
  return { ok: true, queued: true, taskId };
}

/**
 * Revierte un registro del historial, deshaciendo el movimiento original según su dirección:
 * si el movimiento original sumó stock (ej. cancelación que restauró stock), revertir lo
 * descuenta; si el movimiento original lo descontó (ej. venta), revertir lo vuelve a sumar.
 * @param {{ sku: string, quantity: number, updatedChannel: string, stockBefore?: number, stockAfter?: number }} row - fila del audit
 * @returns {{ ok: boolean, error?: string }}
 */
export async function revertSyncAudit(row) {
  const sku = (row.sku || '').trim();
  const quantity = Math.max(0, Number(row.quantity) || 0);
  const channel = (row.updatedChannel || '').toLowerCase();
  if (!sku || quantity <= 0) return { ok: false, error: 'SKU o cantidad inválidos' };
  const stockIncreased = Number(row.stockAfter) > Number(row.stockBefore);
  const action = stockIncreased ? 'descontar' : 'restaurar';
  if (channel === 'tiendanube') {
    const out = stockIncreased
      ? await deductStockTiendaNube(sku, quantity)
      : await restoreStockTiendaNube(sku, quantity);
    return { ok: out.ok, error: out.ok ? undefined : `No se pudo ${action} stock en Tienda Nube (revisá que el SKU siga vinculado)` };
  }
  if (channel === 'mercadolibre') {
    const out = stockIncreased
      ? await deductStockMercadoLibre(sku, quantity)
      : await restoreStockMercadoLibre(sku, quantity);
    // La actualización en ML se encola y la aplica el worker en segundo plano; esperamos a que
    // termine antes de marcar el registro como revertido (si no, el historial diría "revertido"
    // sin que el stock en ML se haya actualizado todavía).
    if (out.ok && out.queued && out.taskId) {
      const status = await waitForMlTask(out.taskId);
      if (status?.status === 'failed') {
        return { ok: false, error: status.lastError || `No se pudo ${action} stock en Mercado Libre (la tarea encolada falló).` };
      }
    }
    return { ok: out.ok, error: out.ok ? undefined : `No se pudo ${action} stock en Mercado Libre (revisá que el SKU siga vinculado)` };
  }
  return { ok: false, error: 'Canal no reconocido' };
}

/** Dado un item_id (y opcional variation_id) de ML, encontrar SKU y descontar en TN. orderId = nro de venta (pack_id); saleOrderId opcional = nro de orden (order id del pack). Usa mapeo Conflictos, luego seller_sku del ítem en la orden, luego GET item ML. */
export async function onMercadoLibreOrderPaid(orderItems, orderId = '', orderPayload = null, saleOrderId = null) {
  const enabled = await getSyncEnabled();
  if (!enabled) {
    console.warn('[Sync] ML orden %s: sincronización desactivada, no se descuenta.', orderId);
    return [];
  }
  const realOrderId = resolveMlOrderId(orderPayload, saleOrderId ?? orderId);
  const packId = resolveMlPackId(orderPayload, orderId);
  const results = [];
  for (const oi of orderItems) {
    const itemId = oi?.item?.id;
    const variationId = oi?.item?.variation_id ?? oi?.variation_id;
    const quantity = oi?.quantity ?? 1;
    if (!itemId) continue;
    let sku = getSkuByMlItem(itemId, variationId);
    if (!sku && oi?.item?.seller_sku) sku = String(oi.item.seller_sku).trim() || null;
    let fetchedFull = false;
    if (!sku) {
      const accessToken = await getMlToken();
      if (accessToken) {
        const item = await ml.getItem(accessToken, itemId);
        sku = item ? ml.extractSkuFromItem(item) : null;
        let v = null;
        if (item?.variations?.length && variationId) {
          v = item.variations.find(vr => String(vr.id) === String(variationId)) ?? null;
          if (v?.seller_sku) sku = v.seller_sku;
        }
        fetchedFull = mlItemIsInFull(item, v, sku);
      }
    }
    if (!sku) {
      console.warn('[Sync] ML orden %s: ítem %s sin SKU (mapeo, order_item.seller_sku y GET item).', orderId, itemId);
      continue;
    }
    // Opción Full de un User Product compartido: decide el envío (Full no toca TN; envío propio sí).
    const optionFull = await isFullOptionSale(orderPayload, oi);
    if (optionFull === true) fetchedFull = true;
    // Venta de una publi Full (o de la que se está preparando para Full): tiene su propio stock,
    // no se espeja en TN. Se registra el movimiento de ML igual, para que el historial lo muestre.
    if (fetchedFull || mlOrderIsFulfillment(orderPayload) || (optionFull === null && isFullMlItem(itemId, variationId, sku))) {
      console.log('[Sync] ML orden %s: ítem %s SKU=%s es de una publi Full, no se toca TN.', orderId, itemId, sku);
      results.push({ itemId, variationId, sku, quantity, ok: true, full: true });
      await recordMlSideMovement({
        itemId,
        sku,
        delta: -quantity,
        orderId: realOrderId,
        packId,
        saleItemId: variationId ? `${itemId}:${variationId}` : String(itemId),
        productLabel: 'Venta ML Full',
        productDisplay: mlOrderItemDisplay(oi),
      });
      continue;
    }
    const out = await deductStockTiendaNube(sku, quantity);
    results.push({ itemId, variationId, sku, quantity, ...out });
    if (!out.ok) {
      console.warn('[Sync] ML orden %s: ítem %s SKU=%s — descuento en TN falló (variante no en TN o API).', orderId, itemId, sku);
    }
    // El descuento que hizo ML se registra pase lo que pase con TN: si el espejo falló, el
    // historial tiene que mostrar el movimiento de ML solo — esa es la desincronización.
    await recordMlSideMovement({
      itemId,
      sku,
      delta: -quantity,
      orderId: realOrderId,
      packId,
      saleItemId: variationId ? `${itemId}:${variationId}` : String(itemId),
      productLabel: 'Venta ML',
      productDisplay: mlOrderItemDisplay(oi),
    });
    if (out.ok && out.stockBefore !== undefined) {
      const saleItemId = saleOrderId != null ? String(saleOrderId) : (orderItems.length > 1 && oi.id != null && oi.id !== '' ? String(oi.id) : null);
      await insertAuditLog({
        channelSale: 'mercadolibre',
        orderId: realOrderId,
        packId,
        saleItemId,
        sku,
        productLabel: 'Venta ML',
        productDisplay: mlOrderItemDisplay(oi),
        quantity,
        updatedChannel: 'tiendanube',
        stockBefore: out.stockBefore,
        stockAfter: out.stockAfter ?? out.stockBefore - quantity,
        notificationPayload: orderPayload
      });
    }
  }
  return results;
}

/** Dado variant_id de TN, encontrar SKU y descontar en ML. Solo si sync está activada. orderPayload = respuesta getOrder TN (opcional, para guardar en audit). */
export async function onTiendaNubeOrderPaid(orderItems, orderId = '', orderPayload = null) {
  const enabled = await getSyncEnabled();
  if (!enabled) {
    console.warn('[Sync] TN orden %s: sincronización desactivada, no se descuenta stock en ML.', orderId);
    return [];
  }
  const results = [];
  for (const item of orderItems) {
    const variantId = item.variant_id ?? item.id;
    const quantity = item.quantity ?? 1;
    if (variantId == null) {
      console.warn('[Sync] TN orden %s: ítem sin variant_id', orderId);
      continue;
    }
    const sku = getSkuByTnVariant(variantId) || (item.sku ? String(item.sku).trim() : null);
    if (!sku) {
      console.warn('[Sync] TN orden %s: variante %s no tiene SKU en el mapeo (¿producto vinculado en Conflictos?).', orderId, variantId);
      continue;
    }
    const productId = item.product_id ?? item.productId;
    const saleItemId = productId != null ? `${productId}:${variantId}` : String(variantId);
    const auditCtx = {
      channelSale: 'tiendanube',
      orderId: String(orderId),
      saleItemId,
      sku,
      productLabel: 'Venta TN',
      productDisplay: tnOrderItemDisplay(item),
      quantity,
      updatedChannel: 'mercadolibre',
      notificationPayload: orderPayload,
    };
    const out = await deductStockMercadoLibre(sku, quantity, auditCtx);
    results.push({ variantId, sku, quantity, ...out });
    // El descuento que hizo TN (el canal donde se vendió) es el otro lado del historial.
    await recordTnSideMovement({
      productId,
      sku,
      delta: -quantity,
      orderId: String(orderId),
      saleItemId,
      productLabel: 'Venta TN',
      productDisplay: tnOrderItemDisplay(item),
    });
    if (out.ok) {
      console.log('[Sync] TN orden %s: SKU %s encolado en ML (taskId %s)', orderId, sku, out.taskId);
    } else {
      console.error('[Sync] TN orden %s: no se pudo encolar stock en ML para SKU %s', orderId, sku);
    }
  }
  return results;
}

/** Clave de un ítem de orden ML (ítem + variación) para cruzar el plan del espejo con los order_items. */
const mirrorKey = (itemId, variationId) => `${itemId}|${variationId ?? ''}`;

/**
 * Arma el espejo de una cancelación de ML: por cada ítem, cuánto stock tiene AHORA ML y cuánto TN.
 *
 * Los dos números son el insumo de `onMercadoLibreOrderCancelled`, que iguala TN al de ML en vez
 * de sumarle la cantidad cancelada a ciegas. Se leen acá, antes de tocar nada, porque si falta
 * alguno no hay espejo posible y el llamador prefiere reintentar (ML devolviendo 429 no es
 * información sobre el stock) antes que decidir sin datos.
 *
 * Los ítems sin SKU o que no están en Tienda Nube se saltean: no hay nada que espejar, igual que
 * antes no había nada que restaurar.
 *
 * @returns {{ ok: true, items: object[] } | { ok: false, reason: string }}
 */
export async function planMlCancellationMirror(orderItems, accessToken = null, order = null) {
  const token = accessToken || await getMlToken();
  if (!token) return { ok: false, reason: 'sin token de ML para leer el stock' };

  const items = [];
  for (const oi of orderItems ?? []) {
    const itemId = oi?.item?.id;
    if (!itemId) continue;
    const variationId = oi?.item?.variation_id ?? oi?.variation_id ?? null;
    const quantity = oi?.quantity ?? 1;

    const item = await ml.getItem(token, itemId);
    if (!item) return { ok: false, reason: `no se pudo leer el ítem ${itemId} en ML` };

    let variation = null;
    if (variationId && item.variations?.length) {
      variation = item.variations.find(v => String(v.id) === String(variationId)) ?? null;
      if (!variation) return { ok: false, reason: `la variación ${variationId} ya no está en el ítem ${itemId}` };
    }
    // Opción Full de un User Product compartido: una venta que salió de Full la repone ML en su
    // depósito y TN nunca se descontó por ella.
    const optionFull = await isFullOptionSale(order, oi, { token });
    if (optionFull === true) {
      console.log('[Sync] Espejo: ítem %s es la opción Full y la venta salió de Full, no se toca TN.', itemId);
      continue;
    }
    // Con stock en Full, el `available_quantity` del ítem no es el propio: vale el del depósito.
    const ownUp = variation ? null : await ownStockOfUpItem(token, item);
    const mlStock = ownUp ?? (variation ? variation.available_quantity : item.available_quantity) ?? null;
    if (mlStock == null) return { ok: false, reason: `el ítem ${itemId} no informa stock en ML` };

    const sku = getSkuByMlItem(itemId, variationId)
      || (variation?.seller_sku ? String(variation.seller_sku).trim() : null)
      || (oi?.item?.seller_sku ? String(oi.item.seller_sku).trim() : null)
      || ml.extractSkuFromItem(item);
    if (!sku) {
      console.warn('[Sync] Espejo: ítem %s de la orden cancelada no tiene SKU, se saltea.', itemId);
      continue;
    }
    // Publi Full: ML repone en su publicación (o en su depósito); TN nunca se descontó por ella.
    if (mlItemIsInFull(item, variation, sku) || (optionFull === null && isFullMlItem(itemId, variationId, sku))) {
      console.log('[Sync] Espejo: ítem %s (SKU %s) es de una publi Full, no se toca TN.', itemId, sku);
      continue;
    }

    await ensureSkuResolved(sku, 'tn');
    const tnVariant = getTnVariantBySku(sku);
    if (!tnVariant?.productId || !tokens.tiendanube?.access_token) {
      console.warn('[Sync] Espejo: SKU %s no está vinculado en Tienda Nube, se saltea.', sku);
      continue;
    }
    const tnStock = await readTnVariantStock(tnVariant.productId, tnVariant.variantId);
    if (tnStock == null) return { ok: false, reason: `no se pudo leer el stock de ${sku} en Tienda Nube` };

    items.push({
      itemId,
      variationId,
      quantity,
      sku,
      mlStock,
      tnStock,
      productId: tnVariant.productId,
      variantId: tnVariant.variantId,
    });
  }
  return { ok: true, items };
}

/**
 * Orden ML cancelada: iguala el stock de Tienda Nube al que tiene Mercado Libre (espejo).
 *
 * ML es la fuente de verdad de su propio stock. Si devolvió la unidad a la publicación, TN tiene
 * que quedar en ese mismo número; si NO la devolvió —la cancelaste vos porque el producto no
 * estaba, la mercadería nunca volvió— sumar en TN inventa stock que no existe y desalinea los dos
 * canales. Por eso el espejo solo escribe cuando ML efectivamente sumó de su lado, y los ítems
 * donde no lo hizo se devuelven con `mlNotRestored` para que el llamador los deje como devolución
 * pendiente de confirmar (así, además, la usuaria se entera).
 *
 * @param {object} plan - salida de planMlCancellationMirror, con los dos stocks ya leídos.
 */
export async function onMercadoLibreOrderCancelled(orderItems, orderId = '', orderPayload = null, plan = null) {
  const enabled = await getSyncEnabled();
  if (!enabled) return [];
  if (!plan?.ok) {
    console.warn('[Sync] ML cancelación %s: sin espejo de stock, no se toca Tienda Nube.', orderId);
    return [];
  }
  const realOrderId = resolveMlOrderId(orderPayload, orderId);
  const packId = resolveMlPackId(orderPayload, orderId);
  const planByKey = new Map(plan.items.map(p => [mirrorKey(p.itemId, p.variationId), p]));
  const results = [];

  for (const oi of orderItems) {
    const itemId = oi?.item?.id;
    if (!itemId) continue;
    const variationId = oi?.item?.variation_id ?? oi?.variation_id ?? null;
    const planned = planByKey.get(mirrorKey(itemId, variationId));
    if (!planned) continue;
    const { sku, quantity, mlStock, tnStock } = planned;

    if (mlStock <= tnStock) {
      console.warn(
        '[Sync] ML cancelación %s: SKU %s — ML quedó en %s y TN en %s. ML no sumó stock de su lado, no se toca TN.',
        orderId, sku, mlStock, tnStock
      );
      results.push({ itemId, variationId, sku, quantity, ok: false, mlNotRestored: true, mlStock, tnStock });
      continue;
    }
    // Llegar hasta acá ya confirma que ML restauró de su lado (mlStock > tnStock, chequeado
    // arriba): se registra ese movimiento independientemente de si el espejo en TN sale bien.
    await recordMlSideMovement({
      itemId,
      sku,
      delta: quantity,
      orderId: realOrderId,
      packId,
      saleItemId: variationId ? `${itemId}:${variationId}` : String(itemId),
      productLabel: 'Cancelación ML',
      productDisplay: mlOrderItemDisplay(oi),
      source: 'cancelacion',
    });

    // updateVariantStock lanza si TN rechaza: lo contenemos por ítem para que un producto que
    // falla no se lleve puestos a los demás (ni al alta de las devoluciones pendientes de abajo).
    let ok = false;
    try {
      ok = await tn.updateVariantStock(
        tokens.tiendanube.access_token,
        tokens.tiendanube.store_id,
        planned.productId,
        planned.variantId,
        mlStock
      );
    } catch (e) {
      console.error('[Sync] ML cancelación %s: SKU %s — error escribiendo stock en TN: %s', orderId, sku, e.message);
    }
    results.push({ itemId, variationId, sku, quantity, ok, mlStock, tnStock, stockBefore: tnStock, stockAfter: mlStock });
    if (!ok) {
      console.warn('[Sync] ML cancelación %s: SKU %s — no se pudo escribir el stock en Tienda Nube.', orderId, sku);
      continue;
    }
    await patchTnStock(planned.productId, planned.variantId, mlStock)
      .catch(e => console.error('[Sync] patchTnStock:', e.message));

    const saleItemId = orderItems.length > 1 && oi.id != null && oi.id !== '' ? String(oi.id) : null;
    await insertAuditLog({
      source: 'cancelacion',
      channelSale: 'mercadolibre',
      orderId: realOrderId,
      packId,
      saleItemId,
      sku,
      productLabel: 'Cancelación ML',
      productDisplay: mlOrderItemDisplay(oi),
      quantity,
      updatedChannel: 'tiendanube',
      stockBefore: tnStock,
      stockAfter: mlStock,
      notificationPayload: orderPayload
    });
  }
  return results;
}

/** Orden TN cancelada: restaurar stock en ML por cada producto. Solo si sync está activada. orderPayload = respuesta getOrder TN (opcional). */
export async function onTiendaNubeOrderCancelled(orderItems, orderId = '', orderPayload = null) {
  const enabled = await getSyncEnabled();
  if (!enabled) return [];
  const results = [];
  for (const item of orderItems) {
    const variantId = item.variant_id ?? item.id;
    const quantity = item.quantity ?? 1;
    if (variantId == null) continue;
    const sku = getSkuByTnVariant(variantId) || (item.sku ? String(item.sku).trim() : null);
    if (!sku) continue;
    const productId = item.product_id ?? item.productId;
    const saleItemId = productId != null ? `${productId}:${variantId}` : String(variantId);
    const auditCtx = {
      source: 'cancelacion',
      channelSale: 'tiendanube',
      orderId: String(orderId),
      saleItemId,
      sku,
      productLabel: 'Cancelación TN',
      productDisplay: tnOrderItemDisplay(item),
      quantity,
      updatedChannel: 'mercadolibre',
      notificationPayload: orderPayload,
    };
    const out = await restoreStockMercadoLibre(sku, quantity, auditCtx);
    results.push({ variantId, sku, quantity, ...out });
    // TN restituye el stock al cancelar solo si la orden se canceló con reposición; si no lo hizo,
    // el diff no encuentra nada y no se registra nada.
    await recordTnSideMovement({
      productId,
      sku,
      delta: quantity,
      orderId: String(orderId),
      saleItemId,
      productLabel: 'Cancelación TN',
      productDisplay: tnOrderItemDisplay(item),
      source: 'cancelacion',
    });
    if (out.ok) {
      console.log('[Sync] TN cancelación %s: SKU %s encolado en ML (taskId %s)', orderId, sku, out.taskId);
    }
  }
  return results;
}

/** Sincronizar precios: llevar precio de ML al ítem TN con el mismo SKU (o viceversa). */
export async function syncPricesForSku(sku) {
  const mlIds = getMlItemBySku(sku);
  const tnIds = getTnVariantBySku(sku);
  if (!mlIds?.itemId || !tnIds || !tokens.tiendanube?.access_token) return { ml: false, tn: false };
  const mlToken = await getMlToken();
  if (!mlToken) return { ml: false, tn: false };
  const item = await ml.getItem(mlToken, mlIds.itemId);
  const priceML = item?.price ?? 0;
  if (priceML <= 0) return { ml: false, tn: false };
  // Valor previo y eco ANTES de escribir (ver readTnSnapshotRow / stockEcho.js): el webhook
  // `product/updated` puede mover la foto antes de que la miremos, y no tiene que registrar
  // este cambio como "Cambio en TN".
  const before = await readTnSnapshotRow(tnIds.productId, tnIds.variantId).catch(e => {
    console.error('[Sync] readTnSnapshotRow:', e.message);
    return null;
  });
  const echoKey = tnPriceEchoKey(tnIds.productId, tnIds.variantId);
  rememberPriceWrite(echoKey, priceML);
  let tnOk;
  try {
    tnOk = await tn.updateVariantPrice(
      tokens.tiendanube.access_token,
      tokens.tiendanube.store_id,
      tnIds.productId,
      tnIds.variantId,
      priceML
    );
  } catch (e) {
    forgetPriceWrite(echoKey);
    throw e;
  }
  if (!tnOk) {
    forgetPriceWrite(echoKey);
    return { ml: true, tn: false };
  }
  await patchTnPrice(tnIds.productId, tnIds.variantId, priceML, false).catch(e => console.error('[Sync] patchTnPrice:', e.message));
  // Historial: solo si TN efectivamente cambió (el botón recorre TODOS los SKUs; la mayoría ya
  // estará igual y no es un cambio).
  if (before?.price !== priceML) {
    await insertPriceAudit({
      sku,
      channel: 'tiendanube',
      priceBefore: before?.price ?? null,
      priceAfter: priceML,
      source: 'sync',
      productLabel: 'Sincronizar precios',
    }).catch(e => console.error('[Sync] insertPriceAudit:', e.message));
  }
  return { ml: true, tn: true };
}

/**
 * Aprobar una devolución pendiente: restaura stock en ML y en TN para ese SKU/cantidad.
 * Devuelve { ok, error?, mlRestored, tnRestored }.
 */
export async function approvePendingReturn(returnId) {
  const row = await getPendingReturnById(returnId);
  if (!row || row.status !== 'pending') return { ok: false, error: 'Devolución no encontrada o ya aprobada' };

  // Si el webhook de cancelación ya restauró el stock de esta orden automáticamente (operación
  // 'restore'), aprobar la devolución lo sumaría por segunda vez. La marca que deja este flujo es
  // 'return_restore' justamente para no bloquearse a sí mismo cuando una orden tiene varios ítems.
  const claimOrderId = String(row.saleOrderId || row.orderId || '');
  if (claimOrderId && await hasOrderProcessingClaimed('mercadolibre', claimOrderId, 'restore')) {
    return {
      ok: false,
      error: 'El stock de esta venta ya se había restaurado automáticamente al cancelarse la orden. Revisá el historial antes de volver a sumarlo.'
    };
  }

  let sku = (row.sku || '').trim() || null;
  if (!sku) {
    sku = getSkuByMlItem(row.itemId, row.variationId);
    if (!sku) {
      const accessToken = await getMlToken();
      if (accessToken) {
        const item = await ml.getItem(accessToken, row.itemId);
        if (item) sku = ml.extractSkuFromItem(item);
        if (!sku && item?.variations?.length && row.variationId) {
          const v = item.variations.find(vr => String(vr.id ?? vr.id_plain) === String(row.variationId));
          if (v?.seller_sku) sku = v.seller_sku;
        }
      }
    }
  }
  if (!sku) return { ok: false, error: 'No se pudo obtener el SKU del ítem' };

  const quantity = Math.max(1, Number(row.quantity) || 1);
  let mlRestored = false;
  let tnRestored = false;

  try {
    const saleItemId = row.variationId ? `${row.itemId}:${row.variationId}` : String(row.itemId);
    const auditCtx = {
      source: 'devolucion',
      channelSale: 'mercadolibre',
      orderId: String(row.orderId),
      saleItemId,
      sku,
      productLabel: 'Devolución aprobada',
      productDisplay: row.productLabel ?? null,
      quantity,
      updatedChannel: 'mercadolibre',
    };
    const outMl = await restoreStockMercadoLibre(sku, quantity, auditCtx);
    mlRestored = outMl.ok;
  } catch (e) {
    console.error('approvePendingReturn ML:', e);
  }

  try {
    const outTn = await restoreStockTiendaNube(sku, quantity);
    tnRestored = outTn.ok;
    if (outTn.ok && outTn.stockBefore !== undefined) {
      const saleItemId = row.variationId ? `${row.itemId}:${row.variationId}` : String(row.itemId);
      await insertAuditLog({
        source: 'devolucion',
        channelSale: 'mercadolibre',
        orderId: String(row.orderId),
        saleItemId,
        sku,
        productLabel: 'Devolución aprobada',
        productDisplay: row.productLabel ?? null,
        quantity,
        updatedChannel: 'tiendanube',
        stockBefore: outTn.stockBefore,
        stockAfter: outTn.stockAfter ?? outTn.stockBefore + quantity,
      });
    }
  } catch (e) {
    console.error('approvePendingReturn TN:', e);
  }

  if (mlRestored || tnRestored) {
    await setReturnApproved(returnId);
    // Marca para que el webhook de cancelación no vuelva a restaurar ni recree la devolución
    // pendiente si ML reenvía la notificación de esta orden más tarde.
    if (claimOrderId) await tryClaimOrderProcessing('mercadolibre', claimOrderId, 'return_restore');
    // Dashboard de ventas: en este camino ML no cancela la orden (sigue 'paid'), así que
    // classifyOrder no la reclasifica sola — el paso a 'devuelta' es este evento explícito.
    if (claimOrderId) markSaleReturned(claimOrderId).catch((e) => console.warn('[Ventas] markSaleReturned:', e.message));
    return { ok: true, mlRestored, tnRestored };
  }
  return { ok: false, error: 'No se pudo restaurar el stock en ninguna plataforma', mlRestored, tnRestored };
}
