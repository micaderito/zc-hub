/**
 * Los tests del proyecto que corren contra un Postgres REAL en vez de mockear `pg`. Se salta solo
 * si no hay `DATABASE_URL` (CI sin base, o quien corra `npm test` sin el `.env` symlinkeado).
 *
 * Por qué existe: `finishPublishJob` y `reconcileStalePublishJobs` tenían un bug real donde
 * Postgres rechazaba la query entera con "inconsistent types deduced for parameter $n" (el mismo
 * `$n` se usaba en `SET status = $n` —deduce varchar(16), el tipo de la columna— y en
 * `$n IN ('done','error')` —deduce text—). TODOS los demás tests de `db.js` mockean `pg`, así que
 * el SQL nunca se evalúa de verdad y ninguno detectó esto — el job se quedaba en `processing` para
 * siempre a pesar de que el barrido "cerraba" 0 en silencio (`catch` + `console.error`). Este test
 * corre el SQL de verdad para que un regresivo de ese cast no vuelva a colarse invisible.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import 'dotenv/config';

const hasDb = !!process.env.DATABASE_URL;

test(
  'finishPublishJob + reconcileStalePublishJobs cierran jobs trabados contra Postgres real',
  { skip: hasDb ? false : 'requiere DATABASE_URL (correr con el .env symlinkeado del worktree, o el de backend/)' },
  async () => {
    const { initDb, finishPublishJob, reconcileStalePublishJobs, retryPublishJob } = await import('../src/db.js');
    const pg = (await import('pg')).default;
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL?.includes('supabase') ? { rejectUnauthorized: false } : undefined
    });

    const ok = await initDb();
    assert.equal(ok, true, 'initDb() debería poder conectar con DATABASE_URL configurada');

    const suffix = Date.now();
    const jobs = [`t-finish-${suffix}`, `t-reconcile-${suffix}`, `t-retry-${suffix}`];
    const drafts = [`t-draft-a-${suffix}`, `t-draft-b-${suffix}`, `t-draft-c-${suffix}`];

    try {
      // --- finishPublishJob: cierra un job 'processing' con SET status=$1 + CASE WHEN $1 IN (...) ---
      await pool.query(`INSERT INTO product_drafts (id, name, sku, draft_json, status) VALUES ($1,'t','t-sku-a','{}','publishing')`, [drafts[0]]);
      await pool.query(
        `INSERT INTO product_publish_jobs (id, draft_id, channels, payload_json, status, locked_at, attempts) VALUES ($1,$2,'ml','{}','processing', NOW(), 1)`,
        [jobs[0], drafts[0]]
      );
      const finished = await finishPublishJob(jobs[0], 'done', null);
      assert.equal(finished, true, 'finishPublishJob debería cerrar el job (regresión: rechazaba la query por tipos inconsistentes)');
      const row0 = await pool.query('SELECT status FROM product_publish_jobs WHERE id=$1', [jobs[0]]);
      assert.equal(row0.rows[0]?.status, 'done');

      // --- reconcileStalePublishJobs: cierra un job trabado hace horas con todas sus unidades ok,
      // y recalcula el status del borrador a 'published' ---
      await pool.query(`INSERT INTO product_drafts (id, name, sku, draft_json, status) VALUES ($1,'t','t-sku-b','{}','publishing')`, [drafts[1]]);
      await pool.query(
        `INSERT INTO product_publish_jobs (id, draft_id, channels, payload_json, status, locked_at, attempts, updated_at)
         VALUES ($1,$2,'ml,tn','{}','processing', NOW() - interval '3 hours', 1, NOW() - interval '3 hours')`,
        [jobs[1], drafts[1]]
      );
      await pool.query(
        `INSERT INTO product_publish_units (job_id, channel, unit_key, seq, status, external_id, updated_at) VALUES
           ($1,'ml','sku1',0,'ok','MLA1', NOW() - interval '3 hours'),
           ($1,'tn','sku1',1,'ok','367000', NOW() - interval '3 hours')`,
        [jobs[1]]
      );
      const closed = await reconcileStalePublishJobs();
      assert.ok(closed >= 1, 'reconcileStalePublishJobs debería cerrar al menos el job trabado que sembramos');
      const row1 = await pool.query('SELECT status FROM product_publish_jobs WHERE id=$1', [jobs[1]]);
      assert.equal(row1.rows[0]?.status, 'done');
      const draft1 = await pool.query('SELECT status FROM product_drafts WHERE id=$1', [drafts[1]]);
      assert.equal(draft1.rows[0]?.status, 'published');

      // --- guarda anti-carrera: un job recién reintentado no debe cerrarse por el barrido ---
      await pool.query(`INSERT INTO product_drafts (id, name, sku, draft_json, status) VALUES ($1,'t','t-sku-c','{}','error')`, [drafts[2]]);
      await pool.query(
        `INSERT INTO product_publish_jobs (id, draft_id, channels, payload_json, status, locked_at, attempts, updated_at)
         VALUES ($1,$2,'ml','{}','error', NULL, 5, NOW() - interval '3 hours')`,
        [jobs[2], drafts[2]]
      );
      await pool.query(
        `INSERT INTO product_publish_units (job_id, channel, unit_key, seq, status, updated_at) VALUES ($1,'ml','sku1',0,'error', NOW() - interval '3 hours')`,
        [jobs[2]]
      );
      const retried = await retryPublishJob(jobs[2]);
      assert.equal(retried, true);
      await reconcileStalePublishJobs();
      const row2 = await pool.query('SELECT status FROM product_publish_jobs WHERE id=$1', [jobs[2]]);
      assert.equal(row2.rows[0]?.status, 'pending', 'un job recién reintentado no debe cerrarlo el barrido');
    } finally {
      await pool.query('DELETE FROM product_publish_jobs WHERE id = ANY($1)', [jobs]);
      await pool.query('DELETE FROM product_drafts WHERE id = ANY($1)', [drafts]);
      await pool.end();
    }
  }
);

// Pedidos al proveedor: vive en este mismo archivo a propósito. `node --test` corre cada archivo en
// su propio proceso y en paralelo; dos archivos llamando a initDb() a la vez chocan creando las
// mismas tablas ("duplicate key ... pg_class_relname_nsp_index"). En un solo archivo van en serie.
test(
  'pedidos: crear, guardar borrador, marcar como pedido, recibir incompleto y duplicar faltantes contra Postgres real',
  { skip: hasDb ? false : 'requiere DATABASE_URL (correr con el .env symlinkeado del worktree, o el de backend/)' },
  async () => {
    const db = await import('../src/db.js');
    const pg = (await import('pg')).default;
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL?.includes('supabase') ? { rejectUnauthorized: false } : undefined,
    });
    assert.equal(await db.initDb(), true, 'initDb() debería poder conectar con DATABASE_URL configurada');

    const created = [];
    try {
      const pending = await db.createSupplierOrder({ name: `t-repetido-${Date.now()}`, status: 'pendiente', discount1: 25, discount2: 5 });
      created.push(pending.id);
      assert.equal(pending.status, 'pendiente');
      assert.ok(pending.orderedAt, 'un pedido creado como pendiente tiene fecha de pedido');

      const draft = await db.createSupplierOrder({ name: `t-pedido-${Date.now()}`, discount1: 25, discount2: 5 });
      created.push(draft.id);
      assert.equal(draft.status, 'borrador');
      assert.equal(draft.orderedAt, null);
      assert.equal(draft.supplierKey, 'punto_cero', 'sin proveedor, Punto Cero');

      // Proveedor del pedido: se guarda, se filtra por él y cuenta como "en uso" del proveedor.
      const supKey = `t-sup-${Date.now()}`;
      const other = await db.createSupplierOrder({ name: 't-otro', discount1: 0, discount2: 0, supplierKey: supKey });
      created.push(other.id);
      assert.equal(other.supplierKey, supKey);
      assert.deepEqual((await db.listSupplierOrders({ supplierKey: supKey })).map((o) => o.id), [other.id]);
      assert.deepEqual((await db.listSupplierOrders({ status: 'pendiente', supplierKey: supKey })), []);
      assert.equal((await db.getSupplierUsage(supKey)).orders, 1);

      const saved = await db.updateSupplierOrderDraft(draft.id, {
        name: 'Pedido test', note: 'nota', discount1: 30, discount2: 0,
        lines: [
          { kind: 'pack', packId: 999999, code: 'PK', description: 'Pack', detail: 'rosa', qty: 2, unitPrice: 96000.5, priceSource: 'precios', unitsPerPack: 8, origin: 'alerta' },
          { kind: 'free', code: '5520', description: 'Planner', qty: 3, unitPrice: null, priceSource: 'manual', origin: 'libre' },
        ],
      });
      assert.equal(saved.discount1, 30);
      assert.deepEqual(saved.lines.map((l) => [l.kind, l.qty, l.unitPrice, l.detail]), [['pack', 2, 96000.5, 'rosa'], ['free', 3, null, '']]);

      assert.equal(await db.placeSupplierOrder(draft.id), true);
      assert.equal(await db.placeSupplierOrder(draft.id), false, 'no se marca dos veces');
      assert.equal(await db.updateSupplierOrderDraft(draft.id, { ...saved, lines: [] }), 'not_draft');
      assert.equal(await db.deleteSupplierOrderDraft(draft.id), false, 'un pedido mandado no se borra');

      const [l1, l2] = saved.lines;
      const partial = await db.receiveSupplierOrder(draft.id, { [l1.id]: 2 });
      assert.equal(partial.status, 'pendiente');
      const closed = await db.receiveSupplierOrder(draft.id, { [l2.id]: 1 }, { close: true });
      assert.equal(closed.status, 'recibido');
      assert.equal(closed.partial, true);
      assert.ok(closed.receivedAt);
      assert.deepEqual(closed.lines.map((l) => l.receivedQty), [2, 1]);

      const list = await db.listSupplierOrders({ status: 'recibido' });
      assert.ok(list.some((o) => o.id === draft.id && o.lines.length === 2));

      await db.setOrderDefaults({ discount1: 25, discount2: 5 });
      assert.deepEqual(await db.getOrderDefaults(), { discount1: 25, discount2: 5 });
    } finally {
      if (created.length) await pool.query('DELETE FROM supplier_orders WHERE id = ANY($1::int[])', [created]);
      await pool.end();
    }
  }
);

test(
  'borrar un borrador conserva su historial de publicación, con el nombre y SKU guardados en el job',
  { skip: hasDb ? false : 'requiere DATABASE_URL (correr con el .env symlinkeado del worktree, o el de backend/)' },
  async () => {
    const { initDb, createPublishJob, deleteProductDraft, listPublishJobs } = await import('../src/db.js');
    const pg = (await import('pg')).default;
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL?.includes('supabase') ? { rejectUnauthorized: false } : undefined
    });
    assert.equal(await initDb(), true);
    const suffix = Date.now();
    const draftId = `t-keep-draft-${suffix}`;
    const jobId = `t-keep-job-${suffix}`;
    try {
      await pool.query(`INSERT INTO product_drafts (id, name, sku, draft_json) VALUES ($1, $2, $3, '{}')`, [draftId, `Cuaderno t-keep ${suffix}`, `TKEEP-${suffix}`]);
      assert.equal(await createPublishJob({ id: jobId, draftId, channels: 'ml', payloadJson: '{}' }), jobId);
      assert.equal(await deleteProductDraft(draftId), true);

      const row = await pool.query('SELECT draft_id, product_name, product_sku FROM product_publish_jobs WHERE id = $1', [jobId]);
      assert.equal(row.rows.length, 1, 'el job sigue existiendo');
      assert.equal(row.rows[0].draft_id, null);
      assert.equal(row.rows[0].product_sku, `TKEEP-${suffix}`);

      const { rows } = await listPublishJobs(5, 0, { search: `t-keep ${suffix}` });
      assert.equal(rows[0]?.id, jobId);
      assert.equal(rows[0]?.draftName, `Cuaderno t-keep ${suffix}`);
    } finally {
      await pool.query('DELETE FROM product_publish_jobs WHERE id = $1', [jobId]);
      await pool.query('DELETE FROM product_drafts WHERE id = $1', [draftId]);
      await pool.end();
    }
  }
);

test(
  'ediciones de publicaciones: una sola abierta por producto, autoguardado y descartar contra Postgres real',
  { skip: hasDb ? false : 'requiere DATABASE_URL (correr con el .env symlinkeado del worktree, o el de backend/)' },
  async () => {
    const db = await import('../src/db.js');
    const pg = (await import('pg')).default;
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL?.includes('supabase') ? { rejectUnauthorized: false } : undefined
    });
    assert.equal(await db.initDb(), true);
    const suffix = Date.now();
    const groupKey = `ml:TEST-${suffix}`;
    const ids = [`t-edit-a-${suffix}`, `t-edit-b-${suffix}`, `t-edit-c-${suffix}`];
    const base = { draft: { common: { baseName: 'X' } }, baseline: { common: { baseName: 'X' } }, refs: { channels: { ml: true } } };
    try {
      const a = await db.createPublicationEdit({ id: ids[0], groupKey, name: 'X', ...base, createdBy: 'test' });
      assert.equal(a.id, ids[0]);
      assert.equal(a.draft.common.baseName, 'X');
      // Una segunda edición del mismo producto choca con el índice único y devuelve la abierta.
      const b = await db.createPublicationEdit({ id: ids[1], groupKey, name: 'X', ...base });
      assert.equal(b.id, ids[0]);
      assert.equal(await db.updatePublicationEditDraft(ids[0], { common: { baseName: 'Y' } }), true);
      assert.equal((await db.getActivePublicationEdit(groupKey)).draft.common.baseName, 'Y');
      assert.equal((await db.listActivePublicationEdits())[groupKey].id, ids[0]);
      assert.equal(await db.setPublicationEditStatus(ids[0], 'discarded'), true);
      assert.equal(await db.updatePublicationEditDraft(ids[0], { common: {} }), false, 'descartada ya no se autoguarda');
      assert.equal(await db.getActivePublicationEdit(groupKey), null);
      const c = await db.createPublicationEdit({ id: ids[2], groupKey, name: 'X', ...base });
      assert.equal(c.id, ids[2], 'descartada la anterior, se puede abrir otra');
    } finally {
      await pool.query('DELETE FROM publication_edits WHERE id = ANY($1)', [ids]);
      await pool.end();
    }
  }
);

test(
  'getLatestPriceListItems: por código, el ítem de la lista más reciente (Postgres real)',
  { skip: hasDb ? false : 'requiere DATABASE_URL' },
  async () => {
    const db = await import('../src/db.js');
    const pg = (await import('pg')).default;
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL?.includes('supabase') ? { rejectUnauthorized: false } : undefined
    });
    assert.equal(await db.initDb(), true);
    const code = `T-CODE-${Date.now()}`;
    const listIds = [];
    try {
      for (const [label, ago, price] of [['vieja', '2 days', 100], ['nueva', '1 hour', 200]]) {
        const r = await pool.query(
          `INSERT INTO price_lists (label, discount_1, discount_2, imported_at) VALUES ($1, 10, 5, NOW() - $2::interval) RETURNING id`,
          [`t-${label}`, ago]
        );
        listIds.push(r.rows[0].id);
        await pool.query(
          `INSERT INTO price_list_items (list_id, code, description, bulk_qty, bulk_price) VALUES ($1, $2, 'd', 8, $3)`,
          [r.rows[0].id, code, price]
        );
      }
      const [item] = await db.getLatestPriceListItems([code]);
      assert.equal(item.bulkPrice, 200);
      assert.equal(item.listLabel, 't-nueva');
      assert.equal(item.discount1, 10);
      const all = await db.getLatestPriceListItems(null);
      assert.equal(all.filter((i) => i.code === code).length, 1, 'sin filtro, un solo ítem por código');
    } finally {
      await pool.query('DELETE FROM price_lists WHERE id = ANY($1)', [listIds]);
      await pool.end();
    }
  }
);

test(
  'deletePriceList poda los códigos huérfanos y el "sacado a mano" no aparece en los mapeos (Postgres real)',
  { skip: hasDb ? false : 'requiere DATABASE_URL' },
  async () => {
    const db = await import('../src/db.js');
    const pg = (await import('pg')).default;
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL?.includes('supabase') ? { rejectUnauthorized: false } : undefined
    });
    assert.equal(await db.initDb(), true);
    const t = Date.now();
    const [orphan, mapped, sku] = [`T-ORPHAN-${t}`, `T-MAPPED-${t}`, `T-SKU-${t}`];
    try {
      const listId = await db.savePriceList({
        label: `t-borrar-${t}`,
        items: [{ code: orphan, bulkQty: 1, bulkPrice: 1 }, { code: mapped, bulkQty: 1, bulkPrice: 1 }],
      });
      assert.ok(listId);
      await db.upsertSkuCodeMap(sku, mapped, 'exact');

      assert.equal(await db.deletePriceList(listId), true);
      assert.equal(await db.deletePriceList(listId), false, 'ya no existe');
      const codes = (await pool.query('SELECT code FROM supplier_codes WHERE code = ANY($1)', [[orphan, mapped]])).rows.map((r) => r.code);
      assert.deepEqual(codes, [mapped], 'el código mapeado queda; el huérfano se poda');

      await db.markSkuCodeRemoved(sku);
      assert.equal((await db.getSkuCodeMap()).some((m) => m.sku === sku), false);
      assert.ok((await db.getRemovedCodeMapKeys()).includes(`sku:${sku}`));
      await db.upsertSkuCodeMap(sku, mapped, 'manual');
      assert.equal((await db.getSkuCodeMap()).find((m) => m.sku === sku)?.code, mapped, 'mapear a mano pisa la marca');
    } finally {
      await pool.query('DELETE FROM sku_code_map WHERE sku = $1', [sku]);
      await pool.query('DELETE FROM supplier_codes WHERE code = ANY($1)', [[orphan, mapped]]);
      await pool.end();
    }
  }
);

test(
  'proveedores, configs de descuento, asignaciones y códigos por proveedor contra Postgres real',
  { skip: hasDb ? false : 'requiere DATABASE_URL' },
  async () => {
    const db = await import('../src/db.js');
    const pg = (await import('pg')).default;
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL?.includes('supabase') ? { rejectUnauthorized: false } : undefined,
    });
    assert.equal(await db.initDb(), true);
    const suffix = Date.now();
    const sup = `t_sup_${suffix}`;
    const sku = `t-sku-${suffix}`;
    try {
      assert.equal(await db.createSupplier({ key: sup, name: 'Test', discount1: 10, discount2: 0 }), sup);
      assert.equal(await db.createSupplier({ key: sup, name: 'Otra vez' }), null, 'la clave no se repite');
      const agendas = await db.createDiscountProfile(sup, { name: 'Agendas', discount1: 30, discount2: 5 });
      let mine = (await db.listSuppliers()).find((s) => s.key === sup);
      assert.deepEqual(mine.profiles.map((p) => [p.name, p.discount1, p.isDefault]), [['General', 10, true], ['Agendas', 30, false]]);

      // onlyIfMissing no pisa una config propia; sin el flag, sí.
      await db.upsertProductSuppliers(sup, [{ type: 'sku', id: sku }], agendas);
      await db.upsertProductSuppliers(sup, [{ type: 'sku', id: sku }], null, { onlyIfMissing: true });
      let rows = (await db.listProductSuppliers()).filter((a) => a.supplierKey === sup);
      assert.deepEqual(rows, [{ type: 'sku', id: sku, supplierKey: sup, profileId: agendas }]);

      // Volverla default: deja de estar asignada explícitamente (sería la misma config dos veces).
      assert.equal(await db.updateDiscountProfile(agendas, { isDefault: true }), true);
      mine = (await db.listSuppliers()).find((s) => s.key === sup);
      assert.deepEqual(mine.profiles.filter((p) => p.isDefault).map((p) => p.id), [agendas]);
      rows = (await db.listProductSuppliers()).filter((a) => a.supplierKey === sup);
      assert.equal(rows[0].profileId, null);

      // Un mismo SKU con un código por proveedor (PK compuesta).
      assert.equal(await db.upsertSkuCodeMap(sku, 'PC-1', 'manual', 'punto_cero'), true);
      assert.equal(await db.upsertSkuCodeMap(sku, 'T-1', 'manual', sup), true);
      assert.equal(await db.upsertSkuCodeMap(sku, 'T-2', 'manual', sup), true);
      const codes = (await db.getSkuCodeMap(null)).filter((m) => m.sku === sku).map((m) => [m.supplier, m.code]).sort();
      assert.deepEqual(codes, [['punto_cero', 'PC-1'], [sup, 'T-2']]);

      // La última lista de cada proveedor por código.
      const listId = await db.savePriceList({ supplier: sup, label: 't', items: [{ code: 'T-2', bulkQty: 2, bulkPrice: 100 }] });
      const latest = await db.getLatestPriceListItems(['T-2'], sup);
      assert.equal(latest.length, 1);
      assert.equal(latest[0].supplier, sup);
      assert.deepEqual(await db.getLatestPriceListItems(['T-2'], 'punto_cero'), []);
      assert.equal((await db.getSupplierUsage(sup)).lists, 1);
      assert.equal(await db.deletePriceList(listId), true);

      // Vigente en product_costs: solo se toca si viene.
      await db.upsertProductCost(sku, { source: 'list', bulkPrice: 100, bulkQty: 2, supplierKey: sup });
      await db.upsertProductCost(sku, { source: 'list', bulkPrice: 120, bulkQty: 2 });
      assert.equal((await db.getProductCost(sku)).supplierKey, sup);
    } finally {
      await pool.query('DELETE FROM product_costs WHERE sku = $1', [sku]);
      await pool.query(`DELETE FROM sku_code_map WHERE sku = $1 AND supplier = 'punto_cero'`, [sku]);
      await db.deleteSupplier(sup);
      const left = await pool.query('SELECT COUNT(*)::int AS n FROM product_suppliers WHERE supplier_key = $1', [sup]);
      assert.equal(left.rows[0].n, 0, 'borrar el proveedor limpia sus asignaciones en cascada');
      await pool.end();
    }
  },
);

test(
  'aplicaciones de precios: registro, estado de ML según su tarea y reintento contra Postgres real',
  { skip: hasDb ? false : 'requiere DATABASE_URL' },
  async () => {
    const db = await import('../src/db.js');
    const pg = (await import('pg')).default;
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL?.includes('supabase') ? { rejectUnauthorized: false } : undefined,
    });
    assert.equal(await db.initDb(), true);
    const suffix = Date.now();
    const taskIds = [];
    let runId = null;
    try {
      // Tres tareas de ML: terminada, reintentándose sola y con los intentos agotados.
      for (const [status, attempts] of [['done', 0], ['failed', 2], ['failed', 5]]) {
        const r = await pool.query(
          `INSERT INTO ml_pending_tasks (kind, item_id, target_price, status, attempts, last_error, idempotency_key)
           VALUES ('price_ml', 'MLA-T', 100, $1, $2, $3, $4) RETURNING id`,
          [status, attempts, status === 'failed' ? `error ${attempts}` : null, `t-apply-${suffix}-${status}-${attempts}`]
        );
        taskIds.push(r.rows[0].id);
      }
      runId = await db.recordPriceApplyRun({
        createdBy: 'test',
        total: 4,
        items: [
          { sku: `A-${suffix}`, channel: 'ml', status: 'queued', price: 100, mlTaskId: taskIds[0], itemId: 'MLA-T', variationId: 5 },
          { sku: `B-${suffix}`, channel: 'ml', status: 'queued', price: 100, mlTaskId: taskIds[1], itemId: 'MLA-T' },
          { sku: `C-${suffix}`, channel: 'ml', status: 'queued', price: 100, mlTaskId: taskIds[2], itemId: 'MLA-T' },
          { sku: `A-${suffix}`, channel: 'tn', status: 'failed', price: 90, reason: 'bulk TN falló', tnProductId: 1, tnVariantId: 2 },
          { sku: `D-${suffix}`, channel: 'tn', status: 'skipped', reason: 'sin costo cargado' },
          // La tarea se borró de la cola antes de registrar la aplicación.
          { sku: `E-${suffix}`, channel: 'ml', status: 'queued', price: 100, mlTaskId: 2147483000, itemId: 'MLA-T' },
        ],
      });
      assert.ok(runId > 0);

      const items = await db.getPriceApplyItems(runId);
      const st = (sku, ch) => items.find((i) => i.sku === sku && i.channel === ch);
      assert.equal(st(`A-${suffix}`, 'ml').status, 'ok');
      assert.equal(st(`A-${suffix}`, 'ml').variationId, '5');
      assert.equal(st(`B-${suffix}`, 'ml').status, 'retrying');
      assert.equal(st(`C-${suffix}`, 'ml').status, 'failed');
      assert.equal(st(`C-${suffix}`, 'ml').reason, 'error 5', 'el motivo de ML sale del último error de la tarea');
      assert.equal(st(`A-${suffix}`, 'tn').status, 'failed');
      assert.equal(st(`A-${suffix}`, 'tn').price, 90);
      assert.equal(st(`D-${suffix}`, 'tn').status, 'skipped');
      assert.equal(st(`E-${suffix}`, 'ml').status, 'failed');
      assert.match(st(`E-${suffix}`, 'ml').reason, /Se borró de la Cola ML/);

      const { runs } = await db.listPriceApplyRuns(50, 0);
      const mine = runs.find((r) => r.id === runId);
      assert.equal(mine.createdBy, 'test');
      assert.deepEqual(mine.counts, { ml: { ok: 1, retrying: 1, failed: 2 }, tn: { failed: 1, skipped: 1 } });

      // Reintento: la fila de TN pasa a ok.
      const tnRow = st(`A-${suffix}`, 'tn');
      assert.equal(await db.updatePriceApplyItem(tnRow.id, { status: 'ok', reason: null }), true);
      const after = (await db.getPriceApplyItems(runId)).find((i) => i.id === tnRow.id);
      assert.equal(after.status, 'ok');
      assert.equal(after.reason, null);
    } finally {
      if (runId) await pool.query('DELETE FROM price_apply_runs WHERE id = $1', [runId]);
      if (taskIds.length) await pool.query('DELETE FROM ml_pending_tasks WHERE id = ANY($1)', [taskIds]);
      const left = runId ? await pool.query('SELECT COUNT(*)::int AS n FROM price_apply_items WHERE run_id = $1', [runId]) : { rows: [{ n: 0 }] };
      assert.equal(left.rows[0].n, 0, 'borrar la aplicación borra sus filas en cascada');
      await pool.end();
    }
  },
);

test(
  'depósito: cada alta, ajuste, cambio de cantidad y baja deja su movimiento contra Postgres real',
  { skip: hasDb ? false : 'requiere DATABASE_URL (correr con el .env symlinkeado del worktree, o el de backend/)' },
  async () => {
    const db = await import('../src/db.js');
    const pg = (await import('pg')).default;
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL?.includes('supabase') ? { rejectUnauthorized: false } : undefined,
    });
    assert.equal(await db.initDb(), true);
    let id = null;
    let prodId = null;
    let otherId = null;
    try {
      const item = await db.createDepositoItem({ label: `t-dep-${Date.now()}`, itemType: 'embalaje', quantity: 3, unit: 'rollos' }, 'test');
      id = item.id;
      assert.equal((await db.adjustDepositoQuantity(id, 2, 'test')).quantity, 5);
      assert.equal((await db.adjustDepositoQuantity(id, -10, 'test')).quantity, 0, 'nunca baja de 0');
      await db.updateDepositoItem(id, { label: item.label, itemType: 'embalaje', unit: 'rollos', quantity: 0, notes: 'solo nota' }, 'test');
      await db.updateDepositoItem(id, { label: item.label, itemType: 'embalaje', unit: 'rollos', quantity: 8 }, 'test');
      assert.equal(await db.deleteDepositoItem(id, 'test'), true);

      const moves = await db.getDepositoMovements(id);
      assert.deepEqual(
        moves.map((m) => [m.kind, m.delta, m.quantityAfter]),
        [['baja', -8, 0], ['edicion', 8, 8], ['ajuste', -5, 0], ['ajuste', 2, 5], ['alta', 3, 3]],
        'el ajuste que choca con 0 registra lo que cambió de verdad; editar solo la nota no deja movimiento',
      );
      assert.ok(moves.every((m) => m.actor === 'test' && m.label === item.label));
      assert.equal(await db.adjustDepositoQuantity(id, 1, 'test'), null, 'una fila borrada no se ajusta');

      // Un producto en 0 no se lista: darlo de alta otra vez reusa esa fila (mismo id e historial).
      const sku = `t-dep-sku-${Date.now()}`;
      const prod = await db.createDepositoItem({ sku, label: 'Cuaderno', itemType: 'producto', quantity: 2 }, 'test');
      prodId = prod.id;
      await db.adjustDepositoQuantity(prodId, -2, 'test');
      const again = await db.createDepositoItem({ sku, label: 'Cuaderno', itemType: 'producto', quantity: 5 }, 'test');
      assert.equal(again.id, prodId);
      assert.equal(again.quantity, 5);
      assert.deepEqual((await db.getDepositoMovements(prodId)).map((m) => [m.kind, m.delta]), [['alta', 5], ['ajuste', -2], ['alta', 2]]);
      const other = await db.createDepositoItem({ sku, label: 'Cuaderno', itemType: 'producto', quantity: 1 }, 'test');
      otherId = other.id;
      assert.notEqual(otherId, prodId, 'con stock no se reusa: es otra fila del mismo SKU, como antes');
    } finally {
      for (const extra of [prodId, otherId]) {
        if (extra == null) continue;
        await pool.query('DELETE FROM deposito_movements WHERE item_id = $1', [extra]);
        await pool.query('DELETE FROM deposito_stock WHERE id = $1', [extra]);
      }
      if (id != null) {
        await pool.query('DELETE FROM deposito_movements WHERE item_id = $1', [id]);
        await pool.query('DELETE FROM deposito_stock WHERE id = $1', [id]);
      }
      await pool.end();
    }
  },
);

test(
  'renameSkuEverywhere: pasa todo al SKU nuevo, gana lo que ya tenía el nuevo y es idempotente',
  { skip: hasDb ? false : 'requiere DATABASE_URL (correr con el .env symlinkeado del worktree, o el de backend/)' },
  async () => {
    const db = await import('../src/db.js');
    const pg = (await import('pg')).default;
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL?.includes('supabase') ? { rejectUnauthorized: false } : undefined,
    });
    assert.equal(await db.initDb(), true);
    const s = Date.now();
    const A = `t-ren-a-${s}`;
    const B = `t-ren-b-${s}`;
    let packId = null;
    const q = (sql, params) => pool.query(sql, params);
    try {
      // A tiene de todo; B ya tiene costo y ajuste de precio de ML (esos ganan).
      await q(`INSERT INTO product_costs (sku, bulk_price, bulk_qty, label) VALUES ($1, 100, 1, 'viejo'), ($2, 200, 1, 'nuevo')`, [A, B]);
      await q(`INSERT INTO price_overrides (sku, channel, value) VALUES ($1,'ml',10), ($1,'tn',11), ($2,'ml',20)`, [A, B]);
      await q(`INSERT INTO sku_code_map (sku, code, supplier) VALUES ($1, 'C-1', 'punto_cero')`, [A]);
      await q(`INSERT INTO stock_alerts (sku, threshold) VALUES ($1, 3)`, [A]);
      packId = (await q(`INSERT INTO product_packs (name) VALUES ($1) RETURNING id`, [`t-ren-pack-${s}`])).rows[0].id;
      await q(`INSERT INTO pack_skus (sku, pack_id) VALUES ($1, $2)`, [A, packId]);
      await q(`INSERT INTO product_suppliers (target_type, target_id, supplier_key) VALUES ('sku', $1, 'punto_cero')`, [A]);
      await q(`INSERT INTO restock_order_overrides (target_type, target_id, qty) VALUES ('sku', $1, 4)`, [A]);
      await q(`INSERT INTO restock_dismissed (sku) VALUES ($1)`, [A]);
      await q(`INSERT INTO deposito_stock (sku, label) VALUES ($1, 't-ren')`, [A]);
      await q(`INSERT INTO sync_audit (channel_sale, order_id, sku, quantity, updated_channel, stock_before, stock_after) VALUES ('mercadolibre','t',$1,1,'tiendanube',2,1)`, [A]);
      await q(`INSERT INTO stock_notifications (sku, threshold, stock_effective) VALUES ($1, 3, 1)`, [A]);

      const res = await db.renameSkuEverywhere(A, B, 'parche');
      assert.ok(res, 'no debería fallar');
      assert.deepEqual(Object.keys(res.discarded).sort(), ['price_overrides', 'product_costs']);

      const one = async (sql) => (await q(sql, [B])).rows;
      assert.equal((await one(`SELECT label FROM product_costs WHERE sku = $1`))[0].label, 'nuevo', 'gana el costo del nuevo');
      assert.deepEqual((await one(`SELECT channel, value::int AS v FROM price_overrides WHERE sku = $1 ORDER BY channel`)).map((r) => [r.channel, r.v]), [['ml', 20], ['tn', 11]]);
      assert.equal((await one(`SELECT code FROM sku_code_map WHERE sku = $1`))[0].code, 'C-1');
      assert.equal((await one(`SELECT threshold FROM stock_alerts WHERE sku = $1`))[0].threshold, 3);
      assert.equal((await one(`SELECT pack_id FROM pack_skus WHERE sku = $1`))[0].pack_id, packId);
      assert.equal((await one(`SELECT 1 FROM product_suppliers WHERE target_type='sku' AND target_id = $1`)).length, 1);
      assert.equal((await one(`SELECT qty FROM restock_order_overrides WHERE target_type='sku' AND target_id = $1`))[0].qty, 4);
      assert.equal((await one(`SELECT 1 FROM restock_dismissed WHERE sku = $1`)).length, 1);
      assert.equal((await one(`SELECT 1 FROM deposito_stock WHERE sku = $1`)).length, 1);
      assert.equal((await one(`SELECT 1 FROM sync_audit WHERE sku = $1`)).length, 1);
      assert.equal((await one(`SELECT 1 FROM stock_notifications WHERE sku = $1`)).length, 1);

      // No queda nada en A.
      for (const [t, c] of [['product_costs', 'sku'], ['price_overrides', 'sku'], ['sku_code_map', 'sku'], ['stock_alerts', 'sku'],
        ['pack_skus', 'sku'], ['product_suppliers', 'target_id'], ['restock_order_overrides', 'target_id'], ['restock_dismissed', 'sku'],
        ['deposito_stock', 'sku'], ['sync_audit', 'sku'], ['stock_notifications', 'sku']]) {
        assert.equal((await q(`SELECT 1 FROM ${t} WHERE ${c} = $1`, [A])).rowCount, 0, `${t} no debería quedar con el SKU viejo`);
      }

      const log = (await q(`SELECT source, discarded_json FROM sku_renames WHERE from_sku = $1`, [A])).rows;
      assert.equal(log.length, 1);
      assert.equal(log[0].source, 'parche');
      assert.equal(JSON.parse(log[0].discarded_json).product_costs[0].label, 'viejo', 'queda registrado lo que se descartó');

      // Idempotente: la segunda vez no encuentra nada y no deja otra fila en el registro.
      assert.deepEqual(await db.renameSkuEverywhere(A, B, 'webhook'), { moved: {}, discarded: {} });
      assert.equal((await q(`SELECT 1 FROM sku_renames WHERE from_sku = $1`, [A])).rowCount, 1);
    } finally {
      for (const sku of [A, B]) {
        for (const [t, c] of [['product_costs', 'sku'], ['price_overrides', 'sku'], ['sku_code_map', 'sku'], ['stock_alerts', 'sku'],
          ['pack_skus', 'sku'], ['product_suppliers', 'target_id'], ['restock_order_overrides', 'target_id'], ['restock_dismissed', 'sku'],
          ['deposito_stock', 'sku'], ['sync_audit', 'sku'], ['stock_notifications', 'sku']]) {
          await q(`DELETE FROM ${t} WHERE ${c} = $1`, [sku]);
        }
      }
      await q(`DELETE FROM sku_renames WHERE from_sku = $1`, [A]);
      if (packId != null) await q(`DELETE FROM product_packs WHERE id = $1`, [packId]);
      await pool.end();
    }
  },
);

test(
  'deleteMlTask borra fallidas, pendientes y trabadas, nunca una viva, contra Postgres real',
  { skip: hasDb ? false : 'requiere DATABASE_URL' },
  async () => {
    const { initDb, deleteMlTask, enqueueMlTask, touchMlTaskLock } = await import('../src/db.js');
    const { markTaskRunning, markTaskFinished } = await import('../src/lib/runningTasks.js');
    const pg = (await import('pg')).default;
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL?.includes('supabase') ? { rejectUnauthorized: false } : undefined
    });
    assert.equal(await initDb(), true);
    const suffix = Date.now();
    const add = async (name, status, lockedAt) => (await pool.query(
      `INSERT INTO ml_pending_tasks (idempotency_key, kind, item_id, status, locked_at, next_run_at)
       VALUES ($1, 'stock_ml', 'MLA1', $2, ${lockedAt}, NOW() + INTERVAL '1 day') RETURNING id`,
      [`t-del-${name}-${suffix}`, status]
    )).rows[0].id;
    const ids = [];
    try {
      const failed = await add('failed', 'failed', 'NULL');
      const pending = await add('pending', 'pending', 'NULL');
      const stuck = await add('stuck', 'processing', `NOW() - INTERVAL '1 hour'`);
      const alive = await add('alive', 'processing', 'NOW()');
      ids.push(failed, pending, stuck, alive);
      assert.equal(await deleteMlTask(failed), true);
      assert.equal(await deleteMlTask(pending), true);
      assert.equal(await deleteMlTask(stuck), true);
      assert.equal(await deleteMlTask(alive), false);
      // Volver a encolarla mientras corre la deja 'pending', pero el worker sigue con ella.
      assert.equal(await enqueueMlTask({ kind: 'stock_ml', itemId: 'MLA1', idempotencyKey: `t-del-alive-${suffix}` }), alive);
      assert.equal(await deleteMlTask(alive), false);
      await pool.query(`UPDATE ml_pending_tasks SET lock_token = 'w1' WHERE id = $1`, [alive]);
      assert.equal(await touchMlTaskLock(alive, 'w1'), true, 'el latido la sigue cubriendo');
      await pool.query('UPDATE ml_pending_tasks SET locked_at = NULL WHERE id = $1', [alive]);
      markTaskRunning(alive);
      assert.equal(await deleteMlTask(alive), false, 'este proceso la está ejecutando');
      markTaskFinished(alive);
      assert.equal(await deleteMlTask(failed), false, 'ya no existe');
      const left = await pool.query('SELECT id FROM ml_pending_tasks WHERE id = ANY($1)', [ids]);
      assert.deepEqual(left.rows.map((r) => String(r.id)), [String(alive)]);
    } finally {
      await pool.query('DELETE FROM ml_pending_tasks WHERE id = ANY($1)', [ids]);
      await pool.end();
    }
  }
);

test(
  'Cola ML: volver a encolar una tarea que corre no la da a otro worker ni pierde el valor nuevo, contra Postgres real',
  { skip: hasDb ? false : 'requiere DATABASE_URL' },
  async () => {
    const { initDb, claimNextMlTask, deleteMlTask, enqueueMlTask, touchMlTaskLock, updateMlTaskStatus } = await import('../src/db.js');
    const pg = (await import('pg')).default;
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL?.includes('supabase') ? { rejectUnauthorized: false } : undefined
    });
    assert.equal(await initDb(), true);
    const key = `t-owner-${Date.now()}`;
    const enqueue = (targetQty) => enqueueMlTask({ kind: 'stock_ml_set', itemId: 'MLA1', targetQty, idempotencyKey: key });
    const row = async () => (await pool.query('SELECT * FROM ml_pending_tasks WHERE id = $1', [id])).rows[0];
    let id = null;
    try {
      id = await enqueue(1);
      await pool.query(`UPDATE ml_pending_tasks SET created_at = '2000-01-01' WHERE id = $1`, [id]); // la primera de la cola
      const a = await claimNextMlTask();
      assert.equal(a.id, id);

      await enqueue(2);
      assert.notEqual((await claimNextMlTask())?.id, id, 'la sigue teniendo A');
      assert.equal(await deleteMlTask(id), false);

      // A termina con error: suelta el lock y la nueva queda lista, sin el error ni el backoff de la vieja.
      assert.equal(await updateMlTaskStatus(id, 'failed', 'boom', a.lockToken), true);
      const released = await row();
      assert.deepEqual([released.status, released.attempts, released.last_error, released.locked_at], ['pending', 0, null, null]);
      const b = await claimNextMlTask();
      assert.deepEqual([b.id, b.targetQty], [id, 2]);

      // A ya no es la dueña: ni late, ni la cierra, ni habilita borrarla mientras corre B.
      assert.equal(await touchMlTaskLock(id, a.lockToken), false);
      assert.equal(await updateMlTaskStatus(id, 'failed', 'tarde', a.lockToken), false);
      assert.equal(await deleteMlTask(id), false);
      assert.equal(await updateMlTaskStatus(id, 'done', null, b.lockToken), true);
      assert.equal((await row()).status, 'done');
    } finally {
      await pool.query('DELETE FROM ml_pending_tasks WHERE id = $1', [id]);
      await pool.end();
    }
  }
);
