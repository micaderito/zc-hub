/**
 * "Para despachar": paquetes de ML y TN que todavía no salieron, con su horario límite.
 *
 * Se lee en vivo de las APIs (no de webhooks ni de una tabla local): son pocos pedidos por día y
 * lo que importa es el estado de AHORA. ML no tiene un "envíos pendientes del vendedor" ni deja
 * filtrar `/orders/search` por estado del envío, así que se buscan las órdenes recientes y se
 * consulta el envío de cada una (`GET /shipments/:id`) + su límite (`GET /shipments/:id/sla`).
 * TN sí filtra por `shipping_status` en `GET /orders`.
 *
 * Para no castigar a ML en cada visita: caché de 60 s del resultado crudo, y los envíos que ya
 * salieron se memorizan (un envío despachado no vuelve atrás). Las marcas del hub (preparado,
 * "Entendido" de un cancelado) se mergean en cada request, así un tilde se ve al instante aunque
 * el resto venga de la caché.
 */

import * as ml from '../lib/mercadolibre.js';
import { isFullSku } from '../lib/mlFull.js';
import * as tn from '../lib/tiendanube.js';
import { tokens, getMlToken } from '../store.js';
import { getShipmentIdFromOrder, isSafeToAutoRestore } from '../lib/mlShipmentState.js';
import * as db from '../db.js';

const MS_HOUR = 60 * 60 * 1000;
const MS_DAY = 24 * MS_HOUR;
const AR_TZ = 'America/Argentina/Buenos_Aires';

/** Cuántos días para atrás se buscan órdenes de ML. Un pendiente más viejo que esto ya es un problema aparte. */
export const ML_LOOKBACK_DAYS = 15;
/** Ventana en la que una cancelación todavía se avisa ("no despachar"). */
export const CANCELLED_WINDOW_HOURS = 48;
const CACHE_TTL_MS = 60_000;
/** Cuánto se recuerda el SLA de un envío (ver loadMl). */
export const SLA_TTL_MS = 10 * 60_000;
/** Fotos de un ítem de ML: casi nunca cambian, se recuerdan por proceso. */
export const ITEM_PHOTOS_TTL_MS = 6 * MS_HOUR;

// ─────────────────────────── funciones puras (sin red ni base) ───────────────────────────

/** Estados del envío de ML en los que todavía hay que armar/llevar el paquete. */
const ML_PENDING_STATUSES = new Set(['handling', 'ready_to_ship']);
/** Estados en los que el envío ya no va a volver a "pendiente": se pueden memorizar. */
const ML_FINAL_STATUSES = new Set(['shipped', 'delivered', 'not_delivered', 'cancelled', 'canceled']);

/** Tipo de logística, en el formato nuevo (`logistic.type`) o el legacy (`logistic_type`). */
export function logisticTypeOf(shipment) {
  return shipment?.logistic?.type ?? shipment?.logistic_type ?? null;
}

/**
 * Substatus de `ready_to_ship` que significan "la vendedora ya lo entregó": con drop_off el envío
 * sigue `ready_to_ship` mientras el paquete está en el punto, hasta que el correo lo levanta y pasa a
 * `shipped`. ML ya lo muestra como "En camino · Despachaste el paquete".
 */
const ML_HANDED_OVER_SUBSTATUSES = new Set([
  'dropped_off', 'in_hub', 'picked_up',
  // La doc de ML (Envíos → tracking) da "El vendedor despachó tu paquete" para `picked_up` y
  // `authorized_by_carrier`. Hasta 2026-12-05 este último no estaba y esas ventas salían "Atrasado"
  // con el horario vencido hasta que el correo las pasaba a `shipped`, horas después.
  'authorized_by_carrier', 'in_transit', 'in_warehouse', 'waiting_for_last_mile_authorization',
]);
/**
 * Substatus de `ready_to_ship` en los que el paquete sigue en manos de la vendedora (lista de la
 * doc de ML). Solo con uno de estos (o sin substatus) un envío vencido se muestra "Atrasado": un
 * substatus que no conocemos puede ser "ya lo entregaste", y marcarlo atrasado es una falsa alarma
 * (lo sigue mostrando en Hoy, y se loguea para sumarlo acá o a los de arriba).
 */
const ML_AT_SELLER_SUBSTATUSES = new Set([
  '', 'ready_to_print', 'invoice_pending', 'printed', 'in_pickup_list', 'ready_for_pkl_creation',
  'ready_for_pickup', 'ready_for_dropoff', 'stale', 'delayed', 'ready_to_pack', 'measures_ready',
  'waiting_for_carrier_authorization', 'on_hold', 'packed', 'on_route_to_pickup', 'picking_up',
  'shipping_order_initialized', 'looking_for_driver', 'in_packing_list', 'buffered',
]);

/** ¿El substatus dice que el paquete sigue con la vendedora? (los desconocidos: no se sabe). */
export function isKnownAtSellerSubstatus(substatus) {
  return ML_AT_SELLER_SUBSTATUSES.has(String(substatus ?? '').toLowerCase());
}
/**
 * Con drop_off, cuando el punto escanea el paquete ML lo pasa a `in_packing_list` ("Despachaste el
 * paquete" en el panel). Confirmado con los logs de la cuenta (2026-10-10). En Colecta
 * (`cross_docking`) en cambio significa "entró en la lista de retiro": ahí todavía no salió.
 */
const ML_DROP_OFF_TYPES = new Set(['drop_off', 'xd_drop_off']);

function isHandedOverSubstatus(substatus, logisticType) {
  const sub = String(substatus ?? '').toLowerCase();
  if (ML_HANDED_OVER_SUBSTATUSES.has(sub)) return true;
  return sub === 'in_packing_list' && ML_DROP_OFF_TYPES.has(String(logisticType ?? '').toLowerCase());
}

/**
 * ¿La vendedora ya entregó el paquete, y cuándo? `dispatchedAt` sale del historial de substatus (la
 * entrega en el punto) y si no, de `date_shipped`; null si ML no trae ninguno de los dos.
 */
export function mlDispatchInfo(shipment) {
  const status = String(shipment?.status ?? '').toLowerCase();
  const logistic = logisticTypeOf(shipment);
  const dispatched = status === 'shipped' || (status === 'ready_to_ship' && isHandedOverSubstatus(shipment?.substatus, logistic));
  if (!dispatched) return { dispatched: false, dispatchedAt: null };
  const history = Array.isArray(shipment?.substatus_history) ? shipment.substatus_history : [];
  const handedOver = history
    .filter((h) => isHandedOverSubstatus(h?.substatus, logistic))
    .map((h) => dateOrNull(h?.date))
    .filter(Boolean)
    .sort((a, b) => a.getTime() - b.getTime());
  const dispatchedAt = handedOver[0] ?? dateOrNull(shipment?.status_history?.date_shipped);
  return { dispatched: true, dispatchedAt };
}

/** ¿El envío está pendiente de despachar por la vendedora? Full lo despacha ML: nunca. */
export function isPendingShipment(shipment) {
  if (!shipment) return false;
  if (logisticTypeOf(shipment) === 'fulfillment') return false;
  const status = String(shipment.status ?? '').toLowerCase();
  // "Despachá el X día": ML lo deja `pending/buffered` hasta que habilita la etiqueta. Es un envío
  // por despachar (va a Próximos días), no uno sin pagar.
  if (status === 'pending') return String(shipment.substatus ?? '').toLowerCase() === 'buffered';
  if (!ML_PENDING_STATUSES.has(status)) return false;
  return !mlDispatchInfo(shipment).dispatched;
}

/**
 * ¿Se muestra en "Ya despachados"? Solo lo entregado hoy (hora argentina). Si ML no da la fecha,
 * un `ready_to_ship` entregado igual se muestra (sigue en el punto: es reciente); un `shipped` sin
 * fecha no (no hay forma de saber si fue hoy).
 */
export function isDispatchedToday(shipment, now) {
  if (!shipment || logisticTypeOf(shipment) === 'fulfillment') return false;
  const { dispatched, dispatchedAt } = mlDispatchInfo(shipment);
  if (!dispatched) return false;
  if (dispatchedAt) return arDayKey(dispatchedAt) === arDayKey(now);
  return String(shipment.status).toLowerCase() === 'ready_to_ship';
}

/** Clave del paquete: un carrito de ML son varias órdenes con el mismo pack_id. */
export function packKey(order) {
  return String(order?.pack_id ?? order?.id);
}

/** `YYYY-MM-DD` del instante en hora argentina. */
export function arDayKey(date) {
  const d = date instanceof Date ? date : new Date(date);
  return new Intl.DateTimeFormat('en-CA', { timeZone: AR_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

function dateOrNull(v) {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Horario límite de despacho de ML: `sla.expected_date` (fecha y hora) y, si no hay, el
 * `estimated_handling_limit` del lead_time (solo fecha: ML da todo ese día). `bufferedUntil` es la
 * fecha desde la que se habilita la etiqueta cuando el envío está en espera (`buffered`) — el
 * "Despachá el X" del panel de ML.
 *
 * `buffering.date` no salta feriados: un lunes feriado ML lo da igual como "se habilita el lunes",
 * pero el SLA ya corre el límite al martes (y el panel dice "despachar mañana"). Por eso el día de
 * espera es el más tardío entre los dos: si el límite cae después, manda el límite.
 */
export function mlDeadlineInfo(shipment, sla) {
  const leadTime = shipment?.lead_time ?? shipment?.shipping_option ?? {};
  const slaDate = dateOrNull(sla?.expected_date);
  const handlingLimit = dateOrNull(leadTime?.estimated_handling_limit?.date);
  const bufferingDate = dateOrNull(leadTime?.buffering?.date);
  const substatus = String(shipment?.substatus ?? '').toLowerCase();
  const deadline = slaDate ?? handlingLimit ?? null;
  const bufferedUntil = bufferingDate && deadline && arDayKey(deadline) > arDayKey(bufferingDate)
    ? deadline
    : (bufferingDate ?? deadline);
  return {
    deadline,
    deadlineHasTime: !!slaDate,
    slaStatus: sla?.status ?? null,
    bufferedUntil: substatus === 'buffered' ? bufferedUntil : null,
    buffered: substatus === 'buffered',
  };
}

/**
 * En qué parte de la página va el paquete: 'overdue' | 'today' | 'upcoming'. Sin límite conocido
 * (o TN, que no tiene) va a "hoy": mejor que se vea de más a que quede escondido en otro día.
 */
export function bucketFor({ deadline, deadlineHasTime, slaStatus, bufferedUntil, buffered }, now) {
  const today = arDayKey(now);
  if (bufferedUntil && arDayKey(bufferedUntil) > today) return 'upcoming';
  // En espera sin fecha conocida: la etiqueta todavía no se puede imprimir, no es para hoy.
  if (buffered && !bufferedUntil) return 'upcoming';
  if (!deadline) return 'today';
  const deadlineDay = arDayKey(deadline);
  if (slaStatus === 'delayed' || deadlineDay < today) return 'overdue';
  // Con hora exacta (SLA), pasado el horario ya está vencido aunque sea el mismo día.
  if (deadlineHasTime && new Date(deadline).getTime() < now.getTime()) return 'overdue';
  if (deadlineDay === today) return 'today';
  return 'upcoming';
}

const ML_SUBSTATUS_LABELS = {
  ready_to_print: 'Imprimir etiqueta',
  printed: 'Etiqueta impresa',
  in_packing_list: 'En lista de despacho',
  in_hub: 'En el punto de despacho',
  picked_up: 'Retirado',
  ready_for_pickup: 'Listo para retirar',
  ready_for_dropoff: 'Listo para llevar al correo',
};

/** Estado legible del paquete y su tono (para el chip): 'warn' | 'err' | 'neutral' | 'ok'. */
export function stateLabel(pkg) {
  if (pkg.cancelled) return { label: 'Cancelado', tone: 'err' };
  if (pkg.bucket === 'dispatched') {
    return { label: pkg.dispatchedAt ? `Despachado ${formatTime(pkg.dispatchedAt)}` : 'Despachado', tone: 'ok' };
  }
  if (pkg.channel === 'tn') {
    const s = String(pkg.shipStatus ?? '').toLowerCase();
    if (s === 'unpacked') return { label: 'Sin empaquetar', tone: 'warn' };
    if (s.startsWith('partially')) return { label: 'Empaquetado en parte', tone: 'warn' };
    return { label: 'Empaquetado, sin enviar', tone: 'neutral' };
  }
  const sub = String(pkg.substatus ?? '').toLowerCase();
  if (sub === 'buffered' && pkg.bufferedUntil) {
    return { label: `En espera hasta el ${formatDayShort(pkg.bufferedUntil)}`, tone: 'neutral' };
  }
  if (pkg.bucket === 'overdue') {
    return { label: 'Atrasado', tone: 'err' };
  }
  if (String(pkg.shipStatus).toLowerCase() === 'handling') return { label: 'Preparando etiqueta', tone: 'neutral' };
  if (ML_SUBSTATUS_LABELS[sub]) return { label: ML_SUBSTATUS_LABELS[sub], tone: sub === 'ready_to_print' ? 'warn' : 'neutral' };
  return { label: 'Para despachar', tone: 'neutral' };
}

function formatTime(d) {
  return new Intl.DateTimeFormat('es-AR', { timeZone: AR_TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(d));
}

function formatDayShort(d) {
  return new Intl.DateTimeFormat('es-AR', { timeZone: AR_TZ, day: '2-digit', month: '2-digit' }).format(new Date(d));
}

/** Versión chica (thumbnail) de una URL de foto de ML: `…-O.jpg` → `…-I.jpg`. */
export function mlThumbFromUrl(url) {
  if (!url) return null;
  return String(url).replace(/-[A-Z]\.(jpg|jpeg|png|webp)$/i, '-I.$1');
}

/**
 * Fotos de un ítem de ML para una línea de la orden: las de la variación (por `picture_ids`, en su
 * orden) y si no tiene, las del ítem. URLs grandes (`secure_url`), para el zoom.
 */
export function mlPicturesFor(item, variationId) {
  if (!item) return [];
  const all = Array.isArray(item.pictures) ? item.pictures : [];
  const byId = new Map(all.map((p) => [String(p.id), p]));
  const variation = variationId != null
    ? (item.variations || []).find((v) => String(v.id) === String(variationId))
    : null;
  const ids = Array.isArray(variation?.picture_ids) ? variation.picture_ids : [];
  const chosen = ids.length ? ids.map((id) => byId.get(String(id))).filter(Boolean) : all;
  return [...new Set(chosen.map((p) => p.secure_url || p.url).filter(Boolean))];
}

function mlVariationLabel(orderItem) {
  const attrs = orderItem?.item?.variation_attributes || [];
  return attrs.map((a) => a.value_name).filter(Boolean).join(' · ') || null;
}

/**
 * Arma los paquetes de ML a partir de las órdenes y lo ya resuelto por envío. Puro: recibe
 * `shipments`/`slas` (Map por shipment id) e `items` (Map por item id) ya traídos.
 */
export function buildMlPackages(orders, { shipments, slas, items, notes = new Map(), now }) {
  const groups = new Map();
  const seenOrders = new Set();
  for (const order of orders) {
    // La misma orden dos veces (paginación de ML con empates) mostraría un producto repetido.
    const orderId = String(order?.id ?? '');
    if (orderId && seenOrders.has(orderId)) continue;
    seenOrders.add(orderId);
    const key = packKey(order);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(order);
  }

  const pending = [];
  const cancelled = [];
  for (const [saleId, group] of groups) {
    const first = group[0];
    const shipmentId = group.map(getShipmentIdFromOrder).find(Boolean) ?? null;
    const shipment = shipmentId ? shipments.get(String(shipmentId)) : null;
    const lines = group.flatMap((o) => (o.order_items || []).map((it) => {
      const itemId = it?.item?.id ?? null;
      const variationId = it?.item?.variation_id ?? null;
      const pictures = mlPicturesFor(items.get(String(itemId)), variationId);
      const sku = it?.item?.seller_sku ?? it?.item?.seller_custom_field ?? null;
      return {
        sku,
        // Venta de la publi que se está preparando para Full (todavía despacha con drop_off): se
        // marca para que se note que sale de su reserva y no del stock compartido con TN.
        full: isFullSku(sku),
        title: it?.item?.title ?? '',
        variation: mlVariationLabel(it),
        qty: Number(it.quantity) || 0,
        thumb: mlThumbFromUrl(pictures[0]) ?? items.get(String(itemId))?.secure_thumbnail ?? null,
        pictures,
        itemId,
      };
    }));
    const base = {
      channel: 'ml',
      saleId,
      orderIds: group.map((o) => String(o.id)),
      buyer: first?.buyer?.nickname ?? null,
      buyerName: mlBuyerName(first, shipment),
      city: shipment?.destination?.shipping_address?.city?.name ?? shipment?.receiver_address?.city?.name ?? null,
      createdAt: first?.date_created ?? null,
      shipmentId: shipmentId ? String(shipmentId) : null,
      logisticType: logisticTypeOf(shipment),
      shipStatus: shipment?.status ?? null,
      substatus: shipment?.substatus ?? null,
      shippingMethod: null,
      // En un carrito cada orden puede tener su nota (o la misma repetida): se juntan sin duplicar.
      notes: [...new Set(group.flatMap((o) => notes.get(String(o.id)) ?? []))].map((text) => ({ text, author: 'seller' })),
      // La nota se carga a la venta entera y ML la repite en todas las órdenes del carrito: alcanza
      // con leer la de una orden pagada (getDispatchNotes).
      noteOrderId: String((group.find((o) => String(o.status).toLowerCase() === 'paid') ?? first)?.id),
      items: lines,
    };

    const allCancelled = group.every((o) => String(o.status).toLowerCase() === 'cancelled');
    if (allCancelled) {
      if (!wasRealSale(group) || !cancelledRecently(group, now)) continue;
      // Si el paquete llegó a salir, ya no es "no despachar": es una devolución (otro circuito).
      if (shipment && !isSafeToAutoRestore(shipment).safe) continue;
      cancelled.push({
        ...base,
        cancelled: true,
        cancelledAt: latestDate(group.map((o) => o.date_last_updated ?? o.date_closed)),
        deadline: null, deadlineHasTime: false, slaStatus: null, bufferedUntil: null,
        bucket: 'cancelled',
      });
      continue;
    }

    if (!group.some((o) => String(o.status).toLowerCase() === 'paid')) continue;
    if (isDispatchedToday(shipment, now)) {
      const { dispatchedAt } = mlDispatchInfo(shipment);
      pending.push({
        ...base,
        cancelled: false,
        deadline: null, deadlineHasTime: false, slaStatus: null, bufferedUntil: null,
        dispatchedAt: dispatchedAt ? dispatchedAt.toISOString() : null,
        bucket: 'dispatched',
      });
      continue;
    }
    if (!isPendingShipment(shipment)) continue;
    const dl = mlDeadlineInfo(shipment, slas.get(String(shipmentId)));
    const pkg = {
      ...base,
      cancelled: false,
      deadline: dl.deadline ? dl.deadline.toISOString() : null,
      deadlineHasTime: dl.deadlineHasTime,
      slaStatus: dl.slaStatus,
      bufferedUntil: dl.bufferedUntil ? dl.bufferedUntil.toISOString() : null,
    };
    pkg.bucket = bucketFor(dl, now);
    if (pkg.bucket === 'overdue' && !isKnownAtSellerSubstatus(shipment?.substatus)) {
      console.warn(`[Despachos] envío ${shipmentId} vencido con substatus desconocido "${shipment?.substatus}" (${logisticTypeOf(shipment)}): no se marca atrasado`);
      pkg.bucket = 'today';
    }
    pending.push(pkg);
  }
  return { pending, cancelled };
}

/**
 * Nombre y apellido del comprador de ML (el `buyer` es el apodo). La orden suele traer
 * `first_name`/`last_name`; si no, el destinatario del envío. Sirve para buscar por nombre.
 */
export function mlBuyerName(order, shipment) {
  const full = [order?.buyer?.first_name, order?.buyer?.last_name].map((x) => String(x ?? '').trim()).filter(Boolean).join(' ');
  if (full) return full;
  const receiver = shipment?.destination?.receiver_name ?? shipment?.receiver_address?.receiver_name ?? null;
  return receiver ? String(receiver).trim() || null : null;
}

/** Una orden cancelada solo se avisa si llegó a cobrarse: un pago rechazado nunca fue un pedido a armar. */
function wasRealSale(group) {
  return group.some((o) => (o.payments || []).some((p) => p.date_approved || p.status === 'approved' || p.status === 'refunded'));
}

function cancelledRecently(group, now) {
  const at = latestDate(group.map((o) => o.date_last_updated ?? o.date_closed));
  return !!at && now.getTime() - new Date(at).getTime() <= CANCELLED_WINDOW_HOURS * MS_HOUR;
}

function latestDate(values) {
  const ds = values.map(dateOrNull).filter(Boolean);
  if (!ds.length) return null;
  return new Date(Math.max(...ds.map((d) => d.getTime()))).toISOString();
}

/** Notas de la orden de TN: `owner_note` la escribe la vendedora, `note` la deja el comprador al pagar. */
function tnNotes(order) {
  const out = [];
  const own = String(order?.owner_note ?? '').trim();
  const buyer = String(order?.note ?? '').trim();
  if (own) out.push({ text: own, author: 'seller' });
  if (buyer) out.push({ text: buyer, author: 'buyer' });
  return out;
}

/** Un paquete de TN a partir de su orden (ya filtrada: pendiente o cancelada). */
export function buildTnPackage(order, { cancelled = false } = {}) {
  const addr = order?.shipping_address || {};
  const items = (order?.products || []).map((p) => {
    const src = p?.image?.src ? String(p.image.src).replace(/^http:/, 'https:') : null;
    const variantValues = Array.isArray(p?.variant_values) ? p.variant_values.filter(Boolean) : [];
    return {
      sku: p?.sku || null,
      title: p?.name ?? '',
      variation: variantValues.length ? variantValues.join(' · ') : null,
      qty: Number(p?.quantity) || 0,
      thumb: src,
      pictures: src ? [src] : [],
      productId: p?.product_id ?? null,
    };
  });
  const shippingOption = typeof order?.shipping_option === 'string'
    ? order.shipping_option
    : order?.shipping_option?.name ?? null;
  return {
    channel: 'tn',
    saleId: String(order.id),
    orderNumber: order?.number != null ? String(order.number) : null,
    buyer: order?.contact_name ?? order?.customer?.name ?? null,
    // El que paga (`customer`) puede no ser el que recibe (`contact_name`): se guarda para buscar.
    buyerName: order?.customer?.name && order.customer.name !== order?.contact_name ? order.customer.name : null,
    city: addr.city ?? null,
    createdAt: order?.paid_at ?? order?.created_at ?? null,
    shipStatus: order?.shipping_status ?? null,
    substatus: null,
    logisticType: order?.shipping_pickup_type === 'pickup' ? 'pickup' : 'ship',
    shippingMethod: shippingOption,
    notes: tnNotes(order),
    deadline: null,
    deadlineHasTime: false,
    slaStatus: null,
    bufferedUntil: null,
    cancelled,
    cancelledAt: cancelled ? (order?.cancelled_at ?? order?.updated_at ?? null) : null,
    bucket: cancelled ? 'cancelled' : 'today',
    items,
  };
}

const TN_DONE_SHIPPING = new Set(['shipped', 'fulfilled', 'delivered']);

/** ¿La orden de TN está pagada y sin enviar? */
export function isTnPending(order) {
  if (String(order?.status ?? '').toLowerCase() !== 'open') return false;
  if (String(order?.payment_status ?? '').toLowerCase() !== 'paid') return false;
  return !TN_DONE_SHIPPING.has(String(order?.shipping_status ?? '').toLowerCase());
}

/**
 * Mergea las marcas del hub, calcula el estado legible y ordena: dentro de cada bucket por horario
 * (lo que vence antes, arriba). Un preparado NO se mueve: queda en su lugar (pintado de verde en la
 * UI) para que tildarlo no lo haga "desaparecer" de donde se lo estaba mirando. Los cancelados ya
 * vistos se descartan.
 */
export function finalizePackages(packages, marks) {
  const out = [];
  for (const pkg of packages) {
    const mark = marks.get(`${pkg.channel}:${pkg.saleId}`) ?? null;
    if (pkg.cancelled && mark?.cancelSeenAt) continue;
    const withMark = {
      ...pkg,
      preparedAt: mark?.preparedAt ?? null,
      preparedBy: mark?.preparedBy ?? null,
      deadlineDay: pkg.deadline ? arDayKey(pkg.deadline) : null,
      bufferedDay: pkg.bufferedUntil ? arDayKey(pkg.bufferedUntil) : null,
    };
    withMark.state = stateLabel(withMark);
    out.push(withMark);
  }
  const ts = (p) => {
    const d = p.bufferedUntil ?? p.deadline ?? p.createdAt;
    return d ? new Date(d).getTime() : Number.MAX_SAFE_INTEGER;
  };
  return out.sort((a, b) => {
    if (a.channel !== b.channel) return a.channel === 'ml' ? -1 : 1;
    return ts(a) - ts(b);
  });
}

// ─────────────────────────── I/O ───────────────────────────

/** Envíos que ya no pueden volver a "pendiente" (despachados, entregados, cancelados): no se reconsultan. */
const finalShipments = new Map();
const FINAL_SHIPMENTS_MAX = 2000;

function rememberFinal(shipment) {
  if (!shipment?.id || !ML_FINAL_STATUSES.has(String(shipment.status).toLowerCase())) return;
  if (finalShipments.size >= FINAL_SHIPMENTS_MAX) finalShipments.delete(finalShipments.keys().next().value);
  finalShipments.set(String(shipment.id), shipment);
}

/** Memo por id con vencimiento: `{ at, value }`. Se podan solas al pasar el doble del TTL. */
const slaMemo = new Map();

function fresh(memo, id, ttl, now) {
  const hit = memo.get(id);
  if (!hit) return null;
  if (now.getTime() - hit.at <= ttl) return hit.value;
  memo.delete(id);
  return null;
}

function pruneMemo(memo, ttl, now) {
  for (const [id, hit] of memo) if (now.getTime() - hit.at > ttl * 2) memo.delete(id);
}

async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (i < list.length) {
      const idx = i++;
      out[idx] = await fn(list[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Fotos por ítem de ML (`{ at, value }`): solo lo que usa mlPicturesFor, para no guardar el ítem entero. */
const itemPhotosMemo = new Map();

function slimItem(it) {
  return {
    id: it.id,
    pictures: (it.pictures || []).map((p) => ({ id: p.id, secure_url: p.secure_url, url: p.url })),
    variations: (it.variations || []).map((v) => ({ id: v.id, picture_ids: v.picture_ids || [] })),
    secure_thumbnail: it.secure_thumbnail ?? null,
  };
}

/**
 * Fotos de los ítems de la lista. Se piden solo las que no están en memoria (o vencieron), y lo que
 * ML no devolvió (una tanda del multiget con 429/5xx se pierde entera: getItems la saltea) se pide
 * una segunda vez. Si igual falta, se usa la foto vencida si hay: una foto vieja es mejor que
 * ninguna. `missing` = ítems que quedaron sin foto.
 */
async function loadItemPhotos(token, itemIds, now) {
  const items = new Map();
  let toFetch = [];
  for (const id of itemIds) {
    // Sin `fresh()`: ese borra lo vencido, y acá lo vencido sirve de respaldo si ML no contesta.
    const hit = itemPhotosMemo.get(id);
    if (hit && now.getTime() - hit.at <= ITEM_PHOTOS_TTL_MS) items.set(id, hit.value);
    else toFetch.push(id);
  }
  const fromMemo = items.size;
  const requested = toFetch.length;
  for (let attempt = 0; attempt < 2 && toFetch.length; attempt++) {
    // Sin `attributes`: con `/items/bulk` el filtro de campos dejaba los ítems sin foto (desde el
    // 2026-12-05 todo salía "sin foto"). El crawl pide el ítem entero y anda; son pocos ítems y
    // quedan 6 h en memoria, así que el peso extra no importa.
    const got = await ml.getItems(token, toFetch).catch((e) => {
      console.warn('[Despachos] fotos ML:', e?.message);
      return [];
    });
    for (const it of got || []) {
      if (!it?.id) continue;
      const slim = slimItem(it);
      items.set(String(it.id), slim);
      itemPhotosMemo.set(String(it.id), { at: now.getTime(), value: slim });
    }
    toFetch = toFetch.filter((id) => !items.has(id));
  }
  for (const id of toFetch) {
    const stale = itemPhotosMemo.get(id);
    if (stale) items.set(id, stale.value);
  }
  pruneMemo(itemPhotosMemo, ITEM_PHOTOS_TTL_MS, now);
  return { items, fromMemo, requested, missing: toFetch.filter((id) => !items.has(id)) };
}

/** `{ 'ready_to_ship/printed': 3, … }` — para confirmar en los logs los substatus reales de la cuenta. */
function countByStatus(shipments) {
  const out = {};
  for (const s of shipments.values()) {
    const k = `${s?.status ?? '?'}/${s?.substatus ?? '-'}`;
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

/**
 * Lo pesado de la página (sin las notas, que van aparte: ver getDispatchNotes). Todo pasa por mlLimiter (6 en vuelo, 150 ms entre arranques), así que el
 * piso es la cantidad de requests; lo que se evita acá son las barreras entre etapas. Antes era
 * envíos (todos) → SLA (todos) → fotos → notas (todas), y cada etapa esperaba al request más lento
 * de la anterior con el caño medio vacío. Ahora cada envío es su propio pipeline: apenas llega,
 * arrancan su SLA y las notas de sus órdenes, mientras otros envíos siguen en vuelo.
 */
async function loadMl(now) {
  const t0 = Date.now();
  const token = await getMlToken();
  const sellerId = tokens.mercadolibre?.user_id;
  if (!token || !sellerId) throw new Error('Mercado Libre no está conectado');

  const from = new Date(now.getTime() - ML_LOOKBACK_DAYS * MS_DAY).toISOString();
  const orders = await ml.getOrdersWindow(token, sellerId, from, now.toISOString());
  const tOrders = Date.now();
  // Solo interesan las pagadas sin entregar y las canceladas recientes; el resto ni se mira.
  const relevant = orders.filter((o) => {
    const st = String(o.status).toLowerCase();
    if (st === 'paid') return !(o.tags || []).includes('delivered');
    if (st === 'cancelled') return cancelledRecently([o], now);
    return false;
  });

  const paidByShipment = new Map();
  for (const o of relevant) {
    const sid = getShipmentIdFromOrder(o);
    if (!sid) continue;
    if (!paidByShipment.has(String(sid))) paidByShipment.set(String(sid), []);
    if (String(o.status).toLowerCase() === 'paid') paidByShipment.get(String(sid)).push(String(o.id));
  }
  const shipmentIds = [...paidByShipment.keys()];

  const shipments = new Map();
  const slas = new Map();
  /** Envíos que se van a mostrar (pendientes o despachados hoy): de esos se piden las fotos. */
  const shownIds = new Set();
  let memoHits = 0;
  let slaCount = 0;

  // El SLA (horario límite) casi no se mueve y "atrasado" igual se calcula contra la hora: se
  // recuerda SLA_TTL_MS. El estado del envío NO: es lo que dice si ya se despachó.
  const loadSla = async (id) => {
    const memo = fresh(slaMemo, id, SLA_TTL_MS, now);
    if (memo) { slas.set(id, memo); return; }
    slaCount++;
    const sla = await ml.getShipmentSla(token, id);
    if (sla) { slas.set(id, sla); slaMemo.set(id, { at: now.getTime(), value: sla }); }
  };

  await mapLimit(shipmentIds, 6, async (id) => {
    let s = finalShipments.get(id);
    if (s) memoHits++;
    else {
      s = await ml.getShipment(token, id);
      if (!s) return;
      rememberFinal(s);
    }
    shipments.set(id, s);
    const pending = isPendingShipment(s);
    if (!pending && !isDispatchedToday(s, now)) return;
    shownIds.add(id);
    // Un despachado ya está en el correo: no hace falta su SLA. Las notas van aparte (getDispatchNotes).
    if (pending) await loadSla(id);
  });
  const tShipments = Date.now();
  pruneMemo(slaMemo, SLA_TTL_MS, now);

  console.info('[Despachos] envíos ML:', JSON.stringify(countByStatus(shipments)));

  // Fotos: solo de los ítems de paquetes que se van a mostrar.
  const shown = relevant.filter((o) => {
    const sid = getShipmentIdFromOrder(o);
    return String(o.status).toLowerCase() === 'cancelled' || (sid && shownIds.has(String(sid)));
  });
  const itemIds = [...new Set(shown.flatMap((o) => (o.order_items || []).map((it) => String(it?.item?.id ?? ''))).filter(Boolean))];
  const photos = await loadItemPhotos(token, itemIds, now);
  const items = photos.items;
  if (photos.missing.length) mlPhotosMissing = true;

  const tEnd = Date.now();
  console.info(
    `[Despachos] ML en ${tEnd - t0} ms — órdenes ${tOrders - t0} ms (${orders.length}, ${relevant.length} relevantes)`
    + ` · envíos+SLA ${tShipments - tOrders} ms (${shipmentIds.length} envíos, ${memoHits} de memoria, ${slaCount} SLA)`
    + ` · fotos ${tEnd - tShipments} ms (${itemIds.length} ítems, ${photos.fromMemo} de memoria, ${photos.requested} pedidos, ${photos.missing.length} sin foto)`,
  );

  const { pending, cancelled } = buildMlPackages(relevant, { shipments, slas, items, now });
  return [...pending, ...cancelled];
}

async function loadTn(now) {
  const t = tokens.tiendanube;
  if (!t?.access_token || !t?.store_id) throw new Error('Tienda Nube no está conectada');
  const base = { status: 'open', payment_status: 'paid' };
  const [unpacked, unfulfilled, cancelledOrders] = await Promise.all([
    tn.listOrders(t.access_token, t.store_id, { ...base, shipping_status: 'unpacked' }),
    tn.listOrders(t.access_token, t.store_id, { ...base, shipping_status: 'unfulfilled' }),
    tn.listOrders(t.access_token, t.store_id, {
      status: 'cancelled',
      updated_at_min: new Date(now.getTime() - CANCELLED_WINDOW_HOURS * MS_HOUR).toISOString(),
    }),
  ]);
  const byId = new Map();
  for (const o of [...unpacked, ...unfulfilled]) if (isTnPending(o)) byId.set(String(o.id), o);
  const pending = [...byId.values()].map((o) => buildTnPackage(o));
  const cancelled = cancelledOrders
    .filter((o) => !['pending', 'abandoned'].includes(String(o.payment_status).toLowerCase()))
    .filter((o) => !TN_DONE_SHIPPING.has(String(o.shipping_status ?? '').toLowerCase()))
    .map((o) => buildTnPackage(o, { cancelled: true }));
  return [...pending, ...cancelled];
}

let cache = null; // { at, packages, errors, photosMissing }
/** La última carga de ML dejó productos sin foto: la caché no dura los 60 s (ver getDispatchList). */
let mlPhotosMissing = false;
/** Con fotos faltantes la lista se vuelve a armar a los pocos segundos, no al minuto. */
const CACHE_TTL_PHOTOS_MISSING_MS = 10_000;
/** Carga de ML+TN en curso, compartida entre requests simultáneos. */
let inFlight = null;

async function loadAll(now) {
  const errors = {};
  mlPhotosMissing = false;
  const [mlRes, tnRes] = await Promise.allSettled([loadMl(now), loadTn(now)]);
  const packages = [];
  if (mlRes.status === 'fulfilled') packages.push(...mlRes.value);
  else { errors.ml = describeError(mlRes.reason); console.warn('[Despachos] ML:', mlRes.reason?.message); }
  if (tnRes.status === 'fulfilled') packages.push(...tnRes.value);
  else { errors.tn = describeError(tnRes.reason); console.warn('[Despachos] TN:', tnRes.reason?.message); }
  cache = { at: now.getTime(), packages, errors, photosMissing: mlPhotosMissing };
}

/**
 * Lista para la página. `refresh` saltea la caché (botón "Actualizar"). Si un canal falla, el otro
 * se devuelve igual y `errors` dice cuál no se pudo leer — una lista vacía nunca debe significar
 * "no hay pedidos" cuando en realidad ML no contestó.
 */
export async function getDispatchList({ refresh = false, now = new Date() } = {}) {
  // Las marcas son del hub (no de ML/TN): se leen en paralelo con la carga.
  const marksP = db.getDispatchMarks();
  const ttl = cache?.photosMissing ? CACHE_TTL_PHOTOS_MISSING_MS : CACHE_TTL_MS;
  if (refresh || !cache || now.getTime() - cache.at > ttl) {
    // Una carga en vuelo se comparte: abrir la página y apretar "Actualizar" a la vez (o dos
    // personas mirando) no dispara dos tandas enteras contra ML. La que está en vuelo ya es fresca.
    if (!inFlight) inFlight = loadAll(now).finally(() => { inFlight = null; });
    await inFlight;
  }
  const marks = await marksP;
  return {
    generatedAt: new Date(cache.at).toISOString(),
    today: arDayKey(now),
    packages: finalizePackages(cache.packages, marks),
    errors: cache.errors,
  };
}

/** Notas de ML de la lista en caché: `{ at, promise }`, atadas a `cache.at`. */
let notesCache = null;

async function loadMlNotes(packages) {
  const t0 = Date.now();
  const token = await getMlToken();
  const targets = packages.filter((p) => p.channel === 'ml' && !p.cancelled && p.noteOrderId);
  const notes = {};
  let failed = 0;
  await mapLimit(targets, 6, async (p) => {
    try {
      const list = await ml.getOrderNotes(token, p.noteOrderId);
      if (list.length) notes[p.saleId] = list.map((text) => ({ text, author: 'seller' }));
    } catch (e) {
      failed++;
      console.warn(`[Despachos] notas de la orden ${p.noteOrderId}:`, e?.message);
    }
  });
  console.info(`[Despachos] notas ML en ${Date.now() - t0} ms (${targets.length} ventas, ${failed} fallidas)`);
  return { notes, failed };
}

/**
 * Notas de las ventas de ML, aparte de la lista: son un pedido a ML por venta (~1/3 del total), así
 * que la página muestra la lista apenas está y las notas llegan después. Siempre frescas: se piden
 * de nuevo cada vez que la lista se recarga, y se comparten entre los requests de la misma lista.
 * Se piden DESPUÉS de la lista (no en paralelo) a propósito: todo pasa por el mismo limitador de ML,
 * así que en paralelo le sacarían turnos a los envíos y la lista tardaría más en aparecer.
 */
export async function getDispatchNotes({ now = new Date() } = {}) {
  if (!cache || inFlight) await getDispatchList({ now });
  if (!notesCache || notesCache.at !== cache.at) {
    const promise = loadMlNotes(cache.packages);
    notesCache = { at: cache.at, promise };
    promise.catch(() => { if (notesCache?.promise === promise) notesCache = null; });
  }
  const { notes, failed } = await notesCache.promise;
  return { generatedAt: new Date(cache.at).toISOString(), notes, failed };
}

function describeError(e) {
  if (e?.statusCode === 429) return 'La API no contestó (demasiados pedidos seguidos). Probá de nuevo en un minuto.';
  return e?.message || 'No se pudo leer';
}

/** Solo para tests. */
export function _resetDispatchCache() {
  cache = null;
  inFlight = null;
  notesCache = null;
  finalShipments.clear();
  slaMemo.clear();
  itemPhotosMemo.clear();
  mlPhotosMissing = false;
}
