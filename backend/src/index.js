import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { initDb, getAllDraftJsonBlobs } from './db.js';
import { tokens, getMlToken, loadTokens } from './store.js';
import { startMlTaskWorker } from './lib/mlTaskQueue.js';
import { startPublishWorker } from './services/publishWorker.js';

// Evitar que un rechazo no manejado o excepción no capturada tiren el proceso (Railway no reinicia por "segundo sync").
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});
import { authRoutes } from './routes/auth.js';
import { mappingRoutes } from './routes/mapping.js';
import { syncRoutes } from './routes/sync.js';
import { webhookRoutes } from './routes/webhooks.js';
import { conflictsRoutes } from './routes/conflicts.js';
import { productRoutes } from './routes/products.js';
import { pricingRoutes } from './routes/pricing.js';
import { alertsRoutes } from './routes/alerts.js';
import { depositoRoutes } from './routes/deposito.js';
import { ordersRoutes } from './routes/orders.js';
import { sessionRoutes } from './routes/session.js';
import { usersRoutes } from './routes/users.js';
import { salesRoutes } from './routes/sales.js';
import { dispatchRoutes } from './routes/dispatch.js';
import { hubProductsRoutes } from './routes/hubProducts.js';
import { publicationEditsRoutes } from './routes/publicationEdits.js';
import { requireAuth, requireAdmin } from './middleware/requireAuth.js';
import { sweepRecentSales, getSyncState } from './services/salesService.js';
import { purgeOld } from './services/imageStore.js';

const app = express();
const PORT = process.env.PORT || 4000;

const corsOrigin = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN
  : (origin, cb) => cb(null, !origin || /^http:\/\/localhost(:\d+)?$/.test(origin));
app.use(cors({ origin: corsOrigin, credentials: true }));

// Tienda Nube firma el body raw; si parseamos con express.json() y luego stringify, el orden de claves cambia y el HMAC falla.
// Para POST /api/webhooks/tiendanube guardamos el body crudo en req.rawBody y parseamos nosotros.
app.use((req, res, next) => {
  const path = req.originalUrl?.split('?')[0] ?? req.url?.split('?')[0] ?? '';
  if (req.method === 'POST' && (path === '/api/webhooks/tiendanube' || path === '/api/webhooks/tiendanube/')) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      req.rawBody = raw;
      try {
        req.body = JSON.parse(raw.toString('utf8'));
      } catch {
        req.body = {};
      }
      next();
    });
  } else {
    next();
  }
});
app.use((req, res, next) => {
  if (req.rawBody !== undefined) return next();
  // Límite alto: la creación de productos manda imágenes en base64 (crece ~33% sobre el archivo).
  express.json({ limit: '25mb' })(req, res, next);
});

// /api/session/login es público (es como se consigue el token); el resto de session y todo lo
// demás abajo exige sesión. auth.js y products.js aplican requireAuth por ruta (ver esos archivos):
// tienen endpoints que un token no puede llevar (callbacks de OAuth, <img src>).
app.use('/api/session', sessionRoutes);
app.use('/api/users', requireAuth, requireAdmin, usersRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/mapping', requireAuth, mappingRoutes);
app.use('/api/sync', requireAuth, syncRoutes);
app.use('/api/webhooks', (req, res, next) => {
  if (req.method === 'POST') console.log('[Webhooks] POST', req.originalUrl);
  next();
});
app.use('/api/webhooks', webhookRoutes);
app.use('/api/conflicts', requireAuth, conflictsRoutes);
app.use('/api/products', productRoutes);
app.use('/api/pricing', requireAuth, pricingRoutes);
app.use('/api/alerts', requireAuth, alertsRoutes);
app.use('/api/deposito', requireAuth, depositoRoutes);
app.use('/api/orders', requireAuth, ordersRoutes);
app.use('/api/sales', requireAuth, salesRoutes);
app.use('/api/dispatch', requireAuth, dispatchRoutes);
app.use('/api/hub-products', requireAuth, hubProductsRoutes);
app.use('/api/publication-edits', requireAuth, requireAdmin, publicationEditsRoutes);

// Qué está deployado, para el pie del menú del front. Railway expone el commit del deploy; la
// versión sale del merge "release vN" (ver el agente go-to-prod).
const DEPLOYED = {
  version: (process.env.RAILWAY_GIT_COMMIT_MESSAGE || '').match(/release (v\d+)/)?.[1] || null,
  sha: (process.env.RAILWAY_GIT_COMMIT_SHA || '').slice(0, 7) || null,
};
app.get('/api/health', (_, res) => res.json({ ok: true, ...DEPLOYED }));
// Por si Railway (u otro) hace health check en la raíz
app.get('/', (_, res) => res.redirect('/api/health'));

/**
 * Refresco periódico del token de ML (doc: https://developers.mercadolibre.com.ar/es_ar/autenticacion-y-autorizacion).
 * Access token vence en 6 h; refrescamos cada 4 h y al poco de arrancar para no quedar vencidos y no pedir login al usuario.
 */
const ML_REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;
const ML_REFRESH_INITIAL_DELAY_MS = 30 * 1000;

function scheduleMlTokenRefresh() {
  const runRefresh = async () => {
    if (!tokens.mercadolibre?.refresh_token) return;
    const token = await getMlToken();
    if (token) console.log('[ML] Token refrescado (sesión mantenida).');
  };
  setTimeout(runRefresh, ML_REFRESH_INITIAL_DELAY_MS);
  setInterval(runRefresh, ML_REFRESH_INTERVAL_MS);
}

/**
 * Barrido diario del dashboard de ventas (capa 2 de sincronización, ver CLAUDE.md). Un chequeo
 * cada hora contra `lastSyncAt` (persistido) en vez de un setInterval de 24h: así un reinicio del
 * backend (deploy) ni saltea el barrido del día ni lo dispara de nuevo en cada arranque.
 */
const SALES_SWEEP_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const SALES_SWEEP_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;

function scheduleSalesSweep() {
  const check = async () => {
    if (!tokens.mercadolibre?.refresh_token) return;
    try {
      const state = await getSyncState();
      const lastSyncMs = state.lastSyncAt ? new Date(state.lastSyncAt).getTime() : 0;
      if (state.status === 'running') return;
      if (Date.now() - lastSyncMs < SALES_SWEEP_MIN_INTERVAL_MS) return;
      console.log('[Ventas] Barrido diario: última sync hace más de 24h, arrancando.');
      await sweepRecentSales();
    } catch (e) {
      console.error('[Ventas] scheduleSalesSweep:', e.message);
    }
  };
  setInterval(check, SALES_SWEEP_CHECK_INTERVAL_MS);
}

/**
 * Envíos Full por opción de venta (services/mlFullPlans.js): cada 10 min mira si la mercadería de
 * un envío ya llegó al depósito de ML (ubicación `meli_facility` del User Product) y avisa. ML no
 * manda webhook de stock por ubicación todavía (`stock_locations` figura como "próximamente").
 * Solo consulta los planes abiertos: con ninguno, una consulta chica a la base y nada a ML.
 */
const FULL_ACTIVATION_INTERVAL_MS = 10 * 60 * 1000;

function scheduleFullActivationCheck() {
  const check = async () => {
    try {
      const token = await getMlToken();
      if (!token) return;
      const [{ checkFullActivations }, db, ml, { refreshMlItemInSnapshot }] = await Promise.all([
        import('./services/mlFullPlans.js'), import('./db.js'), import('./lib/mercadolibre.js'), import('./services/conflictsService.js'),
      ]);
      const changed = await checkFullActivations({ token, listFullPlans: db.listFullPlans, updateFullPlan: db.updateFullPlan, getUserProductStock: ml.getUserProductStock, enqueueMlTask: db.enqueueMlTask });
      if (!changed.size) return;
      const plans = await db.listFullPlans({ open: true, recentActiveDays: 1 });
      const items = new Set(plans.filter((p) => changed.has(p.upId)).flatMap((p) => [p.fullItemId, p.normalItemId]).filter(Boolean));
      for (const id of items) await refreshMlItemInSnapshot(token, id).catch((e) => console.warn('[Full] refresh %s: %s', id, e.message));
    } catch (e) {
      console.error('[Full] chequeo de activación:', e.message);
    }
  };
  setInterval(check, FULL_ACTIVATION_INTERVAL_MS);
}

/**
 * Limpieza del store temporal de imágenes de crear-producto. `purgeOld()` existía desde siempre
 * pero no se llamaba desde ningún lado, así que data/tmp-images/ crecía sin límite.
 *
 * Con los borradores ya en el backend (product_drafts), el TTL de 72 h por sí solo no alcanza:
 * una imagen puede seguir vigente en un borrador que la usuaria dejó guardado varios días. Por
 * eso `purgeOld` recibe `isReferenced(id)` y solo borra lo vencido que además no aparezca en
 * ningún `draft_json` — se arma un Set con TODOS los ids de imagen de TODOS los borradores una
 * sola vez por corrida (barato: buscar 32 hex como substring, no hace falta parsear la estructura).
 * Solo mira `product_drafts`, no los `payload_json` de jobs ya terminados: esas fotos ya se
 * mandaron a ML/TN (que quedan con su propia copia), así que no hace falta seguir reteniéndolas.
 */
const TMP_IMAGES_PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const IMAGE_ID_RE = /"([a-f0-9]{32})"/g;

async function collectReferencedImageIds() {
  const blobs = await getAllDraftJsonBlobs();
  const ids = new Set();
  for (const blob of blobs) {
    for (const m of blob.matchAll(IMAGE_ID_RE)) ids.add(m[1]);
  }
  return ids;
}

function scheduleTmpImagesPurge() {
  const run = async () => {
    try {
      const referencedIds = await collectReferencedImageIds();
      const removed = await purgeOld(async (id) => referencedIds.has(id));
      if (removed) console.log(`[Imágenes] ${removed} imágenes temporales purgadas.`);
    } catch (e) {
      console.error('[Imágenes] purgeOld:', e.message);
    }
  };
  void run();
  setInterval(run, TMP_IMAGES_PURGE_INTERVAL_MS);
}

/**
 * `LOCAL_TEST_MODE=1`: para levantar el backend LOCAL apuntando al `.env` de PRODUCCIÓN y probar
 * el flujo de publicación de punta a punta sin romper prod. Arranca SOLO la API + el publish
 * worker; NO arranca el worker de `ml_pending_tasks` (haría cambios de stock reales), ni el
 * refresco automático del token de ML (el refresh token es de UN SOLO USO — si local lo rota,
 * prod pierde la sesión), ni el barrido de ventas ni el purgado de imágenes. Nunca poner esta
 * variable en el deploy real.
 */
const LOCAL_TEST_MODE = process.env.LOCAL_TEST_MODE === '1';

(async () => {
  if (LOCAL_TEST_MODE) {
    console.warn('⚠️  LOCAL_TEST_MODE=1 — solo API + publish worker (sin ml-task worker, schedulers ni auto-refresh de token). NO usar en prod.');
  }
  const ok = await initDb();
  if (ok) {
    console.log('Base de datos (sync/audit) conectada.');
    if (!LOCAL_TEST_MODE) startMlTaskWorker();
    startPublishWorker();
  } else if (process.env.DATABASE_URL) {
    // `initDb()` en `false` deja la API funcionando normal (getPool() es independiente y lazy) pero
    // SIN el worker de publicación ni el de tareas de ML — nada vuelve a cerrar un job trabado ni a
    // sincronizar stock, y desde afuera "todo anda" porque encolar sigue funcionando. Sin un aviso
    // que se note en los logs, esto puede pasar inadvertido indefinidamente (fue la causa raíz de
    // publicaciones que quedaban "Publicando…" para siempre — ver reconcileStalePublishJobs).
    console.error(
      '🔴 [Startup] initDb() FALLÓ — la base de datos NO está lista. El worker de publicación y el ' +
        'de tareas de ML NO van a arrancar (la API sigue respondiendo, pero nada procesa la cola). Revisá DATABASE_URL y reiniciá.'
    );
  }
  await loadTokens();
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Backend escuchando en http://0.0.0.0:${PORT}`);
    if (LOCAL_TEST_MODE) return;
    scheduleMlTokenRefresh();
    scheduleSalesSweep();
    scheduleTmpImagesPurge();
    scheduleFullActivationCheck();
  });
})();
