/**
 * Publicaciones que Mercado Libre vende desde su depósito (Envíos Full). Ver CLAUDE.md, "Envíos Full".
 *
 * El hub NO maneja Full: solo reconoce qué publicaciones están ahí para mostrarlo y para no tocarles
 * el stock. Lo dice la logística del ítem (`shipping.logistic_type = fulfillment`). El
 * `inventory_id` no sirve: ML lo deja puesto también en publicaciones que ya salieron de Full.
 *
 * - Su stock es el del depósito de ML: no se escribe desde el hub y no se compara con TN.
 * - Una venta que despacha Full no descuenta TN.
 * - Cuando ML la saca de Full, la publicación vuelve sola a sincronizar como cualquiera.
 */

const FULFILLMENT = 'fulfillment';

/** true si ML despacha el ítem desde su depósito. */
export function mlItemInFull(item) {
  return String(item?.shipping?.logistic_type || '').toLowerCase() === FULFILLMENT;
}

/** Fila de la foto del catálogo de una publicación en Full. */
export function isFullRow(row) {
  return row?.fulfillment === true;
}

/**
 * SKU del producto de una fila de ML. Quedaron publicaciones en Full con el SKU terminado en `-FULL`
 * (`70001-AURA-BEIGE-FULL`): mientras estén en Full se muestran con su producto de TN, que tiene el
 * SKU sin el sufijo.
 */
export function mlRowSku(row) {
  const sku = String(row?.sku ?? '').trim();
  return isFullRow(row) ? sku.replace(/(.)-FULL$/i, '$1') : sku;
}

/**
 * Rótulo del historial para un movimiento de TN hecho con ML en Full: ese cambio no se espeja, y sin la
 * marca el historial lo mostraría como desincronizado. El front la reconoce por el texto.
 */
export function noMirrorLabel(label) {
  return `${label} (ML en Full)`;
}

/**
 * Rótulo del historial para un movimiento de una publicación en Full. `main` es la publicación de ML que
 * sincroniza ese SKU: si es otra (una normal), el movimiento no dice nada del par y va marcado aparte.
 */
export function fullMoveLabel(label, main, itemId) {
  const separate = main && !main.full && String(main.itemId) !== String(itemId);
  return separate ? `${label} (otra publicación)` : label;
}

/** Logística del envío que trae la orden de ML, o null si no la trae. */
export function orderLogistic(order) {
  const t = order?.shipping?.logistic_type ?? order?.shipping?.logistic?.type;
  return t ? String(t).toLowerCase() : null;
}

/** true si esa logística de envío es Full. */
export function isFullLogistic(logistic) {
  return logistic === FULFILLMENT;
}
