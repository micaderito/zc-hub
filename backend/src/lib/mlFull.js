/**
 * Envíos Full de Mercado Libre (ver CLAUDE.md, "Envíos Full", y
 * docs/plans/2026-12-01-ml-full-design.md).
 *
 * Una publicación en Full tiene su propio stock (el del depósito de ML, o la reserva mientras se
 * prepara el envío) y NO se sincroniza con nadie: ni sus ventas descuentan en TN, ni una venta de
 * TN descuenta en ella.
 *
 * - **El sufijo `-FULL` en el SKU es lo que decide.** Lo pone el asistente "Pasar a Full" (o la
 *   usuaria a mano). Sin el sufijo, la publi sigue vinculada y sincronizada con TN.
 * - **La logística de ML** (`inventory_id`, o el envío `fulfillment`) sola no alcanza: ML la pone
 *   apenas se elige la publi para una colecta, antes de que la mercadería salga. Solo distingue,
 *   dentro de una publi `-FULL`, si todavía es una reserva (`preparando`) o ya está en el depósito.
 */

export const FULL_SKU_SUFFIX = '-FULL';

/** true si el SKU termina exactamente en `-FULL` (sin importar mayúsculas). `39000-CORAZONES` no. */
export function isFullSku(sku) {
  if (typeof sku !== 'string') return false;
  const s = sku.trim().toUpperCase();
  return s.length > FULL_SKU_SUFFIX.length && s.endsWith(FULL_SKU_SUFFIX);
}

/** SKU del producto sin el sufijo de Full (`39000-FULL` → `39000`). Un SKU sin sufijo queda igual. */
export function fullBaseSku(sku) {
  if (typeof sku !== 'string') return sku;
  const s = sku.trim();
  return isFullSku(s) ? s.slice(0, -FULL_SKU_SUFFIX.length) : s;
}

/** SKU de la publi Full de un producto (`39000` → `39000-FULL`). Idempotente. */
export function fullSkuOf(sku) {
  const s = String(sku ?? '').trim();
  if (!s) return s;
  return isFullSku(s) ? s : `${s}${FULL_SKU_SUFFIX}`;
}

/**
 * true si el ítem de ML (o la variación indicada) está en la logística Full. Según la doc de ML,
 * cada variación en Full tiene su `inventory_id`; el ítem lo trae arriba cuando no tiene
 * variaciones, y `shipping.logistic_type` dice `fulfillment`.
 */
export function mlItemIsFulfillment(item, variation = null) {
  if (!item) return false;
  if (variation?.inventory_id) return true;
  if (!variation && item.inventory_id) return true;
  return String(item.shipping?.logistic_type || '').toLowerCase() === 'fulfillment';
}

/**
 * Fila de la foto del catálogo que pertenece a una publi Full: la del SKU `-FULL` (modelo viejo:
 * copia aparte) o la opción de venta Full de un User Product con varias opciones (`fullOption`,
 * modelo actual; ver `markFullOptions`).
 */
export function isFullRow(row) {
  return !!row && (isFullSku(row.sku) || row.fullOption === true || row.fullLeftover === true);
}

/**
 * Opción de venta Full que ML todavía no activó (sin stock en su depósito ni logística Full): vende
 * con envío propio del stock compartido, así que sus ventas siguen descontando TN.
 */
export function isPendingFullOptionRow(row) {
  return isFullOptionRow(row) && row.fullActive !== true && row.fulfillment !== true;
}

/** true si la fila es la opción de venta Full de un User Product compartido (no una `-FULL`). */
export function isFullOptionRow(row) {
  return !!row && row.fullOption === true && !isFullSku(row.sku);
}

// ─────────────────────────────────────────────────────────────────────────────
// Modelo "opción de venta" (2026-12-07). Es lo que recomienda ML: el MISMO User Product con dos
// opciones de venta (ítems), una con Full y otra con envío propio. Comparten SKU y atributos; el
// stock va por ubicación: `meli_facility` (Full, lo maneja ML) y `selling_address` (el depósito de
// la vendedora, editable). Cada venta descuenta del stock de su logística.
// Doc: developers.mercadolibre.com.ar/es_ar/stock-distribuido y es_ar/convivencia-full-y-flex.
// ─────────────────────────────────────────────────────────────────────────────

/** Cantidad de una ubicación de stock (`selling_address`, `meli_facility`) o null si no está. */
export function locationQty(locations, type) {
  const l = (locations || []).find((x) => x?.type === type);
  return l ? Math.max(0, Number(l.quantity) || 0) : null;
}

/** true si el User Product ya tiene stock en Full (la mercadería llegó al depósito de ML). */
export function hasFullStockLocation(locations) {
  return (locations || []).some((x) => x?.type === 'meli_facility');
}

/**
 * Marca (en el lugar) las filas de ML que son la opción Full de un User Product con varias opciones
 * de venta: `row.fullOption = true`. Devuelve el Set de esos User Products.
 *
 * Cuál es la Full: la que ML tiene con logística `fulfillment`. Si ninguna la tiene todavía (envío
 * armado, mercadería sin recibir), la que tiene la marca de inventario de ML (`full`) cuando NO la
 * tienen todas: el `inventory_id` es del User Product y ML podría ponérselo a las dos opciones, y
 * marcarlas a todas dejaría al producto sin ninguna opción sincronizada con TN.
 *
 * `knownFullItems` (Set de item ids): las que el asistente "Pasar a Full" anotó como la que va a Full
 * (`ml_full_plans.full_item_id`). Va antes que la marca de ML porque esa marca la tienen TODAS las
 * opciones del User Product (confirmado en prod con Agenda Aura, 2026-12-08): sin esto las dos
 * quedaban como publicaciones normales con el mismo SKU y Productos las escondía por "SKU repetido".
 */
export function markFullOptions(mlRows, knownFullItems = null) {
  const byUp = new Map();
  for (const r of mlRows || []) {
    if (!r?.upId) continue;
    if (!byUp.has(r.upId)) byUp.set(r.upId, []);
    byUp.get(r.upId).push(r);
  }
  const fullUps = new Set();
  for (const r of mlRows || []) if (r && r.fullOption) delete r.fullOption;
  for (const [up, rows] of byUp) {
    if (new Set(rows.map((r) => r.itemId)).size < 2) continue;
    let chosen = rows.filter((r) => r.fulfillment === true);
    if (!chosen.length && knownFullItems?.size) chosen = rows.filter((r) => knownFullItems.has(String(r.itemId)));
    if (!chosen.length) {
      const marked = rows.filter((r) => r.full === true);
      if (marked.length && marked.length < rows.length) chosen = marked;
    }
    if (chosen.length === rows.length) chosen = [];
    for (const r of chosen) r.fullOption = true;
    if (chosen.length) fullUps.add(up);
  }
  return fullUps;
}

/**
 * Variantes que quedaron en la original de una clásica que se pasó a Full sin elegirlas
 * (`row.fullLeftover = true`). El asistente copia la clásica ENTERA y renombra a `-FULL` solo las
 * elegidas: las otras quedan en la original con el SKU de siempre y stock 0, porque la original pasa
 * entera a la logística Full y ya no las puede vender con envío propio. Con el mismo SKU que su copia
 * salían como "SKU repetido" (2026-12-08, agenda 39000). Son parte de la publi Full: no se sincronizan
 * con TN, no son el destino de una venta de TN y no cuentan como duplicado ni como reserva.
 *
 * Solo cuenta si el SKU ya está en OTRA publicación de ML (la copia): sin copia, la variante sigue
 * siendo la única que vende ese SKU y no se toca. Se calcula sobre TODAS las filas (necesita ver la
 * copia): por eso va aparte de `markFullOptions`, que también corre con las de un solo User Product.
 */
export function markFullLeftovers(mlRows) {
  for (const r of mlRows || []) if (r && r.fullLeftover) delete r.fullLeftover;
  const fullItems = new Set();
  const itemsBySku = new Map();
  for (const r of mlRows || []) {
    if (!r?.itemId) continue;
    if (isFullSku(r.sku)) { if (r.variationId) fullItems.add(r.itemId); continue; }
    if (!r.sku) continue;
    if (!itemsBySku.has(r.sku)) itemsBySku.set(r.sku, new Set());
    itemsBySku.get(r.sku).add(r.itemId);
  }
  for (const r of mlRows || []) {
    if (!r?.variationId || !r.sku || isFullSku(r.sku) || !fullItems.has(r.itemId)) continue;
    if ([...itemsBySku.get(r.sku)].some((id) => id !== r.itemId)) r.fullLeftover = true;
  }
}

/** SKU de un ítem de ML (o de la variación indicada): `seller_sku` o el atributo `SELLER_SKU`. */
export function mlItemSku(item, variation = null) {
  const fromAttrs = (attrs) => (attrs || []).find((a) => (a?.id ?? a?.attribute_id) === 'SELLER_SKU')?.value_name ?? null;
  const own = variation
    ? variation.seller_sku || fromAttrs(variation.attributes)
    : item?.seller_sku || fromAttrs(item?.attributes);
  return own ? String(own).trim() : null;
}

/**
 * true si ML ya tiene en su depósito una publi que se pasó a Full: la logística de ML y el SKU
 * `-FULL`, las dos cosas. Una con solo la marca de ML sigue siendo una publi normal.
 */
export function mlItemIsInFull(item, variation = null, sku = null) {
  return mlItemIsFulfillment(item, variation) && isFullSku(sku ?? mlItemSku(item, variation));
}

/** true si el envío de una orden de ML lo despacha Full (cuando la orden trae la logística). */
export function mlOrderIsFulfillment(order) {
  const t = order?.shipping?.logistic_type ?? order?.shipping?.logistic?.type;
  return String(t || '').toLowerCase() === 'fulfillment';
}
