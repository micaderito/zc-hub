/**
 * Salud de las APIs de ML y TN: cuenta las respuestas que suelen significar "la API cambió" y no
 * "este dato no existe" — 403 (ML deprecando el multiget viejo contestaba 403 de PolicyAgent),
 * 410 (Gone) y cualquier respuesta con encabezado `Deprecation`/`Sunset`.
 *
 * Incidente 2026-12-05: ML contestó 403 al multiget desde el 30/11 y nadie lo vio en los logs hasta
 * que el catálogo se rompió. Esto lo lleva a la campanita: si un mismo endpoint junta
 * `MIN_HITS` rechazos en la última `WINDOW_MS`, aparece como problema activo.
 *
 * Vive en memoria a propósito (sin Postgres = sin egress, ver CLAUDE.md): un deploy lo vacía, pero
 * un endpoint que de verdad cambió vuelve a juntar rechazos enseguida. El 401 no cuenta (es la
 * sesión vencida y ya tiene su propio aviso) ni el 404 (un ítem borrado es normal) ni el 429 (rate
 * limit, lo maneja el limitador).
 */

export const WINDOW_MS = 60 * 60 * 1000;
export const MIN_HITS = 5;
/** Un problema sin rechazos nuevos en este tiempo deja de mostrarse. */
export const ACTIVE_MS = 24 * 60 * 60 * 1000;

/** clave `canal|MÉTODO|ruta` → { channel, method, endpoint, status, hits: number[], firstAt, lastAt, sample, deprecation } */
const issues = new Map();

/** `/items/MLA123/variations/456?x=1` → `/items/:id/variations/:id` (sin query, ids normalizados). */
export function normalizeEndpoint(url) {
  let path;
  try {
    path = new URL(url).pathname;
  } catch {
    path = String(url || '').split('?')[0];
  }
  return path
    .replace(/^\/v1\/\d+/, '') // TN: /v1/{store_id}/products → /products
    .split('/')
    .map((seg) => (/^(ML[A-Z]{1,2}U?\d+|\d+|[0-9a-f]{20,})$/i.test(seg) ? ':id' : seg))
    .join('/') || '/';
}

function isRejection(res) {
  if (!res) return false;
  if (res.status === 403 || res.status === 410) return true;
  const h = res.headers;
  return !!(h?.get?.('deprecation') || h?.get?.('sunset'));
}

/**
 * Registra la respuesta de un request a ML/TN. Barato y sin await: se llama en cada request.
 * Lee una muestra del cuerpo con `clone()` para no consumir el del que llamó.
 */
export function recordApiResponse(channel, url, method, res, now = Date.now()) {
  if (!isRejection(res)) return;
  const endpoint = normalizeEndpoint(url);
  const m = String(method || 'GET').toUpperCase();
  const key = `${channel}|${m}|${endpoint}`;
  let it = issues.get(key);
  if (!it) {
    it = { channel, method: m, endpoint, status: res.status, hits: [], firstAt: now, lastAt: now, sample: null, deprecation: null };
    issues.set(key, it);
  }
  it.hits = it.hits.filter((t) => now - t < WINDOW_MS);
  if (!it.hits.length) it.firstAt = now;
  it.hits.push(now);
  if (it.hits.length >= MIN_HITS) it.triggered = true; // desde acá se ve hasta 24 h sin rechazos
  it.lastAt = now;
  it.status = res.status;
  const dep = res.headers?.get?.('deprecation') || res.headers?.get?.('sunset');
  if (dep) it.deprecation = String(dep);
  try {
    const clone = res.clone?.();
    clone?.text?.().then((t) => { it.sample = String(t || '').slice(0, 200); }).catch(() => {});
  } catch { /* la muestra es opcional */ }
}

/**
 * Problemas activos: endpoints con al menos `MIN_HITS` rechazos en la última hora, que se siguen
 * mostrando hasta 24 h después del último rechazo. Del más reciente al más viejo.
 */
export function getApiIssues(now = Date.now()) {
  const out = [];
  for (const [key, it] of issues) {
    if (now - it.lastAt > ACTIVE_MS) { issues.delete(key); continue; }
    const recent = it.hits.filter((t) => now - t < WINDOW_MS).length;
    if (!it.triggered) continue;
    out.push({
      channel: it.channel,
      method: it.method,
      endpoint: it.endpoint,
      status: it.status,
      recentHits: recent,
      firstAt: new Date(it.firstAt).toISOString(),
      lastAt: new Date(it.lastAt).toISOString(),
      sample: it.sample,
      deprecation: it.deprecation,
    });
  }
  return out.sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));
}

/** Solo para tests. */
export function __resetApiHealthForTests() {
  issues.clear();
}
