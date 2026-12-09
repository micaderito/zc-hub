/**
 * Productos del hub (página Publicaciones): cada uno junta sus publicaciones de ML y de TN. Todo se
 * lee del snapshot del catálogo — navegar acá no le pega a ML/TN. Ver services/hubProductsService.js.
 */
import { Router } from 'express';
import { getCatalogRows, refreshAnalysis, patchTnSku } from '../services/conflictsService.js';
import { persistSkuToChannels } from '../services/syncService.js';
import { buildHubProducts, queryHubProducts, linkCandidates } from '../services/hubProductsService.js';
import crypto from 'crypto';
import { listActivePublicationEdits, getRecentSalesBySku, createPublishJob, enqueueMlTask, listFullPlans, updateFullPlan } from '../db.js';
import { plansForGroup, previewFullSent, applyFullSent, cancelFullPlanWithOption } from '../services/mlFullPlans.js';
import { planFullSetup, buildFullSetupPayload, fullReserves, planFullMove, planFullSent, planFullSplit, applyFullWrites } from '../services/mlFullSetup.js';

export const hubProductsRoutes = Router();

/**
 * Lista paginada. Query: search, status, limit, offset, refresh=1 (crawl completo a ML/TN, mismo
 * "Actualizar" que Conflictos). Devuelve { rows, total, counts, mlConnected, tnConnected, at }.
 */
hubProductsRoutes.get('/', async (req, res) => {
  try {
    if (req.query.refresh === '1') await refreshAnalysis();
    const catalog = await getCatalogRows();
    const groups = buildHubProducts(catalog);
    const result = queryHubProducts(groups, {
      search: String(req.query.search || ''),
      status: String(req.query.status || ''),
      limit: req.query.limit,
      offset: req.query.offset,
    });
    // Chip "Edición sin guardar": los productos con una edición abierta (Publicaciones → Editar).
    const edits = await listActivePublicationEdits();
    const rows = result.rows.map((r) => (edits[r.key] ? { ...r, edit: edits[r.key] } : r));
    res.json({ ...result, rows, mlConnected: !!catalog.mlConnected, tnConnected: !!catalog.tnConnected, at: catalog.at ?? null });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** Variantes sin par del canal pedido, para el picker de "Vincular". Query: channel=ml|tn, search. */
hubProductsRoutes.get('/link-candidates', async (req, res) => {
  const channel = req.query.channel;
  if (channel !== 'ml' && channel !== 'tn') return res.status(400).json({ error: 'channel tiene que ser ml o tn' });
  try {
    const catalog = await getCatalogRows();
    res.json(linkCandidates(catalog, channel, String(req.query.search || '')).slice(0, 50));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Todas las reservas de publis Full del catálogo, para Productos (chip "Full" en cada par). Cada una
 * con el `key`/`name` de su producto del hub, que es lo que piden las rutas de escritura.
 */
hubProductsRoutes.get('/full-reserves', async (req, res) => {
  try {
    const catalog = await getCatalogRows();
    const out = [];
    const plans = await listFullPlans({ open: true, recentActiveDays: 30 }).catch(() => []);
    const planSkus = new Set(plans.map((p) => p.sku));
    const outPlans = [];
    for (const g of buildHubProducts(catalog)) {
      if (g.hasFull) for (const r of fullReserves(g)) out.push({ ...r, key: g.key, productName: g.name });
      if (planSkus.size && g.rows.some((r) => planSkus.has(r.sku))) {
        for (const p of plansForGroup(g, plans)) outPlans.push({ ...p, key: g.key, productName: g.name });
      }
    }
    res.json({ reserves: out, plans: outPlans });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** Detalle de un producto del hub: sus publicaciones y una fila por variante (SKU). */
hubProductsRoutes.get('/:key', async (req, res) => {
  try {
    const catalog = await getCatalogRows();
    const group = buildHubProducts(catalog).find((g) => g.key === req.params.key);
    if (!group) return res.status(404).json({ error: 'No encontramos ese producto. Puede que haya cambiado al vincular una variante: volvé a la lista.' });
    const edit = (await listActivePublicationEdits())[group.key] || null;
    const plans = await listFullPlans({ open: true, recentActiveDays: 30, skus: group.rows.map((r) => r.sku).filter(Boolean) }).catch(() => []);
    res.json({ ...group, edit, fullReserves: fullReserves(group), fullPlans: plansForGroup(group, plans) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Vincula una variante de ML con una de TN poniéndoles el mismo SKU en los dos canales (el mapeo
 * es el SKU, no se guarda nada aparte). Body: { sku, ml: { itemId, variationId? }, tn: { productId, variantId } }.
 * Solo escribe el canal cuyo SKU es distinto del elegido: si una punta ya lo tiene, no la toca.
 */
hubProductsRoutes.post('/link', async (req, res) => {
  const { ml, tn } = req.body || {};
  const sku = String(req.body?.sku || '').trim();
  if (!sku) return res.status(400).json({ error: 'Falta el SKU' });
  if (!ml?.itemId || tn?.productId == null || tn?.variantId == null) {
    return res.status(400).json({ error: 'Hay que elegir una variante de ML y una de TN' });
  }
  try {
    const catalog = await getCatalogRows();
    const mlRow = catalog.mlRows.find((r) => r.itemId === ml.itemId && String(r.variationId || '') === String(ml.variationId || ''));
    const tnRow = catalog.tnRows.find((r) => String(r.productId) === String(tn.productId) && String(r.variantId) === String(tn.variantId));
    if (!mlRow || !tnRow) return res.status(404).json({ error: 'No encontramos alguna de las dos variantes. Actualizá la lista y probá de nuevo.' });

    const usedElsewhere = (rows, self) => rows.some((r) => r !== self && r.sku === sku);
    if (usedElsewhere(catalog.mlRows, mlRow) || usedElsewhere(catalog.tnRows, tnRow)) {
      return res.status(409).json({ error: `El SKU ${sku} ya lo usa otra variante. Elegí otro para no mezclar productos.` });
    }

    const entry = { sku };
    if (mlRow.sku !== sku) entry.mercadolibre = { itemId: ml.itemId, variationId: ml.variationId || undefined };
    if (tnRow.sku !== sku) entry.tiendanube = { productId: Number(tn.productId), variantId: Number(tn.variantId) };
    const persisted = await persistSkuToChannels(entry);
    if (entry.mercadolibre && !persisted.ml) {
      return res.status(502).json({ error: 'No se pudo encolar el cambio de SKU en Mercado Libre.' });
    }
    if (entry.tiendanube && !persisted.tn) {
      return res.status(502).json({ error: 'Tienda Nube no aceptó el cambio de SKU. Probá de nuevo en un rato.' });
    }
    // El de ML lo parchea la cola al terminar (sku_ml); el de TN se escribió recién, así que la foto
    // se actualiza ya y la lista lo muestra vinculado sin esperar el webhook.
    if (entry.tiendanube) await patchTnSku(Number(tn.productId), Number(tn.variantId), sku).catch(() => {});
    res.json({ ok: true, sku, pendingMl: !!entry.mercadolibre });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** Producto del hub + lo que se puede pasar a Full, con la sugerencia de reparto (ventas de 30 días). */
async function loadFullPlan(key) {
  const catalog = await getCatalogRows();
  const group = buildHubProducts(catalog).find((g) => g.key === key);
  if (!group) return { group: null, plan: null };
  const skus = group.rows.map((r) => r.sku).filter(Boolean);
  const sales = await getRecentSalesBySku(skus, 30);
  return { group, plan: planFullSetup(group, sales) };
}

/** "Pasar a Full": qué publicaciones y variantes se pueden mandar, con la reserva sugerida. */
hubProductsRoutes.get('/:key/full-plan', async (req, res) => {
  try {
    const { group, plan } = await loadFullPlan(req.params.key);
    if (!group) return res.status(404).json({ error: 'No encontramos ese producto. Volvé a la lista.' });
    res.json(plan);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * "Pasar a Full" → precio: precio sugerido para la publi Full de cada variante (services/pricingService
 * quoteFull) con lo que cuesta Full por unidad (almacenamiento, colecta, stock antiguo).
 * Body: `{ variants: [{ itemId, variationId, units, size?, selfDelivery? }] }`. Los días en depósito
 * salen de las ventas de 30 días de ESA publicación.
 */
hubProductsRoutes.post('/:key/full-quote', async (req, res) => {
  try {
    const catalog = await getCatalogRows();
    const group = buildHubProducts(catalog).find((g) => g.key === req.params.key);
    if (!group) return res.status(404).json({ error: 'No encontramos ese producto. Volvé a la lista.' });
    const wanted = Array.isArray(req.body?.variants) ? req.body.variants : [];
    const rowOf = (v) => group.rows.find((r) => r.ml && !r.full && r.ml.itemId === v.itemId && String(r.ml.variationId ?? '') === String(v.variationId ?? ''));
    const picked = wanted.map((v) => ({ v, row: rowOf(v) })).filter((x) => x.row?.sku);
    const sales = await getRecentSalesBySku(picked.map((x) => x.row.sku), 30);
    const items = picked.map(({ v, row }) => {
      const sold = sales.ml
        .filter((s) => s.sku === row.sku && s.itemId === row.ml.itemId && (!row.ml.variationId || !s.variationId || String(s.variationId) === String(row.ml.variationId)))
        .reduce((a, s) => a + s.qty, 0);
      return {
        itemId: row.ml.itemId,
        variationId: row.ml.variationId || null,
        sku: row.sku,
        currentPrice: Number(row.ml.price) || 0,
        units: Math.max(0, Math.floor(Number(v.units) || 0)),
        dailySales: sold / 30,
        size: v.size,
        selfDelivery: !!v.selfDelivery,
      };
    });
    // Import perezoso: pricingService arrastra media base y esta ruta casi nunca lo necesita.
    const { quoteFull } = await import('../services/pricingService.js');
    const { full, quotes } = await quoteFull(items);
    res.json({ full, quotes: quotes.map((q, i) => ({ ...q, itemId: items[i].itemId, variationId: items[i].variationId, dailySales: Math.round(items[i].dailySales * 100) / 100 })) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * "Pasar a Full": encola el job que copia la publicación, renombra la original a `-FULL` y reparte
 * el stock (services/mlFullSetup.js). Body: `{ publicationId, variants: [{ itemId, variationId, full, reserve }] }`.
 * Devuelve 202 `{ jobId }`; el progreso se lee con GET /api/products/jobs/:id.
 */
hubProductsRoutes.post('/:key/full', async (req, res) => {
  try {
    const { group, plan } = await loadFullPlan(req.params.key);
    if (!group) return res.status(404).json({ error: 'No encontramos ese producto. Volvé a la lista.' });
    let payload;
    try {
      payload = buildFullSetupPayload(group, plan, req.body || {});
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message });
    }
    const jobId = crypto.randomBytes(12).toString('hex');
    const created = await createPublishJob({
      id: jobId,
      channels: 'ml',
      kind: 'full',
      productName: `Pasar a Full · ${payload.title}`,
      productSku: payload.variants.find((v) => v.full)?.sku ?? null,
      payloadJson: JSON.stringify(payload),
    });
    if (!created) return res.status(500).json({ error: 'No se pudo encolar. Revisá la conexión con la base de datos.' });
    res.status(202).json({ jobId });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** Grupo del hub por clave, o responde 404. */
async function groupOr404(req, res) {
  const catalog = await getCatalogRows();
  const group = buildHubProducts(catalog).find((g) => g.key === req.params.key);
  if (!group) res.status(404).json({ error: 'No encontramos ese producto. Volvé a la lista.' });
  return group;
}

async function runFullWrites(writes) {
  // Import perezoso: tnManualWrites arrastra la foto del catálogo y casi ninguna ruta lo usa.
  const { setTnStockManual } = await import('../services/tnManualWrites.js');
  return applyFullWrites(writes, { enqueueMlTask, setTnStockManual });
}

/** Reservas de las publis Full en preparación del producto (stock propio de la Full vs. copia + TN). */
hubProductsRoutes.get('/:key/full-reserves', async (req, res) => {
  try {
    const group = await groupOr404(req, res);
    if (!group) return;
    res.json({ reserves: fullReserves(group) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * "Pasar unidades" entre la reserva de la publi Full y la copia + TN. Body `{ sku, qty }`
 * (qty > 0 = a la Full, qty < 0 = de vuelta a la copia). El total no cambia.
 */
hubProductsRoutes.post('/:key/full/move', async (req, res) => {
  try {
    const group = await groupOr404(req, res);
    if (!group) return;
    let plan;
    try {
      plan = planFullMove(group, String(req.body?.sku || ''), req.body?.qty);
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message });
    }
    const results = await runFullWrites(plan.writes);
    res.json({ ok: results.every((r) => r.ok), results });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * "Mandé unidades a Full" (día del retiro). Body `{ variants: [{ sku, units }] }`: la reserva queda
 * en 0 y la diferencia con lo mandado vuelve a (o sale de) la copia + TN.
 */
hubProductsRoutes.post('/:key/full/sent', async (req, res) => {
  try {
    const group = await groupOr404(req, res);
    if (!group) return;
    let plan;
    try {
      plan = planFullSent(group, req.body?.variants);
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message });
    }
    const results = await runFullWrites(plan.writes);
    res.json({ ok: results.every((r) => r.ok), summary: plan.summary, results });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * "Repartir stock" con la publi Full. Body `{ variants: [{ sku, full, shared }] }`, valores absolutos:
 * la reserva de la publi Full y el stock de la copia + TN (quedan iguales). Sirve tanto para repartir
 * el total como para corregir los dos a mano.
 */
hubProductsRoutes.post('/:key/full/split', async (req, res) => {
  try {
    const group = await groupOr404(req, res);
    if (!group) return;
    let plan;
    try {
      plan = planFullSplit(group, req.body?.variants);
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message });
    }
    const results = await runFullWrites(plan.writes);
    res.json({ ok: results.every((r) => r.ok), summary: plan.summary, results });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Envíos Full por opción de venta (services/mlFullPlans.js)
// ─────────────────────────────────────────────────────────────────────────────

async function groupPlans(group) {
  const skus = group.rows.map((r) => r.sku).filter(Boolean);
  return plansForGroup(group, await listFullPlans({ open: true, recentActiveDays: 30, skus }));
}

const planOf = (plans, id) => plans.find((p) => Number(p.id) === Number(id)) || null;

/** Cambia las unidades a mandar de un plan todavía no enviado. Body `{ units }`. */
hubProductsRoutes.put('/:key/full-plans/:id', async (req, res) => {
  try {
    const group = await groupOr404(req, res);
    if (!group) return;
    const plan = planOf(await groupPlans(group), req.params.id);
    if (!plan) return res.status(404).json({ error: 'Ese envío a Full no es de este producto.' });
    const units = Math.floor(Number(req.body?.units));
    if (!Number.isFinite(units) || units < 0) return res.status(400).json({ error: 'Las unidades tienen que ser 0 o más.' });
    const updated = await updateFullPlan(plan.id, { units }, { onlyStatus: ['planned'] });
    if (!updated) return res.status(409).json({ error: 'El envío ya se registró: no se pueden cambiar las unidades.' });
    res.json({ plan: updated });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Vista previa de "Mandé unidades a Full": el stock propio de hoy y en cuánto queda. No escribe nada.
 * Body `{ sent: [{ planId, units }] }`.
 */
hubProductsRoutes.post('/:key/full-plans/sent/preview', async (req, res) => {
  try {
    const group = await groupOr404(req, res);
    if (!group) return;
    res.json(previewFullSent(group, await groupPlans(group), req.body?.sent));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

/**
 * Confirma "Mandé unidades a Full": resta lo mandado del stock propio en ML y en TN. Body
 * `{ sent: [{ planId, units }], expected: [{ planId, mlBefore }] }` (`expected` = lo que se vio en la
 * vista previa: si cambió, 409 y no se escribe nada).
 */
hubProductsRoutes.post('/:key/full-plans/sent', async (req, res) => {
  try {
    const group = await groupOr404(req, res);
    if (!group) return;
    const preview = previewFullSent(group, await groupPlans(group), req.body?.sent);
    const { setTnStockManual } = await import('../services/tnManualWrites.js');
    const results = await applyFullSent(preview, req.body?.expected, { enqueueMlTask, setTnStockManual, updateFullPlan });
    res.json({ ok: results.every((r) => r.ml.queued && (!r.tn || r.tn.ok)), results });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

/**
 * Cancela un envío a Full (planeado o enviado): finaliza en ML la opción de venta que agregó el
 * asistente y marca el plan cancelado (`cancelFullPlanWithOption`). No toca stock.
 */
hubProductsRoutes.post('/:key/full-plans/:id/cancel', async (req, res) => {
  try {
    const group = await groupOr404(req, res);
    if (!group) return;
    const plan = planOf(await groupPlans(group), req.params.id);
    if (!plan) return res.status(404).json({ error: 'Ese envío a Full no es de este producto.' });
    if (!['planned', 'sent'].includes(plan.status)) return res.status(409).json({ error: 'Ese envío ya está activo en Full: no se puede cancelar desde acá.' });
    const ml = await import('../lib/mercadolibre.js');
    const { getMlToken } = await import('../store.js');
    const { refreshMlItemInSnapshot } = await import('../services/conflictsService.js');
    const token = await getMlToken();
    const out = await cancelFullPlanWithOption(plan, {
      token,
      getItem: ml.getItem,
      closeItem: (t, id) => ml.updateItem(t, id, { status: 'closed' }),
      updateFullPlan,
      refreshItem: (id) => refreshMlItemInSnapshot(token, id),
    });
    if (!out.plan) {
      const closedNote = out.closedItemId ? ` La opción de venta ${out.closedItemId} ya quedó finalizada en Mercado Libre.` : '';
      return res.status(409).json({ error: `Ese envío ya está activo en Full: no se puede cancelar desde acá.${closedNote}` });
    }
    res.json(out);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

/** "Ya lo revisé": saca el aviso de un plan (`needsConfirm`). */
hubProductsRoutes.post('/:key/full-plans/:id/ack', async (req, res) => {
  try {
    const group = await groupOr404(req, res);
    if (!group) return;
    const plan = planOf(await groupPlans(group), req.params.id);
    if (!plan) return res.status(404).json({ error: 'Ese envío a Full no es de este producto.' });
    res.json({ plan: await updateFullPlan(plan.id, { needsConfirm: false }) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
