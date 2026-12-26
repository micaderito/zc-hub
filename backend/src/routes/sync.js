import { Router } from 'express';
import { syncPricesForSku, approvePendingReturn, revertSyncAudit, isFullSale } from '../services/syncService.js';
import { getResolvedSkus, getSkuByMlItem, getMlToken, tokens } from '../store.js';
import * as ml from '../lib/mercadolibre.js';
import * as tn from '../lib/tiendanube.js';
import { mlLimiterStats } from '../lib/mlLimiter.js';
import { getSyncEnabled, setSyncEnabled, getAuditLog, getStockHistoryBySku, getAuditRowById, setAuditReverted, hasDatabase, getPendingReturns, insertPendingReturn, hasPendingReturnForClaimItem, hasPendingReturnForOrderItem, setReturnDismissed, releaseOrderProcessingClaim, getPendingMlTasks, getActiveMlTasks, retryMlTask, deleteMlTask, waitForMlTask } from '../db.js';
import { onMercadoLibreOrderPaid, onTiendaNubeOrderPaid, isOrderLogisticKnown } from '../services/syncService.js';

export const syncRoutes = Router();

/** Volver a registrar webhooks de Tienda Nube (order/paid, order/cancelled, etc.). Útil cuando cambia la URL de ngrok. */
syncRoutes.post('/register-webhooks', async (_, res) => {
  const baseUrl = process.env.WEBHOOK_BASE_URL;
  if (!baseUrl) return res.status(400).json({ error: 'WEBHOOK_BASE_URL no configurada en .env' });
  const { access_token, store_id } = tokens.tiendanube || {};
  if (!access_token || !store_id) return res.status(401).json({ error: 'Tienda Nube no conectada' });
  try {
    const created = await tn.registerOrderWebhooks(access_token, store_id, baseUrl);
    res.json({ ok: true, registered: created.length, created });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** Estado de la sincronización de stock y si hay base de datos configurada. */
syncRoutes.get('/config', async (_, res) => {
  try {
    const enabled = await getSyncEnabled();
    const hasDb = hasDatabase();
    res.json({ enabled, hasDatabase: hasDb });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** Activar o desactivar la sincronización de stock al vender en ML o TN. */
syncRoutes.patch('/config', async (req, res) => {
  if (!hasDatabase()) {
    return res.status(503).json({ error: 'No hay base de datos configurada. Agregá DATABASE_URL en .env (ej. Supabase).' });
  }
  const enabled = req.body?.enabled === true;
  try {
    await setSyncEnabled(enabled);
    res.json({ enabled });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** Reintentar sincronización por nro de venta, probando ambos canales (el usuario no sabe de cuál es).
 * ML: 1) GET /packs/:packId; si no hay pack, GET /orders/:id (por si es order id).
 *     2) Por cada orders[].id → GET /orders/:orderId → { order_items: [...], pack_id, ... }
 *     3) onMercadoLibreOrderPaid(items, packId, order) → descuenta en TN y crea sync_audit.
 * TN: si no se encontró como venta de ML, se busca por order.number (findOrderByNumber) y se
 *     descuenta en ML vía onTiendaNubeOrderPaid.
 */
syncRoutes.post('/reprocess-order', async (req, res) => {
  const rawPackId = (req.body?.packId ?? req.body?.orderId ?? '').trim();
  const packId = rawPackId.replace(/\D/g, '') || rawPackId;
  if (!packId) return res.status(400).json({ error: 'El nro de venta es requerido (el que ves en la app de ML o en Tienda Nube).' });
  if (!hasDatabase()) return res.status(503).json({ error: 'Base de datos no configurada' });
  try {
    const syncEnabled = await getSyncEnabled();
    if (!syncEnabled) {
      return res.status(400).json({
        error: 'Sincronización desactivada. Activá el switch «Sincronización de stock» en esta página y volvé a intentar.'
      });
    }

    let totalSynced = 0;
    let foundInAnyChannel = false;

    const accessToken = await getMlToken();
    if (accessToken) {
      let pack = await ml.getPack(accessToken, packId);
      let ordersList = pack?.orders ?? pack?.data?.orders ?? (Array.isArray(pack?.data) ? pack.data : []);
      if (!pack || !Array.isArray(ordersList) || ordersList.length === 0) {
        const singleOrder = await ml.getOrder(accessToken, packId);
        if (singleOrder?.order_items?.length) {
          ordersList = [{ id: singleOrder.id ?? packId }];
        }
      }
      if (Array.isArray(ordersList) && ordersList.length > 0) {
        foundInAnyChannel = true;
        const orders = [];
        for (const o of ordersList) {
          const orderId = String(o?.id ?? o);
          if (!orderId) continue;
          const order = await ml.getOrder(accessToken, orderId);
          // Antes de tocar nada: sin saber si la despacha Full se podría descontar TN de más.
          if (order?.order_items?.length && !(await isOrderLogisticKnown(order, { token: accessToken }))) {
            return res.status(503).json({ error: 'Mercado Libre no contestó quién despacha esta venta. No se tocó el stock; probá de nuevo en unos minutos.' });
          }
          orders.push({ orderId, order });
        }
        for (const { orderId, order } of orders) {
          await releaseOrderProcessingClaim('mercadolibre', orderId, 'deduct');
          if (!order?.order_items?.length) continue;
          // onMercadoLibreOrderPaid ya resuelve el SKU de cada ítem (mapeo → order_item.seller_sku → GET item);
          // no duplicar esa resolución acá para no pegarle dos veces a la API de ML por el mismo ítem.
          const results = await onMercadoLibreOrderPaid(order.order_items, packId, order, order.id);
          totalSynced += results.length;
        }
      }
    }

    if (!foundInAnyChannel && tokens.tiendanube?.access_token) {
      const order = await tn.findOrderByNumber(tokens.tiendanube.access_token, tokens.tiendanube.store_id, packId);
      if (order) {
        foundInAnyChannel = true;
        const orderNumber = String(order.number ?? order.id ?? packId);
        await releaseOrderProcessingClaim('tiendanube', String(order.id), 'deduct');
        const results = await onTiendaNubeOrderPaid(order.products || [], orderNumber, order);
        totalSynced += results.length;
        // El descuento en ML se encola y lo aplica el worker en segundo plano; esperamos a que
        // termine para que el historial ya lo muestre cuando el frontend recarga la lista.
        for (const r of results) {
          if (r.queued && r.taskId) await waitForMlTask(r.taskId);
        }
      }
    }

    if (!foundInAnyChannel) {
      return res.status(404).json({ error: 'Venta no encontrada. Usá el nro de venta (pack id) de ML o el nro de venta de Tienda Nube.' });
    }
    if (totalSynced === 0) {
      return res.status(400).json({
        error: 'Ningún ítem de la venta tiene SKU vinculado o no se pudo descontar en el otro canal. Revisá Conflictos (Precio y stock).'
      });
    }
    res.json({ ok: true, orderId: packId, itemsSynced: totalSynced });
  } catch (e) {
    console.error('reprocess-order:', e);
    res.status(500).json({ error: e.message || 'Error al reprocesar' });
  }
});

/**
 * Historial de cambios de stock.
 * Query: limit, offset, orderId (busca por nº venta, id. ítem o SKU), source ('venta'|'manual'|'cancelacion'|'devolucion'|'externo').
 */
syncRoutes.get('/audit', async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const offset = Number(req.query.offset) || 0;
    const search = (req.query.orderId || '').trim();
    const source = (req.query.source || '').trim();
    const { rows, total } = await getAuditLog(limit, offset, search, source);
    res.json({ rows, total });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** Historial de stock de un producto puntual, por SKU (ambos canales juntos). */
syncRoutes.get('/audit/by-sku/:sku', async (req, res) => {
  const sku = (req.params.sku || '').trim();
  if (!sku) return res.status(400).json({ error: 'sku es requerido' });
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const offset = Number(req.query.offset) || 0;
    const { rows, total } = await getStockHistoryBySku(sku, limit, offset);
    res.json({ rows, total });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** Revierte un registro del historial: vuelve a sumar en el canal donde se había descontado. */
syncRoutes.post('/audit/:id/revert', async (req, res) => {
  const id = Number(req.params.id);
  if (!id || Number.isNaN(id)) return res.status(400).json({ error: 'id inválido' });
  try {
    const row = await getAuditRowById(id);
    if (!row) return res.status(404).json({ error: 'Registro no encontrado' });
    if (row.revertedAt) return res.status(400).json({ error: 'Este registro ya fue revertido' });
    // Revertir significa "deshacer el descuento que hizo una venta": vuelve a sumar la cantidad
    // vendida. Un cambio manual no tiene cantidad ni orden que deshacer — se corrige volviendo a
    // fijar el stock a mano. Sin esta guarda, revertSyncAudit fallaba igual pero con un error
    // engañoso ("SKU o cantidad inválidos").
    if (row.source === 'manual') {
      return res.status(400).json({ error: 'Este cambio se hizo a mano, no viene de una venta: no se puede revertir automáticamente. Volvé a fijar el stock desde Precio y stock.' });
    }
    // Las filas con actor 'plataforma' no las escribió el hub: son el movimiento que hizo ML o TN
    // por su cuenta, que registramos para poder comparar los dos canales. "Revertir" acá no
    // desharía nada en el canal —solo escribiría un stock nuevo por encima del que puso ML/TN—, así
    // que se corrige a mano desde Precio y stock, viendo los dos números.
    if (row.actor === 'plataforma') {
      return res.status(400).json({ error: 'Este movimiento lo hizo la plataforma (no el hub): se registra para poder comparar los dos canales, pero no se puede revertir desde acá. Corregí el stock desde Precio y stock.' });
    }
    const result = await revertSyncAudit(row);
    if (!result.ok) return res.status(502).json({ error: result.error || 'No se pudo revertir' });
    const updated = await setAuditReverted(id);
    if (!updated) return res.status(409).json({ error: 'El registro fue revertido por otro proceso' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** Sincronizar precios de un SKU a ambos canales. */
syncRoutes.post('/prices/:sku', async (req, res) => {
  try {
    const result = await syncPricesForSku(req.params.sku);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** Sincronizar precios de todos los SKU resueltos (mismo SKU en ML y TN). */
syncRoutes.post('/prices', async (req, res) => {
  const results = {};
  for (const sku of getResolvedSkus()) {
    try {
      results[sku] = await syncPricesForSku(sku);
    } catch (e) {
      results[sku] = { error: e.message };
    }
  }
  res.json(results);
});

/** Devoluciones pendientes (ML) para aprobar y restaurar stock. Query: limit, offset (paginado). */
syncRoutes.get('/returns', async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    const offset = Number(req.query.offset) || 0;
    const { rows, total } = await getPendingReturns(limit, offset);
    res.json({ rows, total });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Estados de devolución ML en los que no hay nada que restaurar (la devolución se canceló o
 * nunca llegó a existir). OJO: `delivered` (mercadería en manos del vendedor) y `expired` (ML
 * cerró la devolución sola al vencer el plazo de revisión) NO van acá a propósito — son
 * justamente los estados en los que corresponde restaurar stock. Antes estaban en esta lista y
 * eso hacía que la devolución se descartara en el momento exacto en que había que actuar.
 */
const ML_RETURN_CLOSED_STATUSES = ['cancelled', 'canceled'];

/** Caché del último fetch de devoluciones OK (evita 429 por clics seguidos en Actualizar). TTL 2 min. */
const RETURNS_FETCH_CACHE_TTL_MS = 2 * 60 * 1000;
let returnsFetchCache = { at: 0, result: null };

/**
 * Caché NEGATIVO: cuánto esperar antes de reintentar tras un fetch que no pudo completarse
 * (429/error, o ML saturado). Sin esto, cada re-montaje de la pantalla vuelve a disparar el crawl
 * de reclamos contra un caño que ML ya tiene bloqueado, y el circuit breaker escala sin fin. El
 * fetch de reclamos (getClaimsSearch) es de los más limitados de la API de ML, así que conviene
 * un respiro generoso antes de volver a intentar.
 */
const RETURNS_FETCH_COOLDOWN_MS = 60 * 1000;
let returnsFetchCooldownUntil = 0;

/** Solo para tests: limpia el estado de caché/cooldown del fetch de devoluciones entre casos. */
export function __resetReturnsFetchStateForTests() {
  returnsFetchCache = { at: 0, result: null };
  returnsFetchCooldownUntil = 0;
}

/** Resuelve el SKU de un order_item de ML: primero el mapeo en memoria, si no el ítem en ML. */
async function resolveSkuForOrderItem(accessToken, itemId, variationId) {
  let sku = getSkuByMlItem(itemId, variationId);
  if (sku) return sku;
  const item = await ml.getItem(accessToken, itemId);
  if (item) sku = ml.extractSkuFromItem(item);
  if (!sku && item?.variations?.length && variationId) {
    const v = item.variations.find(vr => String(vr.id ?? vr.id_plain) === String(variationId));
    if (v?.seller_sku) sku = v.seller_sku;
  }
  return sku || null;
}

/**
 * Agrega a sync_pending_returns un ítem por cada order_item de una orden de ML, sin duplicar.
 * Se usa desde el alta manual por pack y desde el webhook de órdenes cuando una cancelación
 * resulta ser una devolución en tránsito (entrega fallida), caso en el que ML no abre ningún claim.
 *
 * `order_id` guarda el nro de venta que ve la usuaria (pack_id si la venta es de un carrito) y
 * `sale_order_id` el id de la orden individual, que es el que usan el webhook y sync_processed_orders.
 *
 * `opts.only` (lista de `{ itemId, variationId }`) limita el alta a esos ítems: una cancelación
 * puede restaurar bien la mayoría de los ítems y dejar solo uno sin confirmar.
 * @returns {{ created: number, skipped: number, rows: object[] }}
 */
export async function insertPendingReturnsForOrder(accessToken, order, opts = {}) {
  if (!hasDatabase()) return { created: 0, skipped: 0, rows: [] };
  const items = order?.order_items ?? [];
  if (items.length === 0) return { created: 0, skipped: 0, rows: [] };

  const itemKey = (itemId, variationId) => `${itemId}|${variationId ?? ''}`;
  const only = Array.isArray(opts.only)
    ? new Set(opts.only.map(k => itemKey(k.itemId, k.variationId)))
    : null;

  const saleOrderId = String(order?.id ?? opts.saleOrderId ?? '');
  const displayOrderId = String(opts.displayOrderId ?? order?.pack_id ?? order?.id ?? saleOrderId);
  const buyerNickname = opts.buyerNickname ?? order?.buyer?.nickname ?? order?.buyer?.first_name ?? null;
  const dedupeIds = [...new Set([saleOrderId, displayOrderId].filter(Boolean))];

  let created = 0;
  let skipped = 0;
  const rows = [];
  for (const oi of items) {
    const itemId = oi?.item?.id;
    if (!itemId) continue;
    const variationId = oi?.item?.variation_id ?? oi?.variation_id ?? null;
    if (only && !only.has(itemKey(itemId, variationId))) continue;

    let exists = false;
    for (const id of dedupeIds) {
      if (await hasPendingReturnForOrderItem(id, itemId, variationId)) {
        exists = true;
        break;
      }
    }
    if (exists) {
      skipped++;
      continue;
    }

    const sku = await resolveSkuForOrderItem(accessToken, itemId, variationId);
    // Lo que despachó Full vuelve al depósito de ML: no hay stock propio que restaurar.
    if (await isFullSale(order, oi, { token: accessToken })) {
      skipped++;
      continue;
    }
    const row = await insertPendingReturn({
      orderId: displayOrderId,
      saleOrderId: saleOrderId || null,
      itemId,
      variationId: variationId ?? undefined,
      sku,
      quantity: oi?.quantity ?? 1,
      productLabel: oi?.item?.title ?? null,
      reason: opts.reason ?? null,
      buyerNickname,
      claimDate: opts.claimDate ?? null
    });
    if (row) {
      created++;
      rows.push(row);
    }
  }
  return { created, skipped, rows };
}

/**
 * Procesa un reclamo de ML: si es devolución (return) y no está cerrada, agrega sus ítems a sync_pending_returns.
 * Usado por POST /returns/fetch y por el webhook de notificaciones de claims.
 * @returns {{ created: number, skipped: number }}
 */
export async function processClaimToPendingReturns(accessToken, claim) {
  const claimId = claim.id;
  let orderId = claim.resource_id;
  if (!claimId) return { created: 0, skipped: 0 };
  if (!hasDatabase()) return { created: 0, skipped: 0 };

  const claimReason = claim.reason ?? claim.reason_id ?? null;
  const claimDate = claim.date_created ?? null;

  const returnsData = await ml.getClaimReturns(accessToken, claimId);
  const singleReturn = returnsData && typeof returnsData === 'object' && !Array.isArray(returnsData) && (returnsData.id != null || returnsData.claim_id != null || returnsData.status != null);
  const returnsList = Array.isArray(returnsData) ? returnsData : singleReturn ? [returnsData] : [];
  const returnStatus = returnsList.length > 0 ? String(returnsList[0]?.status || '').toLowerCase() : '';
  const isExplicitlyClosed = returnStatus && ML_RETURN_CLOSED_STATUSES.includes(returnStatus);
  if (returnsList.length > 0 && !orderId && returnsList[0]?.resource_id) orderId = returnsList[0].resource_id;
  if (!orderId || isExplicitlyClosed) return { created: 0, skipped: 0 };

  let order = await ml.getOrder(accessToken, orderId);
  if (!order?.order_items?.length && tokens.mercadolibre?.user_id) {
    const { getOrdersSearch } = await import('../lib/mercadolibre.js');
    const searchRes = await getOrdersSearch(accessToken, { seller: tokens.mercadolibre.user_id, q: String(orderId), limit: 10 });
    const resultsList = searchRes?.results ?? [];
    const found = resultsList[0];
    if (found?.order_items?.length) order = found;
  }
  if (!order?.order_items?.length) return { created: 0, skipped: 0 };

  const displayOrderId = String(order.payments?.[0]?.order_id ?? order.id ?? orderId);
  const buyerNickname = order.buyer?.nickname ?? order.buyer?.first_name ?? null;

  let created = 0;
  let skipped = 0;
  for (const oi of order.order_items) {
    const itemId = oi?.item?.id;
    const variationId = oi?.item?.variation_id ?? oi?.variation_id ?? null;
    const quantity = oi?.quantity ?? 1;
    const productLabel = oi?.item?.title ?? null;
    if (!itemId) continue;

    const exists = await hasPendingReturnForClaimItem(claimId, itemId, variationId);
    if (exists) {
      skipped++;
      continue;
    }
    // Lo que despachó Full vuelve al depósito de ML y nunca se descontó de TN: no hay nada que restaurar.
    if (await isFullSale(order, oi, { token: accessToken })) {
      skipped++;
      continue;
    }

    let sku = getSkuByMlItem(itemId, variationId);
    if (!sku) {
      const item = await ml.getItem(accessToken, itemId);
      if (item) sku = ml.extractSkuFromItem(item);
      if (!sku && item?.variations?.length && variationId) {
        const v = item.variations.find(vr => String(vr.id ?? vr.id_plain) === String(variationId));
        if (v?.seller_sku) sku = v.seller_sku;
      }
    }

    const row = await insertPendingReturn({
      claimId,
      orderId: displayOrderId,
      saleOrderId: String(order.id ?? orderId),
      itemId,
      variationId: variationId ?? undefined,
      sku: sku || null,
      quantity,
      productLabel,
      reason: claimReason,
      buyerNickname,
      claimDate
    });
    if (row) created++;
  }
  return { created, skipped };
}

/**
 * Cuántos días hacia atrás mira el fetch manual de devoluciones. La doc de ML pide acotar
 * `claims/search` (además de player_role+player_user_id) para no generar consultas costosas;
 * un rango de fecha además evita re-crawlear todo el historial en cada clic de "Actualizar".
 */
const RETURNS_FETCH_LOOKBACK_DAYS = 45;

/** Traer devoluciones desde ML: reclamos con devolución asociada (ver claimHasReturn), sin importar si ya están cerrados — `delivered`/`expired` son justo los estados en los que hay que actuar. */
syncRoutes.post('/returns/fetch', async (_, res) => {
  const accessToken = await getMlToken();
  if (!accessToken) return res.status(401).json({ error: 'No conectado a Mercado Libre' });
  if (!hasDatabase()) return res.status(503).json({ error: 'Base de datos no configurada (DATABASE_URL).' });

  if (returnsFetchCache.result && Date.now() - returnsFetchCache.at < RETURNS_FETCH_CACHE_TTL_MS) {
    return res.json({ ...returnsFetchCache.result, cached: true });
  }

  // El caño a ML está pausado (circuit breaker abierto por 429 sostenidos): NO crawlear reclamos.
  // Pegarle ahora solo re-alimenta la tormenta y hace escalar el cooldown. Servimos el último
  // resultado bueno si lo hay; si no, avisamos "ocupado" sin marcarlo como error (204-ish suave).
  const stats = mlLimiterStats();
  const mlBusy = stats.circuitLevel > 0 || stats.pausedForMs > 0;
  if (mlBusy || Date.now() < returnsFetchCooldownUntil) {
    if (returnsFetchCache.result) {
      return res.json({ ...returnsFetchCache.result, cached: true, stale: true });
    }
    return res.json({ ok: true, skippedCrawl: true, mlBusy: true, claimsChecked: 0, created: 0, skipped: 0 });
  }

  try {
    const userId = tokens.mercadolibre?.user_id;
    if (!userId) {
      return res.status(400).json({ error: 'Falta user_id de ML (reconectá Mercado Libre).' });
    }
    // ML: player_role+player_user_id obligatorios. Sin filtrar por status: un status=opened
    // excluye reclamos ya cerrados, que es justo donde vive una devolución que ya llegó
    // (return.status=delivered) o que ML cerró sola al vencer el plazo (expired).
    const from = new Date(Date.now() - RETURNS_FETCH_LOOKBACK_DAYS * 24 * 3600 * 1000).toISOString().replace('Z', '-0000');
    const to = new Date(Date.now() + 60 * 60 * 1000).toISOString().replace('Z', '-0000');
    const range = `date_created:after:${from},before:${to}`;

    let claims = [];
    for (let offset = 0; offset < 500; offset += 50) {
      const searchRes = await ml.getClaimsSearch(accessToken, { limit: 50, offset, player_role: 'respondent', player_user_id: userId, range });
      const page = searchRes?.data ?? searchRes?.results ?? [];
      if (page.length === 0) break;
      claims = claims.concat(page);
      if (page.length < 50) break;
    }
    const returnClaims = claims.filter((c) => ml.claimHasReturn(c));
    console.log('[returns/fetch] claims en los últimos %sd=%s, con devolución asociada=%s', RETURNS_FETCH_LOOKBACK_DAYS, claims.length, returnClaims.length);

    let created = 0;
    let skipped = 0;

    for (const claim of returnClaims) {
      const out = await processClaimToPendingReturns(accessToken, claim);
      created += out.created;
      skipped += out.skipped;
    }

    const result = { ok: true, claimsChecked: claims.length, created, skipped };
    returnsFetchCache = { at: Date.now(), result };
    res.json(result);
  } catch (e) {
    console.error('returns/fetch:', e);
    // No pudo completarse (típicamente 429): abrir un cooldown para que un re-montaje rápido no
    // vuelva a disparar el crawl y siga alimentando la tormenta. Ver RETURNS_FETCH_COOLDOWN_MS.
    returnsFetchCooldownUntil = Date.now() + RETURNS_FETCH_COOLDOWN_MS;
    res.status(500).json({ error: e.message || 'Error al traer devoluciones desde ML' });
  }
});

/** Normaliza el ID de orden: quita espacios y deja solo dígitos (por si pegaron con espacios o guiones). */
function normalizeOrderId(input) {
  const s = String(input || '').trim();
  const digits = s.replace(/\D/g, '');
  return digits || s;
}

/** Agregar devoluciones desde un pack de ML (pack_id = nro de venta) o desde una orden (order_id si es venta de un solo producto).
 * Flujo: 1) GET /packs/:packId; si no hay pack, GET /orders/:id (por si es order id).
 *        2) Por cada orders[].id → GET /orders/:orderId → { order_items: [...], pack_id, ... }
 *        3) Por cada order_item se inserta en sync_pending_returns (orderId = pack_id para mostrar como nro de venta).
 */
syncRoutes.post('/returns', async (req, res) => {
  const rawPackId = (req.body?.packId ?? req.body?.orderId ?? '').trim();
  const packId = normalizeOrderId(rawPackId);
  if (!packId) return res.status(400).json({ error: 'packId es requerido (nro de venta que ves en la app de ML).' });
  const accessToken = await getMlToken();
  if (!accessToken) return res.status(401).json({ error: 'No conectado a Mercado Libre' });
  if (!hasDatabase()) return res.status(503).json({ error: 'Base de datos no configurada (DATABASE_URL).' });

  try {
    let pack = await ml.getPack(accessToken, packId);
    let ordersList = pack?.orders ?? pack?.data?.orders ?? (Array.isArray(pack?.data) ? pack.data : []);
    if (!pack || !Array.isArray(ordersList) || ordersList.length === 0) {
      const singleOrder = await ml.getOrder(accessToken, packId);
      if (singleOrder?.order_items?.length) {
        ordersList = [{ id: singleOrder.id ?? packId }];
      }
    }
    if (!Array.isArray(ordersList) || ordersList.length === 0) {
      return res.status(404).json({ error: 'Pack u orden no encontrado. Usá el nro de venta (pack id) o el id de orden que ves en ML.' });
    }
    console.log('[returns/add] pack/orden %s: %s órdenes', packId, ordersList.length);
    const created = [];
    let skipped = 0;
    for (const o of ordersList) {
      const orderId = o?.id ?? o;
      if (orderId == null) continue;
      const order = await ml.getOrder(accessToken, String(orderId));
      if (!order?.order_items?.length) continue;
      const out = await insertPendingReturnsForOrder(accessToken, order, { displayOrderId: String(packId) });
      created.push(...out.rows);
      skipped += out.skipped;
    }
    if (ordersList.length > 0 && created.length === 0 && skipped === 0) {
      return res.status(502).json({ error: 'Se encontró el pack pero no se pudieron cargar ítems (GET order falló o no hay order_items). Revisá la consola del servidor [ML] getOrder failed.' });
    }
    res.status(201).json({ created: created.length, skipped, rows: created });
  } catch (e) {
    console.error('[returns/add]', e);
    res.status(500).json({ error: e.message || 'Error al cargar el pack' });
  }
});

/** Aprobar una devolución: restaura stock en ML y TN y marca como aprobada. */
syncRoutes.post('/returns/:id/approve', async (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'id inválido' });
  try {
    const result = await approvePendingReturn(id);
    if (!result.ok) {
      return res.status(400).json({ error: result.error || 'No se pudo aprobar', mlRestored: result.mlRestored, tnRestored: result.tnRestored });
    }
    res.json({ ok: true, mlRestored: result.mlRestored, tnRestored: result.tnRestored });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** Descartar una devolución: sale de la lista sin mover stock (la mercadería no volvió ni va a volver). */
syncRoutes.post('/returns/:id/dismiss', async (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'id inválido' });
  if (!hasDatabase()) return res.status(503).json({ error: 'Base de datos no configurada' });
  try {
    const ok = await setReturnDismissed(id);
    if (!ok) return res.status(400).json({ error: 'Devolución no encontrada o ya resuelta' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** Tareas de actualización de ML pendientes/en proceso/fallidas para la UI. Query: limit, offset (paginado). */
syncRoutes.get('/pending-tasks', async (req, res) => {
  if (!hasDatabase()) return res.status(503).json({ error: 'Base de datos no configurada' });
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    const offset = Number(req.query.offset) || 0;
    const { tasks, total, activeCount, failedCount } = await getPendingMlTasks(limit, offset);
    res.json({ tasks, total, activeCount, failedCount });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Tareas en vuelo (pending/processing) para que Precio y stock sepa qué filas están esperando
 * al worker y no las muestre como conflicto. Devuelve [] sin DB: sin cola, nada está en vuelo.
 */
syncRoutes.get('/active-tasks', async (_req, res) => {
  if (!hasDatabase()) return res.json({ tasks: [] });
  try {
    const tasks = await getActiveMlTasks();
    res.json({ tasks });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** Reintentar manualmente una tarea fallida. */
syncRoutes.post('/pending-tasks/:id/retry', async (req, res) => {
  const taskId = Number(req.params.id);
  if (!taskId) return res.status(400).json({ error: 'id inválido' });
  if (!hasDatabase()) return res.status(503).json({ error: 'Base de datos no configurada' });
  try {
    const ok = await retryMlTask(taskId);
    if (!ok) return res.status(404).json({ error: 'Tarea no encontrada o no está en estado failed' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** Borrar una tarea de la cola (fallada, pendiente o trabada). Una que está corriendo da 409. */
syncRoutes.delete('/pending-tasks/:id', async (req, res) => {
  const taskId = Number(req.params.id);
  if (!taskId) return res.status(400).json({ error: 'id inválido' });
  if (!hasDatabase()) return res.status(503).json({ error: 'Base de datos no configurada' });
  try {
    const ok = await deleteMlTask(taskId);
    if (!ok) return res.status(409).json({ error: 'La tarea ya terminó o se está ejecutando ahora. Actualizá la lista.' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
