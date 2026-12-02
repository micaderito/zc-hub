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

/** Fila de la foto del catálogo que pertenece a una publi Full: la del SKU `-FULL`. */
export function isFullRow(row) {
  return !!row && isFullSku(row.sku);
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
