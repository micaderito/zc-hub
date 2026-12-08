/**
 * Worker de publicación de productos en background (product_publish_jobs / product_publish_units).
 *
 * Mismo patrón que backend/src/lib/mlTaskQueue.js (FOR UPDATE SKIP LOCKED + latido + lock que
 * vence — ver claimNextPublishJob en db.js), pero NO reusa esa cola: su `idempotency_key` hace
 * coalescing con `DO UPDATE`, que para una CREACIÓN significaría pisar una publicación encolada
 * con otra en vez de encolar las dos.
 *
 * Idempotencia del reintento: cada unidad publicada (un ítem ML, un producto TN) se registra en
 * `product_publish_units` apenas se confirma. Reintentar re-encola el MISMO job (mismo
 * `payload_json`, inmutable) y el worker SALTEA las unidades que ya están 'ok' — así fallar en la
 * unidad 3 de 5 y reintentar no vuelve a crear las 2 primeras (el bug de hoy: el reintento síncrono
 * no tenía memoria de lo ya creado).
 */
import {
  claimNextPublishJob,
  touchPublishJobLock,
  finishPublishJob,
  seedPublishUnits,
  upsertPublishUnit,
  getPublishUnits,
  isPublishJobCancelled,
  recomputeDraftStatus,
  setPublicationEditStatus,
  hasDatabase,
  PUBLISH_JOB_HEARTBEAT_MS
} from '../db.js';
import { planMlUnits, planTnUnits, publishMlUnit, publishTnUnit } from './productPublish.js';
import { reconcileStalePublishJobs } from '../db.js';
import { applyPublishAlert } from './publishAlert.js';
import { applyPublishSupplier } from './publishSupplier.js';
import { runChannelOps, orderOps, refreshTouched } from './publicationUpdate.js';
import { getMlToken, tokens } from '../store.js';


import { startQueuePolling, stopQueuePolling, QUEUE_POLL_MS, QUEUE_IDLE_MAX_MS } from '../lib/queuePolling.js';

/**
 * Techo de tiempo real que puede correr un job. Pasado esto, el latido deja de refrescar `locked_at`
 * para que `claimNextPublishJob` pueda recuperarlo por lock vencido en vez de quedar clavado en
 * `processing` para siempre (ej. un request a ML/TN colgado — que igual ya tiene timeout de red).
 */
const PUBLISH_JOB_MAX_RUNTIME_MS = 15 * 60 * 1000;
/**
 * Cada cuántos ticks se corre el barrido de jobs trabados: 10 s con la cola activa, hasta ~100 s
 * con la cola quieta (los ticks se espacian a 5 s). Exportada para los tests.
 */
export const STALE_SWEEP_EVERY_TICKS = 20;
/** Reintentos del `finishPublishJob` final: sin esto, un hipo de la base deja el job abierto. */
const FINISH_RETRIES = 2;
const FINISH_RETRY_DELAY_MS = 1000;
let workerTimer = null;
let tickCount = 0;

/**
 * Publica las unidades pendientes de UN canal para un job, registrando cada una apenas se
 * confirma. Corta en el primer error (igual que el publish síncrono) — las unidades ya publicadas
 * antes de ese punto quedan 'ok' y no se repiten en el próximo reintento.
 */
async function runChannel(channel, job, payload, units, doneKeys, describe) {
  const created = [];
  for (let i = 0; i < units.length; i++) {
    const unit = units[i];
    if (doneKeys.has(unit.unitKey)) {
      created.push(unit.unitKey); // ya estaba 'ok' de un intento anterior: se saltea, no se duplica
      continue;
    }
    // La usuaria puede cancelar el job desde la UI mientras el fan-out corre: cortamos entre unidad
    // y unidad (no se puede interrumpir un POST a mitad). Lo ya creado queda; el resto no se toca.
    if (await isPublishJobCancelled(job.id)) {
      return { channel, status: 'cancelled', detail: `cancelado (${created.length} creadas antes)` };
    }
    try {
      const { externalId, detail } = await describe(unit);
      await upsertPublishUnit({
        jobId: job.id,
        channel,
        unitKey: unit.unitKey,
        seq: i,
        status: 'ok',
        externalId: externalId != null ? String(externalId) : null,
        detail
      });
      created.push(externalId);
    } catch (e) {
      await upsertPublishUnit({ jobId: job.id, channel, unitKey: unit.unitKey, seq: i, status: 'error', detail: e.message });
      const partial = created.length ? ` (se crearon ${created.length} antes del error)` : '';
      return { channel, status: 'error', detail: `${e.message}${partial}` };
    }
  }
  const label = created.length > 1 ? `${created.length} publicaciones creadas` : `Publicación ${created[0]} creada`;
  return { channel, status: 'ok', detail: label };
}

async function runMlChannel(job, payload, doneKeys) {
  const mlToken = await getMlToken();
  if (!mlToken) {
    await upsertPublishUnit({ jobId: job.id, channel: 'ml', unitKey: '', seq: 0, status: 'error', detail: 'No conectado a Mercado Libre' });
    return { channel: 'ml', status: 'error', detail: 'No conectado a Mercado Libre' };
  }
  let units;
  try {
    units = await planMlUnits(payload, mlToken);
  } catch (e) {
    await upsertPublishUnit({ jobId: job.id, channel: 'ml', unitKey: '', seq: 0, status: 'error', detail: e.message });
    return { channel: 'ml', status: 'error', detail: e.message };
  }
  await seedPublishUnits(job.id, 'ml', units.map((u) => u.unitKey));
  const descriptionText = payload.ml?.description?.plain_text || '';
  return runChannel('ml', job, payload, units, doneKeys, (unit) => publishMlUnit(unit.body, mlToken, descriptionText));
}

async function runTnChannel(job, payload, doneKeys) {
  const tnToken = tokens.tiendanube?.access_token || null;
  const storeId = tokens.tiendanube?.store_id || null;
  if (!tnToken || !storeId) {
    await upsertPublishUnit({ jobId: job.id, channel: 'tn', unitKey: '', seq: 0, status: 'error', detail: 'No conectado a Tienda Nube' });
    return { channel: 'tn', status: 'error', detail: 'No conectado a Tienda Nube' };
  }
  let units;
  try {
    units = planTnUnits(payload);
  } catch (e) {
    await upsertPublishUnit({ jobId: job.id, channel: 'tn', unitKey: '', seq: 0, status: 'error', detail: e.message });
    return { channel: 'tn', status: 'error', detail: e.message };
  }
  await seedPublishUnits(job.id, 'tn', units.map((u) => u.unitKey));
  return runChannel('tn', job, payload, units, doneKeys, (unit) => publishTnUnit(tnToken, storeId, unit));
}

/**
 * Cierra el job reintentando si el UPDATE no tocó ninguna fila. Ese `false` es ESPERADO cuando la
 * usuaria canceló (`finishPublishJob` no revive un job `cancelled`) — ahí no se reintenta. En
 * cualquier otro caso significa que la escritura falló, y sin reintento el job se quedaba en
 * `processing` con todas sus unidades ya publicadas: el panel girando hasta que venciera el lock.
 */
async function finishWithRetry(jobId, status, errorMsg) {
  for (let attempt = 0; attempt <= FINISH_RETRIES; attempt++) {
    if (await finishPublishJob(jobId, status, errorMsg)) return true;
    if (await isPublishJobCancelled(jobId)) return false; // cancelado: no hay nada que cerrar
    if (attempt < FINISH_RETRIES) {
      console.warn(`[PublishQueue] finishPublishJob ${jobId} no actualizó nada — reintento ${attempt + 1}/${FINISH_RETRIES}.`);
      await new Promise((r) => setTimeout(r, FINISH_RETRY_DELAY_MS));
    }
  }
  return false;
}

/**
 * Job de EDICIÓN (Publicaciones → Editar → Guardar): aplica las operaciones de publicationDiff
 * en ML y TN (publicationUpdate.js). Cada operación es una unidad (`unit_key` = `op.key`): el
 * reintento saltea las 'ok'. A diferencia de publicar, un error no frena las demás operaciones.
 * Si todo salió bien la edición queda cerrada ('done'); si no, sigue 'saving' para reintentar.
 */
async function processEditJob(job, payload) {
  const ops = orderOps(payload.ops || []);
  const existingUnits = await getPublishUnits(job.id);
  const doneKeys = (channel) => new Set(existingUnits.filter((u) => u.channel === channel && u.status === 'ok').map((u) => u.unitKey));
  const seqOf = new Map();
  for (const ch of ['ml', 'tn']) {
    const keys = ops.filter((o) => o.channel === ch).map((o) => o.key);
    keys.forEach((k, i) => seqOf.set(`${ch}:${k}`, i));
    if (keys.length) await seedPublishUnits(job.id, ch, keys);
  }
  const report = (op, res) =>
    upsertPublishUnit({ jobId: job.id, channel: op.channel, unitKey: op.key, seq: seqOf.get(`${op.channel}:${op.key}`) ?? 0, status: res.status, externalId: res.externalId ?? null, detail: res.detail ?? null });
  const isCancelled = () => isPublishJobCancelled(job.id);
  const [mlRes, tnRes] = await Promise.all([
    runChannelOps('ml', payload, doneKeys('ml'), { report, isCancelled }),
    runChannelOps('tn', payload, doneKeys('tn'), { report, isCancelled }),
  ]);
  const total = ops.length;
  const ok = mlRes.ok + tnRes.ok;
  const allOk = ok === total;
  const errorMsg = allOk ? null : `${total - ok} de ${total} cambios no se pudieron aplicar`;
  await finishWithRetry(job.id, allOk ? 'done' : 'error', errorMsg);
  console.log(`[PublishQueue] Edición ${job.id} → ${allOk ? 'done' : 'error'} (${ok}/${total} ok).`);
  await refreshTouched(mlRes.touched, tnRes.touched).catch((e) => console.error('[PublishQueue] refreshTouched:', e.message));
  if (allOk && payload.editId) await setPublicationEditStatus(payload.editId, 'done');
}

/**
 * Job "Pasar a Full" (services/mlFullSetup.js): en una ficha de User Products agrega la opción de
 * venta y anota lo que se manda; en el resto copia la publicación, renombra la original a `-FULL` y
 * reparte el stock. Una unidad por paso (canal 'ml'); reintentar saltea las 'ok'.
 */
async function processFullJob(job, payload) {
  // Imports perezosos: solo este tipo de job los usa (y así los tests del worker no tienen que mockearlos).
  const { runFullSetup, fullSetupUnits } = await import('./mlFullSetup.js');
  const { isUserProductSeller } = await import('../lib/mlUserProducts.js');
  const { setTnStockManual } = await import('./tnManualWrites.js');
  const { enqueueMlTask, getMlTaskStatus, upsertFullPlan } = await import('../db.js');
  const { patchMlSku, refreshMlItemInSnapshot } = await import('./conflictsService.js');
  const mlApi = await import('../lib/mercadolibre.js');
  const keys = fullSetupUnits(payload);
  const existingUnits = await getPublishUnits(job.id);
  const done = new Set(existingUnits.filter((u) => u.status === 'ok').map((u) => u.unitKey));
  await seedPublishUnits(job.id, 'ml', keys);
  const seq = new Map(keys.map((k, i) => [k, i]));
  const token = await getMlToken();
  if (!token) {
    await finishWithRetry(job.id, 'error', 'Mercado Libre no está conectado.');
    return;
  }
  const { ok, total } = await runFullSetup(payload, {
    token,
    done,
    isCancelled: () => isPublishJobCancelled(job.id),
    report: (unitKey, res) => upsertPublishUnit({ jobId: job.id, channel: 'ml', unitKey, seq: seq.get(unitKey) ?? 0, status: res.status, externalId: res.externalId ?? null, detail: res.detail ?? null }),
  }, {
    ml: mlApi,
    sellerId: tokens.mercadolibre?.user_id,
    isUserProductSeller,
    setTnStockManual,
    enqueueMlTask,
    getMlTaskStatus,
    upsertFullPlan,
    patchMlSku,
    refreshMlItem: (id) => refreshMlItemInSnapshot(token, id),
  });
  const allOk = ok === total;
  await finishWithRetry(job.id, allOk ? 'done' : 'error', allOk ? null : `${total - ok} de ${total} pasos no se pudieron hacer`);
  console.log(`[PublishQueue] Pasar a Full ${job.id} → ${allOk ? 'done' : 'error'} (${ok}/${total} ok).`);
}

/** Procesa un job completo: ambos canales en paralelo (igual que publishProduct), con latido. */
export async function processJob(job) {
  const startedAt = Date.now();
  const heartbeat = setInterval(() => {
    // Techo: pasado el máximo dejamos de refrescar el lock, así un job realmente colgado vuelve a
    // ser reclamable en vez de quedar en `processing` para siempre.
    if (Date.now() - startedAt > PUBLISH_JOB_MAX_RUNTIME_MS) {
      console.warn(`[PublishQueue] Job ${job.id} superó el máximo de runtime — dejo de refrescar el lock.`);
      return;
    }
    touchPublishJobLock(job.id).catch((e) => console.error('[PublishQueue] touchPublishJobLock:', e.message));
  }, PUBLISH_JOB_HEARTBEAT_MS);
  heartbeat.unref?.();

  console.log(`[PublishQueue] Job ${job.id} arrancó (draft ${job.draftId}, canales ${job.channels}).`);
  try {
    const payload = JSON.parse(job.payloadJson);
    if (payload.kind === 'update') {
      await processEditJob(job, payload);
      return;
    }
    if (payload.kind === 'full') {
      await processFullJob(job, payload);
      return;
    }
    const channels = String(job.channels).split(',').map((s) => s.trim());
    const existingUnits = await getPublishUnits(job.id);
    const doneKeysFor = (channel) => new Set(existingUnits.filter((u) => u.channel === channel && u.status === 'ok').map((u) => u.unitKey));

    const results = await Promise.all([
      channels.includes('ml') ? runMlChannel(job, payload, doneKeysFor('ml')) : null,
      channels.includes('tn') ? runTnChannel(job, payload, doneKeysFor('tn')) : null
    ]);
    const attempted = results.filter(Boolean);
    const allOk = attempted.every((r) => r.status === 'ok');
    const errorSummary = attempted
      .filter((r) => r.status === 'error')
      .map((r) => `${r.channel}: ${r.detail}`)
      .join(' · ');
    const finalStatus = allOk ? 'done' : 'error';
    const finished = await finishWithRetry(job.id, finalStatus, allOk ? null : errorSummary);
    console.log(
      `[PublishQueue] Job ${job.id} → ${finalStatus} en ${Math.round((Date.now() - startedAt) / 1000)}s ` +
        `(${attempted.map((r) => `${r.channel}:${r.status}`).join(' ')})${finished ? '' : ' — ⚠️ finishPublishJob no actualizó la fila'}`
    );
    await recomputeDraftStatus(job.draftId);
    // Alerta de stock y proveedor/costo configurados en "Crear producto": solo si quedó algo
    // publicado en algún canal (sin eso el SKU no existe). Idempotentes, así que un reintento del job
    // los vuelve a aplicar igual. Van en su propio try: el job ya quedó cerrado y un fallo acá no
    // puede marcarlo como error. El proveedor va después porque la alerta puede crear el pack.
    if (payload.alert || payload.supplier) {
      let packId = payload.alert?.pack?.id ?? null;
      try {
        const units = await getPublishUnits(job.id);
        if (units.some((u) => u.status === 'ok')) {
          if (payload.alert) {
            const res = await applyPublishAlert(payload.alert);
            if (res.applied) console.log(`[PublishQueue] Job ${job.id}: alerta de stock dada de alta (${res.rules} SKU${res.packId ? `, pack ${res.packId}` : ''}).`);
            if (res.packId) packId = res.packId;
          }
          if (payload.supplier) {
            const res = await applyPublishSupplier(payload.supplier, { packId });
            if (res.applied) console.log(`[PublishQueue] Job ${job.id}: proveedor guardado (${res.targets.map((t) => `${t.type} ${t.id}`).join(', ')}).`);
          }
        }
      } catch (e) {
        console.error(`[PublishQueue] Job ${job.id}: no se pudo dar de alta la alerta / el proveedor:`, e.message);
      }
    }
  } catch (e) {
    console.error(`[PublishQueue] Job ${job.id} falló inesperadamente:`, e.message);
    await finishWithRetry(job.id, 'error', e.message);
    await recomputeDraftStatus(job.draftId).catch(() => {});
  } finally {
    clearInterval(heartbeat);
  }
}

/** Devuelve true si reclamó un job (para el espaciado de `startQueuePolling`). */
export async function tick() {
  let found = false;
  try {
    const job = await claimNextPublishJob();
    if (job) {
      found = true;
      await processJob(job);
    }
  } catch (e) {
    console.error('[PublishQueue] Error en tick:', e.message);
  }
  // Red de seguridad periódica: cierra jobs cuyas unidades ya están todas en estado terminal pero
  // el job quedó en processing (worker que se cortó justo en el finish), y saca de la cola los
  // zombis (processing con attempts >= 5). Va FUERA del try de arriba a propósito: si
  // `claimNextPublishJob` tira, el barrido igual tiene que correr — es justo el que destraba.
  if (++tickCount % STALE_SWEEP_EVERY_TICKS === 0) {
    const fixed = await reconcileStalePublishJobs().catch((e) => {
      console.error('[PublishQueue] reconcileStalePublishJobs:', e.message);
      return 0;
    });
    if (fixed) console.log(`[PublishQueue] Barrido de trabados: ${fixed} job(s) cerrados.`);
  }
  return found;
}

export function startPublishWorker() {
  if (!hasDatabase()) {
    console.log('[PublishQueue] Sin base de datos — worker desactivado.');
    return;
  }
  if (workerTimer) return;
  workerTimer = startQueuePolling('publish', tick);
  console.log(`[PublishQueue] Worker de publicación iniciado (polling cada ${QUEUE_POLL_MS}ms, hasta ${QUEUE_IDLE_MAX_MS}ms con la cola vacía).`);
}

export function stopPublishWorker() {
  if (workerTimer) {
    stopQueuePolling('publish', workerTimer);
    workerTimer = null;
    console.log('[PublishQueue] Worker de publicación detenido.');
  }
}
