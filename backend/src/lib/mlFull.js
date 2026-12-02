/**
 * Envíos Full de Mercado Libre (ver CLAUDE.md, "Envíos Full", y
 * docs/plans/2026-12-01-ml-full-design.md).
 *
 * Una publicación en Full tiene su propio stock (el del depósito de ML, o la reserva mientras se
 * prepara el envío) y NO se sincroniza con nadie: ni sus ventas descuentan en TN, ni una venta de
 * TN descuenta en ella. Hay dos marcas, y alcanza con cualquiera:
 *
 * - **El sufijo `-FULL` en el SKU.** Es la marca visible y la única que existe antes de que ML
 *   active Full (hasta que ML recibe la mercadería, la publi es una publi normal para la API).
 * - **La logística real de ML:** el ítem (o la variación) tiene `inventory_id`, o el envío es
 *   `fulfillment`. Cubre una publi que pasó a Full sin que alguien le cambiara el SKU.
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

/** Fila de la foto del catálogo que pertenece a una publi Full (por la marca de ML o el sufijo). */
export function isFullRow(row) {
  return !!row && (row.full === true || isFullSku(row.sku));
}

/** true si el envío de una orden de ML lo despacha Full (cuando la orden trae la logística). */
export function mlOrderIsFulfillment(order) {
  const t = order?.shipping?.logistic_type ?? order?.shipping?.logistic?.type;
  return String(t || '').toLowerCase() === 'fulfillment';
}
