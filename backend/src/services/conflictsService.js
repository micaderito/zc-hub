/**
 * Analiza productos de ML y TN para detectar:
 * - Coincidencias por SKU (mismo SKU en ambos)
 * - Solo en ML (SKU sin par en TN)
 * - Solo en TN (SKU sin par en ML)
 * - Sin SKU (producto sin SKU en ML o TN)
 * - SKU duplicados (mismo SKU usado por varios ítems en una plataforma)
 *
 * API Mercado Libre (doc Variaciones / Items):
 * - Búsqueda: GET /users/{USER_ID}/items/search?limit=100&offset=N (limit máx 100; results = IDs).
 * - Ítem con variaciones y SKU: GET /items/{id}?include_attributes=all
 *   Doc: "To view the attributes property in each variation, you should add the include_attributes=all
 *   parameter to the query URL" → así cada variación trae .attributes con SELLER_SKU. Una sola llamada.
 * - Alternativa ?attributes=variations devuelve variaciones pero sin attributes (no sirve para SKU).
 * - GET /items/{id}/variations devuelve solo variaciones, sin attributes por defecto.
 * - Multiget: GET /items/bulk?ids=ID1,ID2 (máx 20); respuesta = [{ id, status_code, body }, ...].
 *   El viejo /items?ids= está deprecado y desde el 2026-11-30 contesta 403 a tandas enteras.
 */

import { tokens, getMlToken, tryRefreshMlToken, setMlTokenKnownInvalid, setTnTokenKnownInvalid } from '../store.js';
import { setResolutionFromAnalysis } from '../store.js';
import { hasDatabase, getAnalysisSnapshot, setAnalysisSnapshot, invalidateAnalysisCache, insertAuditLog, insertPriceAudit, renameSkuEverywhere } from '../db.js';
import { evaluateStockAlerts } from './alertsService.js';
import { skuIndex, detectSkuRenames } from './skuRename.js';
import { rememberStockWrite, consumeStockEcho, mlStockEchoKey, tnStockEchoKey, matchPriceEcho, mlPriceEchoKey, tnPriceEchoKey, __resetStockEchoesForTests } from '../lib/stockEcho.js';
import * as ml from '../lib/mercadolibre.js';
import * as tn from '../lib/tiendanube.js';
import { mlItemIsFulfillment, isFullRow, markFullOptions, markFullLeftovers, locationQty, hasFullStockLocation } from '../lib/mlFull.js';

/** Extrae el SKU del vendedor (SELLER_SKU). No usar obj.sku ni GTIN/EAN: ese es el código universal del producto. */
function getMlSku(obj) {
  if (!obj) return null;
  const direct = (obj.seller_sku || '').trim();
  if (direct) return direct;
  const idOrName = (a) => String(a.id || a.name || '').toUpperCase();
  const valueOf = (a) => (a.value_name || a.value || '').trim();
  const findSellerSku = (attrs) => {
    if (!attrs || !attrs.length) return null;
    const a = attrs.find(x => idOrName(x) === 'SELLER_SKU');
    return a ? valueOf(a) : null;
  };
  return findSellerSku(obj.attributes) || findSellerSku(obj.attribute_combinations) || null;
}

/** URL de imagen del ítem ML (thumbnail). */
function getMlThumbnail(it) {
  return it?.secure_thumbnail || it?.thumbnail || (it?.pictures?.[0]?.secure_url) || (it?.pictures?.[0]?.url) || null;
}

/** URL de imagen de una variante: usa picture_ids de la variante y resuelve contra item.pictures; si no hay, usa la del ítem. */
function getMlVariationThumbnail(item, variation) {
  const pictureIds = variation?.picture_ids;
  if (pictureIds && pictureIds.length > 0 && item?.pictures?.length) {
    const id = String(pictureIds[0]).trim();
    const pic = item.pictures.find(p => p && String(p.id || p.id_plain || '').trim() === id);
    if (pic) return pic.secure_url || pic.url || null;
  }
  return getMlThumbnail(item);
}

/** Descripción legible de una variante ML a partir de attribute_combinations (ej. "Negro · A4"). */
function variationLabel(v) {
  const comb = v.attribute_combinations || v.attributes;
  if (!comb || !comb.length) return null;
  const parts = comb.map(a => (a.value_name || a.value || '').trim()).filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

/**
 * Datos de la PUBLICACIÓN (no de la variante) que se repiten en cada fila del ítem. Los usa
 * "Publicaciones" (hubProductsService) para agrupar y mostrar cada publicación sin pedirle nada
 * extra a ML: todo viene en el mismo GET del crawl.
 * - `format`: 'legacy' = ítem con `variations[]`; 'up' = User Products (un ítem por variante, ML
 *   los agrupa en una ficha por `family_name`); 'simple' = ítem sin variaciones de la cuenta vieja.
 * Solo se guarda lo que hace falta y los campos de familia solo en 'up': el snapshot entero se lee
 * de Postgres en cada consulta del análisis, y cada byte por fila cuenta para el egress de Supabase
 * (ver CLAUDE.md). El permalink no se guarda: se arma desde el id.
 */
function mlPublicationFields(it) {
  const hasVariations = Array.isArray(it.variations) && it.variations.length > 0;
  const format = hasVariations ? 'legacy' : it.user_product_id ? 'up' : 'simple';
  const out = { format, soldQuantity: Number(it.sold_quantity) || 0, status: it.status || null };
  if (format === 'up') {
    out.familyName = it.family_name || null;
    out.domainId = it.domain_id || null;
    // Varias opciones de venta del mismo producto comparten `user_product_id` (modelo "opción de
    // venta" de Full, ver lib/mlFull.js `markFullOptions`).
    if (it.user_product_id) out.upId = it.user_product_id;
  }
  // Logística Full confirmada por ML (no solo la marca de inventario): solo si aplica (egress).
  if (String(it.shipping?.logistic_type || '').toLowerCase() === 'fulfillment') out.fulfillment = true;
  return out;
}

/** Una "fila" ML: puede ser ítem simple o una variante. */
function flattenMlItems(items) {
  const rows = [];
  for (const it of items) {
    const itemThumbnail = getMlThumbnail(it);
    const pub = mlPublicationFields(it);
    if (it.variations && it.variations.length > 0) {
      for (const v of it.variations) {
        const sku = getMlSku(v) || getMlSku(it);
        const skuTrim = (sku || '').trim() || null;
        const varLabel = variationLabel(v);
        const price = v.price ?? it.price ?? 0;
        const stock = v.available_quantity ?? it.available_quantity ?? 0;
        const thumbnail = getMlVariationThumbnail(it, v);
        // Marca de Full solo si aplica (un campo ausente no ocupa lugar en la foto: egress).
        const full = mlItemIsFulfillment(it, v) ? { full: true } : {};
        rows.push({
          type: 'ml',
          itemId: it.id,
          variationId: String(v.id),
          variationName: varLabel || null,
          title: it.title,
          sku: skuTrim,
          hasSku: !!skuTrim,
          price: Number(price) || 0,
          stock: Number(stock) || 0,
          thumbnail: thumbnail || itemThumbnail,
          ...pub,
          ...full
        });
      }
    } else {
      const sku = getMlSku(it);
      const skuTrim = (sku || '').trim() || null;
      rows.push({
        type: 'ml',
        itemId: it.id,
        variationId: null,
        variationName: null,
        title: it.title,
        sku: skuTrim,
        hasSku: !!skuTrim,
        price: Number(it.price) || 0,
        stock: Number(it.available_quantity) || 0,
        thumbnail: itemThumbnail,
        ...pub,
        ...(mlItemIsFulfillment(it) ? { full: true } : {})
      });
    }
  }
  return rows;
}

/** Extrae el primer string legible de un objeto (locale es/en/pt o value/label/name). */
function firstLocaleOrLabel(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (typeof obj === 'string') return obj;
  const keys = ['es', 'en', 'pt', 'pt_br', 'value', 'label', 'name'];
  for (const k of keys) {
    if (obj[k] != null && typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim();
  }
  const firstStr = Object.values(obj).find(x => x != null && typeof x === 'string' && String(x).trim());
  return firstStr ? String(firstStr).trim() : '';
}

/** Nombre legible de una variante TN a partir de values (ej. "A4 · Raya" o "Chico"). Si no hay values, usa SKU como fallback. */
function tnVariantLabel(v) {
  const values = v.values;
  if (values && Array.isArray(values) && values.length > 0) {
    const parts = values.map(val => firstLocaleOrLabel(val)).filter(Boolean);
    if (parts.length) return parts.join(' · ');
  }
  const sku = (v.sku || '').trim();
  if (sku) return sku;
  return null;
}

/** URL de imagen TN: usa src o url y fuerza HTTPS para evitar mixed content en el frontend. */
function tnImageSrc(img) {
  if (!img) return null;
  const raw = img.src ?? img.url ?? null;
  if (!raw || typeof raw !== 'string') return null;
  return raw.startsWith('http:') ? raw.replace(/^http:/, 'https:') : raw;
}

/** Una fila TN: cada variante es una fila. products deben tener .images = [{ id, src }]. */
function flattenTnVariants(products) {
  const rows = [];
  for (const p of products) {
    const name = p.name?.es || p.name || p.title || '';
    const images = Array.isArray(p.images) ? p.images : [];
    const firstImg = images[0];
    const firstSrc = tnImageSrc(firstImg);
    for (const v of p.variants || []) {
      const img = v.image_id != null
        ? images.find(i => String(i.id) === String(v.image_id))
        : null;
      const thumbnail = tnImageSrc(img) || firstSrc;
      const variantName = tnVariantLabel(v);
      const price = v.price != null ? Number(v.price) : 0;
      const stock = v.stock ?? v.inventory_levels?.[0]?.stock ?? 0;
      rows.push({
        type: 'tn',
        productId: p.id,
        variantId: v.id,
        variantName: variantName || null,
        productName: name,
        sku: (v.sku || '').trim() || null,
        hasSku: !!(v.sku && v.sku.trim()),
        price: price || 0,
        stock: Number(stock) || 0,
        thumbnail
      });
    }
  }
  return rows;
}

/** Agrupa por SKU para detectar duplicados. */
function groupBySku(rows, key = 'sku') {
  const bySku = new Map();
  for (const r of rows) {
    const sku = r[key] || '__sin_sku__';
    if (!bySku.has(sku)) bySku.set(sku, []);
    bySku.get(sku).push(r);
  }
  return bySku;
}

/**
 * Modelo de snapshot (ver db.js): guardamos las FILAS CRUDAS del catálogo (mlRows/tnRows) y
 * computamos el análisis en cada lectura (barato). El crawl completo a ML/TN solo ocurre cuando
 * no hay snapshot (primer arranque), en refresh manual (force), o en un reconcile por antigüedad
 * (stale-while-revalidate). Las escrituras y el webhook `items` parchan filas puntuales — nunca
 * re-bajan todo el catálogo. Esto elimina las ráfagas de requests que disparaban 429.
 */

/** Antigüedad a partir de la cual se dispara un reconcile en background (no bloquea la lectura). */
const SNAPSHOT_STALE_MS = 6 * 60 * 60 * 1000; // 6 h

/** Pasadas extra del multiget para las tandas/ítems que ML no devolvió, con espera creciente. */
const MULTIGET_RETRY_PASSES = 2;
let MULTIGET_RETRY_DELAY_MS = 2000;
const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/** Snapshot en memoria para cuando no hay Postgres (dev). Con DB, la fuente es sync_settings. */
let memSnapshot = null; // { at, data: { mlRows, tnRows, mlConnected, tnConnected, mlAuthError } }

/** Serializa las lecturas/escrituras del snapshot para evitar carreras read-modify-write entre parches. */
let snapshotLock = Promise.resolve();
function withSnapshotLock(fn) {
  const run = snapshotLock.then(fn, fn);
  snapshotLock = run.then(() => {}, () => {});
  return run;
}

/**
 * SKU de cada fila de la última foto que vio este proceso (ver skuRename.js). Se arma al CARGAR la
 * foto, antes de que un parche la modifique: `patchSnapshot` muta `snap.data` en el lugar (sin base,
 * es el mismo objeto que `memSnapshot.data`), así que comparar objetos no serviría.
 */
let lastSkuIndex = null;

async function loadSnapshot() {
  const snap = hasDatabase() ? await getAnalysisSnapshot() : memSnapshot;
  if (snap?.data?.mlRows) lastSkuIndex = skuIndex(snap.data);
  return snap;
}

/**
 * @param {object} data filas crudas { mlRows, tnRows }
 * @param {'parche'|'webhook'|'crawl'} [source] de dónde vino el cambio (solo para sku_renames)
 */
/** Saca de la foto las publicaciones de ML que ya no venden (ver `storeSnapshot`). */
export function dropGoneMlRows(mlRows) {
  const liveItemsBySku = new Map();
  for (const r of mlRows) {
    if (!r?.sku || r.status === 'closed' || r.status === 'inactive') continue;
    if (!liveItemsBySku.has(r.sku)) liveItemsBySku.set(r.sku, new Set());
    liveItemsBySku.get(r.sku).add(r.itemId);
  }
  return mlRows.filter((r) => {
    if (r?.status === 'closed') return false;
    if (r?.status !== 'inactive') return true;
    return !(r.sku && [...(liveItemsBySku.get(r.sku) || [])].some((id) => id !== r.itemId));
  });
}

async function storeSnapshot(data, source = 'parche') {
  // Una publicación finalizada en ML (`closed`) ya no vende: no es par de TN, ni Full, ni un SKU
  // repetido. Se saca acá, por donde pasan el crawl, los webhooks y los parches (incidente
  // 2026-12-07: las copias de Agenda Aura cerradas en ML seguían como "Full · no sincroniza" con su
  // reserva). Si la vuelven a publicar, ML le da otro id y entra como publicación nueva.
  // Una `inactive` ("Inactiva" en ML) solo sale si su SKU ya lo vende otra publicación: es la clásica
  // vieja después de migrarla a variantes con precio propio (2026-12-08). ML también deja inactiva una
  // publicación por moderación y la reactiva: esa sigue en la foto, para que las ventas de TN le
  // descuenten. Una pausada (`paused`) siempre queda.
  if (Array.isArray(data?.mlRows)) data.mlRows = dropGoneMlRows(data.mlRows);
  // Opción Full de un User Product con varias opciones de venta (ver lib/mlFull.js): se recalcula
  // en cada guardado, así la marca siempre corresponde a las filas que hay.
  markFullOptions(data.mlRows, await fullPlanItemIds());
  markFullLeftovers(data.mlRows);
  const { renames, skipped } = detectSkuRenames(lastSkuIndex, data);
  lastSkuIndex = skuIndex(data);
  memSnapshot = { at: Date.now(), data };
  if (hasDatabase()) await setAnalysisSnapshot(data);
  for (const s of skipped) {
    console.log(`[SkuRename] ${s.from} → ${s.to.join(', ')}: no se propaga (${s.reason === 'in_use' ? 'el SKU viejo sigue en uso' : 'pasó a varios SKUs distintos'}).`);
  }
  // Fire-and-forget: es I/O de Postgres aparte, no tiene que demorar la escritura del snapshot ni
  // correr dentro de withSnapshotLock (ver alertsService.js). Los renombres van ANTES de evaluar las
  // alertas, así la regla ya está en el SKU nuevo cuando se mira su stock.
  propagateSkuRenames(renames, source)
    .then(() => evaluateStockAlerts(data))
    .catch((e) => console.error('[Alerts] evaluateStockAlerts falló:', e.message));
}

/** Pasa al SKU nuevo todo lo que el hub tenía en el viejo (costo, código, alerta, pack, historial…). */
async function propagateSkuRenames(renames, source) {
  for (const { from, to } of renames) {
    try {
      const res = await renameSkuEverywhere(from, to, source);
      if (!res) continue;
      const moved = Object.entries(res.moved).map(([t, n]) => `${t} ${n}`).join(', ') || 'nada';
      const lost = Object.entries(res.discarded).map(([t, rows]) => `${t} ${rows.length}`).join(', ');
      console.log(`[SkuRename] ${from} → ${to} (${source}): movido ${moved}${lost ? ` · descartado (el nuevo ya tenía): ${lost}` : ''}`);
    } catch (e) {
      console.error(`[SkuRename] ${from} → ${to} falló:`, e.message);
    }
  }
}

/** Dedupe: un solo crawl completo a la vez por proceso. */
let crawlInFlight = null;
function crawlAndStore() {
  if (crawlInFlight) return crawlInFlight;
  crawlInFlight = fetchRawRows()
    .then(async (raw) => {
      await applySharedUpLocations(raw.mlRows).catch((e) => console.warn('[Full] stock por ubicación en el crawl:', e.message));
      return raw;
    })
    .then((raw) => withSnapshotLock(async () => {
      const prev = await loadSnapshot();
      const rows = mergeIncompleteCrawl(raw, prev?.data ?? null);
      await storeSnapshot(rows, 'crawl');
      return rows;
    }))
    .finally(() => { crawlInFlight = null; });
  return crawlInFlight;
}

/**
 * Ítems que el asistente "Pasar a Full" anotó como la opción que va a Full (`ml_full_plans`). Ver
 * `markFullOptions`. Los cancelados TAMBIÉN cuentan: cancelar el envío no borra la opción de venta en
 * ML, y sin la marca las dos opciones quedaban como publicaciones normales con el mismo SKU →
 * "SKU repetido" y el producto desaparecía de Productos (2026-12-08). La tabla es chica; import perezoso para no sumarle una
 * dependencia a los mocks de db.js de los tests.
 */
async function fullPlanItemIds() {
  if (!hasDatabase()) return null;
  try {
    const db = await import('../db.js');
    const plans = (await db.listFullPlans?.({})) || [];
    return new Set(plans.filter((p) => p.fullItemId).map((p) => String(p.fullItemId)));
  } catch (e) {
    console.warn('[Full] planes para marcar la opción Full:', e.message);
    return null;
  }
}

/** User Products con más de una opción de venta (ítem) en las filas. */
function sharedUpIds(mlRows) {
  const items = new Map();
  for (const r of mlRows || []) {
    if (!r?.upId) continue;
    if (!items.has(r.upId)) items.set(r.upId, new Set());
    items.get(r.upId).add(r.itemId);
  }
  return [...items].filter(([, ids]) => ids.size > 1).map(([up]) => up);
}

/**
 * Stock por ubicación de un User Product con opción Full (modelo "opción de venta", lib/mlFull.js).
 * Cuando ML ya recibió la mercadería (`meli_facility`), el `available_quantity` de cada ítem no dice
 * cuál es el stock de quién: la opción Full queda con el de Full y las demás con el del depósito de
 * la vendedora (`selling_address`), que es el que se sincroniza con TN. Antes de eso no cambia nada
 * (las opciones comparten un solo stock). Solo le pega a ML por los User Products con varias opciones.
 * Muta `rows`.
 */
export async function applySharedUpLocations(rows, onlyUp = null, deps = {}) {
  const ups = onlyUp ? [onlyUp] : sharedUpIds(rows);
  if (!ups.length) return;
  const token = deps.token ?? await getMlToken();
  if (!token) return;
  const getStock = deps.getUserProductStock ?? ml.getUserProductStock;
  // La foto anterior se lee solo si hace falta (es el snapshot entero: egress).
  let prevRows = deps.previousRows ?? null;
  const previousMlRows = async () => {
    if (!prevRows) prevRows = (await loadSnapshot().catch(() => null))?.data?.mlRows || [];
    return prevRows;
  };
  for (const up of ups) {
    const stock = await getStock(token, up).catch(() => null);
    if (!stock) {
      // ML no contestó (429, 5xx): no es información sobre Full. Se conserva lo que decía la foto, si
      // no una opción ya activa volvería a mostrarse como "todavía sincroniza".
      const prev = await previousMlRows();
      for (const r of rows) {
        if (r.upId !== up) continue;
        const old = prev.find((p) => p.itemId === r.itemId && (p.variationId ?? null) === (r.variationId ?? null));
        if (old?.fullActive) r.fullActive = true;
      }
      continue;
    }
    if (!hasFullStockLocation(stock.locations)) {
      // Todavía sin mercadería en Full: las opciones comparten el stock y la Full sigue sincronizando.
      for (const r of rows) if (r.upId === up) delete r.fullActive;
      continue;
    }
    const own = locationQty(stock.locations, 'selling_address') ?? 0;
    const full = locationQty(stock.locations, 'meli_facility') ?? 0;
    const upRows = rows.filter((r) => r.upId === up);
    markFullOptions(upRows, await fullPlanItemIds());
    for (const r of upRows) {
      r.stock = r.fullOption ? full : own;
      // ML ya tiene la mercadería: recién acá la opción Full deja de sincronizar con TN.
      r.fullActive = true;
    }
  }
}

/**
 * Un crawl al que ML o TN no le contestaron todo NO pisa lo que ya se sabía (incidente
 * 2026-12-05: ML contestó 403 a la mitad de las tandas del multiget y la foto quedó con 259 de
 * ~440 filas → 180 variantes "solo en TN" y la sincronización de stock sin saber dónde descontar).
 * - Ítems de ML que no se pudieron leer (`mlFailedIds`): conservan sus filas de la foto anterior.
 *   Los que ML ya no lista en el scan sí salen (se borraron de verdad).
 * - Scan de ML cortado (`mlScanIncomplete`) o TN caído (`tnFailed`): ese canal entero queda como estaba.
 * `mlStaleItems` (solo si hay alguno, por egress) es cuántos ítems quedaron con datos viejos o sin
 * datos: lo muestra la UI.
 */
export function mergeIncompleteCrawl(raw, prevData) {
  const { mlFailedIds = [], mlScanIncomplete = false, tnFailed = false, ...rows } = raw;
  const prevMl = prevData?.mlRows || [];
  if (mlScanIncomplete) {
    if (prevData?.mlRows) rows.mlRows = prevMl;
    if (prevData?.mlStaleItems) rows.mlStaleItems = prevData.mlStaleItems;
    console.warn(`[ML] el listado de publicaciones se cortó: se conservan las ${prevMl.length} filas de ML de la foto anterior.`);
  } else if (mlFailedIds.length) {
    const failed = new Set(mlFailedIds.map(String));
    const kept = prevMl.filter((r) => failed.has(String(r.itemId)));
    rows.mlRows = [...rows.mlRows, ...kept];
    rows.mlStaleItems = failed.size;
    console.warn(`[ML] ${failed.size} publicaciones no se pudieron leer: se conservan sus ${kept.length} filas de la foto anterior.`);
  }
  if (tnFailed && prevData?.tnRows) {
    rows.tnRows = prevData.tnRows;
    rows.tnStale = true;
    console.warn('[TN] no se pudo leer el catálogo: se conservan las filas de TN de la foto anterior.');
  }
  return rows;
}

/**
 * Devuelve el análisis. Sirve del snapshot si existe (y refresca en background si está viejo);
 * si no hay snapshot o se pide `force`, hace el crawl completo. `computeAnalysis` corre siempre
 * (también refresca la resolución por SKU que usa sync).
 * @param {{ force?: boolean }} [opts]
 */
export async function getAnalysis(opts = {}) {
  if (!opts.force) {
    const snap = await loadSnapshot();
    if (snap?.data?.mlRows) {
      if (Date.now() - (snap.at ?? 0) > SNAPSHOT_STALE_MS && !crawlInFlight) {
        crawlAndStore().catch((e) => console.error('[Analysis] reconcile en background falló:', e.message));
      }
      return computeAnalysis(snap.data);
    }
  }
  const rows = await crawlAndStore();
  return computeAnalysis(rows);
}

/**
 * Filas crudas del catálogo (todas: también sin SKU y con SKU repetido), con la misma política de
 * caché que `getAnalysis`. Para "Publicaciones", que agrupa por publicación y necesita ver todo,
 * no solo los pares que arma el análisis.
 * @returns {Promise<{ mlRows: object[], tnRows: object[], mlConnected: boolean, tnConnected: boolean, at: number | null }>}
 */
export async function getCatalogRows() {
  const snap = await loadSnapshot();
  if (snap?.data?.mlRows) {
    if (Date.now() - (snap.at ?? 0) > SNAPSHOT_STALE_MS && !crawlInFlight) {
      crawlAndStore().catch((e) => console.error('[Analysis] reconcile en background falló:', e.message));
    }
    return { ...snap.data, at: snap.at ?? null };
  }
  const rows = await crawlAndStore();
  return { ...rows, at: Date.now() };
}

/** Fuerza un crawl completo y actualiza el snapshot (refresh manual desde la UI). */
export async function refreshAnalysis() {
  return getAnalysis({ force: true });
}

/**
 * Descarta el snapshot (memoria + DB) para forzar un crawl completo en la próxima lectura.
 * Se usa al conectar/reconectar un canal (OAuth): así los datos del canal recién conectado
 * aparecen enseguida sin esperar al reconcile por antigüedad.
 */
export async function invalidateSnapshot() {
  memSnapshot = null;
  crawlInFlight = null;
  if (hasDatabase()) await invalidateAnalysisCache();
}

/** Solo para tests: limpia el snapshot en memoria y el crawl en curso (aislamiento entre casos). */
/** Solo para tests: sin espera entre reintentos del multiget. */
export function __setMultigetRetryDelayForTests(ms) {
  MULTIGET_RETRY_DELAY_MS = ms;
}

export function __resetSnapshotCacheForTests() {
  memSnapshot = null;
  crawlInFlight = null;
  lastSkuIndex = null;
}

export { __resetStockEchoesForTests };

/** Baja TODO el catálogo de ML y TN y devuelve las filas crudas (sin computar el análisis). */
async function fetchRawRows() {
  const accessToken = await getMlToken();
  const mlConnected = !!accessToken;
  const tnConnected = !!tokens.tiendanube?.access_token;
  const storeId = tokens.tiendanube?.store_id;

  let mlRows = [];
  let tnRows = [];

  let mlAuthError = false;
  let mlFailedIds = [];
  let mlScanIncomplete = false;
  let tnFailed = false;
  if (mlConnected && tokens.mercadolibre?.user_id) {
    const runMlFetch = async (token) => {
      const rows = [];
      let authFailed = false;
      let scanIncomplete = false;
      // Doc ML: /users/$USER_ID/items/search con limit (máx 100) y offset; results = array de IDs
      const limit = 100;
      const userId = tokens.mercadolibre.user_id;
      /**
       * Paginación con search_type=scan + scroll_id. El offset tradicional está capado en 1000
       * ítems por ML; scan no tiene ese límite. Además es secuencial (no paralelizable), lo que
       * evita la ráfaga de N/100 requests simultáneos que contribuía a los 429. El scroll_id
       * expira ~5 min y puede cambiar en cada respuesta: reenviamos siempre el último.
       */
      const runSearch = async () => {
        const ids = [];
        const authHeaders = { Authorization: `Bearer ${token}` };
        const base = `https://api.mercadolibre.com/users/${userId}/items/search?search_type=scan&limit=${limit}`;
        let scrollId = null;
        let firstCall = true;
        // Tope de seguridad para no ciclar indefinidamente si ML devolviera siempre scroll_id.
        const maxIterations = 2000;
        for (let guard = 0; guard < maxIterations; guard++) {
          const url = scrollId ? `${base}&scroll_id=${encodeURIComponent(scrollId)}` : base;
          const res = await ml.fetchWith429Retry(url, { headers: authHeaders }, 'search');
          if (!res.ok) {
            if (res.status === 401) authFailed = true;
            else scanIncomplete = true;
            console.error('[ML] search(scan) failed:', res.status, (await res.text()).slice(0, 400));
            break;
          }
          const data = await res.json();
          const results = data.results || [];
          const newScroll = data.scroll_id || null;
          if (firstCall) console.log('[ML] search(scan) ok: primera tanda', results.length, 'de paging.total:', data.paging?.total ?? '?');
          if (results.length) {
            ids.push(...results.map(x => (typeof x === 'string' ? x : (x && x.id) || null)).filter(Boolean));
          }
          // Continuar mientras haya scroll_id y (haya resultados, o sea la 1ª llamada — algunas
          // cuentas devuelven la 1ª tanda recién con el scroll_id en la 2ª request).
          const canContinue = !!newScroll && (results.length > 0 || firstCall);
          firstCall = false;
          if (!canContinue) break;
          scrollId = newScroll;
        }
        return ids;
      };
      const allIds = await runSearch();
      if (authFailed) return { mlRows: rows, authFailed: true };
      console.log('[ML] total ids obtenidos:', allIds.length);

      // Doc ML ("Migración de consultas múltiples"): GET /items/bulk?ids=ID1,…,ID20 → [{ id,
      // status_code, body }]. El mlLimiter controla concurrencia y espaciado.
      // Una tanda que falla entera (403, 5xx, 429 agotado, timeout) o un ítem con status ≠ 200/404
      // NO se da por vacío: sus ids se vuelven a pedir en tandas, de a una por vez, y lo que siga
      // fallando vuelve en `failedIds` para que la foto conserve lo que ya sabía de esos ítems.
      const batchSize = 20;
      const headers = { Authorization: `Bearer ${token}` };
      const toBatches = (ids) => {
        const out = [];
        for (let i = 0; i < ids.length; i += batchSize) out.push(ids.slice(i, i + batchSize));
        return out;
      };
      const fetchBatch = async (batch) => {
        const url = `https://api.mercadolibre.com/items/bulk?ids=${batch.join(',')}&include_attributes=all`;
        try {
          const res = await ml.fetchWith429Retry(url, { headers }, 'multiget');
          if (!res.ok) {
            const body = await res.text().catch(() => '');
            console.error('[ML] multiget failed:', res.status, body.slice(0, 300));
            return { items: [], failed: batch };
          }
          const arr = await res.json();
          const items = [];
          const failed = [];
          const seen = new Set();
          const asked = new Set(batch.map(String));
          for (const x of Array.isArray(arr) ? arr : []) {
            const status = x?.status_code ?? x?.code;
            const id = String(x?.id ?? x?.body?.id ?? '');
            if (!asked.has(id) || seen.has(id)) continue;
            seen.add(id);
            if (status === 200 && x.body?.id && !x.body.error) items.push(x.body);
            else if (status !== 404 && id) failed.push(id); // 404 = el ítem ya no existe
          }
          // Un id que la respuesta ni menciona tampoco se da por borrado.
          for (const id of batch) if (!seen.has(String(id))) failed.push(String(id));
          return { items, failed };
        } catch (e) {
          console.error('[ML] multiget failed:', e.message);
          return { items: [], failed: batch };
        }
      };

      const firstPass = await Promise.all(toBatches(allIds).map(fetchBatch));
      const allValid = firstPass.flatMap((r) => r.items);
      let failedIds = firstPass.flatMap((r) => r.failed);
      for (let attempt = 1; attempt <= MULTIGET_RETRY_PASSES && failedIds.length; attempt++) {
        console.warn(`[ML] ${failedIds.length} publicaciones no llegaron: reintento ${attempt}, en tandas y de a una.`);
        await sleep(MULTIGET_RETRY_DELAY_MS * attempt);
        const retry = [];
        for (const batch of toBatches(failedIds)) retry.push(await fetchBatch(batch));
        allValid.push(...retry.flatMap((r) => r.items));
        failedIds = retry.flatMap((r) => r.failed);
      }
      // El filtro de catalog_listing corre sobre el TOTAL de la cuenta, no por tanda de 20: el scan
      // de ML suele devolver los ítems en orden de creación, así que crear varias publicaciones de
      // catálogo seguidas las agrupa en la misma tanda — filtrar por tanda podía dejarlas pasar
      // enteras (fallback "no vaciar la tanda") justo cuando eran todas de catálogo.
      const originalsOnly = allValid.filter(it => it.catalog_listing !== true);
      rows.push(...flattenMlItems(originalsOnly.length ? originalsOnly : allValid));
      console.log('[ML] mlRows final:', rows.length, failedIds.length ? `(${failedIds.length} publicaciones sin leer)` : '');
      return { mlRows: rows, authFailed: false, failedIds, scanIncomplete };
    };
    try {
      let result = await runMlFetch(accessToken);
      if (result.authFailed) {
        console.log('[ML] 401: intentando refrescar token…');
        const newToken = await tryRefreshMlToken();
        if (newToken) {
          result = await runMlFetch(newToken);
        }
        if (result.authFailed) {
          mlAuthError = true;
          setMlTokenKnownInvalid(true);
        }
      }
      if (!result.authFailed) {
        mlRows = result.mlRows;
        mlFailedIds = result.failedIds || [];
        mlScanIncomplete = !!result.scanIncomplete;
      }
    } catch (e) {
      console.error('ML analysis error:', e);
      mlScanIncomplete = true;
    }
  } else {
    if (mlConnected && !tokens.mercadolibre?.user_id) {
      console.warn('[ML] conectado pero falta user_id en tokens');
    }
  }

  if (tnConnected && storeId) {
    try {
      // Doc TN: GET /products ya devuelve cada producto con variants e images embebidos. Una sola serie de GETs paginados.
      const products = await tn.getProducts(tokens.tiendanube.access_token, storeId);
      const withVariants = (products || []).map(p => ({
        ...p,
        variants: p.variants ?? [],
        images: Array.isArray(p.images) ? p.images : []
      }));
      tnRows = flattenTnVariants(withVariants);
    } catch (e) {
      if (e.status === 401) setTnTokenKnownInvalid(true);
      console.error('TN analysis error:', e);
      tnFailed = true;
    }
  }

  return {
    mlRows, tnRows, mlConnected, tnConnected, mlAuthError,
    ...(mlFailedIds.length ? { mlFailedIds } : {}),
    ...(mlScanIncomplete ? { mlScanIncomplete } : {}),
    ...(tnFailed ? { tnFailed } : {})
  };
}

/**
 * Computa el análisis (matched/onlyML/onlyTN/sin-SKU/duplicados) a partir de las filas crudas.
 * Es barato (solo agrupa en memoria), así que corre en cada lectura. También refresca la
 * resolución por SKU (setResolutionFromAnalysis) que usa la sincronización de stock.
 */
function computeAnalysis({ mlRows: allMlRows = [], tnRows = [], mlConnected = false, tnConnected = false, mlAuthError = false, mlStaleItems = 0, tnStale = false }) {
  // Las publis Full (sufijo -FULL o logística Full de ML) tienen stock propio y no se emparejan
  // con TN: no son "solo en ML", ni duplicados, ni pares. Van aparte en `fullML`.
  const fullML = allMlRows.filter(isFullRow);
  const mlRows = allMlRows.filter(r => !isFullRow(r));
  const mlBySku = groupBySku(mlRows);
  const tnBySku = groupBySku(tnRows);

  const matched = [];
  const onlyML = [];
  const onlyTN = [];
  const noSkuML = [];
  const noSkuTN = [];
  const duplicateSkuML = [];
  const duplicateSkuTN = [];

  const skuSetML = new Set(mlRows.map(r => r.sku).filter(Boolean));
  const skuSetTN = new Set(tnRows.map(r => r.sku).filter(Boolean));

  for (const row of mlRows) {
    if (!row.hasSku) {
      noSkuML.push(row);
      continue;
    }
    const count = mlBySku.get(row.sku)?.length || 0;
    if (count > 1) {
      if (!duplicateSkuML.some(g => g.sku === row.sku)) {
        duplicateSkuML.push({ sku: row.sku, items: mlBySku.get(row.sku) });
      }
      continue;
    }
    if (skuSetTN.has(row.sku)) {
      const tnItem = tnRows.find(r => r.sku === row.sku);
      matched.push({ ml: row, tn: tnItem, sku: row.sku });
    } else {
      onlyML.push(row);
    }
  }

  for (const row of tnRows) {
    if (!row.hasSku) {
      noSkuTN.push(row);
      continue;
    }
    const count = tnBySku.get(row.sku)?.length || 0;
    if (count > 1) {
      if (!duplicateSkuTN.some(g => g.sku === row.sku)) {
        duplicateSkuTN.push({ sku: row.sku, items: tnBySku.get(row.sku) });
      }
      continue;
    }
    if (!skuSetML.has(row.sku)) {
      onlyTN.push(row);
    }
  }

  // Resolución por SKU para sync: mismo SKU en ML y TN = vinculado (fuente de verdad es el SKU)
  setResolutionFromAnalysis(allMlRows, tnRows);

  return {
    mlConnected,
    tnConnected,
    mlAuthError: mlAuthError || false,
    // Ítems de ML / catálogo de TN que el último crawl no pudo leer: muestran sus datos anteriores.
    mlStaleItems: mlStaleItems || 0,
    tnStale: !!tnStale,
    summary: {
      totalML: mlRows.length,
      totalTN: tnRows.length,
      matched: matched.length,
      onlyML: onlyML.length,
      onlyTN: onlyTN.length,
      noSkuML: noSkuML.length,
      noSkuTN: noSkuTN.length,
      duplicateSkuML: duplicateSkuML.length,
      duplicateSkuTN: duplicateSkuTN.length,
      fullML: fullML.length,
      resolved: matched.length
    },
    matched,
    onlyML,
    onlyTN,
    noSkuML,
    noSkuTN,
    duplicateSkuML,
    duplicateSkuTN,
    fullML,
    mappings: matched.map(({ ml, tn, sku }) => ({
      sku,
      mercadolibre: { itemId: ml.itemId, variationId: ml.variationId ?? undefined },
      tiendanube: { productId: tn.productId, variantId: tn.variantId }
    }))
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Parches puntuales del snapshot. Reemplazan al viejo `invalidateAnalysisCache()`:
// en vez de borrar todo el catálogo y re-bajarlo de ML, actualizan la(s) fila(s)
// afectada(s) en memoria/DB. El análisis se recomputa en la próxima lectura.
// Todas son no-op si todavía no hay snapshot (la primera lectura hará el crawl).
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Aplica `mutator(data)` sobre las filas del snapshot bajo lock; guarda solo si hubo cambios.
 * Si hay un crawl completo en curso (reconcile por antigüedad o refresh manual), espera a que
 * termine antes de leer: `fetchRawRows()` corre FUERA del lock (tarda decenas de segundos) y su
 * `storeSnapshot()` final SÍ pasa por el lock, así que si el parche entrara primero, el crawl lo
 * pisaría al terminar con datos de antes de la edición (el usuario ve el SKU/precio/stock
 * "volver" al valor viejo). Esperar el crawl garantiza que el parche se aplique último.
 */
async function patchSnapshot(mutator, source = 'parche') {
  if (crawlInFlight) await crawlInFlight.catch(() => {});
  await withSnapshotLock(async () => {
    const snap = await loadSnapshot();
    if (!snap?.data?.mlRows) return;
    const changed = mutator(snap.data);
    if (changed) await storeSnapshot(snap.data, source);
  });
}

const sameVar = (a, b) => String(a ?? '') === String(b ?? '');

/**
 * Lo que la foto del catálogo tiene HOY para una fila de ML (por variación, o el ítem si no
 * tiene). Se usa para leer el valor previo ANTES de escribir en el canal — ver el porqué en
 * `readTnSnapshotRow`. Devuelve `{ stock, price, sku }`, o `null` si no hay snapshot o la fila
 * no está.
 */
export async function readMlSnapshotRow(itemId, variationId) {
  let found = null;
  await withSnapshotLock(async () => {
    const snap = await loadSnapshot();
    if (!snap?.data?.mlRows) return;
    for (const r of snap.data.mlRows) {
      if (r.itemId !== itemId) continue;
      if (variationId != null && variationId !== '' && !sameVar(r.variationId, variationId)) continue;
      found = { stock: r.stock ?? null, price: r.price ?? null, sku: r.sku ?? null, ...(r.full === true ? { full: true } : {}), ...(r.upId ? { upId: r.upId } : {}) };
      break;
    }
  });
  return found;
}

/**
 * Análogo a `readMlSnapshotRow` para TN (por variante).
 *
 * Por qué se lee ANTES de escribir y no después (como hacen `patchMlStock`/`patchTnStock`, que
 * devuelven el valor previo "gratis" tras el parche): nuestro propio PUT dispara el webhook del
 * canal (`items` de ML, `product/updated` de TN) casi en el acto, y ese refresh puede correr —y
 * mover la foto al valor nuevo— ANTES de que el worker/la ruta llegue a leerla. El eco evita que
 * ese refresh registre un duplicado, pero no evita que la foto ya haya cambiado: leído después,
 * "el valor previo" sería el valor NUEVO, el cambio parecería un no-op y la fila del historial se
 * perdería (incidente 2026-09-05, confirmado en logs: el webhook `items` llegó antes que el patch
 * del worker). Leer antes de escribir no adelanta la escritura del historial — esa sigue yendo
 * solo tras la confirmación del canal — solo fija de dónde sale el "antes".
 */
export async function readTnSnapshotRow(productId, variantId) {
  let found = null;
  await withSnapshotLock(async () => {
    const snap = await loadSnapshot();
    if (!snap?.data?.tnRows) return;
    for (const r of snap.data.tnRows) {
      if (String(r.productId) !== String(productId)) continue;
      if (!sameVar(r.variantId, variantId)) continue;
      found = { stock: r.stock ?? null, price: r.price ?? null, sku: r.sku ?? null };
      break;
    }
  });
  return found;
}

/**
 * Todas las filas de un ítem de ML en la foto (`{ variationId, price, sku }`). Para el historial de
 * PRECIO: en ML el precio es del ítem entero — un ítem legacy aplica el mismo precio a todas sus
 * variaciones —, así que un cambio de precio mueve el de cada SKU del ítem, no solo el pedido.
 */
export async function readMlSnapshotRows(itemId) {
  let rows = [];
  await withSnapshotLock(async () => {
    const snap = await loadSnapshot();
    if (!snap?.data?.mlRows) return;
    rows = snap.data.mlRows
      .filter((r) => r.itemId === itemId)
      .map((r) => ({ variationId: r.variationId ?? null, price: r.price ?? null, sku: r.sku ?? null }));
  });
  return rows;
}

/** Todas las variantes de un producto de TN en la foto (`{ variantId, price, sku }`). */
export async function readTnSnapshotRows(productId) {
  let rows = [];
  await withSnapshotLock(async () => {
    const snap = await loadSnapshot();
    if (!snap?.data?.tnRows) return;
    rows = snap.data.tnRows
      .filter((r) => String(r.productId) === String(productId))
      .map((r) => ({ variantId: r.variantId ?? null, price: r.price ?? null, sku: r.sku ?? null }));
  });
  return rows;
}


/**
 * Precio ML: en ítems legacy con variaciones ML aplica el mismo precio a TODAS las variaciones del ítem.
 *
 * Devuelve `{ priceBefore, sku }` con lo que la fila tenía ANTES del parche (o `null` si no había
 * snapshot o la fila no estaba), con el mismo criterio que patchMlStock: el historial necesita el
 * valor previo y el snapshot es la mejor foto que tenemos sin gastar un GET extra contra ML.
 */
export function patchMlPrice(itemId, price) {
  let before = null;
  return patchSnapshot((data) => {
    let changed = false;
    for (const r of data.mlRows) {
      if (r.itemId !== itemId) continue;
      if (before === null) before = { priceBefore: r.price ?? null, sku: r.sku ?? null };
      if (r.price !== price) { r.price = price; changed = true; }
    }
    return changed;
  }).then(() => before);
}

/**
 * Stock ML: por variación (o por ítem si no tiene variación).
 *
 * Devuelve `{ stockBefore, sku }` con lo que la fila tenía ANTES del parche (o `null` si no
 * había snapshot o la fila no estaba). Lo usa el historial para registrar de cuánto a cuánto
 * fue el cambio sin gastar un GET extra contra ML: el snapshot es la mejor foto que tenemos
 * y lo mantienen al día los webhooks y cada write. Puede quedar corto si ML cambió por fuera
 * sin avisar, pero un GET por cada write es justo lo que dispara los 429 que evitamos.
 */
export function patchMlStock(itemId, variationId, stock) {
  // El eco se anota YA, antes de esperar el lock del snapshot: si el webhook `items` de ML llega
  // mientras el parche espera, el diff tiene que poder reconocer que este cambio lo hicimos nosotros.
  rememberStockWrite(mlStockEchoKey(itemId, variationId), stock);
  let before = null;
  return patchSnapshot((data) => {
    let changed = false;
    for (const r of data.mlRows) {
      if (r.itemId !== itemId) continue;
      if (variationId != null && variationId !== '' && !sameVar(r.variationId, variationId)) continue;
      if (before === null) before = { stockBefore: r.stock ?? null, sku: r.sku ?? null };
      if (r.stock !== stock) { r.stock = stock; changed = true; }
    }
    return changed;
  }).then(() => before);
}

/** SKU ML: por variación (o por ítem simple). */
export function patchMlSku(itemId, variationId, sku) {
  const skuTrim = (sku || '').trim() || null;
  return patchSnapshot((data) => {
    let changed = false;
    for (const r of data.mlRows) {
      if (r.itemId !== itemId) continue;
      if (variationId != null && variationId !== '' && !sameVar(r.variationId, variationId)) continue;
      if (r.sku !== skuTrim) { r.sku = skuTrim; r.hasSku = !!skuTrim; changed = true; }
    }
    return changed;
  });
}

/**
 * Precio TN: por variante, o a todas las variantes del producto si applyAll.
 * Devuelve `{ priceBefore, sku }` previo al parche (ver patchMlPrice).
 */
export function patchTnPrice(productId, variantId, price, applyAll = false) {
  let before = null;
  return patchSnapshot((data) => {
    let changed = false;
    for (const r of data.tnRows) {
      if (String(r.productId) !== String(productId)) continue;
      if (!applyAll && !sameVar(r.variantId, variantId)) continue;
      if (before === null) before = { priceBefore: r.price ?? null, sku: r.sku ?? null };
      if (r.price !== price) { r.price = price; changed = true; }
    }
    return changed;
  }).then(() => before);
}

/** Stock TN: por variante. Devuelve `{ stockBefore, sku }` previo al parche (ver patchMlStock). */
export function patchTnStock(productId, variantId, stock) {
  rememberStockWrite(tnStockEchoKey(productId, variantId), stock); // ver patchMlStock
  let before = null;
  return patchSnapshot((data) => {
    let changed = false;
    for (const r of data.tnRows) {
      if (String(r.productId) !== String(productId)) continue;
      if (!sameVar(r.variantId, variantId)) continue;
      if (before === null) before = { stockBefore: r.stock ?? null, sku: r.sku ?? null };
      if (r.stock !== stock) { r.stock = stock; changed = true; }
    }
    return changed;
  }).then(() => before);
}

/** SKU TN: por variante. */
export function patchTnSku(productId, variantId, sku) {
  const skuTrim = (sku || '').trim() || null;
  return patchSnapshot((data) => {
    let changed = false;
    for (const r of data.tnRows) {
      if (String(r.productId) !== String(productId)) continue;
      if (!sameVar(r.variantId, variantId)) continue;
      if (r.sku !== skuTrim) { r.sku = skuTrim; r.hasSku = !!skuTrim; changed = true; }
    }
    return changed;
  });
}

/**
 * Guarda en el historial los cambios de stock que trajo un refresh, salvo los que escribió el hub.
 *
 * Entran como `source: 'externo'` / `actor: 'plataforma'`: acá solo sabemos que el stock del canal
 * cambió, no por qué. Si el cambio es el descuento de una venta, el flujo de la orden lo reetiqueta
 * después con `attributeStockChangeToSale` (ver db.js).
 *
 * Las filas sin SKU se saltean: el historial se lee por SKU (es lo que une ML ↔ TN), así que un
 * cambio en un producto sin SKU no se podría mostrar en ningún lado.
 */
async function recordStockChanges(channel, changes) {
  for (const c of changes) {
    if (!c.sku) continue;
    if (consumeStockEcho(c.echoKey, c.stockAfter)) continue;
    await insertAuditLog({
      source: 'externo',
      actor: 'plataforma',
      sku: c.sku,
      productLabel: channel === 'mercadolibre' ? 'Cambio en ML' : 'Cambio en TN',
      productDisplay: c.productDisplay,
      updatedChannel: channel,
      stockBefore: c.stockBefore,
      stockAfter: c.stockAfter,
    }).catch((e) => console.error('[Analysis] recordStockChanges insertAuditLog:', e.message));
  }
}

/** Cambios de stock entre las filas viejas del snapshot y las que acaba de traer el canal. */
function diffStockRows(oldRows, newRows, keyOf, echoKeyOf, displayOf) {
  const byKey = new Map(oldRows.map((r) => [keyOf(r), r]));
  const changes = [];
  for (const r of newRows) {
    const old = byKey.get(keyOf(r));
    // Sin fila vieja no hay cambio que contar: es una variante nueva (o el primer crawl del ítem),
    // no un movimiento de stock.
    if (!old || old.stock === r.stock) continue;
    changes.push({
      sku: r.sku || old.sku || null,
      echoKey: echoKeyOf(r),
      productDisplay: displayOf(r),
      stockBefore: old.stock,
      stockAfter: r.stock,
    });
  }
  return changes;
}

/**
 * Cambios de PRECIO entre las filas viejas del snapshot y las que acaba de traer el canal. Un precio
 * 0 en la foto significa "no lo sabemos" (así lo deja flatten cuando el canal no lo trae), no un
 * precio real: no cuenta como cambio.
 */
function diffPriceRows(oldRows, newRows, keyOf, echoKeyOf) {
  const byKey = new Map(oldRows.map((r) => [keyOf(r), r]));
  const changes = [];
  for (const r of newRows) {
    const old = byKey.get(keyOf(r));
    if (!old || !(old.price > 0) || !(r.price > 0) || old.price === r.price) continue;
    changes.push({
      sku: r.sku || old.sku || null,
      echoKey: echoKeyOf(r),
      priceBefore: old.price,
      priceAfter: r.price,
    });
  }
  return changes;
}

/**
 * Guarda en el historial de precios los cambios que trajo un refresh, salvo los que escribió el hub
 * (eco de precio). Es lo que deja ver una edición hecha desde el panel de ML/TN, y en ML también
 * los movimientos que hace la plataforma sola (ej. el precio de una promoción que arranca/termina).
 * Un mismo SKU puede venir repetido (variaciones con el mismo SKU): se registra una vez.
 */
async function recordPriceChanges(channel, changes) {
  const seen = new Set();
  for (const c of changes) {
    if (!c.sku) continue;
    if (matchPriceEcho(c.echoKey, c.priceAfter)) continue;
    const key = `${c.sku}:${c.priceAfter}`;
    if (seen.has(key)) continue;
    seen.add(key);
    await insertPriceAudit({
      sku: c.sku,
      channel,
      priceBefore: c.priceBefore,
      priceAfter: c.priceAfter,
      source: 'externo',
      productLabel: channel === 'mercadolibre' ? 'Cambio en ML' : 'Cambio en TN',
    }).catch((e) => console.error('[Analysis] recordPriceChanges insertPriceAudit:', e.message));
  }
}

/**
 * Webhook `items` de ML: re-baja UN ítem (1 request) y reemplaza sus filas en el snapshot.
 * Si el ítem ya no existe/está inactivo, quita sus filas. Recomendación oficial de ML: mantener
 * el catálogo con notificaciones de `items` en vez de re-bajarlo entero.
 *
 * De paso registra en el historial los cambios de stock que traiga: así queda anotado el descuento
 * que hace ML por su cuenta al vender (y cualquier edición hecha desde el panel de ML), que es el
 * lado que faltaba para poder comparar los dos canales. Igual con el precio: un cambio hecho desde
 * el panel de ML (o una promoción de ML) queda en el historial de precios como "Cambio en ML".
 *
 * @returns {Promise<{ ok: boolean }>} ok=false si no se pudo leer el ítem (429 agotado, 5xx, red).
 *   Quien necesite que el dato quede sí o sí —el registro del historial de una venta— lo reencola
 *   para reintentar; el webhook, que es best-effort, puede ignorarlo.
 */
export async function refreshMlItemInSnapshot(accessToken, itemId) {
  if (!itemId) return { ok: false };
  let item = null;
  try {
    const res = await ml.getItemOrStatus(accessToken, itemId);
    item = res.item;
    // 429 agotado, 5xx u otra falla transitoria: no sabemos qué pasó con el ítem, así que NO se
    // toca el snapshot (ni se registra nada en el historial) — ver el porqué en getItemOrStatus.
    // Solo un 404 real confirma que el ítem se borró y hay que sacarlo del catálogo.
    if (!item && res.status !== 404) {
      console.warn(`[Analysis] refreshMlItemInSnapshot: GET ${itemId} devolvió ${res.status}, no se toca el snapshot (se reintenta).`);
      return { ok: false };
    }
  } catch (e) {
    console.error('[Analysis] refreshMlItemInSnapshot getItem falló:', e.message);
    return { ok: false };
  }
  // Igual que fetchRawRows(): las publicaciones "de catálogo" (catalog_listing: true) no son un
  // producto propio — se actualizan solas cuando cambia la publicación ganadora del catálogo — así
  // que no entran al snapshot. Sin este chequeo, el webhook `items` que llega justo al crearlas las
  // metía igual y aparecían como duplicado del producto ya mapeado por SKU.
  const isCatalogListing = item && item.catalog_listing === true;
  const newRows = item && item.id && !isCatalogListing ? flattenMlItems([item]) : [];
  // Opción de venta de un User Product con varias (Full + envío propio): el stock de cada opción
  // sale de las ubicaciones del User Product, no del `available_quantity` del ítem.
  const upId = newRows[0]?.upId;
  if (upId) {
    const snap = await loadSnapshot().catch(() => null);
    const others = (snap?.data?.mlRows || []).filter((r) => r.upId === upId && r.itemId !== itemId);
    if (others.length) {
      const all = [...others.map((r) => ({ ...r })), ...newRows];
      await applySharedUpLocations(all, upId, { token: accessToken, previousRows: snap?.data?.mlRows || [] }).catch((e) => console.warn('[Full] stock por ubicación de %s: %s', upId, e.message));
    }
  }
  let changes = [];
  let priceChanges = [];
  await patchSnapshot((data) => {
    const before = data.mlRows.length;
    const oldRows = data.mlRows.filter((r) => r.itemId === itemId);
    priceChanges = diffPriceRows(
      oldRows,
      newRows,
      (r) => String(r.variationId ?? ''),
      (r) => mlPriceEchoKey(r.itemId),
    );
    changes = diffStockRows(
      oldRows,
      newRows,
      (r) => String(r.variationId ?? ''),
      (r) => mlStockEchoKey(r.itemId, r.variationId),
      (r) => [r.title, r.variationName].filter(Boolean).join(' | ') || null,
    );
    data.mlRows = data.mlRows.filter((r) => r.itemId !== itemId);
    data.mlRows.push(...newRows);
    return data.mlRows.length !== before || newRows.length > 0;
  }, 'webhook');
  await recordStockChanges('mercadolibre', changes);
  await recordPriceChanges('mercadolibre', priceChanges);
  return { ok: true };
}

/**
 * Webhook `product/*` de TN: re-baja UN producto (1 request) y reemplaza sus filas en el snapshot.
 * Si el producto ya no existe (deleted / 404), quita sus filas. Análogo a `refreshMlItemInSnapshot`
 * (topic `items` de ML): mantiene el catálogo fresco cuando editan un producto por fuera de la app,
 * sin re-bajarlo entero, y registra en el historial los cambios de stock y de precio que traiga.
 *
 * @returns {Promise<{ ok: boolean }>} ok=false si no se pudo leer el producto (429 agotado, 5xx,
 *   red). getProduct ya distingue el 404 real (devuelve null → el producto se borró) de una falla
 *   transitoria (lanza), así que acá solo hay que propagar cuál de las dos fue.
 */
export async function refreshTnProductInSnapshot(accessToken, storeId, productId) {
  if (productId == null) return { ok: false };
  let product = null;
  try {
    product = await tn.getProduct(accessToken, storeId, productId);
  } catch (e) {
    if (e.status === 401) setTnTokenKnownInvalid(true);
    console.error('[Analysis] refreshTnProductInSnapshot getProduct falló:', e.message);
    return { ok: false };
  }
  const withVariants = product && product.id
    ? [{ ...product, variants: product.variants ?? [], images: Array.isArray(product.images) ? product.images : [] }]
    : [];
  const newRows = flattenTnVariants(withVariants);
  let changes = [];
  let priceChanges = [];
  await patchSnapshot((data) => {
    const before = data.tnRows.length;
    const oldRows = data.tnRows.filter((r) => String(r.productId) === String(productId));
    priceChanges = diffPriceRows(
      oldRows,
      newRows,
      (r) => String(r.variantId ?? ''),
      (r) => tnPriceEchoKey(r.productId, r.variantId),
    );
    changes = diffStockRows(
      oldRows,
      newRows,
      (r) => String(r.variantId ?? ''),
      (r) => tnStockEchoKey(r.productId, r.variantId),
      (r) => [r.productName, r.variantName].filter(Boolean).join(' · ') || null,
    );
    data.tnRows = data.tnRows.filter((r) => String(r.productId) !== String(productId));
    data.tnRows.push(...newRows);
    return data.tnRows.length !== before || newRows.length > 0;
  }, 'webhook');
  await recordStockChanges('tiendanube', changes);
  await recordPriceChanges('tiendanube', priceChanges);
  return { ok: true };
}
