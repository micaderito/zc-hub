/**
 * Worker asincrónico para procesar tareas de ML (stock/SKU) desde la cola en Postgres.
 * Usa claimNextMlTask (FOR UPDATE SKIP LOCKED) para ser safe con múltiples réplicas.
 *
 * Tipos de tarea:
 *   stock_ml     — aplica un delta de stock en ML (target_qty negativo = deducir, positivo = restaurar).
 *                  El worker hace GET + computa nueva qty + PUT para evitar races con delta relativo.
 *   stock_ml_set — fija el stock de un ítem/variación en ML al valor absoluto target_qty (lo usa el
 *                  botón "sincronizar stock" de la pantalla de precios/stock; a diferencia de stock_ml
 *                  no depende del valor previo, así que no necesita el GET intermedio).
 *   sku_ml       — actualiza seller_sku de un ítem/variación en ML.
 *   sku_tn       — actualiza seller_sku de una variante en Tienda Nube.
 *   price_ml     — actualiza el precio (target_price) de un ítem/variación en ML y registra el
 *                  cambio en price_audit (historial de precios del producto).
 *   stock_probe  — LEE el stock real del canal donde se vendió y registra ese movimiento en el
 *                  historial. No escribe nada: es el reintento del "¿qué hizo la plataforma?"
 *                  cuando el GET del momento de la venta falló (429 agotado, 5xx). Ver
 *                  recordMlSideMovement/recordTnSideMovement en syncService.js.
 */

import { claimNextMlTask, updateMlTaskStatus, hasDatabase, touchMlTaskLock, MLTASK_HEARTBEAT_MS } from '../db.js';
import { insertAuditLog, insertPriceAudit, attributeStockChangeToSale } from '../db.js';
import { patchMlPrice, patchMlStock, patchMlSku, patchTnSku, refreshMlItemInSnapshot, refreshTnProductInSnapshot, readMlSnapshotRow, readMlSnapshotRows } from '../services/conflictsService.js';
import { rememberStockWrite, forgetStockWrite, mlStockEchoKey, rememberPriceWrite, forgetPriceWrite, mlPriceEchoKey } from './stockEcho.js';
import { getMlToken, tokens, upHasFullOption, getResolvedSkus } from '../store.js';
import * as ml from './mercadolibre.js';
import * as tn from './tiendanube.js';
import { mlItemIsInFull, isFullRow, hasFullStockLocation, locationQty } from './mlFull.js';

import { startQueuePolling, stopQueuePolling, QUEUE_POLL_MS, QUEUE_IDLE_MAX_MS } from './queuePolling.js';

let workerTimer = null;

/**
 * true si el User Product puede tener una opción Full. El índice (`upHasFullOption`) se arma con el
 * análisis: recién reiniciado el backend está vacío y sin esto una escritura iría por `PUT /items`
 * sobre el stock que suma Full + lo propio. Con el índice vacío se le pregunta a ML (`readOwnUpStock`
 * devuelve null si no hay stock en Full).
 */
function mayHaveFullOption(upId) {
  return upHasFullOption(upId) || getResolvedSkus().length === 0;
}

/**
 * Stock propio (`selling_address`) de un User Product que ya tiene stock en Full, o null si no
 * aplica. Modelo "opción de venta" (lib/mlFull.js): con mercadería en el depósito de ML el stock del
 * ítem suma las dos ubicaciones y el `PUT /items` no sirve; lo propio se escribe aparte.
 * Solo se consulta para User Products con una opción Full (`upHasFullOption`): el recurso de stock
 * tiene un tope de 100 RPM.
 */
export async function readOwnUpStock(accessToken, upId) {
  if (!upId || !mayHaveFullOption(upId)) return null;
  const stock = await ml.getUserProductStock(accessToken, upId);
  if (!stock) throw new Error(`No se pudo leer el stock del producto ${upId} en ML`);
  if (!hasFullStockLocation(stock.locations)) return null;
  const own = locationQty(stock.locations, 'selling_address');
  if (own == null && (stock.locations || []).some((l) => l?.type === 'seller_warehouse')) {
    // Cuenta con depósitos multi-origen: el stock propio es `seller_warehouse`, que el hub no maneja.
    throw new Error(`El producto ${upId} usa depósitos multi-origen en Mercado Libre: el stock propio se cambia desde el panel de ML.`);
  }
  return { qty: own ?? 0, version: stock.version };
}

/**
 * true si ML rechazó escribir `selling_address` por la configuración de la cuenta o del ítem (400):
 * la doc de "Convivencia Full/Flex" lo condiciona a tener Flex prendido, la de "Stock distribuido" dice
 * que cubre xd_drop_off. Sin confirmar contra la cuenta: ante ese rechazo se prueba el PUT /items de
 * siempre sobre la opción normal (ver stock_ml / stock_ml_set).
 */
function sellingAddressRejected(e) {
  return Number(e?.mlStatus) === 400;
}

/**
 * Escribe el stock propio de un User Product con stock en Full. `nextQty(actual)` da el valor a
 * escribir; ante un 409 (otra escritura cambió la versión) se relee y se reintenta una vez.
 * Devuelve { before, after }.
 */
export async function writeOwnUpStock(accessToken, upId, nextQty, firstRead = null) {
  for (let attempt = 0; attempt < 2; attempt++) {
    // La primera vuelta reusa la lectura que ya hizo quien llama (el recurso tiene tope de 100 RPM).
    const own = attempt === 0 && firstRead ? firstRead : await readOwnUpStock(accessToken, upId);
    if (!own) throw new Error(`El producto ${upId} ya no tiene stock en Full`);
    const after = Math.max(0, Math.floor(Number(nextQty(own.qty)) || 0));
    const res = await ml.setUserProductSellingStock(accessToken, upId, after, own.version);
    if (res?.ok) return { before: own.qty, after };
  }
  throw new Error(`Mercado Libre rechazó el cambio de stock del producto ${upId} por versión (409) dos veces`);
}

export async function processTask(task) {
  const { id, kind, itemId, variationId, targetQty, targetSku, targetPrice, attempts } = task;
  const ctx = task.contextJson ? JSON.parse(task.contextJson) : null;

  // Latido: mientras la tarea corre refrescamos su lock. Así un `locked_at` viejo significa
  // "el proceso se murió" y no "la tarea tarda", y claimNextMlTask puede recuperarla sin riesgo
  // de pisar una tarea viva (una tarea puede tardar minutos si ML está devolviendo 429).
  const heartbeat = setInterval(() => {
    touchMlTaskLock(id).catch(e => console.error('[MLQueue] touchMlTaskLock:', e.message));
  }, MLTASK_HEARTBEAT_MS);
  heartbeat.unref?.();

  try {
    if (kind === 'stock_ml') {
      const accessToken = await getMlToken();
      if (!accessToken) throw new Error('Sin token ML');

      // GET current stock
      const item = await ml.getItem(accessToken, itemId);
      if (!item) throw new Error(`GET item ${itemId} falló`);

      const vid = variationId || undefined;
      let stockBefore;
      const variation = vid && item.variations?.length
        ? item.variations.find(vr => String(vr.id) === String(vid)) ?? null
        : null;
      if (mlItemIsInFull(item, variation)) {
        throw new Error('La publicación está en Full: su stock lo maneja Mercado Libre');
      }
      // Opción de venta con stock en Full en el mismo User Product: el delta va al stock propio.
      const upId = !variation ? item.user_product_id : null;
      let ownWrite = null;
      const ownNow = upId ? await readOwnUpStock(accessToken, upId) : null;
      if (ownNow) {
        try {
          ownWrite = await writeOwnUpStock(accessToken, upId, (q) => q + targetQty, ownNow);
        } catch (e) {
          if (!sellingAddressRejected(e)) throw e;
          console.warn(`[MLQueue] Tarea ${id} stock_ml: ML rechazó el stock propio de ${upId} (${e.message}); pruebo PUT /items.`);
        }
      }
      if (ownWrite) {
        const { before: ownBefore, after: ownAfter } = ownWrite;
        await updateMlTaskStatus(id, 'done');
        await patchMlStock(itemId, null, ownAfter).catch(e => console.error('[MLQueue] patchMlStock:', e.message));
        console.log(`[MLQueue] Tarea ${id} stock_ml: ${itemId} (stock propio de ${upId}) ${ownBefore} → ${ownAfter}`);
        if (ctx?.audit) {
          await insertAuditLog({ ...ctx.audit, stockBefore: ownBefore, stockAfter: ownAfter })
            .catch(e => console.error('[MLQueue] insertAuditLog:', e.message));
        }
        return;
      }
      if (vid && item.variations?.length) {
        stockBefore = variation?.available_quantity ?? 0;
      } else {
        stockBefore = item.available_quantity ?? 0;
      }

      // target_qty es delta: negativo = deducir, positivo = restaurar
      const newQty = Math.max(0, stockBefore + targetQty);
      const ok = await ml.updateItemOrVariationStock(accessToken, itemId, vid, newQty);
      if (!ok) throw new Error('updateItemOrVariationStock devolvió false');

      await updateMlTaskStatus(id, 'done');
      await patchMlStock(itemId, vid ?? null, newQty).catch(e => console.error('[MLQueue] patchMlStock:', e.message));
      console.log(`[MLQueue] Tarea ${id} stock_ml: ${itemId} ${stockBefore} → ${newQty}`);

      // Escribir audit log si tenemos contexto
      if (ctx?.audit) {
        await insertAuditLog({
          ...ctx.audit,
          stockBefore,
          stockAfter: newQty,
        }).catch(e => console.error('[MLQueue] insertAuditLog:', e.message));
      }

    } else if (kind === 'stock_ml_set') {
      const accessToken = await getMlToken();
      if (!accessToken) throw new Error('Sin token ML');

      const vid = variationId || undefined;
      const qty = Math.max(0, Math.floor(Number(targetQty)));
      const echoKey = mlStockEchoKey(itemId, vid ?? null);

      // El valor previo se lee de la foto ANTES del PUT, no después: nuestro propio PUT dispara
      // el webhook `items` de ML casi en el acto, y ese refresh puede mover la foto al valor nuevo
      // antes de que lleguemos a leerla acá abajo — ahí "el previo" sería el valor NUEVO, el cambio
      // parecería un no-op y la fila del historial se perdería (incidente 2026-09-05, confirmado en
      // logs: el webhook `items` llegó antes que este punto del código). Ver readMlSnapshotRow.
      const before = await readMlSnapshotRow(itemId, vid ?? null).catch(e => {
        console.error('[MLQueue] readMlSnapshotRow:', e.message);
        return null;
      });
      // Una publi -FULL con la marca de ML puede estar todavía en preparación (ML marca apenas se
      // arma el envío a Full): si la escritura viene de la reserva (Publicaciones → reserva Full),
      // se intenta y decide ML. Cualquier otra escritura sobre ella se frena acá.
      const fullReserve = ctx?.fullReserve === true;
      if (before?.full && isFullRow(before) && !fullReserve) {
        throw new Error('La publicación está en Full: su stock lo maneja Mercado Libre');
      }

      // El eco también se anota ANTES del PUT, por la misma carrera: si se anotara recién en
      // patchMlStock (después del PUT), el webhook podría llegar en el medio sin eco disponible y
      // registrar la escritura propia como "Cambio en ML" (externo). Si el PUT falla, se olvida
      // (ver catch más abajo) para no tapar un cambio externo real que después deje el stock en
      // ese mismo valor.
      rememberStockWrite(echoKey, qty);
      let ok;
      try {
        // Opción de venta con stock en Full en el mismo User Product: se fija el stock propio.
        const own = !vid && before?.upId ? await readOwnUpStock(accessToken, before.upId) : null;
        ok = false;
        if (own) {
          try {
            await writeOwnUpStock(accessToken, before.upId, () => qty, own);
            ok = true;
          } catch (e) {
            if (!sellingAddressRejected(e)) throw e;
            console.warn(`[MLQueue] Tarea ${id} stock_ml_set: ML rechazó el stock propio de ${before.upId} (${e.message}); pruebo PUT /items.`);
          }
        }
        if (!ok) ok = await ml.updateItemOrVariationStock(accessToken, itemId, vid, qty);
      } catch (e) {
        forgetStockWrite(echoKey);
        throw e;
      }
      if (!ok) {
        forgetStockWrite(echoKey);
        throw new Error(fullReserve && before?.full
          ? 'Mercado Libre no dejó cambiar el stock de la publi Full: puede que ya tenga la mercadería en su depósito'
          : 'updateItemOrVariationStock devolvió false');
      }

      // La foto se parchea y el historial se escribe ANTES de marcar la tarea como hecha: el front
      // relee el catálogo (y el historial) apenas la tarea sale de la cola, y si la marca llegaba
      // primero leía el stock viejo y no volvía a mirar (Repartir stock con Full dejaba el chip Full
      // y el historial con el valor anterior hasta un F5). Es un valor absoluto: si el proceso muere
      // antes de marcarla, reintentarla deja lo mismo.
      await patchMlStock(itemId, vid ?? null, qty).catch(e => console.error('[MLQueue] patchMlStock:', e.message));
      console.log(`[MLQueue] Tarea ${id} stock_ml_set: ${itemId}${vid ? '/' + vid : ''} → ${qty}`);

      // Historial: solo se registra si el stock efectivamente se movió — un "sincronizar" sobre un
      // valor que ya estaba no es un cambio y solo ensuciaría el historial.
      if (before && before.stock !== qty) {
        await insertAuditLog({
          source: 'manual',
          sku: ctx?.sku || before.sku || '',
          productLabel: 'Cambio manual',
          productDisplay: ctx?.productDisplay ?? null,
          updatedChannel: 'mercadolibre',
          stockBefore: before.stock,
          stockAfter: qty,
        }).catch(e => console.error('[MLQueue] insertAuditLog:', e.message));
      } else if (!before) {
        console.warn(`[MLQueue] Tarea ${id} stock_ml_set: sin fila en el snapshot para ${itemId}${vid ? '/' + vid : ''}, no se registra en el historial (sin SKU no hay dónde mostrarla).`);
      } else {
        console.log(`[MLQueue] Tarea ${id} stock_ml_set: ${itemId}${vid ? '/' + vid : ''} ya estaba en ${qty}, no se registra (no es un cambio).`);
      }
      await updateMlTaskStatus(id, 'done');

    } else if (kind === 'sku_ml') {
      const accessToken = await getMlToken();
      if (!accessToken) throw new Error('Sin token ML');
      const ok = variationId
        ? await ml.updateVariationSku(accessToken, itemId, variationId, targetSku)
        : await ml.updateItemSku(accessToken, itemId, targetSku);
      if (!ok) throw new Error('updateSku ML devolvió false');
      await updateMlTaskStatus(id, 'done');
      await patchMlSku(itemId, variationId ?? null, targetSku).catch(e => console.error('[MLQueue] patchMlSku:', e.message));
      console.log(`[MLQueue] Tarea ${id} sku_ml: ${itemId} → ${targetSku}`);

    } else if (kind === 'price_ml') {
      const accessToken = await getMlToken();
      if (!accessToken) throw new Error('Sin token ML');
      const price = Number(targetPrice);
      if (!(price > 0)) throw new Error(`price_ml con precio inválido: ${targetPrice}`);

      // El precio previo se lee de la foto ANTES del PUT — mismo motivo que en stock_ml_set: el
      // webhook `items` de ML puede refrescar la foto por nuestra propia escritura antes de que
      // lleguemos a mirarla, y leído después "el previo" sería el valor NUEVO. Se leen TODAS las
      // filas del ítem: en ML el precio es del ítem entero (un ítem legacy aplica el mismo precio
      // a todas sus variaciones), así que el cambio mueve el precio de cada SKU del ítem.
      const beforeRows = await readMlSnapshotRows(itemId).catch(e => {
        console.error('[MLQueue] readMlSnapshotRows:', e.message);
        return [];
      });

      // Eco antes del PUT (ver stock_ml_set): el refresh por webhook no tiene que registrar esta
      // escritura como "Cambio en ML". Si ML rechaza, se olvida.
      const echoKey = mlPriceEchoKey(itemId);
      rememberPriceWrite(echoKey, price);
      // updateItemOrVariationPrice lanza si ML rechaza (propaga el mensaje real de la API)
      try {
        await ml.updateItemOrVariationPrice(accessToken, itemId, variationId || null, price);
      } catch (e) {
        forgetPriceWrite(echoKey);
        throw e;
      }
      await updateMlTaskStatus(id, 'done');
      // Precio aplicado en ML: parchamos el snapshot in-place (en ítems legacy ML aplica el mismo
      // precio a TODAS las variaciones del ítem, y patchMlPrice hace exactamente eso). La foto ya
      // puede estar al día por el webhook; esto la deja consistente igual.
      await patchMlPrice(itemId, price).catch(e => console.error('[MLQueue] patchMlPrice:', e.message));
      const target = `${itemId}${variationId ? '/' + variationId : ''}`;
      console.log(`[MLQueue] Tarea ${id} price_ml: ${target} → $${price}`);

      // Historial: una fila por SKU del ítem cuyo precio efectivamente se movió — reaplicar el
      // mismo precio no es un cambio y solo ensuciaría el historial (mismo criterio que
      // stock_ml_set). Variaciones con el mismo SKU cuentan una vez.
      const audit = {
        channel: 'mercadolibre',
        priceAfter: price,
        source: ctx?.source || 'bulk',
        productLabel: ctx?.productLabel ?? null,
      };
      const seen = new Set();
      for (const row of beforeRows) {
        if (!row.sku || seen.has(row.sku)) continue;
        seen.add(row.sku);
        if (row.price === price) continue;
        await insertPriceAudit({ ...audit, sku: row.sku, priceBefore: row.price })
          .catch(e => console.error('[MLQueue] insertPriceAudit:', e.message));
      }
      if (beforeRows.length === 0) {
        // Sin fila en la foto no sabemos el precio previo, pero si quien encoló dio el SKU el
        // "a cuánto quedó" ya es información útil (insertPriceAudit admite priceBefore null).
        if (ctx?.sku) {
          await insertPriceAudit({ ...audit, sku: ctx.sku, priceBefore: null })
            .catch(e => console.error('[MLQueue] insertPriceAudit:', e.message));
        } else {
          console.warn(`[MLQueue] Tarea ${id} price_ml: sin fila en el snapshot para ${target}, no se registra en el historial.`);
        }
      } else if (seen.size === 0) {
        console.warn(`[MLQueue] Tarea ${id} price_ml: ${target} sin SKU en el snapshot, no se registra en el historial.`);
      }

    } else if (kind === 'stock_probe') {
      // Reintento de la lectura del canal donde se vendió. `itemId` es el ítem de ML o el producto
      // de TN según ctx.channel; el resto del contexto es lo necesario para atribuir el movimiento
      // a su venta.
      const c = ctx?.probe;
      if (!c) throw new Error('stock_probe sin contexto');

      let refreshed;
      if (c.channel === 'mercadolibre') {
        const accessToken = await getMlToken();
        if (!accessToken) throw new Error('Sin token ML');
        refreshed = await refreshMlItemInSnapshot(accessToken, itemId);
      } else {
        const { access_token, store_id } = tokens.tiendanube || {};
        if (!access_token) throw new Error('Sin token TN');
        refreshed = await refreshTnProductInSnapshot(access_token, store_id, itemId);
      }
      // Si la lectura volvió a fallar, la tarea falla y la cola la reintenta con backoff. Que no
      // haya nada que atribuir NO es un error: significa que el canal no movió stock por esta
      // venta, y eso es justamente lo que el historial tiene que poder mostrar.
      if (!refreshed?.ok) throw new Error(`No se pudo leer el stock en ${c.channel}`);

      await updateMlTaskStatus(id, 'done');
      const attributed = await attributeStockChangeToSale({
        channel: c.channel,
        channelSale: c.channel,
        sku: c.sku,
        delta: c.delta,
        orderId: c.orderId,
        packId: c.packId,
        saleItemId: c.saleItemId,
        productLabel: c.productLabel,
        productDisplay: c.productDisplay,
        source: c.source,
      }).catch(e => {
        console.error('[MLQueue] stock_probe attributeStockChangeToSale:', e.message);
        return false;
      });
      console.log(`[MLQueue] Tarea ${id} stock_probe: ${c.channel} ${itemId} SKU ${c.sku} → ${attributed ? 'movimiento atribuido a la venta' : 'sin movimiento que atribuir'}`);

    } else if (kind === 'sku_tn') {
      const { access_token, store_id } = tokens.tiendanube || {};
      if (!access_token) throw new Error('Sin token TN');
      const ok = await tn.updateVariantSku(access_token, store_id, itemId, variationId, targetSku);
      if (!ok) throw new Error('updateVariantSku TN devolvió false');
      await updateMlTaskStatus(id, 'done');
      await patchTnSku(itemId, variationId, targetSku).catch(e => console.error('[MLQueue] patchTnSku:', e.message));
      console.log(`[MLQueue] Tarea ${id} sku_tn: producto ${itemId} variante ${variationId} → ${targetSku}`);

    } else {
      throw new Error(`Tipo de tarea desconocido: ${kind}`);
    }

  } catch (e) {
    const msg = e?.message || String(e);
    await updateMlTaskStatus(id, 'failed', msg);
    console.warn(`[MLQueue] Tarea ${id} (${kind}) falló (intento ${attempts + 1}): ${msg}`);
  } finally {
    clearInterval(heartbeat);
  }
}

/** Devuelve true si reclamó una tarea (para el espaciado de `startQueuePolling`). */
export async function tick() {
  try {
    const task = await claimNextMlTask();
    if (!task) return false;
    await processTask(task);
    return true;
  } catch (e) {
    console.error('[MLQueue] Error en tick:', e.message);
    return false;
  }
}

export function startMlTaskWorker() {
  if (!hasDatabase()) {
    console.log('[MLQueue] Sin base de datos — worker desactivado.');
    return;
  }
  if (workerTimer) return;
  workerTimer = startQueuePolling('ml', tick);
  console.log(`[MLQueue] Worker iniciado (polling cada ${QUEUE_POLL_MS}ms, hasta ${QUEUE_IDLE_MAX_MS}ms con la cola vacía).`);
}

export function stopMlTaskWorker() {
  if (workerTimer) {
    stopQueuePolling('ml', workerTimer);
    workerTimer = null;
    console.log('[MLQueue] Worker detenido.');
  }
}
