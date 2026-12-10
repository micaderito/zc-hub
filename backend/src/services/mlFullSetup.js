/**
 * "Pasar a Full" (Publicaciones): prepara una publicación de ML para mandarla a Full.
 * Diseño: docs/plans/2026-12-01-ml-full-design.md.
 *
 * Sin Flex, la publi que va a Full deja de tener stock propio cuando ML recibe la mercadería. Para
 * seguir vendiendo con drop_off y sincronizado con TN:
 *
 * 1. `copy:<sku>`  — se crea una COPIA de la publicación con el SKU de siempre (la normal).
 * 2. `rename:<sku>` — la original (la que posiciona y va a Full) pasa a `<sku>-FULL`.
 * 3. `stock:<sku>` — se reparte el stock: la original queda con su RESERVA (solo la vende ella) y la
 *    copia + TN con el resto (sincronizadas como siempre).
 *
 * Corre como job del publish worker (`kind: 'full'`), una unidad por paso: si algo falla,
 * reintentar saltea lo que ya quedó hecho, y cada paso es idempotente por su cuenta (la copia se
 * busca por SKU antes de crearla).
 *
 * Una clásica con variaciones (`legacy`) se copia ENTERA (la original pasa entera a la logística
 * Full): la cuenta es User Products y ML ya no deja crear ítems con `variations[]`, así que la copia
 * es una ficha con un ítem por variante. Las variantes que no van a Full quedan en la original con
 * stock 0 y todo su stock en la copia.
 */
import { fullSkuOf, isFullRow, fullBaseSku } from '../lib/mlFull.js';

// ─────────────────────────────────────────────────────────────────────────────
// Período de preparación (hasta que ML recibe la mercadería): la publi Full todavía vende con
// drop_off y tiene una RESERVA de stock propio, aparte del stock compartido de la copia + TN.
// ─────────────────────────────────────────────────────────────────────────────

const err400 = (msg) => Object.assign(new Error(msg), { status: 400 });

/**
 * Las reservas de un producto del hub: una por variante con publi Full (SKU `-FULL`).
 * `{ sku, name, mlMarked, full: {itemId, variationId, stock}, normal: {…} | null, tn: {…} | null }`.
 *
 * `mlMarked` = ML ya le puso su marca de Full (`inventory_id`). Eso pasa apenas se arma el envío a
 * Full en ML, días ANTES de que retire la mercadería: hasta entonces la publi sigue vendiendo su
 * reserva con drop_off y la usuaria tiene que poder cambiarla (incidente 2026-12-06: con la marca
 * la reserva desaparecía y no había forma de mandar menos). No se distingue "ya está en el
 * depósito de ML" desde la foto: si ML ya maneja el stock, rechaza la escritura y la Cola ML lo dice.
 */
export function fullReserves(group) {
  const rows = group?.rows || [];
  const out = [];
  for (const r of rows) {
    // La opción de venta Full de un User Product no tiene reserva: su stock lo maneja ML (ver
    // services/mlFullPlans.js para lo que se manda).
    if (!r.full || !r.ml || r.ml.fullOption || r.ml.fullLeftover) continue;
    const sku = fullBaseSku(r.ml.sku);
    const pair = rows.find((x) => !x.full && x.sku === sku);
    out.push({
      sku,
      fullSku: r.ml.sku,
      name: r.ml.variationName || pair?.ml?.variationName || null,
      mlMarked: r.ml.full === true,
      full: { itemId: r.ml.itemId, variationId: r.ml.variationId || null, stock: Number(r.ml.stock) || 0 },
      normal: pair?.ml ? { itemId: pair.ml.itemId, variationId: pair.ml.variationId || null, stock: Number(pair.ml.stock) || 0 } : null,
      tn: pair?.tn ? { productId: pair.tn.productId, variantId: pair.tn.variantId, stock: Number(pair.tn.stock) || 0 } : null,
    });
  }
  return out;
}

/** Escrituras (valores absolutos) para dejar la reserva en `full` y sumar `delta` a la copia + TN. */
function splitWrites(res, fullStock, delta, label) {
  return absoluteWrites(res, fullStock, { normal: res.normal ? res.normal.stock + delta : null, tn: res.tn ? res.tn.stock + delta : null }, label);
}

/** Escrituras con valores absolutos: la publi Full en `fullStock`, la copia y TN en `shared`. */
function absoluteWrites(res, fullStock, shared, label) {
  const writes = [{ channel: 'ml', itemId: res.full.itemId, variationId: res.full.variationId, qty: fullStock, sku: res.fullSku, label, fullReserve: true }];
  if (res.normal) writes.push({ channel: 'ml', itemId: res.normal.itemId, variationId: res.normal.variationId, qty: shared.normal, sku: res.sku, label });
  if (res.tn) writes.push({ channel: 'tn', productId: res.tn.productId, variantId: res.tn.variantId, qty: shared.tn, sku: res.sku, label });
  return writes;
}

/**
 * "Repartir stock" (después de "Pasar a Full"): deja cada lado en el número que eligió la usuaria.
 * `variants` = `[{ sku, full, shared }]`, valores ABSOLUTOS: `full` = reserva de la publi Full,
 * `shared` = stock de la copia y de TN (quedan iguales, sincronizadas). El front ofrece repartir el
 * total (full + shared = lo que hay) o cargar los dos a mano; para el backend es lo mismo.
 * Solo se escribe lo que cambia.
 */
export function planFullSplit(group, variants) {
  const reserves = fullReserves(group);
  const writes = [];
  const summary = [];
  const int = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && Math.floor(n) === n ? n : null;
  };
  for (const v of Array.isArray(variants) ? variants : []) {
    const res = reserves.find((x) => x.sku === v?.sku);
    if (!res) throw err400(`${v?.sku}: no tiene una publi Full.`);
    const full = int(v.full);
    const shared = int(v.shared);
    if (full == null || shared == null) throw err400(`${res.sku}: los stocks tienen que ser números enteros, 0 o más.`);
    const label = 'Repartir stock con Full';
    for (const w of absoluteWrites(res, full, { normal: shared, tn: shared }, label)) {
      const now = w.channel === 'tn' ? res.tn.stock : w.fullReserve ? res.full.stock : res.normal.stock;
      if (w.qty !== now) writes.push(w);
    }
    summary.push({ sku: res.sku, full: { before: res.full.stock, after: full }, shared: { before: res.normal?.stock ?? res.tn?.stock ?? null, after: shared } });
  }
  if (!summary.length) throw err400('No hay nada para guardar.');
  return { writes, summary };
}

/**
 * "Pasar unidades": mueve `qty` unidades entre la reserva de la publi Full y el stock compartido de
 * la copia + TN. `qty > 0` = a la publi Full; `qty < 0` = de vuelta a la copia. No cambia el total.
 */
export function planFullMove(group, sku, qty) {
  const res = fullReserves(group).find((x) => x.sku === sku);
  if (!res) throw err400('Ese producto no tiene una publi Full en preparación.');
  const q = Math.trunc(Number(qty));
  if (!q) throw err400('Indicá cuántas unidades pasar.');
  const shared = Math.min(res.normal?.stock ?? Infinity, res.tn?.stock ?? Infinity);
  if (q > 0 && q > (Number.isFinite(shared) ? shared : 0)) throw err400(`La copia y Tienda Nube tienen ${Number.isFinite(shared) ? shared : 0}: no alcanza para pasar ${q}.`);
  if (q < 0 && -q > res.full.stock) throw err400(`La publi Full tiene ${res.full.stock} de reserva: no alcanza para devolver ${-q}.`);
  return { reserve: res, writes: splitWrites(res, res.full.stock + q, -q, 'Pasar unidades a Full') };
}

/**
 * "Mandé unidades a Full" (el día del retiro): la reserva de la publi Full deja de ser stock propio
 * (queda en 0 hasta que ML active Full con el stock de su depósito). Si se mandaron menos que la
 * reserva, la diferencia vuelve a la copia + TN; si se mandaron más, sale de ahí.
 * `sent` = `[{ sku, units }]`.
 */
export function planFullSent(group, sent) {
  const reserves = fullReserves(group);
  const writes = [];
  const summary = [];
  for (const s of Array.isArray(sent) ? sent : []) {
    const res = reserves.find((x) => x.sku === s.sku);
    if (!res) throw err400(`${s.sku}: no tiene una publi Full en preparación.`);
    const units = Math.trunc(Number(s.units));
    if (!Number.isFinite(units) || units < 0) throw err400(`${s.sku}: indicá cuántas unidades se llevaron.`);
    const delta = res.full.stock - units; // > 0 sobran (vuelven a la copia); < 0 faltaban (salen de la copia)
    const shared = Math.min(res.normal?.stock ?? Infinity, res.tn?.stock ?? Infinity);
    if (delta < 0 && -delta > (Number.isFinite(shared) ? shared : 0)) {
      throw err400(`${s.sku}: mandaste ${units} con ${res.full.stock} de reserva, y la copia y Tienda Nube no tienen ${-delta} más.`);
    }
    writes.push(...splitWrites(res, 0, delta, 'Envío a Full'));
    summary.push({ sku: res.sku, reserve: res.full.stock, units, delta });
  }
  if (!summary.length) throw err400('No hay nada para registrar.');
  return { writes, summary };
}

/** Aplica las escrituras (ML por la Cola con historial; TN directo con historial). */
export async function applyFullWrites(writes, deps) {
  const results = [];
  for (const w of writes) {
    if (w.channel === 'ml') {
      const id = await deps.enqueueMlTask({
        kind: 'stock_ml_set',
        itemId: w.itemId,
        variationId: w.variationId || null,
        targetQty: Math.max(0, w.qty),
        idempotencyKey: `stock_ml_set:${w.itemId}:${w.variationId || ''}`,
        contextJson: JSON.stringify({ sku: w.sku, productDisplay: w.label, ...(w.fullReserve ? { fullReserve: true } : {}) }),
      });
      results.push({ ...w, ok: id != null, queued: true });
    } else {
      const ok = await deps.setTnStockManual(w.productId, w.variantId, Math.max(0, w.qty), { logPrefix: '[Full]' });
      results.push({ ...w, ok: !!ok });
    }
  }
  return results;
}

/** Alguna vez se vendió por acá: porcentaje redondeado para mostrar. */
const pct = (x) => Math.round(x * 100);

/**
 * Reserva sugerida para la publi Full mientras se prepara el envío.
 * `share` = parte de las ventas del SKU que salieron por esta publi (0..1), o null sin datos (½).
 * Con stock ≥ 2 cada lado se queda con al menos 1; con stock 1 la unidad va a la copia.
 */
export function suggestReserve(stock, share) {
  const s = Math.max(0, Math.floor(Number(stock) || 0));
  if (s <= 1) return 0;
  const w = share == null || !Number.isFinite(share) ? 0.5 : Math.min(1, Math.max(0, share));
  return Math.min(s - 1, Math.max(1, Math.round(s * w)));
}

/**
 * Parte de las ventas de un SKU (últimos 30 días) que salieron por la publicación indicada, o null
 * si el SKU no tuvo ventas. `sales` = salida de `db.getRecentSalesBySku`.
 */
export function salesShare(sales, sku, itemId, variationId) {
  const ml = (sales?.ml || []).filter((r) => r.sku === sku);
  const own = ml
    .filter((r) => r.itemId === itemId && (!variationId || !r.variationId || String(r.variationId) === String(variationId)))
    .reduce((a, r) => a + r.qty, 0);
  const total = ml.reduce((a, r) => a + r.qty, 0) + (sales?.tn?.get?.(sku) || 0);
  return total > 0 ? own / total : null;
}

/**
 * Una clásica con variaciones (o un ítem sin User Product) no admite una segunda opción de venta, y
 * el asistente NUNCA la duplica (2026-12-08: la copia de la agenda 39000 creó dos fichas nuevas y le
 * cambió el SKU a la original). Hay que migrarla primero desde ML al modelo nuevo.
 */
const CLASSIC_BLOCKED = 'Publicación clásica: migrala en Mercado Libre a variantes con precio propio y volvé a abrir esto';

/**
 * Qué se puede pasar a Full en un producto del hub, con la sugerencia de reparto por variante.
 * Devuelve `{ publications, defaultId, hasFull }`: cada publicación de ML del producto que todavía no
 * es Full, con sus variantes (las que tienen SKU). Los ítems de una misma ficha de User Products son
 * UNA publicación con una variante por ítem. `defaultId` = la que más vendió (la que posiciona).
 */
export function planFullSetup(group, sales = null) {
  const tnBySku = new Map();
  for (const r of group.rows || []) if (r.sku && r.tn) tnBySku.set(r.sku, r.tn);
  // User Products que ya tienen más de una opción de venta: el asistente ya corrió (o se armó a mano
  // en ML). Se muestran una sola vez y bloqueados: volver a correrlo no tiene nada que hacer.
  const itemsByUp = new Map();
  for (const r of group.rows || []) {
    if (!r.ml?.upId) continue;
    if (!itemsByUp.has(r.ml.upId)) itemsByUp.set(r.ml.upId, new Set());
    itemsByUp.get(r.ml.upId).add(r.ml.itemId);
  }
  const optionUps = new Set([...itemsByUp].filter(([, ids]) => ids.size > 1).map(([up]) => up));
  const seenUp = new Set();
  const byId = new Map();
  for (const pub of group.ml || []) {
    if (pub.full) continue;
    const id = pub.format === 'up' && pub.familyName ? `fam:${pub.familyName}` : pub.itemId;
    if (!byId.has(id)) {
      byId.set(id, { id, title: pub.familyName && pub.format === 'up' ? pub.familyName : pub.title, format: pub.format, soldQuantity: 0, itemIds: [], variants: [] });
    }
    const out = byId.get(id);
    out.itemIds.push(pub.itemId);
    out.soldQuantity += pub.soldQuantity || 0;
    const rows = (group.rows || []).filter((r) => r.ml && r.ml.itemId === pub.itemId && !isFullRow(r.ml));
    for (const r of rows) {
      const ml = r.ml;
      const hasOption = !!ml.upId && optionUps.has(ml.upId);
      if (hasOption) {
        if (seenUp.has(ml.upId)) continue;
        seenUp.add(ml.upId);
      }
      const sku = ml.sku || null;
      const share = sku ? salesShare(sales, sku, ml.itemId, ml.variationId) : null;
      const stock = Number(ml.stock) || 0;
      const tn = sku ? tnBySku.get(sku) || null : null;
      out.variants.push({
        itemId: ml.itemId,
        variationId: ml.variationId || null,
        name: ml.variationName || (pub.format === 'up' ? ml.title : null),
        sku,
        fullSku: sku ? fullSkuOf(sku) : null,
        stock,
        tnStock: tn ? Number(tn.stock) || 0 : null,
        share: share == null ? null : pct(share),
        suggestedReserve: suggestReserve(stock, share),
        why: share == null
          ? 'Sin ventas en los últimos 30 días: la mitad.'
          : `El ${pct(share)}% de las ventas de este SKU (30 días) fueron por esta publicación.`,
        // Sin SKU no hay cómo renombrarla ni sincronizar la copia.
        blocked: pub.format !== 'up'
          ? CLASSIC_BLOCKED
          : !sku ? 'Sin SKU' : hasOption ? 'Ya tiene su opción de venta para Full' : null,
      });
    }
  }
  // Una opción de venta suelta (su producto ya se mostró con la otra) no deja una publicación vacía.
  const publications = [...byId.values()].filter((p) => p.variants.length);
  const defaultId = [...publications].sort((a, b) => (b.soldQuantity || 0) - (a.soldQuantity || 0))[0]?.id ?? null;
  return { publications, defaultId, hasFull: (group.ml || []).some((p) => p.full) };
}

const variantKey = (v) => `${v.itemId}:${v.variationId ?? ''}`;

/**
 * Valida el pedido del front contra el plan y arma el payload del job. `request` =
 * `{ publicationId, variants: [{ itemId, variationId, full: bool, reserve }] }`.
 * En una clásica con variaciones la original pasa entera a la logística Full: las variantes que no
 * van a Full quedan ahí con 0 y todo su stock en la copia. En una ficha de User Products cada ítem es
 * independiente: solo se tocan los elegidos.
 */
export function buildFullSetupPayload(group, plan, request) {
  const pub = plan.publications.find((p) => p.id === request?.publicationId);
  if (!pub) throw Object.assign(new Error('Esa publicación no es de este producto o ya es Full.'), { status: 400 });
  const optionMode = isOptionMode(pub);
  if (!optionMode) throw err400(`${CLASSIC_BLOCKED}. No se duplican publicaciones.`);
  const wanted = new Map((request.variants || []).map((v) => [variantKey(v), v]));
  const variants = [];
  for (const v of pub.variants) {
    const req = wanted.get(variantKey(v));
    const goesFull = pub.variants.length === 1 ? true : !!req?.full;
    if (goesFull && v.blocked) {
      throw Object.assign(new Error(`${v.name || v.sku || 'Una variante'}: ${v.blocked.toLowerCase()}, no se puede pasar a Full.`), { status: 400 });
    }
    if (optionMode) {
      // Opción de venta: no hay reserva aparte. Se anotan las unidades a mandar; el stock sigue
      // entero en la publicación hasta "Mandé unidades a Full".
      const units = goesFull ? Math.floor(Number(req?.units ?? req?.reserve ?? v.suggestedReserve)) : 0;
      if (!Number.isFinite(units) || units < 0) {
        throw Object.assign(new Error(`${v.name || v.sku}: las unidades a mandar tienen que ser 0 o más.`), { status: 400 });
      }
      variants.push({ ...v, full: goesFull, units });
      continue;
    }
    const reserve = goesFull ? Math.floor(Number(req?.reserve ?? v.suggestedReserve)) : 0;
    if (!Number.isFinite(reserve) || reserve < 0 || reserve > v.stock) {
      throw Object.assign(new Error(`${v.name || v.sku}: la reserva tiene que estar entre 0 y ${v.stock}.`), { status: 400 });
    }
    variants.push({ ...v, full: goesFull, reserve, copyStock: v.stock - reserve });
  }
  if (!variants.some((v) => v.full)) throw Object.assign(new Error('Elegí al menos una variante para mandar a Full.'), { status: 400 });
  const touched = pub.format === 'up' || optionMode ? variants.filter((v) => v.full) : variants.filter((v) => v.sku);
  const tn = {};
  for (const r of group.rows || []) if (r.sku && r.tn) tn[r.sku] = { productId: r.tn.productId, variantId: r.tn.variantId };
  // Precio de la publi Full (opcional, del paso "Precio Full"): uno por ítem de ML. En una clásica
  // el precio es del ítem entero (ML no deja precios distintos por variación en ítems legacy).
  const fullItems = new Set(variants.filter((v) => v.full).map((v) => v.itemId));
  const prices = [];
  for (const p of Array.isArray(request.prices) ? request.prices : []) {
    const price = Math.round(Number(p?.price));
    if (!fullItems.has(p?.itemId)) continue;
    if (!(price > 0)) throw Object.assign(new Error('El precio de la publi Full tiene que ser mayor a 0.'), { status: 400 });
    if (!prices.some((x) => x.itemId === p.itemId)) prices.push({ itemId: p.itemId, price });
  }
  return {
    kind: 'full',
    mode: optionMode ? 'option' : 'copy',
    groupKey: group.key,
    publicationId: pub.id,
    title: pub.title,
    format: pub.format,
    originalItemIds: pub.itemIds,
    variants: touched,
    prices,
    tn,
  };
}

/**
 * Modelo "opción de venta" (ver lib/mlFull.js): una ficha de User Products no se copia ni se renombra.
 * Se le agrega una opción de venta más al MISMO producto (comparten SKU y stock). La publicación
 * original —la que posiciona— es la que se manda a Full desde ML; la nueva sigue con envío propio.
 * Una clásica con variaciones o un ítem suelto (sin User Product) sigue con copia + `-FULL`.
 */
export function isOptionMode(pub) {
  return pub?.format === 'up';
}

/**
 * Claves de las unidades del job, en orden. Opción de venta: agregar la opción → anotar lo que se
 * manda → precio Full. Copia: copiar → renombrar → repartir stock → precio Full.
 */
export function fullSetupUnits(payload) {
  if (payload.mode === 'option') {
    return [
      ...payload.variants.map((v) => `option:${v.sku}`),
      // El precio Full NO se aplica acá: se guarda en el plan y se pone cuando ML recibe la mercadería
      // (checkFullActivations). Antes de eso la original vende con envío propio, y con el precio Full
      // le cobraba de más al comprador (Agenda Aura, 2026-12-08).
      ...payload.variants.map((v) => `plan:${v.sku}`),
    ];
  }
  return [
    ...payload.variants.map((v) => `copy:${v.sku}`),
    ...payload.variants.filter((v) => v.full).map((v) => `rename:${v.sku}`),
    ...payload.variants.map((v) => `stock:${v.sku}`),
    ...(payload.prices || []).map((p) => `price:${p.itemId}`),
  ];
}

// ─────────────────────────────────────────────────────────────────────────────
// Ejecución (I/O). `deps` se inyecta para los tests.
// ─────────────────────────────────────────────────────────────────────────────

/** Atributo del ítem → como va en el body de POST /items (con su id de valor si lo tiene). */
function attrForBody(a) {
  if (!a?.id) return null;
  if (a.value_id != null && a.value_id !== '') return { id: a.id, value_id: String(a.value_id), value_name: a.value_name ?? null };
  if (a.value_name != null && a.value_name !== '') return { id: a.id, value_name: String(a.value_name) };
  if (Array.isArray(a.values) && a.values.length) {
    const v = a.values[0];
    if (v?.id) return { id: a.id, value_id: String(v.id), value_name: v.name ?? null };
    if (v?.name) return { id: a.id, value_name: String(v.name) };
  }
  return null;
}

/** Atributos de solo lectura de la categoría (ML los rechaza o los ignora en un alta). */
async function readOnlyAttrIds(deps, token, categoryId) {
  const out = new Set();
  const attrs = await deps.ml.getCategoryAttributes(token, categoryId).catch(() => null);
  for (const a of attrs || []) {
    const t = a.tags || {};
    if (t.read_only || t.fixed || t.inferred) out.add(a.id);
  }
  return out;
}

/**
 * Body de POST /items para la copia de una variante (o del ítem entero si no tiene variaciones).
 * Copia categoría, precio, tipo de publicación, condición, envío, garantía, características y
 * fotos (por URL: ML las baja sola). La cuenta es User Products: va `family_name`, no `title`.
 */
export function buildCopyBody(item, variation, { sku, stock, readOnly = new Set(), userProducts = true }) {
  const skip = new Set(['SELLER_SKU', ...readOnly]);
  const byId = new Map();
  for (const a of item.attributes || []) {
    if (!a?.id || skip.has(a.id)) continue;
    const v = attrForBody(a);
    if (v) byId.set(a.id, v);
  }
  // Los atributos de la variación (el color, etc.) van como atributos del ítem nuevo.
  for (const a of [...(variation?.attribute_combinations || []), ...(variation?.attributes || [])]) {
    if (!a?.id || skip.has(a.id)) continue;
    const v = attrForBody(a);
    if (v) byId.set(a.id, v);
  }
  byId.set('SELLER_SKU', { id: 'SELLER_SKU', value_name: sku });

  const picById = new Map((item.pictures || []).map((p) => [String(p.id), p]));
  const picIds = variation?.picture_ids?.length ? variation.picture_ids.map(String) : (item.pictures || []).map((p) => String(p.id));
  const pictures = picIds
    .map((id) => picById.get(id))
    .filter(Boolean)
    .map((p) => ({ source: p.secure_url || p.url }))
    .filter((p) => p.source);

  const body = {
    category_id: item.category_id,
    price: variation?.price ?? item.price,
    currency_id: item.currency_id || 'ARS',
    available_quantity: Math.max(0, Math.floor(Number(stock) || 0)),
    buying_mode: item.buying_mode || 'buy_it_now',
    listing_type_id: item.listing_type_id,
    condition: item.condition,
    pictures,
    attributes: [...byId.values()],
    sale_terms: (item.sale_terms || []).map(attrForBody).filter(Boolean),
    shipping: {
      mode: item.shipping?.mode === 'custom' || item.shipping?.mode === 'not_specified' ? item.shipping.mode : 'me2',
      free_shipping: !!item.shipping?.free_shipping,
      local_pick_up: !!item.shipping?.local_pick_up,
    },
  };
  if (item.video_id) body.video_id = item.video_id;
  if (userProducts) body.family_name = item.family_name || item.title;
  else body.title = item.title;
  return body;
}

/**
 * `user_product_id` que comparten la original (o su variación) y la copia, o `null` si son
 * productos distintos o ML no informa el dato. Lee la copia en vivo (no de la caché de ítems).
 */
async function sharedUserProduct(deps, token, original, variationId, copyId) {
  const variation = variationId && original?.variations?.length
    ? original.variations.find((x) => String(x.id) === String(variationId)) ?? null
    : null;
  const originalUp = variation?.user_product_id || original?.user_product_id || null;
  if (!originalUp) return null;
  const copy = await deps.ml.getItem(token, copyId).catch(() => null);
  const copyUp = copy?.user_product_id || null;
  return copyUp && copyUp === originalUp ? copyUp : null;
}

/**
 * Body de `POST /user-products/{id}/items` para la opción de venta nueva: solo lo que es de cada
 * opción (precio, tipo de publicación, envío, garantía). El título, los atributos (SKU incluido), las
 * fotos y el stock son del User Product: ML los hereda y rechaza que se manden.
 */
export function buildOptionBody(item) {
  const body = {
    price: item.price,
    category_id: item.category_id,
    currency_id: item.currency_id || 'ARS',
    buying_mode: item.buying_mode || 'buy_it_now',
    listing_type_id: item.listing_type_id,
  };
  const ship = item.shipping || {};
  // Sin `local_pick_up`: `POST /user-products/{id}/items` lo rechaza ("invalid fields [local_pick_up]", Aura 2026-12-07).
  body.shipping = { mode: ship.mode || 'me2', free_shipping: !!ship.free_shipping };
  const terms = (item.sale_terms || [])
    .filter((t) => t?.id && (t.value_id || t.value_name))
    .map((t) => (t.value_id ? { id: t.id, value_id: t.value_id } : { id: t.id, value_name: t.value_name }));
  if (terms.length) body.sale_terms = terms;
  return body;
}

const PACKAGE_ATTRS = [
  ['SELLER_PACKAGE_HEIGHT', 'cm'],
  ['SELLER_PACKAGE_WIDTH', 'cm'],
  ['SELLER_PACKAGE_LENGTH', 'cm'],
  ['SELLER_PACKAGE_WEIGHT', 'g'],
];

/**
 * Medidas del paquete de la publicación original, como atributos para `POST /user-products/{id}/items`.
 * Salen de sus `SELLER_PACKAGE_*` y, si faltan, de `shipping.dimensions` ("alto x ancho x largo,peso"
 * en cm y g). `null` si no están las cuatro.
 */
export function packageAttrsOf(item) {
  const byId = new Map((item?.attributes || []).map((a) => [a?.id, a]));
  const dims = String(item?.shipping?.dimensions || '').match(/^\s*([\d.]+)\s*x\s*([\d.]+)\s*x\s*([\d.]+)\s*,\s*([\d.]+)\s*$/i);
  const fromDims = dims ? [dims[1], dims[2], dims[3], dims[4]] : [];
  const out = [];
  PACKAGE_ATTRS.forEach(([id, unit], i) => {
    const a = byId.get(id);
    const num = toBaseUnit(a, unit);
    if (num > 0) {
      out.push({ id, value_name: `${Math.ceil(num)} ${unit}` });
      return;
    }
    const n = Number(fromDims[i]);
    if (n > 0) out.push({ id, value_name: `${Math.ceil(n)} ${unit}` });
  });
  return out.length === PACKAGE_ATTRS.length ? out : null;
}

/** Factor a cm / g desde la unidad que trae ML. */
const UNIT_FACTOR = { cm: 1, mm: 0.1, m: 100, g: 1, kg: 1000 };

/**
 * Valor de un atributo de medida pasado a `base` (cm o g), sin redondear: `0.3 kg` → 300. Lee
 * `value_struct` y, si no está, `value_name` ("1.500 g", "2,5 cm"). `NaN` si no hay número.
 */
function toBaseUnit(a, base) {
  if (!a) return NaN;
  let num = Number(a.value_struct?.number);
  let unit = a.value_struct?.unit;
  if (!(num > 0)) {
    const m = String(a.value_name ?? '').trim().match(/^([\d.,]+)\s*([a-z]*)/i);
    if (!m) return NaN;
    // "1.500" = mil quinientos (separador de miles); la coma es la decimal.
    const raw = /^\d{1,3}(\.\d{3})+(,\d+)?$/.test(m[1]) ? m[1].replace(/\./g, '') : m[1];
    num = Number(raw.replace(',', '.'));
    unit = m[2];
  }
  const factor = UNIT_FACTOR[String(unit || base).toLowerCase()];
  return factor ? num * factor : NaN;
}

/** ML pide las medidas del paquete en la opción nueva (fichas que vienen de migrar una clásica). */
const needsPackageAttrs = (e) => /seller_package/i.test(String(e?.message || ''));

/**
 * Agrega la opción de venta. Primero sin atributos (lo normal: los hereda del User Product). Si ML
 * contesta que faltan las medidas del paquete —pasa con fichas creadas al migrar una clásica desde ML
 * (2026-12-09)— reintenta mandando las de la original.
 */
async function addOption(deps, token, upId, original) {
  const body = buildOptionBody(original);
  try {
    return await deps.ml.addUserProductItem(token, upId, body);
  } catch (e) {
    if (!needsPackageAttrs(e)) throw e;
    const pkg = packageAttrsOf(original);
    if (!pkg) {
      throw new Error(`Mercado Libre pide las medidas del paquete (alto, ancho, largo y peso) y la publicación ${original.id} no las tiene cargadas. Cargalas en Mercado Libre y volvé a intentar.`);
    }
    return deps.ml.addUserProductItem(token, upId, { ...body, attributes: pkg });
  }
}

const ML_TASK_MAX_ATTEMPTS = 5; // mismo tope que claimNextMlTask
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Espera a que la Cola ML aplique la tarea (hasta `deps.mlTaskWaitMs`, 45 s). Tira si la dio por
 * fallada; si sigue en curso lo dice en el detalle. Sin `getMlTaskStatus` (tests viejos) no espera.
 */
async function waitQueuedStock(deps, taskId) {
  if (!deps.getMlTaskStatus || taskId == null) return '';
  const limit = deps.mlTaskWaitMs ?? 45_000;
  const start = Date.now();
  for (;;) {
    const t = await deps.getMlTaskStatus(taskId);
    if (!t || t.status === 'done') return '';
    if (t.status !== 'pending' && Number(t.attempts) >= ML_TASK_MAX_ATTEMPTS) {
      throw new Error(`La Cola ML no pudo aplicar la reserva (#${taskId})${t.lastError ? `: ${t.lastError}` : ''}. Se puede reintentar desde Cola ML.`);
    }
    if (Date.now() - start >= limit) return ` · sigue en la Cola ML (#${taskId}${t.lastError ? `, reintentando: ${t.lastError}` : ''})`;
    await sleep(Math.min(1000, limit / 5));
  }
}

/**
 * Corre el job. `ctx` = `{ token, report(unitKey, {status, externalId?, detail?}), done: Set<unitKey>, isCancelled() }`.
 * `deps` = `{ ml, isUserProductSeller, setTnStockManual, enqueueMlTask, getMlTaskStatus?, patchMlSku, refreshMlItem, sellerId }`.
 * Devuelve `{ ok, total }`.
 */
export async function runFullSetup(payload, ctx, deps) {
  const keys = fullSetupUnits(payload);
  // El modelo viejo (copia + `-FULL`) ya no corre nunca, ni al reintentar un job de antes.
  if (payload.mode !== 'option') {
    for (const key of keys) {
      if (!ctx.done.has(key)) await ctx.report(key, { status: 'error', detail: `${CLASSIC_BLOCKED}. No se duplican publicaciones.` });
    }
    return { ok: 0, total: keys.length };
  }
  let ok = 0;
  const token = ctx.token;
  const originals = new Set(payload.originalItemIds || payload.variants.map((v) => v.itemId));
  const items = new Map();
  const itemOf = async (id) => {
    if (!items.has(id)) {
      const it = await deps.ml.getItem(token, id);
      if (!it) throw new Error(`No se pudo leer la publicación ${id} en Mercado Libre.`);
      items.set(id, it);
    }
    return items.get(id);
  };
  const bySku = new Map(payload.variants.map((v) => [v.sku, v]));
  // Opción de venta ya creada (reintento) en el User Product: otro ítem que no sea una original, que
  // siga vendiendo (no `closed`, p. ej. las copias de Aura cerradas a mano) y que no sea de Full.
  // `null` = no hay; tira si ML no contestó (no se crea una opción a ciegas: podría duplicarla).
  const existingOption = async (upId) => {
    const found = await deps.ml.findItemIdsByUserProduct(token, deps.sellerId, upId).catch(() => null);
    if (!found) throw new Error(`No se pudieron leer las opciones de venta del producto ${upId} en Mercado Libre.`);
    for (const id of found) {
      if (originals.has(id)) continue;
      const it = await deps.ml.getItem(token, id).catch(() => null);
      if (!it || it.status === 'closed') continue;
      if (String(it.shipping?.logistic_type || '').toLowerCase() === 'fulfillment') continue;
      return id;
    }
    return null;
  };
  const userProducts = await deps.isUserProductSeller(token);
  const readOnlyByCat = new Map();
  const descriptions = new Map();
  const touched = new Set(originals);
  const optionIds = new Map();

  for (const key of keys) {
    if (await ctx.isCancelled?.()) break;
    if (ctx.done.has(key)) { ok++; continue; }
    const step = key.slice(0, key.indexOf(':'));
    const sku = key.slice(key.indexOf(':') + 1);
    const v = bySku.get(sku);
    try {
      if (step === 'option') {
        // Idempotencia: la opción nueva es otro ítem del mismo User Product que no sea una original.
        const original = await itemOf(v.itemId);
        const upId = original.user_product_id;
        if (!upId) throw new Error(`La publicación ${v.itemId} no tiene User Product en Mercado Libre.`);
        let id = await existingOption(upId);
        if (!id) {
          const created = await addOption(deps, token, upId, original);
          id = created?.id;
          if (!id) throw new Error('Mercado Libre no devolvió el id de la opción de venta nueva.');
          if (!descriptions.has(v.itemId)) descriptions.set(v.itemId, await deps.ml.getItemDescription(token, v.itemId).catch(() => null));
          const text = descriptions.get(v.itemId);
          if (text) await deps.ml.setItemDescription(token, id, text).catch((e) => console.warn('[Full] descripción de %s: %s', id, e.message));
        }
        touched.add(id);
        optionIds.set(sku, { upId, normalItemId: id });
        await ctx.report(key, { status: 'ok', externalId: id, detail: `Opción de venta ${id} en el producto ${upId} (mismo SKU y stock)` });
      } else if (step === 'plan') {
        let ids = optionIds.get(sku);
        if (!ids) {
          // Reintento con la opción ya creada en una corrida anterior.
          const original = await itemOf(v.itemId);
          const upId = original.user_product_id;
          ids = { upId, normalItemId: await existingOption(upId) };
        }
        await deps.upsertFullPlan({
          groupKey: payload.groupKey, sku, upId: ids.upId, fullItemId: v.itemId, normalItemId: ids.normalItemId,
          units: v.units, actor: ctx.actor ?? null,
          fullPrice: (payload.prices || []).find((p) => p.itemId === v.itemId)?.price ?? null,
        });
        const fp = (payload.prices || []).find((p) => p.itemId === v.itemId)?.price;
        await ctx.report(key, { status: 'ok', externalId: v.itemId, detail: `A mandar a Full: ${v.units} u. El stock queda entero hasta que confirmes el envío.${fp ? ` Precio Full $${fp.toLocaleString('es-AR')}: se aplica cuando Mercado Libre reciba la mercadería.` : ''}` });
      } else if (step === 'copy') {
        // Idempotencia: la copia es la publicación con este SKU que NO es una de las originales.
        const found = (await deps.ml.findItemIdsBySellerSku(token, deps.sellerId, sku).catch(() => [])) || [];
        let id = found.find((x) => !originals.has(x)) || null;
        if (!id) {
          const original = await itemOf(v.itemId);
          const variation = v.variationId && original.variations?.length
            ? original.variations.find((x) => String(x.id) === String(v.variationId)) ?? null
            : null;
          if (variation && !userProducts) throw new Error('Copiar una publicación con variaciones necesita una cuenta User Products.');
          if (!readOnlyByCat.has(original.category_id)) readOnlyByCat.set(original.category_id, await readOnlyAttrIds(deps, token, original.category_id));
          const body = buildCopyBody(original, variation, { sku, stock: v.copyStock, readOnly: readOnlyByCat.get(original.category_id), userProducts });
          const created = await deps.ml.createItem(token, body);
          id = created?.id;
          if (!id) throw new Error('Mercado Libre no devolvió el id de la publicación nueva.');
          if (!descriptions.has(v.itemId)) descriptions.set(v.itemId, await deps.ml.getItemDescription(token, v.itemId));
          const text = descriptions.get(v.itemId);
          if (text) await deps.ml.setItemDescription(token, id, text).catch((e) => console.warn('[Full] descripción de %s: %s', id, e.message));
        }
        touched.add(id);
        // ML puede colgar la copia del MISMO User Product que la original (misma ficha y mismos
        // atributos): ahí el SKU y el stock son del User Product, no de cada ítem, así que renombrar
        // la original a `-FULL` renombra también la copia y comparten el stock (incidente
        // 2026-12-07, Agenda Aura). Sin dos productos separados no hay publi Full: se frena acá,
        // antes de renombrar nada.
        const sameUp = await sharedUserProduct(deps, token, await itemOf(v.itemId), v.variationId, id);
        if (sameUp) {
          throw new Error(`Mercado Libre sumó la copia ${id} al mismo producto que la original (${sameUp}): comparten SKU y stock, así que no se pueden separar. No se renombró nada; cerrá la copia ${id} en Mercado Libre.`);
        }
        await ctx.report(key, { status: 'ok', externalId: id, detail: `Publicación normal ${id} (SKU ${sku})` });
      } else if (step === 'rename') {
        const fullSku = fullSkuOf(sku);
        const done = v.variationId
          ? await deps.ml.updateVariationSku(token, v.itemId, v.variationId, fullSku)
          : await deps.ml.updateItemSku(token, v.itemId, fullSku);
        if (done === false) throw new Error(`Mercado Libre no aceptó el SKU ${fullSku}.`);
        await deps.patchMlSku(v.itemId, v.variationId || null, fullSku).catch(() => {});
        await ctx.report(key, { status: 'ok', externalId: v.itemId, detail: `Original → ${fullSku}` });
      } else if (step === 'stock') {
        // La original: su reserva (0 en una variante que no va a Full). Pasa por la Cola ML para
        // quedar en el historial. La copia ya se creó con su stock; TN se iguala a la copia.
        // `fullReserve`: la original ya es `-FULL` y ML puede tener puesta su marca de Full (la pone
        // apenas se la elige para un envío). Sin esto la Cola ML frenaba la reserva y la original se
        // quedaba con todo su stock (incidente 2026-12-06: Negro quedó en 25 con reserva 12).
        const taskId = await deps.enqueueMlTask({
          kind: 'stock_ml_set',
          itemId: v.itemId,
          variationId: v.variationId || null,
          targetQty: v.reserve,
          idempotencyKey: `stock_ml_set:${v.itemId}:${v.variationId || ''}`,
          contextJson: JSON.stringify({ sku: v.full ? fullSkuOf(sku) : sku, productDisplay: 'Pasar a Full · reserva', ...(v.full ? { fullReserve: true } : {}) }),
        });
        const tn = payload.tn?.[sku];
        let tnDetail = 'sin TN';
        if (tn) {
          const accepted = await deps.setTnStockManual(tn.productId, tn.variantId, v.copyStock, { logPrefix: '[Full]' });
          if (!accepted) throw new Error(`Tienda Nube no aceptó el stock ${v.copyStock} para ${sku}.`);
          tnDetail = `TN ${v.copyStock}`;
        }
        // "ok" solo si la Cola ML aplicó la reserva: antes se daba por hecho al encolar.
        const queued = await waitQueuedStock(deps, taskId);
        await ctx.report(key, { status: 'ok', detail: `${v.full ? `Full ${v.reserve}` : 'Original 0'} · normal ${v.copyStock} · ${tnDetail}${queued}` });
      } else if (step === 'price') {
        // Precio de la publi Full (la clave lleva el itemId, no un SKU). Va por la Cola ML como
        // cualquier cambio manual de precio, así queda en el historial de precios.
        const p = (payload.prices || []).find((x) => x.itemId === sku);
        const fullVariant = payload.variants.find((x) => x.full && x.itemId === sku);
        await deps.enqueueMlTask({
          kind: 'price_ml',
          itemId: sku,
          variationId: fullVariant?.variationId || null,
          targetPrice: p.price,
          idempotencyKey: `price_ml:${sku}:${p.price}`,
          contextJson: JSON.stringify({ sku: fullVariant ? `${fullVariant.sku}-FULL` : null, source: 'manual', productDisplay: payload.mode === 'option' ? 'Precio Full (opción de venta)' : 'Precio Full' }),
        });
        await ctx.report(key, { status: 'ok', externalId: sku, detail: `Precio Full $${p.price.toLocaleString('es-AR')} (Cola ML)` });
      }
      ok++;
    } catch (e) {
      await ctx.report(key, { status: 'error', detail: e.message });
      // Sin la copia no se renombra la original: el SKU de siempre se quedaría sin publi normal.
      if (step === 'copy') break;
      // Sin la opción nueva no hay publi normal que siga vendiendo: no se anota nada.
      if (step === 'option') break;
    }
  }
  for (const id of touched) await deps.refreshMlItem(id).catch(() => {});
  return { ok, total: keys.length };
}
