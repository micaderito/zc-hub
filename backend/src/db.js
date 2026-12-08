/**
 * Conexión a Postgres (Supabase o cualquier Postgres) para:
 * - sync_settings: activar/desactivar sincronización de stock
 * - sync_audit: historial de cada descuento de stock (canal, orden, SKU, cantidad, antes/después, fecha)
 */

import pg from 'pg';
import { hashPassword } from './lib/authTokens.js';
import { wakeQueue } from './lib/queuePolling.js';

const { Pool } = pg;

let pool = null;

function getPool() {
  if (!process.env.DATABASE_URL) return null;
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL?.includes('supabase') ? { rejectUnauthorized: false } : undefined
    });
  }
  return pool;
}

const SYNC_ENABLED_KEY = 'stock_sync_enabled';
const ANALYSIS_CACHE_KEY = 'conflicts_analysis_cache';
const SALES_SYNC_STATE_KEY = 'ml_sales_sync_state';

/**
 * Corre un backfill de datos una única vez, para siempre: a diferencia de `CREATE TABLE IF NOT
 * EXISTS`/`ALTER ... ADD COLUMN IF NOT EXISTS` (que Postgres resuelve solo con un chequeo barato
 * de catálogo), un backfill de datos (UPDATE/INSERT sobre filas existentes) no tiene ese IF NOT
 * EXISTS gratis — sin este registro, se re-ejecutaría en cada arranque del backend para siempre.
 * `schema_migrations` guarda qué id ya corrió; todo en una transacción para que el backfill y su
 * marca queden atómicos (si el backfill falla, no se marca como aplicado y se reintenta en el
 * próximo arranque).
 */
async function runOnceMigration(p, id, fn) {
  const client = await p.connect();
  try {
    const done = await client.query('SELECT 1 FROM schema_migrations WHERE id = $1', [id]);
    if (done.rows.length > 0) return;
    await client.query('BEGIN');
    await fn(client);
    await client.query('INSERT INTO schema_migrations (id) VALUES ($1)', [id]);
    await client.query('COMMIT');
    console.log('DB init: migración "%s" aplicada.', id);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('DB init: migración "%s" falló, se reintenta en el próximo arranque:', id, e.message);
  } finally {
    client.release();
  }
}

/** Crea las tablas si no existen. */
export async function initDb() {
  const p = getPool();
  if (!p) return false;
  try {
    await p.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id VARCHAR(128) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await p.query(`
      CREATE TABLE IF NOT EXISTS sync_settings (
        key VARCHAR(64) PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    await p.query(`
      INSERT INTO sync_settings (key, value) VALUES ($1, 'false')
      ON CONFLICT (key) DO NOTHING;
    `, [SYNC_ENABLED_KEY]);

    await p.query(`
      CREATE TABLE IF NOT EXISTS sync_audit (
        id SERIAL PRIMARY KEY,
        channel_sale VARCHAR(32) NOT NULL,
        order_id VARCHAR(128) NOT NULL,
        sku VARCHAR(128) NOT NULL,
        product_label VARCHAR(512),
        quantity INTEGER NOT NULL,
        updated_channel VARCHAR(32) NOT NULL,
        stock_before INTEGER NOT NULL,
        stock_after INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await p.query(`ALTER TABLE sync_audit ADD COLUMN IF NOT EXISTS reverted_at TIMESTAMPTZ;`);
    await p.query(`ALTER TABLE sync_audit ADD COLUMN IF NOT EXISTS sale_item_id VARCHAR(128);`);
    await p.query(`ALTER TABLE sync_audit ADD COLUMN IF NOT EXISTS product_display VARCHAR(1024);`);
    await p.query(`ALTER TABLE sync_audit ADD COLUMN IF NOT EXISTS notification_payload TEXT;`);
    await p.query(`ALTER TABLE sync_audit ADD COLUMN IF NOT EXISTS pack_id VARCHAR(128);`);
    // `source` distingue de dónde vino el cambio de stock. La tabla nació asumiendo que todo
    // cambio era consecuencia de una venta, así que las filas viejas son todas 'venta' y el
    // DEFAULT las backfillea. Los cambios manuales (botón "sincronizar stock") no tienen orden
    // ni canal de venta: por eso los NOT NULL de abajo se aflojan en vez de rellenarse con
    // sentinelas vacíos, que harían pasar por "sin orden" a algo que nunca tuvo una.
    await p.query(`ALTER TABLE sync_audit ADD COLUMN IF NOT EXISTS source VARCHAR(16) NOT NULL DEFAULT 'venta';`);
    // `actor` = quién movió el stock. 'hub' es lo que escribió la app (el descuento espejo de una
    // venta, una devolución aprobada, un cambio manual); 'plataforma' es lo que hizo ML o TN por su
    // cuenta y nosotros detectamos al refrescar el ítem (el descuento de la venta en el canal donde
    // se vendió, o una edición desde el panel del canal). Las filas viejas son todas del hub, así
    // que el DEFAULT las backfillea. Se separa de `source` porque son preguntas distintas: `source`
    // dice POR QUÉ cambió el stock (venta/devolución/manual/externo) y `actor` QUIÉN lo cambió; una
    // venta tiene las dos filas —la del canal (plataforma) y la del espejo (hub)— con el mismo source.
    await p.query(`ALTER TABLE sync_audit ADD COLUMN IF NOT EXISTS actor VARCHAR(16) NOT NULL DEFAULT 'hub';`);
    await p.query(`ALTER TABLE sync_audit ALTER COLUMN channel_sale DROP NOT NULL;`);
    await p.query(`ALTER TABLE sync_audit ALTER COLUMN order_id DROP NOT NULL;`);
    await p.query(`ALTER TABLE sync_audit ALTER COLUMN quantity DROP NOT NULL;`);
    // El historial por producto filtra por SKU y ordena por fecha.
    await p.query(`CREATE INDEX IF NOT EXISTS idx_sync_audit_sku_created ON sync_audit (sku, created_at DESC);`);
    // Backfill: rellena pack_id de filas viejas leyendo el pack_id real desde el JSON crudo de la orden.
    await runOnceMigration(p, '2026-08_backfill_pack_id', async (client) => {
      await client.query(`
        UPDATE sync_audit
        SET pack_id = (notification_payload::jsonb ->> 'pack_id')
        WHERE pack_id IS NULL
          AND notification_payload IS NOT NULL
          AND (notification_payload::jsonb ->> 'pack_id') IS NOT NULL
      `);
    });

    // Backfill: hasta el fix de 2026-08-12 ninguna restauración de stock por cancelación/devolución
    // le ponía source='devolucion' a su fila (quedaban con el default 'venta'), así que el filtro
    // "Devoluciones" del Historial no mostraba nada de lo que ya había pasado. Re-etiqueta esas
    // filas viejas por su product_label.
    await runOnceMigration(p, '2026-08-12_backfill_source_devolucion', async (client) => {
      await client.query(`
        UPDATE sync_audit
        SET source = 'devolucion'
        WHERE source = 'venta'
          AND product_label IN ('Cancelación ML', 'Cancelación TN', 'Devolución aprobada')
      `);
    });

    // 2026-11-23: las cancelaciones tienen su propio origen ('cancelacion'), aparte de las
    // devoluciones aprobadas. Hasta acá las dos se guardaban como 'devolucion' y el filtro
    // "Devoluciones" del Historial mezclaba cancelaciones con devoluciones.
    await runOnceMigration(p, '2026-11-23_split_source_cancelacion', async (client) => {
      await client.query(`
        UPDATE sync_audit
        SET source = 'cancelacion'
        WHERE source = 'devolucion'
          AND product_label IN ('Cancelación ML', 'Cancelación TN')
      `);
    });

    await p.query(`
      CREATE TABLE IF NOT EXISTS sync_pending_returns (
        id SERIAL PRIMARY KEY,
        claim_id VARCHAR(64),
        order_id VARCHAR(128) NOT NULL,
        item_id VARCHAR(64) NOT NULL,
        variation_id VARCHAR(64),
        sku VARCHAR(128),
        quantity INTEGER NOT NULL DEFAULT 1,
        product_label VARCHAR(512),
        status VARCHAR(32) NOT NULL DEFAULT 'pending',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        approved_at TIMESTAMPTZ
      );
    `);
    await p.query(`
      ALTER TABLE sync_pending_returns ADD COLUMN IF NOT EXISTS claim_id VARCHAR(64);
    `);
    await p.query(`ALTER TABLE sync_pending_returns ADD COLUMN IF NOT EXISTS reason VARCHAR(256);`);
    await p.query(`ALTER TABLE sync_pending_returns ADD COLUMN IF NOT EXISTS buyer_nickname VARCHAR(256);`);
    await p.query(`ALTER TABLE sync_pending_returns ADD COLUMN IF NOT EXISTS claim_date TIMESTAMPTZ;`);
    // order_id es el nro de venta que ve el usuario (pack_id cuando la venta es de un carrito), así
    // que NO sirve para cruzar con sync_processed_orders ni con el id que trae el webhook de orders.
    // sale_order_id guarda el id de la orden individual justamente para ese cruce.
    await p.query(`ALTER TABLE sync_pending_returns ADD COLUMN IF NOT EXISTS sale_order_id VARCHAR(128);`);

    await p.query(`
      CREATE TABLE IF NOT EXISTS sync_processed_orders (
        channel_sale VARCHAR(32) NOT NULL,
        order_id VARCHAR(128) NOT NULL,
        operation VARCHAR(16) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (channel_sale, order_id, operation)
      );
    `);

    await p.query(`
      CREATE TABLE IF NOT EXISTS oauth_tokens (
        key VARCHAR(64) PRIMARY KEY,
        value JSONB NOT NULL
      );
    `);

    await p.query(`
      CREATE TABLE IF NOT EXISTS ml_pending_tasks (
        id SERIAL PRIMARY KEY,
        kind VARCHAR(32) NOT NULL,
        item_id VARCHAR(128),
        variation_id VARCHAR(128),
        target_qty INTEGER,
        target_sku VARCHAR(128),
        target_price NUMERIC(15,2),
        context_json TEXT,
        status VARCHAR(32) NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        next_run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        locked_at TIMESTAMPTZ,
        idempotency_key VARCHAR(256) UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await p.query(`
      CREATE INDEX IF NOT EXISTS idx_ml_pending_tasks_runnable
      ON ml_pending_tasks(status, next_run_at)
      WHERE status IN ('pending', 'failed');
    `);
    // Locks vencidos: tareas que quedaron en 'processing' porque el worker que las tenía se murió.
    // claimNextMlTask las busca en cada tick, así que necesitan su propio índice — el parcial de
    // arriba solo cubre pending/failed.
    await p.query(`
      CREATE INDEX IF NOT EXISTS idx_ml_pending_tasks_stale_lock
      ON ml_pending_tasks(locked_at)
      WHERE status = 'processing';
    `);
    // Migración: agrega target_price a tablas ya creadas (price_ml).
    await p.query(`ALTER TABLE ml_pending_tasks ADD COLUMN IF NOT EXISTS target_price NUMERIC(15,2);`);

    // ── Sección de Precios (fase 2) ─────────────────────────────────────────────
    // Valores fijos del motor de precios: una sola fila, precargada con los del Excel y editable
    // desde Ajustes. Ver backend/src/lib/pricing.js (DEFAULT_SETTINGS) para el significado.
    await p.query(`
      CREATE TABLE IF NOT EXISTS pricing_settings (
        id INTEGER PRIMARY KEY DEFAULT 1,
        commission_pct NUMERIC(6,3) NOT NULL DEFAULT 15,
        taxes NUMERIC(15,2) NOT NULL DEFAULT 300,
        shipping_cost NUMERIC(15,2) NOT NULL DEFAULT 6500,
        free_shipping_threshold NUMERIC(15,2) NOT NULL DEFAULT 33000,
        card_multiplier NUMERIC(6,3) NOT NULL DEFAULT 1.3,
        round_step INTEGER NOT NULL DEFAULT 50,
        default_margin_pct NUMERIC(6,3) NOT NULL DEFAULT 100,
        default_discount_1 NUMERIC(6,3) NOT NULL DEFAULT 25,
        default_discount_2 NUMERIC(6,3) NOT NULL DEFAULT 5,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT pricing_settings_singleton CHECK (id = 1)
      );
    `);
    await p.query(`INSERT INTO pricing_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;`);
    // Costos de Envíos Full (almacenamiento, colecta…): lib/pricing.js buildFullSettings.
    await p.query(`ALTER TABLE pricing_settings ADD COLUMN IF NOT EXISTS full_settings JSONB;`);

    // Tramos de comisión fija de ML: hasta max_price (precio publicado), la fija es fixed_fee.
    // NULL en max_price = tramo superior (sin tope). Precargados con los del Excel.
    await p.query(`
      CREATE TABLE IF NOT EXISTS ml_fee_tiers (
        id SERIAL PRIMARY KEY,
        max_price NUMERIC(15,2),
        fixed_fee NUMERIC(15,2) NOT NULL,
        sort_order INTEGER NOT NULL
      );
    `);
    const tierCount = await p.query(`SELECT COUNT(*)::int AS n FROM ml_fee_tiers`);
    if ((tierCount.rows[0]?.n ?? 0) === 0) {
      await p.query(
        `INSERT INTO ml_fee_tiers (max_price, fixed_fee, sort_order) VALUES
           (15000, 1115, 1), (25000, 2300, 2), (33000, 2810, 3), (NULL, 0, 4)`
      );
    }

    // Costo vigente de cada producto del hub. source='manual' (proveedores sin PDF, se carga a
    // mano por bulto o unidad) o 'list' (viene de una lista importada — fase 3). margin_override
    // permite ganancia propia por producto (Chino/Pagoda la varían).
    await p.query(`
      CREATE TABLE IF NOT EXISTS product_costs (
        sku VARCHAR(128) PRIMARY KEY,
        source VARCHAR(16) NOT NULL DEFAULT 'manual',
        bulk_price NUMERIC(15,2),
        bulk_qty INTEGER,
        unit_cost NUMERIC(15,2),
        discount_1 NUMERIC(6,3) NOT NULL DEFAULT 0,
        discount_2 NUMERIC(6,3) NOT NULL DEFAULT 0,
        margin_override NUMERIC(6,3),
        label VARCHAR(512),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // Historial de cambios de PRECIO, gemela de sync_audit pero con semántica de precio: los
    // montos son NUMERIC (no enteros) y hay uno por canal. Se mantiene aparte en vez de meter
    // columnas de precio en sync_audit, cuyo nombre y consumidores asumen stock. El modal de
    // historial del producto consulta las dos y las fusiona en una sola línea de tiempo.
    await p.query(`
      CREATE TABLE IF NOT EXISTS price_audit (
        id SERIAL PRIMARY KEY,
        sku VARCHAR(128) NOT NULL,
        channel VARCHAR(32) NOT NULL,
        price_before NUMERIC(15,2),
        price_after NUMERIC(15,2) NOT NULL,
        source VARCHAR(16) NOT NULL DEFAULT 'bulk',
        product_label VARCHAR(512),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_price_audit_sku_created ON price_audit (sku, created_at DESC);`);

    // Ajuste manual del precio publicado, por canal: la usuaria puede querer publicar OTRO precio
    // que el que da la fórmula (redondeo comercial, competencia, lo que sea) sin perder de vista
    // cuál "debería" ser. NO se pisa al recalcular (nuevo costo, nueva lista): el valor calculado
    // cambia solo, el override queda hasta que lo saquen a mano. `channel` corto ('ml'|'tn') —
    // distinto del `channel` largo de price_audit ('mercadolibre'|'tiendanube'), que es otra tabla.
    await p.query(`
      CREATE TABLE IF NOT EXISTS price_overrides (
        sku VARCHAR(128) NOT NULL,
        channel VARCHAR(8) NOT NULL,
        value NUMERIC(15,2) NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (sku, channel)
      );
    `);

    // Cada "Aplicar a ML y TN" de Precios queda registrado: qué se mandó a cada canal y cómo
    // terminó, para poder verlo después y reintentar lo que falló. El estado de ML se lee en vivo
    // de su tarea en ml_pending_tasks (ml_task_id); el de TN se guarda acá porque TN se escribe en
    // el momento. `channel` corto ('ml'|'tn'), como price_overrides.
    await p.query(`
      CREATE TABLE IF NOT EXISTS price_apply_runs (
        id SERIAL PRIMARY KEY,
        created_by VARCHAR(128),
        total INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await p.query(`
      CREATE TABLE IF NOT EXISTS price_apply_items (
        id SERIAL PRIMARY KEY,
        run_id INTEGER NOT NULL REFERENCES price_apply_runs(id) ON DELETE CASCADE,
        sku VARCHAR(128) NOT NULL,
        channel VARCHAR(8) NOT NULL,
        status VARCHAR(16) NOT NULL,
        price NUMERIC(15,2),
        reason TEXT,
        product_label VARCHAR(512),
        ml_task_id INTEGER,
        item_id VARCHAR(64),
        variation_id VARCHAR(64),
        tn_product_id VARCHAR(64),
        tn_variant_id VARCHAR(64),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_price_apply_items_run ON price_apply_items (run_id);`);

    // ── Listas del proveedor y mapeo (fase 4) ──────────────────────────────────
    // Catálogo de códigos del proveedor. Vive aparte de las listas importadas para que el mapeo
    // SKU↔código sobreviva a cada importación nueva: cuando entra la lista de marzo, los códigos
    // ya están mapeados y solo cambian los precios. Un código puede no tener SKU (producto que el
    // proveedor vende y el hub no).
    await p.query(`
      CREATE TABLE IF NOT EXISTS supplier_codes (
        code VARCHAR(128) PRIMARY KEY,
        supplier VARCHAR(64) NOT NULL DEFAULT 'punto_cero',
        description VARCHAR(512),
        first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await p.query(`
      CREATE TABLE IF NOT EXISTS price_lists (
        id SERIAL PRIMARY KEY,
        supplier VARCHAR(64) NOT NULL DEFAULT 'punto_cero',
        label VARCHAR(256) NOT NULL,
        source_filename VARCHAR(512),
        discount_1 NUMERIC(6,3) NOT NULL DEFAULT 0,
        discount_2 NUMERIC(6,3) NOT NULL DEFAULT 0,
        imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await p.query(`
      CREATE TABLE IF NOT EXISTS price_list_items (
        id SERIAL PRIMARY KEY,
        list_id INTEGER NOT NULL REFERENCES price_lists(id) ON DELETE CASCADE,
        code VARCHAR(128) NOT NULL,
        description VARCHAR(512),
        unit_price NUMERIC(15,2),
        bulk_qty INTEGER,
        bulk_price NUMERIC(15,2)
      );
    `);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_price_list_items_list ON price_list_items (list_id);`);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_price_list_items_code ON price_list_items (code);`);

    // El puente SKU del hub ↔ código del proveedor. Se llena UNA vez (a mano o confirmando una
    // sugerencia) y de ahí en más no se vuelve a preguntar. Un SKU puede no tener código (producto
    // de otra marca, con costo cargado a mano).
    await p.query(`
      CREATE TABLE IF NOT EXISTS sku_code_map (
        sku VARCHAR(128) PRIMARY KEY,
        code VARCHAR(128) NOT NULL,
        supplier VARCHAR(64) NOT NULL DEFAULT 'punto_cero',
        match_source VARCHAR(16) NOT NULL DEFAULT 'manual',
        confirmed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_sku_code_map_code ON sku_code_map (code);`);

    // ── Alertas de stock (fase 5) ────────────────────────────────────────────────
    // Una alerta por SKU: la usuaria elige a mano qué producto vigilar y con qué umbral — nunca hay
    // default global (ver CLAUDE.md). `state` guarda si la regla está disparada, para no repetir el
    // aviso mientras el stock siga bajo (histéresis): solo se inserta una notificación en la
    // transición ok→triggered; al subir estrictamente por encima del umbral vuelve a 'ok'.
    await p.query(`
      CREATE TABLE IF NOT EXISTS stock_alerts (
        sku VARCHAR(128) PRIMARY KEY,
        threshold INTEGER NOT NULL,
        product_label VARCHAR(512),
        state VARCHAR(16) NOT NULL DEFAULT 'ok',
        muted_until TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // Una fila por aviso disparado (no por regla): la lista "Para reponer" agrupa estas filas por
    // SKU desde una fecha de corte. Nada se borra al cerrar un período (ver stock_alerts_last_order_at
    // más abajo, en sync_settings): el historial completo sigue disponible eligiendo "Todo".
    await p.query(`
      CREATE TABLE IF NOT EXISTS stock_notifications (
        id SERIAL PRIMARY KEY,
        sku VARCHAR(128) NOT NULL,
        product_label VARCHAR(512),
        threshold INTEGER NOT NULL,
        stock_ml INTEGER,
        stock_tn INTEGER,
        stock_effective INTEGER NOT NULL,
        read_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    // Contador de la campanita: solo interesan las no leídas, siempre ordenadas por fecha.
    await p.query(`
      CREATE INDEX IF NOT EXISTS idx_stock_notifications_unread
      ON stock_notifications (created_at DESC) WHERE read_at IS NULL;
    `);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_stock_notifications_sku_created ON stock_notifications (sku, created_at DESC);`);

    // ── Packs: la unidad de compra al proveedor (fase 5) ────────────────────────
    // Un pack agrupa SKUs que se compran juntos al proveedor: "assorted" (surtido, la mezcla la
    // arma el proveedor) o "single" (N unidades del mismo modelo). No todos los productos tienen
    // pack — sin fila en pack_skus, el SKU se pide suelto. La alerta sigue siendo siempre por
    // producto; el pack solo agrupa y suma para el pedido.
    await p.query(`
      CREATE TABLE IF NOT EXISTS product_packs (
        id SERIAL PRIMARY KEY,
        name VARCHAR(256) NOT NULL,
        unit_count INTEGER NOT NULL DEFAULT 8,
        mode VARCHAR(16) NOT NULL DEFAULT 'assorted',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    // Un SKU pertenece a lo sumo a un pack (PK = sku). Puente aparte de stock_alerts porque el pack
    // es del PRODUCTO: vale igual para un SKU que no tiene ninguna alerta configurada.
    await p.query(`
      CREATE TABLE IF NOT EXISTS pack_skus (
        sku VARCHAR(128) PRIMARY KEY,
        pack_id INTEGER NOT NULL REFERENCES product_packs(id) ON DELETE CASCADE
      );
    `);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_pack_skus_pack ON pack_skus (pack_id);`);

    // SKU propio del pack (opcional): algunos proveedores le ponen su propio código al pack armado
    // -distinto de los SKUs de los modelos que contiene- y sirve para identificarlo al pedirlo. NO
    // es único: el mismo producto puede venir en varios packs con SKUs de modelos distintos (p.ej.
    // un pack de modelos viejos y otro de modelos nuevos) y el proveedor les da el mismo código.
    await p.query(`ALTER TABLE product_packs ADD COLUMN IF NOT EXISTS sku VARCHAR(128);`);
    await p.query(`DROP INDEX IF EXISTS idx_product_packs_sku;`);

    // El puente PACK del proveedor ↔ código, gemelo de sku_code_map (fase 4). Algunos proveedores
    // le ponen su propio código al pack armado (product_packs.sku), distinto del de cada modelo —
    // cuando ese código aparece en una lista, el costo se vuelca a TODOS los SKUs del pack de una
    // (ver applyListCosts en pricingService.js), no solo a uno.
    await p.query(`
      CREATE TABLE IF NOT EXISTS pack_code_map (
        pack_id INTEGER PRIMARY KEY REFERENCES product_packs(id) ON DELETE CASCADE,
        code VARCHAR(128) NOT NULL,
        supplier VARCHAR(64) NOT NULL DEFAULT 'punto_cero',
        match_source VARCHAR(16) NOT NULL DEFAULT 'manual',
        confirmed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_pack_code_map_code ON pack_code_map (code);`);

    // ── Proveedores y configuraciones de descuento ──────────────────────────────
    // Hasta 2026-10-15 "proveedor" era el string fijo 'punto_cero' y el descuento venía de la lista
    // importada (copiado a cada product_costs). Ahora cada proveedor tiene sus configuraciones de
    // descuento (una default) y cada pack/producto puede tener la suya — las agendas llevan más
    // descuento que el resto aunque sean del mismo proveedor. El descuento se resuelve EN VIVO al
    // calcular (resolveDiscount en pricingService.js): editar una config mueve los precios de todo
    // lo que la usa. `key` es un slug inmutable para que los 'punto_cero' ya guardados sigan valiendo.
    await p.query(`
      CREATE TABLE IF NOT EXISTS suppliers (
        key VARCHAR(64) PRIMARY KEY,
        name VARCHAR(128) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await p.query(`
      CREATE TABLE IF NOT EXISTS discount_profiles (
        id SERIAL PRIMARY KEY,
        supplier_key VARCHAR(64) NOT NULL REFERENCES suppliers(key) ON DELETE CASCADE,
        name VARCHAR(128) NOT NULL,
        discount_1 NUMERIC(6,3) NOT NULL DEFAULT 0,
        discount_2 NUMERIC(6,3) NOT NULL DEFAULT 0,
        is_default BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await p.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_discount_profiles_default ON discount_profiles (supplier_key) WHERE is_default;`);
    // "Este pack/producto se compra a este proveedor, con esta config". `discount_profile_id` NULL
    // = sin config propia (sigue la del pack, o la default del proveedor). Un producto puede tener
    // varios proveedores (cada uno con su código en sku_code_map/pack_code_map); el que manda el
    // costo es el VIGENTE, `product_costs.supplier_key`, que se elige a mano.
    await p.query(`
      CREATE TABLE IF NOT EXISTS product_suppliers (
        target_type VARCHAR(8) NOT NULL CHECK (target_type IN ('sku', 'pack')),
        target_id VARCHAR(128) NOT NULL,
        supplier_key VARCHAR(64) NOT NULL REFERENCES suppliers(key) ON DELETE CASCADE,
        discount_profile_id INTEGER REFERENCES discount_profiles(id) ON DELETE SET NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (target_type, target_id, supplier_key)
      );
    `);
    await p.query(`ALTER TABLE product_costs ADD COLUMN IF NOT EXISTS supplier_key VARCHAR(64);`);
    await runOnceMigration(p, '2026-10-15_suppliers_discount_profiles', async (client) => {
      await client.query(`INSERT INTO suppliers (key, name) VALUES ('punto_cero', 'Punto Cero') ON CONFLICT (key) DO NOTHING;`);
      // Cada proveedor tiene su código para el mismo producto: la clave de los mapas pasa a incluirlo.
      await client.query(`ALTER TABLE sku_code_map DROP CONSTRAINT IF EXISTS sku_code_map_pkey;`);
      await client.query(`ALTER TABLE sku_code_map ADD PRIMARY KEY (sku, supplier);`);
      await client.query(`ALTER TABLE pack_code_map DROP CONSTRAINT IF EXISTS pack_code_map_pkey;`);
      await client.query(`ALTER TABLE pack_code_map ADD PRIMARY KEY (pack_id, supplier);`);
      await client.query(`ALTER TABLE supplier_codes DROP CONSTRAINT IF EXISTS supplier_codes_pkey;`);
      await client.query(`ALTER TABLE supplier_codes ADD PRIMARY KEY (supplier, code);`);

      // Config default = el descuento default que había en Ajustes.
      const s = await client.query(`SELECT default_discount_1 AS d1, default_discount_2 AS d2 FROM pricing_settings WHERE id = 1`);
      const d1 = Number(s.rows[0]?.d1 ?? 25);
      const d2 = Number(s.rows[0]?.d2 ?? 5);
      const def = await client.query(
        `INSERT INTO discount_profiles (supplier_key, name, discount_1, discount_2, is_default)
         VALUES ('punto_cero', 'General', $1, $2, TRUE) RETURNING id`, [d1, d2]);
      const profileByCombo = new Map([[`${d1}|${d2}`, def.rows[0].id]]);

      // Los costos ya cargados conservan el descuento con el que se calcularon: una config por cada
      // combinación distinta, asignada al pack entero si todos sus modelos la comparten (así una
      // asignación por pack posterior no queda tapada por filas sueltas), si no a cada SKU.
      const costs = await client.query(
        `SELECT c.sku, c.discount_1 AS d1, c.discount_2 AS d2, ps.pack_id AS "packId"
         FROM product_costs c LEFT JOIN pack_skus ps ON ps.sku = c.sku
         WHERE c.unit_cost IS NULL OR c.bulk_qty IS NOT NULL`);
      const profileFor = async (a, b) => {
        const key = `${a}|${b}`;
        if (!profileByCombo.has(key)) {
          const name = a === 0 && b === 0 ? 'Sin descuento' : `Desc. ${a}%${b ? ` + ${b}%` : ''}`;
          const r = await client.query(
            `INSERT INTO discount_profiles (supplier_key, name, discount_1, discount_2) VALUES ('punto_cero', $1, $2, $3) RETURNING id`,
            [name, a, b]);
          profileByCombo.set(key, r.rows[0].id);
        }
        return profileByCombo.get(key);
      };
      const combosByPack = new Map();
      for (const r of costs.rows) {
        if (r.packId == null) continue;
        if (!combosByPack.has(r.packId)) combosByPack.set(r.packId, new Set());
        combosByPack.get(r.packId).add(`${Number(r.d1)}|${Number(r.d2)}`);
      }
      const assign = (type, id, profileId) => client.query(
        `INSERT INTO product_suppliers (target_type, target_id, supplier_key, discount_profile_id)
         VALUES ($1, $2, 'punto_cero', $3) ON CONFLICT DO NOTHING`, [type, String(id), profileId]);
      for (const r of costs.rows) {
        const a = Number(r.d1); const b = Number(r.d2);
        const profileId = await profileFor(a, b);
        const isDefault = profileId === def.rows[0].id;
        if (r.packId != null && combosByPack.get(r.packId).size === 1) {
          await assign('pack', r.packId, isDefault ? null : profileId);
          await assign('sku', r.sku, null);
        } else {
          await assign('sku', r.sku, isDefault ? null : profileId);
        }
      }
      await client.query(`UPDATE product_costs SET supplier_key = 'punto_cero' WHERE supplier_key IS NULL;`);
    });

    // La sugerencia de "Para reponer" (computeSuggestedQty/computePackSuggestedQty en
    // alertsService.js) es un default editable, no un cálculo impuesto: la usuaria puede pisarlo a
    // mano por SKU (un producto suelto, o una cantidad extra puntual de un modelo dentro de un
    // pack) o por pack (cuántos packs completos pedir). "Marcar pedido como hecho" limpia esta
    // tabla entera (closeRestockPeriod) porque el override es del pedido en curso, no una config
    // permanente — el próximo período arranca con la sugerencia calculada de nuevo.
    await p.query(`
      CREATE TABLE IF NOT EXISTS restock_order_overrides (
        target_type VARCHAR(8) NOT NULL,
        target_id VARCHAR(128) NOT NULL,
        qty INTEGER NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (target_type, target_id)
      );
    `);

    // Fila de "Para reponer" descartada a mano porque ya se repuso y no se la quiere en el pedido
    // en curso. Vuelve a aparecer sola si el SKU dispara una alerta NUEVA después del descarte
    // (dismissed_at contra el último created_at de stock_notifications para ese SKU en
    // getRestockList) — así un yo-yo de stock no la esconde para siempre. Se limpia al cerrar el
    // período, mismo motivo que restock_order_overrides: es del pedido en curso, no config
    // permanente.
    await p.query(`
      CREATE TABLE IF NOT EXISTS restock_dismissed (
        sku VARCHAR(128) PRIMARY KEY,
        dismissed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // ── Depósito Marañón ──────────────────────────────────────────────────────
    // Stock físico guardado en el depósito, aparte del publicado en ML/TN. item_type='producto'
    // linkea un SKU real del catálogo (autocomplete contra ML/TN); 'embalaje' es material sin
    // canal (rollos, cinta) que nunca fue ni va a ser un producto publicado, por eso sku es NULL.
    await p.query(`
      CREATE TABLE IF NOT EXISTS deposito_stock (
        id SERIAL PRIMARY KEY,
        sku VARCHAR(128),
        label VARCHAR(512) NOT NULL,
        item_type VARCHAR(16) NOT NULL DEFAULT 'producto' CHECK (item_type IN ('producto', 'embalaje')),
        quantity INTEGER NOT NULL DEFAULT 0,
        unit VARCHAR(32) NOT NULL DEFAULT 'unidades',
        notes VARCHAR(1024),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_deposito_stock_sku ON deposito_stock (sku);`);
    // Historial de cada fila del depósito: alta, +/-, cambio de cantidad al editar y baja. Sin FK a
    // propósito: al borrar la fila el historial queda (con label/unidad copiados) como registro.
    await p.query(`
      CREATE TABLE IF NOT EXISTS deposito_movements (
        id SERIAL PRIMARY KEY,
        item_id INTEGER NOT NULL,
        kind VARCHAR(16) NOT NULL CHECK (kind IN ('alta', 'ajuste', 'edicion', 'baja')),
        delta INTEGER NOT NULL,
        quantity_after INTEGER NOT NULL,
        label VARCHAR(512),
        unit VARCHAR(32),
        actor VARCHAR(128),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_deposito_movements_item ON deposito_movements (item_id, created_at DESC);`);
    // Envíos Full por "opción de venta" (lib/mlFull.js): cuántas unidades de un SKU se van a mandar
    // al depósito de ML. El stock se carga entero en la publicación (lo de Full + lo propio) y se
    // descuenta lo mandado cuando la usuaria confirma "Mandé unidades a Full". Un plan abierto
    // (planned/sent) por SKU.
    await p.query(`
      CREATE TABLE IF NOT EXISTS ml_full_plans (
        id SERIAL PRIMARY KEY,
        group_key VARCHAR(128),
        sku VARCHAR(255) NOT NULL,
        up_id VARCHAR(64),
        full_item_id VARCHAR(64),
        normal_item_id VARCHAR(64),
        units INTEGER NOT NULL DEFAULT 0 CHECK (units >= 0),
        status VARCHAR(16) NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'sent', 'active', 'cancelled')),
        sent_units INTEGER,
        sent_at TIMESTAMPTZ,
        active_at TIMESTAMPTZ,
        needs_confirm BOOLEAN NOT NULL DEFAULT FALSE,
        actor VARCHAR(128),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await p.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_ml_full_plans_open ON ml_full_plans (sku) WHERE status IN ('planned', 'sent');`);
    // Precio Full guardado por el asistente: se aplica cuando ML recibe la mercadería (mlFullPlans.js).
    await p.query(`ALTER TABLE ml_full_plans ADD COLUMN IF NOT EXISTS full_price NUMERIC(12,2);`);
    await p.query(`ALTER TABLE ml_full_plans ADD COLUMN IF NOT EXISTS price_applied_at TIMESTAMPTZ;`);
    // Precarga los dos insumos de embalaje que ya se guardan en Marañón. Solo si la tabla está
    // vacía: así una fila borrada a mano (ya no se compra ese insumo) no resucita en cada reinicio.
    const depositoCount = await p.query(`SELECT COUNT(*)::int AS n FROM deposito_stock`);
    if ((depositoCount.rows[0]?.n ?? 0) === 0) {
      await p.query(
        `INSERT INTO deposito_stock (label, item_type, unit, quantity) VALUES
           ('Rollo de burbupack', 'embalaje', 'rollos', 0),
           ('Rollo de cartón corrugado', 'embalaje', 'rollos', 0)`
      );
    }

    // ── Pedidos al proveedor ─────────────────────────────────────────────────
    // El pedido es una entidad propia (antes era implícito: "Para reponer" + un corte de período).
    // Las alertas solo sugieren qué agregar; el pedido se arma a mano, se guarda y queda en el
    // historial. Estados: borrador → pendiente (se mandó a la fábrica) → recibido (`partial` si no
    // llegó todo). Recibir NO toca stock: solo registra qué llegó (ver CLAUDE.md).
    await p.query(`
      CREATE TABLE IF NOT EXISTS supplier_orders (
        id SERIAL PRIMARY KEY,
        name VARCHAR(256) NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'borrador' CHECK (status IN ('borrador', 'pendiente', 'recibido')),
        partial BOOLEAN NOT NULL DEFAULT FALSE,
        discount_1 NUMERIC(6,3) NOT NULL DEFAULT 0,
        discount_2 NUMERIC(6,3) NOT NULL DEFAULT 0,
        note TEXT,
        based_on_id INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        ordered_at TIMESTAMPTZ,
        received_at TIMESTAMPTZ
      );
    `);
    // Una línea = un pack (o el bulto de un SKU sin pack) o un ítem libre (producto que el hub no
    // tiene). code/description/unit_price son una COPIA editable: el pedido es lo que se le mandó a
    // la fábrica, no tiene que cambiar si después cambia el mapeo o la lista de precios.
    // price_source = 'precios' marca las que siguen al precio de Precios (se refrescan mientras el
    // pedido es borrador); 'manual' las que la usuaria pisó.
    await p.query(`
      CREATE TABLE IF NOT EXISTS supplier_order_lines (
        id SERIAL PRIMARY KEY,
        order_id INTEGER NOT NULL REFERENCES supplier_orders(id) ON DELETE CASCADE,
        position INTEGER NOT NULL DEFAULT 0,
        kind VARCHAR(8) NOT NULL CHECK (kind IN ('pack', 'sku', 'free')),
        pack_id INTEGER,
        sku VARCHAR(128),
        code VARCHAR(128),
        description VARCHAR(512),
        detail VARCHAR(1024),
        qty INTEGER NOT NULL DEFAULT 1,
        unit_price NUMERIC(15,2),
        price_source VARCHAR(8) NOT NULL DEFAULT 'precios',
        units_per_pack INTEGER,
        origin VARCHAR(8) NOT NULL DEFAULT 'manual',
        received_qty INTEGER
      );
    `);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_supplier_order_lines_order ON supplier_order_lines (order_id, position);`);
    // A qué proveedor se le hizo el pedido (`suppliers.key`): decide qué productos ofrece el catálogo
    // del editor y qué código va a la fábrica. Sin FK a propósito: el pedido es historial, y borrar
    // un proveedor con pedidos ya da 409 (getSupplierUsage). Los anteriores eran todos a Punto Cero.
    // El UPDATE corre en cada arranque y no una sola vez: un backend viejo que siga creando pedidos
    // contra la misma base (deploy en curso, backend local) los deja sin proveedor.
    await p.query(`ALTER TABLE supplier_orders ADD COLUMN IF NOT EXISTS supplier_key VARCHAR(64);`);
    await p.query(`UPDATE supplier_orders SET supplier_key = 'punto_cero' WHERE supplier_key IS NULL;`);

    // ── Usuarios del hub (login) ────────────────────────────────────────────
    // Rol: 'admin' (todo) o 'lectura' (solo ver; ver middleware/requireAuth.js). token_version invalida
    // tokens ya emitidos (desactivar, "cerrar sesión en todos lados", cambio de contraseña) sin
    // llevar una lista de tokens — el middleware compara el `tv` del JWT contra este valor.
    await p.query(`
      CREATE TABLE IF NOT EXISTS app_users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(64) NOT NULL,
        password_hash VARCHAR(256) NOT NULL,
        display_name VARCHAR(128),
        activo BOOLEAN NOT NULL DEFAULT TRUE,
        token_version INTEGER NOT NULL DEFAULT 1,
        last_login_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await p.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_app_users_username ON app_users (LOWER(username));`);
    // Default 'admin' solo para migrar a los usuarios que ya existían (antes de los roles todos hacían
    // todo, nadie pierde acceso). Las altas nuevas eligen el rol explícitamente (routes/users.js).
    await p.query(`ALTER TABLE app_users ADD COLUMN IF NOT EXISTS role VARCHAR(16) NOT NULL DEFAULT 'admin'`);
    await p.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'app_users_role_check') THEN
          ALTER TABLE app_users ADD CONSTRAINT app_users_role_check CHECK (role IN ('admin', 'lectura'));
        END IF;
      END $$;
    `);
    // Seedea el primer usuario desde el .env, y solo si la tabla está vacía — mismo motivo que
    // deposito_stock: un usuario borrado a mano no debe resucitar en cada reinicio del backend.
    const usersCount = await p.query(`SELECT COUNT(*)::int AS n FROM app_users`);
    if ((usersCount.rows[0]?.n ?? 0) === 0 && process.env.ADMIN_USER && process.env.ADMIN_PASSWORD) {
      await p.query(
        `INSERT INTO app_users (username, password_hash, display_name) VALUES ($1, $2, $3)`,
        [process.env.ADMIN_USER.trim(), hashPassword(process.env.ADMIN_PASSWORD), process.env.ADMIN_USER.trim()]
      );
      console.log('DB init: usuario admin inicial creado desde ADMIN_USER/ADMIN_PASSWORD.');
    }

    // ── Ventas de ML por provincia (dashboard /ventas) ──────────────────────
    // Duplica localmente lo necesario del informe mensual para el contador: el `GET /orders/:id`
    // de ML no trae provincia (hace falta un `GET /shipments/:id` extra) y armar el informe on-the-
    // fly costaría 1 request por orden en cada visita. Se guardan también las canceladas/devueltas
    // (computed_status) para que el criterio de exclusión sea auditable sin volver a pegarle a ML.
    await p.query(`
      CREATE TABLE IF NOT EXISTS ml_sales_orders (
        order_id VARCHAR(64) PRIMARY KEY,
        pack_id VARCHAR(64),
        date_created TIMESTAMPTZ NOT NULL,
        date_closed TIMESTAMPTZ,
        ml_status VARCHAR(32) NOT NULL,
        computed_status VARCHAR(16) NOT NULL,
        exclusion_reason VARCHAR(64),
        shipment_id VARCHAR(64),
        shipment_status VARCHAR(32),
        shipment_substatus VARCHAR(48),
        state_id VARCHAR(16),
        state_name VARCHAR(128),
        city_name VARCHAR(128),
        items_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        shipping_cost NUMERIC(15,2),
        total_amount NUMERIC(15,2),
        paid_amount NUMERIC(15,2),
        ml_fees NUMERIC(15,2),
        units INTEGER NOT NULL DEFAULT 0,
        buyer_nickname VARCHAR(128),
        synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_ml_sales_date ON ml_sales_orders (date_created);`);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_ml_sales_state ON ml_sales_orders (state_name, date_created);`);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_ml_sales_status ON ml_sales_orders (computed_status, date_created);`);

    await p.query(`
      CREATE TABLE IF NOT EXISTS ml_sales_items (
        id SERIAL PRIMARY KEY,
        order_id VARCHAR(64) NOT NULL REFERENCES ml_sales_orders(order_id) ON DELETE CASCADE,
        item_id VARCHAR(32),
        variation_id VARCHAR(32),
        sku VARCHAR(128),
        title VARCHAR(512),
        quantity INTEGER NOT NULL,
        unit_price NUMERIC(15,2) NOT NULL,
        sale_fee NUMERIC(15,2)
      );
    `);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_ml_sales_items_order ON ml_sales_items (order_id);`);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_ml_sales_items_sku ON ml_sales_items (sku);`);

    // ── Crear producto: borradores + publicación en background (services/productPublish.js,
    //    services/publishWorker.js) ──────────────────────────────────────────────────────────
    // El borrador vivía SOLO en localStorage; pasa al backend para poder retomar una publicación
    // fallida desde cualquier navegador y conservar el historial de lo que se publicó. `draft_json`
    // guarda el ProductDraft completo tal cual lo arma el front (mismo patrón que context_json en
    // ml_pending_tasks: el shape es del front, no interesa modelarlo en columnas).
    await p.query(`
      CREATE TABLE IF NOT EXISTS product_drafts (
        id VARCHAR(64) PRIMARY KEY,
        name VARCHAR(512),
        sku VARCHAR(128),
        draft_json TEXT NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'draft',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_product_drafts_updated ON product_drafts (updated_at DESC);`);

    // Un job = un intento de publicar un borrador (todo o channels=['ml']/['tn'] para reintentar
    // solo el canal que falló). `payload_json` es el snapshot INMUTABLE de lo que se mandó a
    // publicar — reintentar usa el mismo payload, no relee el borrador (que pudo seguir editándose
    // mientras el job corría).
    await p.query(`
      CREATE TABLE IF NOT EXISTS product_publish_jobs (
        id VARCHAR(64) PRIMARY KEY,
        draft_id VARCHAR(64) REFERENCES product_drafts(id) ON DELETE SET NULL,
        channels VARCHAR(16) NOT NULL,
        payload_json TEXT NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        locked_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        finished_at TIMESTAMPTZ
      );
    `);
    await p.query(`
      CREATE INDEX IF NOT EXISTS idx_publish_jobs_runnable
      ON product_publish_jobs(status, updated_at)
      WHERE status IN ('pending', 'failed');
    `);
    await p.query(`
      CREATE INDEX IF NOT EXISTS idx_publish_jobs_stale_lock
      ON product_publish_jobs(locked_at)
      WHERE status = 'processing';
    `);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_publish_jobs_draft ON product_publish_jobs (draft_id, created_at DESC);`);
    // Borrar un borrador NO borra su historial de publicación (antes era ON DELETE CASCADE y
    // "Publicaciones" quedaba vacía al limpiar borradores). El job guarda su propio nombre/SKU
    // para seguir mostrándose cuando el borrador ya no existe.
    await p.query(`ALTER TABLE product_publish_jobs ADD COLUMN IF NOT EXISTS product_name VARCHAR(512);`);
    await p.query(`ALTER TABLE product_publish_jobs ADD COLUMN IF NOT EXISTS product_sku VARCHAR(128);`);
    // 'create' = publicar un borrador de Crear producto; 'update' = guardar una edición de una
    // publicación existente (Publicaciones → Editar), con `edit_id` → publication_edits.
    await p.query(`ALTER TABLE product_publish_jobs ADD COLUMN IF NOT EXISTS kind VARCHAR(16) NOT NULL DEFAULT 'create';`);
    await p.query(`ALTER TABLE product_publish_jobs ADD COLUMN IF NOT EXISTS edit_id VARCHAR(64);`);
    await runOnceMigration(p, '2026-10-12_publish_jobs_keep_on_draft_delete', async (client) => {
      await client.query(`ALTER TABLE product_publish_jobs ALTER COLUMN draft_id DROP NOT NULL;`);
      await client.query(`ALTER TABLE product_publish_jobs DROP CONSTRAINT IF EXISTS product_publish_jobs_draft_id_fkey;`);
      await client.query(`
        ALTER TABLE product_publish_jobs ADD CONSTRAINT product_publish_jobs_draft_id_fkey
        FOREIGN KEY (draft_id) REFERENCES product_drafts(id) ON DELETE SET NULL;
      `);
      await client.query(`
        UPDATE product_publish_jobs j SET product_name = d.name, product_sku = d.sku
        FROM product_drafts d WHERE d.id = j.draft_id AND j.product_name IS NULL;
      `);
    });

    // Una fila por unidad publicada (un ítem de ML, un producto de TN) dentro de un job. Es a la
    // vez el PROGRESO ("3 de 8 variantes") y la IDEMPOTENCIA del reintento: reintentar re-encola el
    // MISMO job y el worker saltea las unidades que ya quedaron 'ok', así fallar en la unidad 3 de
    // 5 y reintentar no duplica las 2 primeras (bug de hoy: el reintento las volvía a crear).
    // `unit_key` es el SKU de la variante ('' en producto simple); `seq` es el orden de publicación
    // dentro del job, para mostrar el progreso en el mismo orden en que se van creando.
    await p.query(`
      CREATE TABLE IF NOT EXISTS product_publish_units (
        id SERIAL PRIMARY KEY,
        job_id VARCHAR(64) NOT NULL REFERENCES product_publish_jobs(id) ON DELETE CASCADE,
        channel VARCHAR(2) NOT NULL,
        unit_key VARCHAR(128) NOT NULL,
        seq INTEGER NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'pending',
        external_id VARCHAR(128),
        detail TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (job_id, channel, unit_key)
      );
    `);
    await p.query(`CREATE INDEX IF NOT EXISTS idx_publish_units_job ON product_publish_units (job_id, seq);`);

    // ── Para despachar ────────────────────────────────────────────────────────
    // Las ventas pendientes se leen en vivo de ML/TN (services/dispatchService.js); acá solo vive
    // lo que el hub agrega encima: el tilde "preparado" y el "Entendido" de una cancelación. Una
    // fila por paquete (`sale_id` = pack_id ?? order_id en ML, id de la orden en TN). Se purgan a
    // los 30 días: para entonces el paquete ya salió o se canceló hace rato.
    await p.query(`
      CREATE TABLE IF NOT EXISTS dispatch_marks (
        channel VARCHAR(2) NOT NULL,
        sale_id VARCHAR(64) NOT NULL,
        prepared_at TIMESTAMPTZ,
        prepared_by VARCHAR(128),
        cancel_seen_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (channel, sale_id)
      );
    `);
    await p.query(`DELETE FROM dispatch_marks WHERE updated_at < NOW() - INTERVAL '30 days'`);

    // ── Edición de publicaciones existentes (Publicaciones → Editar) ─────────
    // Una edición a medio terminar de un producto del hub: el borrador (mismo shape que
    // ProductDraft del front), la foto de cómo estaba cada publicación al abrirla (`baseline_json`,
    // contra la que se calcula qué cambió) y los ids externos (`refs_json`). NO es una copia de las
    // publicaciones: vive solo mientras se edita y se borra al terminar (done/discarded se purgan a
    // los 30 días). Una sola edición abierta por producto (`group_key` = id del grupo del hub).
    await p.query(`
      CREATE TABLE IF NOT EXISTS publication_edits (
        id VARCHAR(64) PRIMARY KEY,
        group_key VARCHAR(160) NOT NULL,
        name VARCHAR(512),
        draft_json TEXT NOT NULL,
        baseline_json TEXT NOT NULL,
        refs_json TEXT NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'editing',
        job_id VARCHAR(64),
        created_by VARCHAR(128),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await p.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_publication_edits_active
      ON publication_edits (group_key) WHERE status IN ('editing', 'saving');
    `);
    await p.query(`DELETE FROM publication_edits WHERE status IN ('done', 'discarded') AND updated_at < NOW() - INTERVAL '30 days'`);

    // Cada cambio de SKU que se propagó a todo el hub (renameSkuEverywhere): de qué a qué, desde
    // dónde se detectó y lo que se descartó porque el SKU nuevo ya tenía el suyo (gana el nuevo).
    await p.query(`
      CREATE TABLE IF NOT EXISTS sku_renames (
        id SERIAL PRIMARY KEY,
        from_sku VARCHAR(128) NOT NULL,
        to_sku VARCHAR(128) NOT NULL,
        source VARCHAR(16),
        moved_json TEXT,
        discarded_json TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    return true;
  } catch (e) {
    console.error('DB init error:', e.message);
    return false;
  }
}

/**
 * Snapshot persistente del catálogo (filas crudas mlRows/tnRows) del que se computa el análisis.
 * A diferencia de una caché con TTL, es la FUENTE del análisis: se llena con un crawl completo de
 * ML/TN solo la primera vez (o en refresh manual / reconcile periódico) y después se mantiene fresco
 * con parches puntuales (webhooks, escrituras). Devuelve { at, data } sin filtrar por antigüedad:
 * quien lo consume decide si dispara un refresh en background (stale-while-revalidate).
 */
export async function getAnalysisSnapshot() {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query('SELECT value FROM sync_settings WHERE key = $1', [ANALYSIS_CACHE_KEY]);
    if (!r.rows?.length) return null;
    const raw = r.rows[0].value;
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed?.data) return null;
    return { at: parsed.at ?? 0, data: parsed.data };
  } catch {
    return null;
  }
}

export async function setAnalysisSnapshot(data) {
  const p = getPool();
  if (!p) return;
  try {
    await p.query(
      `INSERT INTO sync_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2`,
      [ANALYSIS_CACHE_KEY, JSON.stringify({ at: Date.now(), data })]
    );
  } catch (e) {
    console.error('setAnalysisSnapshot:', e.message);
  }
}

/** Borra el snapshot para forzar un crawl completo en la próxima lectura (refresh manual). */
export async function invalidateAnalysisCache() {
  const p = getPool();
  if (!p) return;
  try {
    await p.query('DELETE FROM sync_settings WHERE key = $1', [ANALYSIS_CACHE_KEY]);
  } catch (e) {
    console.error('invalidateAnalysisCache:', e.message);
  }
}

/** ¿Está activada la sincronización de stock? Por defecto false. */
export async function getSyncEnabled() {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(
      'SELECT value FROM sync_settings WHERE key = $1',
      [SYNC_ENABLED_KEY]
    );
    return r.rows[0]?.value === 'true';
  } catch (e) {
    console.error('getSyncEnabled:', e.message);
    return false;
  }
}

/** Activar o desactivar la sincronización. */
export async function setSyncEnabled(enabled) {
  const p = getPool();
  if (!p) return false;
  try {
    await p.query(
      'UPDATE sync_settings SET value = $1 WHERE key = $2',
      [enabled ? 'true' : 'false', SYNC_ENABLED_KEY]
    );
    return true;
  } catch (e) {
    console.error('setSyncEnabled:', e.message);
    return false;
  }
}

/**
 * Reemplazo atómico para idempotencia: intenta "reservar" el procesamiento de esta orden+operación.
 * Solo un request puede ganar (INSERT con PK). Evita doble descuento/restauración aunque lleguen varios webhooks a la vez.
 * @param {string} channelSale - 'mercadolibre' | 'tiendanube'
 * @param {string} orderId
 * @param {string} operation - 'deduct' | 'restore'
 * @returns {Promise<boolean>} true si somos los primeros (procesar), false si ya estaba procesado (omitir)
 */
export async function tryClaimOrderProcessing(channelSale, orderId, operation) {
  const p = getPool();
  if (!p || !orderId) return false;
  try {
    const r = await p.query(
      `INSERT INTO sync_processed_orders (channel_sale, order_id, operation)
       VALUES ($1, $2, $3)
       ON CONFLICT (channel_sale, order_id, operation) DO NOTHING
       RETURNING 1`,
      [channelSale, String(orderId), operation]
    );
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    return false;
  }
}

/** Indica si ya se procesó esta orden para esta operación (restore o deduct). */
export async function hasOrderProcessingClaimed(channelSale, orderId, operation) {
  const p = getPool();
  if (!p || !orderId) return false;
  try {
    const r = await p.query(
      'SELECT 1 FROM sync_processed_orders WHERE channel_sale = $1 AND order_id = $2 AND operation = $3 LIMIT 1',
      [channelSale, String(orderId), operation]
    );
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    return false;
  }
}

/** Libera el claim de una orden para que pueda volver a procesarse (p. ej. si no se pudo sincronizar nada). */
export async function releaseOrderProcessingClaim(channelSale, orderId, operation) {
  const p = getPool();
  if (!p || !orderId) return false;
  try {
    const r = await p.query(
      'DELETE FROM sync_processed_orders WHERE channel_sale = $1 AND order_id = $2 AND operation = $3 RETURNING 1',
      [channelSale, String(orderId), operation]
    );
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    return false;
  }
}

/**
 * Origen con el que se guarda una fila del historial. Una tarea de la cola encolada antes de que
 * existiera 'cancelacion' (2026-11-23) todavía trae 'devolucion' con el label "Cancelación ML/TN":
 * el label es el que dice qué pasó.
 */
export function normalizeAuditSource(source, productLabel) {
  const s = source || 'venta';
  if (s === 'devolucion' && /^cancelaci[oó]n\b/i.test(String(productLabel || ''))) return 'cancelacion';
  return s;
}

/**
 * Registra una línea del historial de sincronización.
 * @param {object} row - { channelSale, orderId, packId?, sku, productLabel?, productDisplay?, quantity, updatedChannel, stockBefore, stockAfter, saleItemId?, notificationPayload? }
 * orderId = id de la orden individual (ML: order.id; TN: order id).
 * packId = nro de venta real (ML: pack_id de la orden, agrupa varias órdenes de un mismo carrito; TN no tiene pack, se usa el propio orderId).
 * saleItemId = id del ítem en esa venta (ML: item_id o item_id:variation_id; TN: variant_id o product_id:variant_id).
 * productLabel = estado/acción que afecta el stock: "Venta ML", "Venta TN", "Cancelación ML", "Cancelación TN", "Devolución aprobada".
 * productDisplay = descripción y variante del producto (nombre + variante); no usar productLabel para el nombre del producto.
 * notificationPayload = JSON crudo de la orden (respuesta getOrder ML/TN) para auditoría.
 * actor = 'hub' (lo escribió la app) | 'plataforma' (lo hizo ML/TN y lo detectamos al refrescar).
 */
export async function insertAuditLog(row) {
  const p = getPool();
  if (!p) return;
  try {
    const payloadStr = row.notificationPayload != null
      ? (typeof row.notificationPayload === 'string' ? row.notificationPayload : JSON.stringify(row.notificationPayload))
      : null;
    const source = normalizeAuditSource(row.source, row.productLabel);
    // Un cambio manual (o uno externo, hecho desde el panel del canal) no nace de una orden: no
    // tiene canal de venta, nº de orden ni cantidad vendida. Esos campos van NULL; el qué pasó lo
    // cuentan stock_before/stock_after. Las filas de venta mantienen los defaults de siempre ('' y
    // 0) para no cambiar lo ya guardado.
    const fromSale = source === 'venta' || source === 'devolucion' || source === 'cancelacion';
    await p.query(
      `INSERT INTO sync_audit (channel_sale, order_id, pack_id, sale_item_id, sku, product_label, product_display, quantity, updated_channel, stock_before, stock_after, notification_payload, source, actor)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        row.channelSale ?? null,
        fromSale ? (row.orderId || '') : null,
        fromSale ? (row.packId || row.orderId || '') : null,
        row.saleItemId ?? null,
        row.sku || '',
        row.productLabel ?? null,
        row.productDisplay ?? null,
        fromSale ? (row.quantity ?? 0) : null,
        row.updatedChannel,
        row.stockBefore ?? 0,
        row.stockAfter ?? 0,
        payloadStr,
        source,
        row.actor === 'plataforma' ? 'plataforma' : 'hub'
      ]
    );
  } catch (e) {
    console.error('insertAuditLog:', e.message);
  }
}

/**
 * Le pone nombre y venta a un cambio de stock que ya habíamos detectado en el canal.
 *
 * Cuando ML o TN descuentan stock por una venta suya, el cambio entra al historial como 'externo'
 * (lo vio el diff del snapshot, que no sabe por qué cambió). Después, al procesar la orden, este
 * update lo reconoce: misma plataforma, mismo SKU y una diferencia de stock igual a la cantidad
 * vendida, dentro de la última media hora. Hacerlo en dos pasos —detectar y después atribuir— es
 * lo que hace que dé igual quién llegue primero, si el webhook del ítem o el de la orden.
 *
 * Si NO matchea, la fila queda como 'externo' a propósito: un movimiento de stock en el canal que
 * no se corresponde con ninguna venta conocida es justamente lo que hay que poder ver.
 *
 * @param {object} args - { channel, sku, delta, channelSale, orderId, packId?, saleItemId?, productLabel, productDisplay?, source? }
 *   delta = stockAfter - stockBefore esperado (negativo si la venta descontó, positivo si se restauró).
 * @returns {Promise<boolean>} true si encontró una fila y la atribuyó.
 */
export async function attributeStockChangeToSale(args) {
  const p = getPool();
  const sku = args?.sku && String(args.sku).trim();
  const delta = Number(args?.delta);
  if (!p || !sku || !Number.isFinite(delta) || delta === 0) return false;
  try {
    const r = await p.query(
      `UPDATE sync_audit
          SET source = $1,
              product_label = $2,
              product_display = COALESCE($3, product_display),
              channel_sale = $4,
              order_id = $5,
              pack_id = $6,
              sale_item_id = $7,
              quantity = $8
        WHERE id = (
          SELECT id FROM sync_audit
           WHERE source = 'externo'
             AND actor = 'plataforma'
             AND updated_channel = $9
             AND sku = $10
             AND (stock_after - stock_before) = $11
             AND created_at > NOW() - make_interval(mins => $12)
           ORDER BY created_at DESC
           LIMIT 1
        )
        RETURNING id`,
      [
        normalizeAuditSource(args.source, args.productLabel),
        args.productLabel ?? null,
        args.productDisplay ?? null,
        args.channelSale ?? null,
        args.orderId != null ? String(args.orderId) : '',
        args.packId != null ? String(args.packId) : (args.orderId != null ? String(args.orderId) : ''),
        args.saleItemId ?? null,
        Math.abs(delta),
        args.channel,
        sku,
        delta,
        Number(args.withinMinutes) > 0 ? Number(args.withinMinutes) : 30,
      ]
    );
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    console.error('attributeStockChangeToSale:', e.message);
    return false;
  }
}

/** Columnas del historial, en el formato camelCase que espera el front. */
const AUDIT_COLUMNS = `id, channel_sale AS "channelSale", order_id AS "orderId", pack_id AS "packId",
        sale_item_id AS "saleItemId", sku, product_label AS "productLabel", product_display AS "productDisplay",
        quantity, updated_channel AS "updatedChannel", stock_before AS "stockBefore", stock_after AS "stockAfter",
        source, actor, created_at AS "createdAt", reverted_at AS "revertedAt", notification_payload AS "notificationPayload"`;

/**
 * Orígenes válidos de un cambio de stock. Se valida en la query para no filtrar por algo inexistente.
 * 'externo' = cambio detectado en ML/TN que no corresponde a ninguna venta ni escritura del hub
 * (típicamente lo editaron desde el panel del canal).
 */
export const AUDIT_SOURCES = ['venta', 'manual', 'cancelacion', 'devolucion', 'externo'];

function mapAuditRow(r) {
  return {
    ...r,
    saleItemId: r.saleItemId ?? null,
    createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : null,
    revertedAt: r.revertedAt ? new Date(r.revertedAt).toISOString() : null
  };
}

/**
 * Lista el historial de cambios de stock (más recientes primero).
 * @param {number} limit
 * @param {number} offset
 * @param {string} [search] - nº de venta (pack_id), nº de orden (order_id), id. ítem (sale_item_id) o SKU; busca en los cuatro.
 * @param {string} [source] - filtra por origen ('venta' | 'manual' | 'cancelacion' | 'devolucion' | 'externo'); vacío = todos.
 */
export async function getAuditLog(limit = 100, offset = 0, search = '', source = '') {
  const p = getPool();
  if (!p) return { rows: [], total: 0 };
  try {
    const where = [];
    const params = [];

    const searchTrim = search && String(search).trim();
    if (searchTrim) {
      params.push('%' + searchTrim + '%');
      const i = params.length;
      where.push(`(order_id ILIKE $${i} OR pack_id ILIKE $${i} OR sale_item_id ILIKE $${i} OR sku ILIKE $${i})`);
    }
    const sourceTrim = source && String(source).trim();
    if (sourceTrim && AUDIT_SOURCES.includes(sourceTrim)) {
      params.push(sourceTrim);
      where.push(`source = $${params.length}`);
    }
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : '';

    const countResult = await p.query(`SELECT COUNT(*)::int AS total FROM sync_audit${whereSql}`, params);
    const total = countResult.rows[0]?.total ?? 0;

    const result = await p.query(
      `SELECT ${AUDIT_COLUMNS}
         FROM sync_audit${whereSql}
         ORDER BY created_at DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, Math.min(limit, 500), offset]
    );
    return { rows: result.rows.map(mapAuditRow), total };
  } catch (e) {
    console.error('getAuditLog:', e.message);
    return { rows: [], total: 0 };
  }
}

/**
 * Historial de un producto puntual, por SKU (la unidad que une ML ↔ TN).
 * Trae los cambios de ambos canales juntos, más recientes primero.
 */
export async function getStockHistoryBySku(sku, limit = 50, offset = 0) {
  const p = getPool();
  const skuTrim = sku && String(sku).trim();
  if (!p || !skuTrim) return { rows: [], total: 0 };
  try {
    const countResult = await p.query(
      'SELECT COUNT(*)::int AS total FROM sync_audit WHERE sku = $1',
      [skuTrim]
    );
    const total = countResult.rows[0]?.total ?? 0;
    const result = await p.query(
      `SELECT ${AUDIT_COLUMNS}
         FROM sync_audit
         WHERE sku = $1
         ORDER BY created_at DESC
         LIMIT $2 OFFSET $3`,
      [skuTrim, Math.min(limit, 200), offset]
    );
    return { rows: result.rows.map(mapAuditRow), total };
  } catch (e) {
    console.error('getStockHistoryBySku:', e.message);
    return { rows: [], total: 0 };
  }
}

/** Obtiene una fila del historial por id. */
export async function getAuditRowById(id) {
  const p = getPool();
  if (!p || !id) return null;
  try {
    const r = await p.query(
      `SELECT id, channel_sale AS "channelSale", order_id AS "orderId", pack_id AS "packId", sale_item_id AS "saleItemId", sku, product_label AS "productLabel", product_display AS "productDisplay",
              quantity, updated_channel AS "updatedChannel", stock_before AS "stockBefore", stock_after AS "stockAfter",
              source, reverted_at AS "revertedAt", notification_payload AS "notificationPayload"
       FROM sync_audit WHERE id = $1`,
      [Number(id)]
    );
    const row = r.rows[0];
    if (!row) return null;
    return { ...row, revertedAt: row.revertedAt ? new Date(row.revertedAt) : null };
  } catch (e) {
    return null;
  }
}

/** Marca una fila del historial como revertida. */
export async function setAuditReverted(id) {
  const p = getPool();
  if (!p || !id) return false;
  try {
    const r = await p.query(
      'UPDATE sync_audit SET reverted_at = NOW() WHERE id = $1 AND reverted_at IS NULL RETURNING 1',
      [Number(id)]
    );
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    return false;
  }
}

export function hasDatabase() {
  return !!getPool();
}

const OAUTH_TOKENS_KEY = 'oauth_tokens';

/** Lee el blob de tokens OAuth (ML/TN) desde la base. Para que sobrevivan redeploys en Render. */
export async function getOAuthTokens() {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query('SELECT value FROM oauth_tokens WHERE key = $1', [OAUTH_TOKENS_KEY]);
    return r.rows[0]?.value ?? null;
  } catch (e) {
    console.error('getOAuthTokens:', e.message);
    return null;
  }
}

/** Guarda el blob de tokens OAuth en la base. */
export async function setOAuthTokens(value) {
  const p = getPool();
  if (!p) return false;
  try {
    await p.query(
      `INSERT INTO oauth_tokens (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [OAUTH_TOKENS_KEY, value]
    );
    return true;
  } catch (e) {
    console.error('setOAuthTokens:', e.message);
    return false;
  }
}

/**
 * Devuelve pendientes de devolución (solo status = 'pending'), paginadas.
 */
export async function getPendingReturns(limit = 20, offset = 0) {
  const p = getPool();
  if (!p) return { rows: [], total: 0 };
  try {
    const countResult = await p.query(
      `SELECT COUNT(*)::int AS total FROM sync_pending_returns WHERE status = 'pending'`
    );
    const total = countResult.rows[0]?.total ?? 0;
    const r = await p.query(
      `SELECT id, order_id AS "orderId", sale_order_id AS "saleOrderId", item_id AS "itemId", variation_id AS "variationId",
              sku, quantity, product_label AS "productLabel", reason, buyer_nickname AS "buyerNickname",
              claim_date AS "claimDate", status, created_at AS "createdAt"
       FROM sync_pending_returns
       WHERE status = 'pending'
       ORDER BY created_at DESC
       LIMIT $1 OFFSET $2`,
      [Math.min(limit, 100), offset]
    );
    return {
      rows: r.rows.map(row => ({
        ...row,
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
        claimDate: row.claimDate ? new Date(row.claimDate).toISOString() : null
      })),
      total
    };
  } catch (e) {
    console.error('getPendingReturns:', e.message);
    return { rows: [], total: 0 };
  }
}

/**
 * Inserta una devolución pendiente. claimId opcional (para evitar duplicados al traer desde ML).
 */
export async function insertPendingReturn(row) {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query(
      `INSERT INTO sync_pending_returns (claim_id, order_id, sale_order_id, item_id, variation_id, sku, quantity, product_label, reason, buyer_nickname, claim_date, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending')
       RETURNING id, order_id AS "orderId", sale_order_id AS "saleOrderId", item_id AS "itemId", variation_id AS "variationId",
                 sku, quantity, product_label AS "productLabel", reason, buyer_nickname AS "buyerNickname",
                 claim_date AS "claimDate", status, created_at AS "createdAt"`,
      [
        row.claimId ?? null,
        row.orderId || '',
        row.saleOrderId ?? null,
        row.itemId || '',
        row.variationId ?? null,
        row.sku ?? null,
        row.quantity ?? 1,
        row.productLabel ?? null,
        row.reason ?? null,
        row.buyerNickname ?? null,
        row.claimDate ?? null
      ]
    );
    const out = r.rows[0];
    if (out?.createdAt) out.createdAt = new Date(out.createdAt).toISOString();
    if (out?.claimDate) out.claimDate = new Date(out.claimDate).toISOString();
    return out;
  } catch (e) {
    console.error('insertPendingReturn:', e.message);
    return null;
  }
}

/** Devuelve true si ya existe una fila pendiente para este claim + item (evitar duplicados). */
export async function hasPendingReturnForClaimItem(claimId, itemId, variationId) {
  const p = getPool();
  if (!p || !claimId) return false;
  try {
    const v = variationId ?? null;
    const r = await p.query(
      `SELECT 1 FROM sync_pending_returns
       WHERE claim_id = $1 AND item_id = $2 AND (variation_id IS NOT DISTINCT FROM $3) AND status = 'pending'
       LIMIT 1`,
      [claimId, itemId, v]
    );
    return r.rows.length > 0;
  } catch (e) {
    return false;
  }
}

/**
 * Devuelve true si existe alguna devolución pendiente para la orden. Se busca tanto por order_id
 * (nro de venta / pack) como por sale_order_id (orden individual) porque el webhook de orders
 * conoce el id de la orden, mientras que las filas creadas desde un claim o desde el alta manual
 * guardan el pack como order_id.
 */
export async function hasPendingReturnForOrder(orderId) {
  const p = getPool();
  if (!p || !orderId) return false;
  try {
    const r = await p.query(
      `SELECT 1 FROM sync_pending_returns
       WHERE (order_id = $1 OR sale_order_id = $1) AND status = 'pending' LIMIT 1`,
      [String(orderId)]
    );
    return r.rows.length > 0;
  } catch (e) {
    return false;
  }
}

/**
 * Devuelve true si ya existe una fila pendiente para esta orden + ítem. Es el equivalente a
 * hasPendingReturnForClaimItem para las devoluciones que no tienen claim asociado (p. ej. una
 * entrega fallida, donde ML cancela la orden sin abrir reclamo).
 */
export async function hasPendingReturnForOrderItem(orderId, itemId, variationId) {
  const p = getPool();
  if (!p || !orderId || !itemId) return false;
  try {
    const v = variationId != null ? String(variationId) : null;
    const r = await p.query(
      `SELECT 1 FROM sync_pending_returns
       WHERE (order_id = $1 OR sale_order_id = $1)
         AND item_id = $2 AND (variation_id IS NOT DISTINCT FROM $3) AND status = 'pending'
       LIMIT 1`,
      [String(orderId), String(itemId), v]
    );
    return r.rows.length > 0;
  } catch (e) {
    return false;
  }
}

/**
 * Obtiene una devolución por id.
 */
export async function getPendingReturnById(id) {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query(
      `SELECT id, order_id AS "orderId", sale_order_id AS "saleOrderId", item_id AS "itemId", variation_id AS "variationId",
              sku, quantity, product_label AS "productLabel", status
       FROM sync_pending_returns WHERE id = $1`,
      [id]
    );
    return r.rows[0] || null;
  } catch (e) {
    console.error('getPendingReturnById:', e.message);
    return null;
  }
}

/**
 * Marca una devolución como descartada: sale de la lista sin tocar stock.
 *
 * Existe porque no toda fila pendiente termina en una restauración. Una cancelación por falta de
 * stock deja la unidad donde estaba (en ningún lado), así que la única acción correcta es sacarla
 * de la lista; sin esto quedaría pendiente para siempre y la lista dejaría de servir como aviso.
 * @returns {boolean} true si había una fila pendiente con ese id.
 */
export async function setReturnDismissed(id) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(
      `UPDATE sync_pending_returns SET status = 'dismissed' WHERE id = $1 AND status = 'pending'`,
      [id]
    );
    return r.rowCount > 0;
  } catch (e) {
    console.error('setReturnDismissed:', e.message);
    return false;
  }
}

/**
 * Marca una devolución como aprobada (restaurada).
 */
export async function setReturnApproved(id) {
  const p = getPool();
  if (!p) return false;
  try {
    await p.query(
      `UPDATE sync_pending_returns SET status = 'approved', approved_at = NOW() WHERE id = $1 AND status = 'pending'`,
      [id]
    );
    return true;
  } catch (e) {
    console.error('setReturnApproved:', e.message);
    return false;
  }
}

/**
 * Encola una tarea de actualización de ML (stock o SKU).
 * Con idempotency_key, si ya existe una tarea igual pendiente la pisa (coalescing: la más nueva gana).
 * context_json: datos de auditoría opcionales (orderId, sku, channelSale, etc.) que el worker usa al completar.
 */
export async function enqueueMlTask({ kind, itemId, variationId = null, targetQty = null, targetSku = null, targetPrice = null, contextJson = null, idempotencyKey = null }) {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query(
      `INSERT INTO ml_pending_tasks (kind, item_id, variation_id, target_qty, target_sku, target_price, context_json, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (idempotency_key) DO UPDATE
         SET status = 'pending', target_qty = EXCLUDED.target_qty, target_sku = EXCLUDED.target_sku,
             target_price = EXCLUDED.target_price,
             context_json = EXCLUDED.context_json, next_run_at = NOW(), attempts = 0, last_error = NULL, updated_at = NOW()
       RETURNING id`,
      [kind, itemId, variationId, targetQty, targetSku, targetPrice, contextJson, idempotencyKey]
    );
    wakeQueue('ml');
    return r.rows[0]?.id ?? null;
  } catch (e) {
    console.error('enqueueMlTask:', e.message);
    return null;
  }
}

/**
 * Cuánto puede pasar sin latido antes de dar por muerto al worker que tenía la tarea.
 *
 * El worker refresca `locked_at` cada MLTASK_HEARTBEAT_MS mientras procesa (ver touchMlTaskLock),
 * así que un `locked_at` viejo NO significa "tarea lenta" sino "el proceso se cayó" — un deploy,
 * un OOM, un reinicio del host. Por eso el umbral puede ser corto: son ~4 latidos perdidos.
 *
 * Sin latido no habría forma de distinguir una tarea trabada de una legítimamente larga: con ML
 * en 429 sostenido, el circuit breaker de mlLimiter puede pausar el caño hasta 5 min por intento,
 * y reclamar una tarea viva duplicaría un stock_ml (que es un delta, no un valor absoluto).
 */
export const MLTASK_HEARTBEAT_MS = 30_000;
export const MLTASK_STALE_LOCK_MS = 4 * MLTASK_HEARTBEAT_MS;

/**
 * Reclama la próxima tarea lista para procesar.
 * Usa FOR UPDATE SKIP LOCKED para que múltiples workers no agarren la misma.
 *
 * Además de pending/failed, recupera las tareas que quedaron en 'processing' con el lock vencido:
 * son las que estaba corriendo un worker que se murió (deploy a mitad de camino, típicamente).
 * Sin esto quedaban trabadas para siempre — 'processing' no volvía a entrar nunca en esta query.
 * La recuperación cuenta como intento (attempts + 1) para que una tarea que voltee al proceso una
 * y otra vez termine en failed en vez de reiniciarlo en loop.
 */
export async function claimNextMlTask() {
  const p = getPool();
  if (!p) return null;
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `SELECT id, kind, item_id AS "itemId", variation_id AS "variationId",
              target_qty AS "targetQty", target_sku AS "targetSku", target_price AS "targetPrice",
              context_json AS "contextJson", attempts, status
       FROM ml_pending_tasks
       WHERE (
               ((status = 'pending' OR (status = 'failed' AND attempts < 5)) AND next_run_at <= NOW())
               OR (status = 'processing' AND attempts < 5
                   AND locked_at IS NOT NULL AND locked_at < NOW() - ($1::int * INTERVAL '1 millisecond'))
             )
       ORDER BY created_at ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED`,
      [MLTASK_STALE_LOCK_MS]
    );
    const task = r.rows[0];
    if (!task) { await client.query('COMMIT'); return null; }
    const reclaimed = task.status === 'processing';
    await client.query(
      `UPDATE ml_pending_tasks
       SET status = 'processing', locked_at = NOW(), updated_at = NOW(),
           attempts = attempts + $2,
           last_error = CASE WHEN $2 = 1 THEN 'Recuperada: el worker anterior se cortó a mitad de la tarea' ELSE last_error END
       WHERE id = $1`,
      [task.id, reclaimed ? 1 : 0]
    );
    await client.query('COMMIT');
    if (reclaimed) {
      console.warn(`[MLQueue] Tarea ${task.id} (${task.kind}) recuperada: lock vencido, el worker anterior no terminó.`);
    }
    const { status, ...claimed } = task;
    return { ...claimed, attempts: task.attempts + (reclaimed ? 1 : 0) };
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('claimNextMlTask:', e.message);
    return null;
  } finally {
    client.release();
  }
}

/**
 * Latido del worker sobre la tarea que está procesando: refresca `locked_at` para que otro worker
 * (o este mismo tras un reinicio) no la dé por abandonada mientras sigue viva. No toca `updated_at`
 * para no mover la columna "Actualizado" que ve la usuaria en la UI cada 30s.
 */
export async function touchMlTaskLock(taskId) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(
      `UPDATE ml_pending_tasks SET locked_at = NOW() WHERE id = $1 AND status = 'processing'`,
      [taskId]
    );
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    console.error('touchMlTaskLock:', e.message);
    return false;
  }
}

/** Marca una tarea como done o failed, actualiza intentos y backoff. */
export async function updateMlTaskStatus(taskId, status, errorMsg = null) {
  const p = getPool();
  if (!p) return false;
  try {
    let nextRunAt = new Date();
    if (status === 'failed') {
      // Backoff exponencial: 10s, 40s, 90s, 160s, 250s
      const r = await p.query('SELECT attempts FROM ml_pending_tasks WHERE id = $1', [taskId]);
      const attempts = (r.rows[0]?.attempts ?? 0) + 1;
      nextRunAt = new Date(Date.now() + Math.pow(attempts, 2) * 10_000);
    }
    await p.query(
      `UPDATE ml_pending_tasks
       SET status = $1, last_error = $2, attempts = attempts + 1,
           next_run_at = $3, locked_at = NULL, updated_at = NOW()
       WHERE id = $4`,
      [status, errorMsg, nextRunAt, taskId]
    );
    return true;
  } catch (e) {
    console.error('updateMlTaskStatus:', e.message);
    return false;
  }
}

/** Lista tareas activas (pending/processing/failed) para la UI, paginadas. */
export async function getPendingMlTasks(limit = 20, offset = 0) {
  const p = getPool();
  if (!p) return { tasks: [], total: 0, activeCount: 0, failedCount: 0 };
  try {
    const countResult = await p.query(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE status IN ('pending', 'processing'))::int AS "activeCount",
         COUNT(*) FILTER (WHERE status = 'failed')::int AS "failedCount"
       FROM ml_pending_tasks
       WHERE status IN ('pending', 'processing', 'failed')`
    );
    const { total, activeCount, failedCount } = countResult.rows[0] ?? { total: 0, activeCount: 0, failedCount: 0 };
    const r = await p.query(
      `SELECT id, kind, item_id AS "itemId", variation_id AS "variationId",
              target_qty AS "targetQty", target_sku AS "targetSku", target_price AS "targetPrice",
              status, attempts, last_error AS "lastError",
              created_at AS "createdAt", updated_at AS "updatedAt", next_run_at AS "nextRunAt",
              (status = 'processing' AND locked_at IS NOT NULL
               AND locked_at < NOW() - ($3::int * INTERVAL '1 millisecond')) AS "stuck"
       FROM ml_pending_tasks
       WHERE status IN ('pending', 'processing', 'failed')
       ORDER BY updated_at DESC
       LIMIT $1 OFFSET $2`,
      [Math.min(limit, 100), offset, MLTASK_STALE_LOCK_MS]
    );
    return {
      tasks: r.rows.map(row => ({
        ...row,
        targetPrice: row.targetPrice != null ? Number(row.targetPrice) : null,
        stuck: row.stuck === true,
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
        updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
        nextRunAt: row.nextRunAt ? new Date(row.nextRunAt).toISOString() : null,
      })),
      total,
      activeCount,
      failedCount
    };
  } catch (e) {
    console.error('getPendingMlTasks:', e.message);
    return { tasks: [], total: 0, activeCount: 0, failedCount: 0 };
  }
}

/**
 * Tareas todavía en vuelo (pending/processing), solo con lo necesario para identificar a qué
 * ítem/variación afectan. Lo usa Precio y stock para distinguir "todavía no lo apliqué" de
 * "los canales difieren de verdad": sin esto, una tarea encolada se ve igual que un conflicto.
 *
 * A diferencia de getPendingMlTasks (que pagina para la tab Cola ML), acá hacen falta TODAS:
 * una tarea que quede fuera de la página mostraría un conflicto falso en su fila. Es una lista
 * corta — las tareas se procesan cada 500ms — y las filas pesan tres campos.
 *
 * No incluye 'failed' a propósito: si la tarea falló, el canal quedó desincronizado de verdad
 * y la fila DEBE mostrar el conflicto. El reintento vive en la tab Cola ML.
 */
export async function getActiveMlTasks() {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(
      `SELECT kind, item_id AS "itemId", variation_id AS "variationId"
         FROM ml_pending_tasks
        WHERE status IN ('pending', 'processing')`
    );
    return r.rows;
  } catch (e) {
    console.error('getActiveMlTasks:', e.message);
    return [];
  }
}

/**
 * Reinicia una tarea para que el worker la reintente.
 *
 * Acepta las 'failed' y también las 'processing' con el lock vencido (trabadas por un worker que
 * murió): el worker las recupera solo, pero el botón evita esperar el timeout. Una 'processing'
 * con lock fresco NO se puede reintentar a mano — está corriendo de verdad y reencolarla
 * duplicaría el cambio.
 */
export async function retryMlTask(taskId) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(
      `UPDATE ml_pending_tasks
       SET status = 'pending', attempts = 0, last_error = NULL, next_run_at = NOW(),
           locked_at = NULL, updated_at = NOW()
       WHERE id = $1
         AND (status = 'failed'
              OR (status = 'processing' AND locked_at IS NOT NULL
                  AND locked_at < NOW() - ($2::int * INTERVAL '1 millisecond')))`,
      [taskId, MLTASK_STALE_LOCK_MS]
    );
    const ok = (r.rowCount ?? 0) > 0;
    if (ok) wakeQueue('ml');
    return ok;
  } catch (e) {
    console.error('retryMlTask:', e.message);
    return false;
  }
}

/** Estado puntual de una tarea (cualquier status, incluido done). */
export async function getMlTaskStatus(taskId) {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query(
      `SELECT id, kind, status, last_error AS "lastError", attempts, updated_at AS "updatedAt"
       FROM ml_pending_tasks WHERE id = $1`,
      [taskId]
    );
    return r.rows[0] ?? null;
  } catch (e) {
    console.error('getMlTaskStatus:', e.message);
    return null;
  }
}

/**
 * Espera a que una tarea encolada de ML termine (done/failed) o hasta agotar el timeout.
 * Las escrituras a ML (stock_ml) las aplica el worker en segundo plano (cada 500ms), así que el
 * historial no refleja el cambio hasta que la tarea termina. Para acciones manuales donde el
 * usuario espera ver el resultado ya reflejado (reintentar venta, revertir), se espera acá en vez
 * de devolver "ok" antes de que exista el registro en sync_audit.
 */
export async function waitForMlTask(taskId, timeoutMs = 15000, pollMs = 400) {
  if (!taskId) return null;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const status = await getMlTaskStatus(taskId);
    if (!status || status.status === 'done' || status.status === 'failed') return status;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  return null;
}

// ── Sección de Precios (fase 2) ───────────────────────────────────────────────

/**
 * Devuelve los valores fijos del motor de precios (fila única) + los tramos de comisión, en el
 * formato camelCase que consume lib/pricing.js (settings + tiers). Si no hay DB, devuelve null y
 * el que llama usa DEFAULT_SETTINGS.
 */
export async function getPricingSettings() {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query(
      `SELECT commission_pct AS "commissionPct", taxes, shipping_cost AS "shippingCost",
              free_shipping_threshold AS "freeShippingThreshold", card_multiplier AS "cardMultiplier",
              round_step AS "roundStep", default_margin_pct AS "defaultMarginPct",
              default_discount_1 AS "defaultDiscount1", default_discount_2 AS "defaultDiscount2",
              full_settings AS "fullSettings", updated_at AS "updatedAt"
       FROM pricing_settings WHERE id = 1`
    );
    const row = r.rows[0];
    if (!row) return null;
    const tiersRes = await p.query(
      `SELECT max_price AS "maxPrice", fixed_fee AS "fixedFee"
       FROM ml_fee_tiers ORDER BY sort_order ASC`
    );
    const num = (v) => (v == null ? v : Number(v));
    return {
      commissionPct: num(row.commissionPct),
      taxes: num(row.taxes),
      shippingCost: num(row.shippingCost),
      freeShippingThreshold: num(row.freeShippingThreshold),
      cardMultiplier: num(row.cardMultiplier),
      roundStep: num(row.roundStep),
      defaultMarginPct: num(row.defaultMarginPct),
      defaultDiscount1: num(row.defaultDiscount1),
      defaultDiscount2: num(row.defaultDiscount2),
      fullSettings: row.fullSettings ?? null,
      updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
      tiers: tiersRes.rows.map((t) => ({
        maxPrice: t.maxPrice == null ? Infinity : Number(t.maxPrice),
        fixedFee: Number(t.fixedFee),
      })),
    };
  } catch (e) {
    console.error('getPricingSettings:', e.message);
    return null;
  }
}

/** Actualiza los valores fijos del motor. Solo pisa las claves presentes en `patch`. */
export async function savePricingSettings(patch = {}) {
  const p = getPool();
  if (!p) return false;
  const COLS = {
    commissionPct: 'commission_pct', taxes: 'taxes', shippingCost: 'shipping_cost',
    freeShippingThreshold: 'free_shipping_threshold', cardMultiplier: 'card_multiplier',
    roundStep: 'round_step', defaultMarginPct: 'default_margin_pct',
    defaultDiscount1: 'default_discount_1', defaultDiscount2: 'default_discount_2',
  };
  const sets = [];
  const vals = [];
  for (const [key, col] of Object.entries(COLS)) {
    if (patch[key] != null && Number.isFinite(Number(patch[key]))) {
      vals.push(Number(patch[key]));
      sets.push(`${col} = $${vals.length}`);
    }
  }
  if (patch.fullSettings && typeof patch.fullSettings === 'object') {
    vals.push(JSON.stringify(patch.fullSettings));
    sets.push(`full_settings = $${vals.length}::jsonb`);
  }
  if (sets.length === 0) return true;
  try {
    await p.query(`UPDATE pricing_settings SET ${sets.join(', ')}, updated_at = NOW() WHERE id = 1`, vals);
    return true;
  } catch (e) {
    console.error('savePricingSettings:', e.message);
    return false;
  }
}

/** Reemplaza los tramos de comisión fija (borra y reinserta en una transacción). */
export async function saveMlFeeTiers(tiers) {
  const p = getPool();
  if (!p || !Array.isArray(tiers) || tiers.length === 0) return false;
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM ml_fee_tiers');
    let order = 0;
    for (const t of tiers) {
      order += 1;
      const maxPrice = t.maxPrice == null || !Number.isFinite(Number(t.maxPrice)) ? null : Number(t.maxPrice);
      await client.query(
        `INSERT INTO ml_fee_tiers (max_price, fixed_fee, sort_order) VALUES ($1, $2, $3)`,
        [maxPrice, Number(t.fixedFee) || 0, order]
      );
    }
    await client.query('COMMIT');
    return true;
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('saveMlFeeTiers:', e.message);
    return false;
  } finally {
    client.release();
  }
}

/** El costo vigente de un SKU, o null. */
export async function getProductCost(sku) {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query(`${PRODUCT_COST_SELECT} WHERE sku = $1`, [sku]);
    return r.rows[0] ? mapProductCost(r.rows[0]) : null;
  } catch (e) {
    console.error('getProductCost:', e.message);
    return null;
  }
}

/** Todos los costos cargados (para el preview). */
export async function getAllProductCosts() {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(`${PRODUCT_COST_SELECT} ORDER BY updated_at DESC`);
    return r.rows.map(mapProductCost);
  } catch (e) {
    console.error('getAllProductCosts:', e.message);
    return [];
  }
}

const PRODUCT_COST_SELECT = `SELECT sku, source, bulk_price AS "bulkPrice", bulk_qty AS "bulkQty",
  unit_cost AS "unitCost", discount_1 AS "discount1", discount_2 AS "discount2",
  margin_override AS "marginOverride", label, supplier_key AS "supplierKey", updated_at AS "updatedAt" FROM product_costs`;

function mapProductCost(row) {
  const num = (v) => (v == null ? null : Number(v));
  return {
    sku: row.sku,
    source: row.source,
    bulkPrice: num(row.bulkPrice),
    bulkQty: row.bulkQty == null ? null : Number(row.bulkQty),
    unitCost: num(row.unitCost),
    discount1: num(row.discount1),
    discount2: num(row.discount2),
    marginOverride: num(row.marginOverride),
    label: row.label,
    supplierKey: row.supplierKey ?? null,
    updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
  };
}

/** Alta/edición del costo de un SKU (upsert). `supplierKey` (proveedor vigente) solo se toca si viene. */
export async function upsertProductCost(sku, data = {}) {
  const p = getPool();
  if (!p || !sku) return false;
  const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  try {
    await p.query(
      `INSERT INTO product_costs (sku, source, bulk_price, bulk_qty, unit_cost, discount_1, discount_2, margin_override, label, supplier_key, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
       ON CONFLICT (sku) DO UPDATE SET
         source = EXCLUDED.source, bulk_price = EXCLUDED.bulk_price, bulk_qty = EXCLUDED.bulk_qty,
         unit_cost = EXCLUDED.unit_cost, discount_1 = EXCLUDED.discount_1, discount_2 = EXCLUDED.discount_2,
         margin_override = EXCLUDED.margin_override, label = EXCLUDED.label,
         supplier_key = CASE WHEN $11::boolean THEN EXCLUDED.supplier_key ELSE product_costs.supplier_key END,
         updated_at = NOW()`,
      [
        sku, data.source || 'manual', num(data.bulkPrice), num(data.bulkQty), num(data.unitCost),
        num(data.discount1) ?? 0, num(data.discount2) ?? 0, num(data.marginOverride), data.label ?? null,
        data.supplierKey ?? null, data.supplierKey !== undefined,
      ]
    );
    return true;
  } catch (e) {
    console.error('upsertProductCost:', e.message);
    return false;
  }
}

/** Borra el costo de un SKU. */
export async function deleteProductCost(sku) {
  const p = getPool();
  if (!p || !sku) return false;
  try {
    await p.query('DELETE FROM product_costs WHERE sku = $1', [sku]);
    return true;
  } catch (e) {
    console.error('deleteProductCost:', e.message);
    return false;
  }
}

/** Todos los ajustes manuales de precio (por SKU y canal). */
export async function getPriceOverrides() {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(
      `SELECT sku, channel, value, updated_at AS "updatedAt" FROM price_overrides`
    );
    return r.rows.map((row) => ({
      sku: row.sku,
      channel: row.channel,
      value: Number(row.value),
      updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
    }));
  } catch (e) {
    console.error('getPriceOverrides:', e.message);
    return [];
  }
}

/** Fija (o corrige) el precio publicado a mano para un SKU y canal. NO se pisa al recalcular. */
export async function upsertPriceOverride(sku, channel, value) {
  const p = getPool();
  if (!p || !sku || !channel || value == null || !Number.isFinite(Number(value))) return false;
  try {
    await p.query(
      `INSERT INTO price_overrides (sku, channel, value, updated_at) VALUES ($1, $2, $3, NOW())
       ON CONFLICT (sku, channel) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [sku, channel, Number(value)]
    );
    return true;
  } catch (e) {
    console.error('upsertPriceOverride:', e.message);
    return false;
  }
}

/** Saca el ajuste manual: el precio vuelve a ser el calculado. */
export async function deletePriceOverride(sku, channel) {
  const p = getPool();
  if (!p || !sku || !channel) return false;
  try {
    await p.query('DELETE FROM price_overrides WHERE sku = $1 AND channel = $2', [sku, channel]);
    return true;
  } catch (e) {
    console.error('deletePriceOverride:', e.message);
    return false;
  }
}

/**
 * Registra un cambio de precio en el historial. `priceBefore` puede venir null (si el snapshot no
 * tenía la fila); la fila se guarda igual porque el "a cuánto quedó" ya es información útil.
 */
export async function insertPriceAudit(row) {
  const p = getPool();
  if (!p || !row?.sku || row.priceAfter == null) return false;
  try {
    await p.query(
      `INSERT INTO price_audit (sku, channel, price_before, price_after, source, product_label)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        row.sku,
        row.channel,
        row.priceBefore ?? null,
        row.priceAfter,
        row.source || 'bulk',
        row.productLabel ?? null,
      ]
    );
    return true;
  } catch (e) {
    console.error('insertPriceAudit:', e.message);
    return false;
  }
}

/** Historial de precios de un SKU (ambos canales), más reciente primero. */
export async function getPriceHistoryBySku(sku, limit = 50, offset = 0) {
  const p = getPool();
  if (!p) return { rows: [], total: 0 };
  try {
    const countResult = await p.query('SELECT COUNT(*)::int AS total FROM price_audit WHERE sku = $1', [sku]);
    const r = await p.query(
      `SELECT id, sku, channel, price_before AS "priceBefore", price_after AS "priceAfter",
              source, product_label AS "productLabel", created_at AS "createdAt"
       FROM price_audit WHERE sku = $1
       ORDER BY created_at DESC
       LIMIT $2 OFFSET $3`,
      [sku, Math.min(limit, 200), offset]
    );
    return {
      rows: r.rows.map((row) => ({
        ...row,
        priceBefore: row.priceBefore == null ? null : Number(row.priceBefore),
        priceAfter: Number(row.priceAfter),
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
      })),
      total: countResult.rows[0]?.total ?? 0,
    };
  } catch (e) {
    console.error('getPriceHistoryBySku:', e.message);
    return { rows: [], total: 0 };
  }
}

// ── Aplicaciones masivas de precios (price_apply_runs / price_apply_items) ─────

/**
 * Estado efectivo de una fila: TN guarda el suyo; ML queda 'queued' y se resuelve con su tarea de
 * la cola — 'ok' cuando terminó, 'retrying' mientras la cola la sigue reintentando sola y 'failed'
 * recién cuando agotó los intentos (los mismos 5 que mira claimNextMlTask).
 */
const APPLY_ITEM_STATUS_SQL = `
  CASE
    WHEN i.channel = 'ml' AND i.status = 'queued' THEN
      CASE
        WHEN t.status = 'done' THEN 'ok'
        WHEN t.status = 'failed' AND t.attempts >= 5 THEN 'failed'
        WHEN t.status = 'failed' THEN 'retrying'
        WHEN t.status = 'processing' AND t.attempts >= 5 THEN 'failed'
        ELSE 'queued'
      END
    ELSE i.status
  END`;

/**
 * Registra un "Aplicar" con una fila por SKU y canal. items: [{ sku, channel: 'ml'|'tn', status:
 * 'queued'|'ok'|'failed'|'skipped', price, reason, productLabel, mlTaskId, itemId, variationId,
 * tnProductId, tnVariantId }]. Devuelve el id del registro (null sin base o si falla).
 */
export async function recordPriceApplyRun({ createdBy = null, total = 0, items = [] }) {
  const p = getPool();
  if (!p) return null;
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      'INSERT INTO price_apply_runs (created_by, total) VALUES ($1, $2) RETURNING id',
      [createdBy, total]
    );
    const runId = r.rows[0].id;
    const COLS = 12;
    for (let i = 0; i < items.length; i += 200) {
      const chunk = items.slice(i, i + 200);
      const values = [];
      const params = [];
      chunk.forEach((it, j) => {
        const b = j * COLS;
        values.push(`(${Array.from({ length: COLS }, (_, k) => `$${b + k + 1}`).join(', ')})`);
        params.push(
          runId, it.sku, it.channel, it.status, it.price ?? null, it.reason ?? null,
          it.productLabel ?? null, it.mlTaskId ?? null,
          it.itemId != null ? String(it.itemId) : null, it.variationId != null ? String(it.variationId) : null,
          it.tnProductId != null ? String(it.tnProductId) : null, it.tnVariantId != null ? String(it.tnVariantId) : null,
        );
      });
      await client.query(
        `INSERT INTO price_apply_items (run_id, sku, channel, status, price, reason, product_label,
                                        ml_task_id, item_id, variation_id, tn_product_id, tn_variant_id)
         VALUES ${values.join(', ')}`,
        params
      );
    }
    await client.query('COMMIT');
    return runId;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('recordPriceApplyRun:', e.message);
    return null;
  } finally {
    client.release();
  }
}

/** Aplicaciones, más reciente primero, con los conteos por canal y estado efectivo. */
export async function listPriceApplyRuns(limit = 20, offset = 0) {
  const p = getPool();
  if (!p) return { runs: [], total: 0 };
  try {
    const countResult = await p.query('SELECT COUNT(*)::int AS total FROM price_apply_runs');
    const r = await p.query(
      `WITH page AS (
         SELECT id, created_by, total, created_at FROM price_apply_runs
         ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2
       ),
       eff AS (
         SELECT i.run_id, i.channel, ${APPLY_ITEM_STATUS_SQL} AS status
         FROM price_apply_items i
         LEFT JOIN ml_pending_tasks t ON t.id = i.ml_task_id
         WHERE i.run_id IN (SELECT id FROM page)
       )
       SELECT page.id, page.created_by AS "createdBy", page.total, page.created_at AS "createdAt",
              COALESCE((SELECT json_agg(json_build_object('channel', channel, 'status', status, 'n', n))
                        FROM (SELECT channel, status, COUNT(*)::int AS n FROM eff
                              WHERE eff.run_id = page.id GROUP BY channel, status) c), '[]') AS counts
       FROM page ORDER BY page.created_at DESC, page.id DESC`,
      [Math.min(limit, 100), offset]
    );
    return {
      runs: r.rows.map((row) => {
        const counts = { ml: {}, tn: {} };
        for (const c of row.counts || []) {
          if (!counts[c.channel]) continue;
          counts[c.channel][c.status] = c.n;
        }
        return {
          id: row.id,
          createdBy: row.createdBy,
          total: row.total,
          createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
          counts,
        };
      }),
      total: countResult.rows[0]?.total ?? 0,
    };
  } catch (e) {
    console.error('listPriceApplyRuns:', e.message);
    return { runs: [], total: 0 };
  }
}

/** Filas de una aplicación con su estado efectivo (ML resuelto contra su tarea de la cola). */
export async function getPriceApplyItems(runId) {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(
      `SELECT i.id, i.sku, i.channel, ${APPLY_ITEM_STATUS_SQL} AS status, i.price,
              CASE WHEN i.channel = 'ml' AND i.status = 'queued' THEN t.last_error ELSE i.reason END AS reason,
              i.product_label AS "productLabel", i.ml_task_id AS "mlTaskId", t.attempts AS "mlAttempts",
              i.item_id AS "itemId", i.variation_id AS "variationId",
              i.tn_product_id AS "tnProductId", i.tn_variant_id AS "tnVariantId",
              COALESCE(t.updated_at, i.updated_at) AS "updatedAt"
       FROM price_apply_items i
       LEFT JOIN ml_pending_tasks t ON t.id = i.ml_task_id
       WHERE i.run_id = $1
       ORDER BY i.sku, i.channel`,
      [runId]
    );
    return r.rows.map((row) => ({
      ...row,
      price: row.price == null ? null : Number(row.price),
      updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
    }));
  } catch (e) {
    console.error('getPriceApplyItems:', e.message);
    return [];
  }
}

/** Actualiza una fila tras reintentarla (TN: resultado del bulk; ML: la tarea nueva o reactivada). */
export async function updatePriceApplyItem(id, { status, reason = null, mlTaskId }) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(
      `UPDATE price_apply_items
       SET status = $2, reason = $3, ml_task_id = COALESCE($4, ml_task_id), updated_at = NOW()
       WHERE id = $1`,
      [id, status, reason, mlTaskId ?? null]
    );
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    console.error('updatePriceApplyItem:', e.message);
    return false;
  }
}

// ── Listas del proveedor y mapeo (fase 4) ─────────────────────────────────────

/**
 * Guarda una lista importada: la lista, sus ítems, y refresca el catálogo de códigos
 * (`supplier_codes`), todo en una transacción. Los códigos nuevos se dan de alta y los ya
 * conocidos actualizan `last_seen_at` y su descripción.
 */
export async function savePriceList({ supplier = 'punto_cero', label, sourceFilename = null, discount1 = 0, discount2 = 0, items = [] }) {
  const p = getPool();
  if (!p) return null;
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const listRes = await client.query(
      `INSERT INTO price_lists (supplier, label, source_filename, discount_1, discount_2)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [supplier, label, sourceFilename, Number(discount1) || 0, Number(discount2) || 0]
    );
    const listId = listRes.rows[0].id;

    for (const it of items) {
      if (!it?.code) continue;
      await client.query(
        `INSERT INTO price_list_items (list_id, code, description, unit_price, bulk_qty, bulk_price)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [listId, it.code, it.description ?? null, it.unitPrice ?? null, it.bulkQty ?? null, it.bulkPrice ?? null]
      );
      await client.query(
        `INSERT INTO supplier_codes (code, supplier, description)
         VALUES ($1, $2, $3)
         ON CONFLICT (supplier, code) DO UPDATE SET last_seen_at = NOW(),
           description = COALESCE(EXCLUDED.description, supplier_codes.description)`,
        [it.code, supplier, it.description ?? null]
      );
    }
    await client.query('COMMIT');
    return listId;
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('savePriceList:', e.message);
    return null;
  } finally {
    client.release();
  }
}

/** Listas importadas, más reciente primero. */
export async function getPriceLists(limit = 20) {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(
      `SELECT l.id, l.supplier, l.label, l.source_filename AS "sourceFilename",
              l.discount_1 AS "discount1", l.discount_2 AS "discount2", l.imported_at AS "importedAt",
              (SELECT COUNT(*)::int FROM price_list_items i WHERE i.list_id = l.id) AS "itemCount"
       FROM price_lists l ORDER BY l.imported_at DESC LIMIT $1`,
      [Math.min(limit, 100)]
    );
    return r.rows.map((row) => ({
      ...row,
      discount1: Number(row.discount1),
      discount2: Number(row.discount2),
      importedAt: row.importedAt ? new Date(row.importedAt).toISOString() : null,
    }));
  } catch (e) {
    console.error('getPriceLists:', e.message);
    return [];
  }
}

/**
 * Borra una lista importada (sus ítems caen en cascada) y poda de `supplier_codes` los códigos que
 * ya no aparecen en ninguna lista ni están mapeados: sirve para sacar una importación mal leída
 * (p. ej. las de Be Positive / Escolar de antes de 2026-10-14, con códigos inventados) y que sus
 * códigos basura no queden ofreciéndose en el mapeo. Los costos ya volcados NO se tocan.
 * @returns {Promise<boolean>} `false` si la lista no existía o falló
 */
export async function deletePriceList(listId) {
  const p = getPool();
  if (!p || !listId) return false;
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('DELETE FROM price_lists WHERE id = $1', [listId]);
    if (r.rowCount === 0) { await client.query('ROLLBACK'); return false; }
    await client.query(
      `DELETE FROM supplier_codes c
       WHERE NOT EXISTS (SELECT 1 FROM price_list_items i JOIN price_lists l ON l.id = i.list_id
                         WHERE i.code = c.code AND l.supplier = c.supplier)
         AND NOT EXISTS (SELECT 1 FROM sku_code_map m WHERE m.code = c.code AND m.supplier = c.supplier)
         AND NOT EXISTS (SELECT 1 FROM pack_code_map m WHERE m.code = c.code AND m.supplier = c.supplier)`
    );
    await client.query('COMMIT');
    return true;
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('deletePriceList:', e.message);
    return false;
  } finally {
    client.release();
  }
}

/** Ítems de una lista (o de la más reciente si no se pasa id), indexados por código. */
export async function getPriceListItems(listId = null) {
  const p = getPool();
  if (!p) return [];
  try {
    const r = listId
      ? await p.query(
          `SELECT code, description, unit_price AS "unitPrice", bulk_qty AS "bulkQty", bulk_price AS "bulkPrice"
           FROM price_list_items WHERE list_id = $1`, [listId])
      : await p.query(
          `SELECT i.code, i.description, i.unit_price AS "unitPrice", i.bulk_qty AS "bulkQty", i.bulk_price AS "bulkPrice"
           FROM price_list_items i
           WHERE i.list_id = (SELECT id FROM price_lists ORDER BY imported_at DESC LIMIT 1)`);
    return r.rows.map((row) => ({
      ...row,
      unitPrice: row.unitPrice == null ? null : Number(row.unitPrice),
      bulkQty: row.bulkQty == null ? null : Number(row.bulkQty),
      bulkPrice: row.bulkPrice == null ? null : Number(row.bulkPrice),
    }));
  } catch (e) {
    console.error('getPriceListItems:', e.message);
    return [];
  }
}

/**
 * Por cada código, el ítem de la lista MÁS RECIENTE que lo trae, con los datos de esa lista
 * (nombre y descuentos). Sirve para saber de qué lista sale el precio de un código cuando se
 * trabaja con varias listas a la vez, y para volcar el costo al mapear un código a mano sin
 * tener que reimportar la lista.
 * @param {string[] | null} codes `null` = todos los códigos
 * @returns {Promise<Array<{ code, description, bulkQty, bulkPrice, listId, listLabel, discount1, discount2, importedAt }>>}
 */
export async function getLatestPriceListItems(codes = null, supplier = null) {
  const p = getPool();
  if (!p) return [];
  if (Array.isArray(codes) && codes.length === 0) return [];
  try {
    const r = await p.query(
      `SELECT DISTINCT ON (l.supplier, i.code) i.code, i.description, i.bulk_qty AS "bulkQty", i.bulk_price AS "bulkPrice",
              l.id AS "listId", l.label AS "listLabel", l.supplier, l.discount_1 AS "discount1", l.discount_2 AS "discount2",
              l.imported_at AS "importedAt"
       FROM price_list_items i JOIN price_lists l ON l.id = i.list_id
       WHERE ($1::text[] IS NULL OR i.code = ANY($1::text[])) AND ($2::text IS NULL OR l.supplier = $2)
       ORDER BY l.supplier, i.code, l.imported_at DESC, i.id DESC`,
      [Array.isArray(codes) ? codes : null, supplier]
    );
    return r.rows.map((row) => ({
      ...row,
      bulkQty: row.bulkQty == null ? null : Number(row.bulkQty),
      bulkPrice: row.bulkPrice == null ? null : Number(row.bulkPrice),
      discount1: Number(row.discount1) || 0,
      discount2: Number(row.discount2) || 0,
      importedAt: row.importedAt ? new Date(row.importedAt).toISOString() : null,
    }));
  } catch (e) {
    console.error('getLatestPriceListItems:', e.message);
    return [];
  }
}

/** Catálogo completo de códigos del proveedor. */
export async function getSupplierCodes(supplier = 'punto_cero') {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(
      `SELECT code, supplier, description, first_seen_at AS "firstSeenAt", last_seen_at AS "lastSeenAt"
       FROM supplier_codes WHERE ($1::text IS NULL OR supplier = $1) ORDER BY code`, [supplier]);
    return r.rows;
  } catch (e) {
    console.error('getSupplierCodes:', e.message);
    return [];
  }
}

// ── Proveedores, configuraciones de descuento y asignaciones ──────────────────

const num0 = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? 0 : Number(v));

/** Proveedores con sus configuraciones de descuento (la default primero). */
export async function listSuppliers() {
  const p = getPool();
  if (!p) return [];
  try {
    const [sup, prof] = await Promise.all([
      p.query(`SELECT key, name, created_at AS "createdAt" FROM suppliers ORDER BY created_at, name`),
      p.query(`SELECT id, supplier_key AS "supplierKey", name, discount_1 AS d1, discount_2 AS d2, is_default AS "isDefault"
               FROM discount_profiles ORDER BY is_default DESC, created_at, id`),
    ]);
    return sup.rows.map((s) => ({
      key: s.key,
      name: s.name,
      profiles: prof.rows.filter((r) => r.supplierKey === s.key).map((r) => ({
        id: r.id, supplierKey: r.supplierKey, name: r.name,
        discount1: Number(r.d1), discount2: Number(r.d2), isDefault: !!r.isDefault,
      })),
    }));
  } catch (e) {
    console.error('listSuppliers:', e.message);
    return [];
  }
}

/** Alta de un proveedor con su config default (en una transacción). `null` si la clave ya existe. */
export async function createSupplier({ key, name, discount1 = 0, discount2 = 0, profileName = 'General' }) {
  const p = getPool();
  if (!p || !key || !name) return null;
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(`INSERT INTO suppliers (key, name) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING RETURNING key`, [key, name]);
    if (r.rowCount === 0) { await client.query('ROLLBACK'); return null; }
    await client.query(
      `INSERT INTO discount_profiles (supplier_key, name, discount_1, discount_2, is_default) VALUES ($1, $2, $3, $4, TRUE)`,
      [key, profileName, num0(discount1), num0(discount2)]);
    await client.query('COMMIT');
    return key;
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('createSupplier:', e.message);
    return null;
  } finally {
    client.release();
  }
}

export async function renameSupplier(key, name) {
  const p = getPool();
  if (!p || !key || !name) return false;
  try {
    const r = await p.query(`UPDATE suppliers SET name = $2 WHERE key = $1`, [key, name]);
    return r.rowCount > 0;
  } catch (e) {
    console.error('renameSupplier:', e.message);
    return false;
  }
}

/** En uso = tiene listas importadas, es el vigente de algún costo o tiene pedidos (no se puede borrar). */
export async function getSupplierUsage(key) {
  const p = getPool();
  if (!p) return { lists: 0, products: 0, orders: 0 };
  const r = await p.query(
    `SELECT (SELECT COUNT(*)::int FROM price_lists WHERE supplier = $1) AS lists,
            (SELECT COUNT(*)::int FROM product_costs WHERE supplier_key = $1) AS products,
            (SELECT COUNT(*)::int FROM supplier_orders WHERE supplier_key = $1) AS orders`, [key]);
  return r.rows[0];
}

/** Borra un proveedor y, en cascada, sus configs, asignaciones y códigos mapeados. */
export async function deleteSupplier(key) {
  const p = getPool();
  if (!p || !key) return false;
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    await client.query(`DELETE FROM sku_code_map WHERE supplier = $1`, [key]);
    await client.query(`DELETE FROM pack_code_map WHERE supplier = $1`, [key]);
    await client.query(`DELETE FROM supplier_codes WHERE supplier = $1`, [key]);
    const r = await client.query(`DELETE FROM suppliers WHERE key = $1`, [key]);
    await client.query('COMMIT');
    return r.rowCount > 0;
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('deleteSupplier:', e.message);
    return false;
  } finally {
    client.release();
  }
}

export async function createDiscountProfile(supplierKey, { name, discount1 = 0, discount2 = 0 }) {
  const p = getPool();
  if (!p || !supplierKey || !name) return null;
  try {
    const r = await p.query(
      `INSERT INTO discount_profiles (supplier_key, name, discount_1, discount_2) VALUES ($1, $2, $3, $4) RETURNING id`,
      [supplierKey, name, num0(discount1), num0(discount2)]);
    return r.rows[0].id;
  } catch (e) {
    console.error('createDiscountProfile:', e.message);
    return null;
  }
}

/** Edita nombre/descuentos; `isDefault: true` la vuelve la default del proveedor (saca la marca a la anterior). */
export async function updateDiscountProfile(id, { name, discount1, discount2, isDefault } = {}) {
  const p = getPool();
  if (!p || !id) return false;
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query(`SELECT supplier_key FROM discount_profiles WHERE id = $1`, [id]);
    if (cur.rowCount === 0) { await client.query('ROLLBACK'); return false; }
    if (isDefault === true) {
      await client.query(`UPDATE discount_profiles SET is_default = FALSE WHERE supplier_key = $1 AND is_default`, [cur.rows[0].supplier_key]);
      await client.query(`UPDATE discount_profiles SET is_default = TRUE WHERE id = $1`, [id]);
      // La nueva default no puede quedar además asignada explícitamente: sería la misma config dos veces.
      await client.query(`UPDATE product_suppliers SET discount_profile_id = NULL WHERE discount_profile_id = $1`, [id]);
    }
    if (name != null && String(name).trim()) await client.query(`UPDATE discount_profiles SET name = $2 WHERE id = $1`, [id, String(name).trim()]);
    if (discount1 != null) await client.query(`UPDATE discount_profiles SET discount_1 = $2 WHERE id = $1`, [id, num0(discount1)]);
    if (discount2 != null) await client.query(`UPDATE discount_profiles SET discount_2 = $2 WHERE id = $1`, [id, num0(discount2)]);
    await client.query('COMMIT');
    return true;
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('updateDiscountProfile:', e.message);
    return false;
  } finally {
    client.release();
  }
}

/** Borra una config que no es la default; lo que la tenía asignada vuelve a la default (ON DELETE SET NULL). */
export async function deleteDiscountProfile(id) {
  const p = getPool();
  if (!p || !id) return false;
  try {
    const r = await p.query(`DELETE FROM discount_profiles WHERE id = $1 AND NOT is_default`, [id]);
    return r.rowCount > 0;
  } catch (e) {
    console.error('deleteDiscountProfile:', e.message);
    return false;
  }
}

/** Todas las asignaciones pack/producto ↔ proveedor (con su config, si tienen). */
export async function listProductSuppliers() {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(
      `SELECT target_type AS "type", target_id AS "id", supplier_key AS "supplierKey", discount_profile_id AS "profileId"
       FROM product_suppliers`);
    return r.rows;
  } catch (e) {
    console.error('listProductSuppliers:', e.message);
    return [];
  }
}

/**
 * Asigna `profileId` (o `null` = la default) a cada target para ese proveedor, dándolo de alta en el
 * proveedor si no estaba. Con `onlyIfMissing` no pisa una config propia ya asignada (import).
 */
export async function upsertProductSuppliers(supplierKey, targets = [], profileId = null, { onlyIfMissing = false } = {}) {
  const p = getPool();
  if (!p || !supplierKey || targets.length === 0) return 0;
  let n = 0;
  try {
    for (const t of targets) {
      const r = await p.query(
        `INSERT INTO product_suppliers (target_type, target_id, supplier_key, discount_profile_id, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (target_type, target_id, supplier_key) DO UPDATE
           SET discount_profile_id = EXCLUDED.discount_profile_id, updated_at = NOW()
           WHERE NOT $5::boolean OR product_suppliers.discount_profile_id IS NULL`,
        [t.type, String(t.id), supplierKey, profileId, onlyIfMissing]);
      n += r.rowCount;
    }
    return n;
  } catch (e) {
    console.error('upsertProductSuppliers:', e.message);
    return n;
  }
}

/** Saca la config propia de los SKUs (para ese proveedor) sin darlos de baja: vuelven a la del pack. */
export async function clearSkuProfiles(supplierKey, skus = []) {
  const p = getPool();
  if (!p || skus.length === 0) return false;
  try {
    await p.query(
      `UPDATE product_suppliers SET discount_profile_id = NULL, updated_at = NOW()
       WHERE supplier_key = $1 AND target_type = 'sku' AND target_id = ANY($2::text[])`, [supplierKey, skus]);
    return true;
  } catch (e) {
    console.error('clearSkuProfiles:', e.message);
    return false;
  }
}

/** Da de baja un pack/producto de un proveedor (no toca su costo ni sus códigos). */
export async function deleteProductSuppliers(supplierKey, targets = []) {
  const p = getPool();
  if (!p || targets.length === 0) return false;
  try {
    for (const t of targets) {
      await p.query(`DELETE FROM product_suppliers WHERE target_type = $1 AND target_id = $2 AND supplier_key = $3`,
        [t.type, String(t.id), supplierKey]);
    }
    return true;
  } catch (e) {
    console.error('deleteProductSuppliers:', e.message);
    return false;
  }
}

/** Fija el proveedor vigente de los SKUs que ya tienen costo. */
export async function setCostSupplier(skus = [], supplierKey) {
  const p = getPool();
  if (!p || skus.length === 0) return 0;
  try {
    const r = await p.query(`UPDATE product_costs SET supplier_key = $2, updated_at = NOW() WHERE sku = ANY($1::text[])`, [skus, supplierKey]);
    return r.rowCount;
  } catch (e) {
    console.error('setCostSupplier:', e.message);
    return 0;
  }
}

/**
 * `match_source` de una fila que la usuaria sacó a mano: queda como marca para que el mapeo
 * automático (autoMapFromLists) no lo vuelva a poner en la próxima lectura. Los listados de mapeos
 * (getSkuCodeMap/getPackCodeMap) la ignoran: para todo lo demás, ese SKU/pack no tiene código.
 */
export const CODE_MAP_REMOVED = 'removed';

/** Todos los mapeos SKU→código confirmados (sin los sacados a mano) de un proveedor; `null` = de todos. */
export async function getSkuCodeMap(supplier = 'punto_cero') {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(
      `SELECT sku, code, supplier, match_source AS "matchSource", confirmed_at AS "confirmedAt"
       FROM sku_code_map WHERE ($1::text IS NULL OR supplier = $1) AND match_source <> '${CODE_MAP_REMOVED}'`, [supplier]);
    return r.rows.map((row) => ({
      ...row,
      confirmedAt: row.confirmedAt ? new Date(row.confirmedAt).toISOString() : null,
    }));
  } catch (e) {
    console.error('getSkuCodeMap:', e.message);
    return [];
  }
}

/** Confirma (o corrige) el mapeo de un SKU. Se hace una vez y no se vuelve a preguntar. */
export async function upsertSkuCodeMap(sku, code, matchSource = 'manual', supplier = 'punto_cero') {
  const p = getPool();
  if (!p || !sku || !code) return false;
  try {
    await p.query(
      `INSERT INTO sku_code_map (sku, code, supplier, match_source, confirmed_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (sku, supplier) DO UPDATE SET code = EXCLUDED.code,
         match_source = EXCLUDED.match_source, confirmed_at = NOW()`,
      [sku, code, supplier, matchSource]
    );
    return true;
  } catch (e) {
    console.error('upsertSkuCodeMap:', e.message);
    return false;
  }
}

/** Borra el mapeo de un SKU (para rehacerlo). */
export async function deleteSkuCodeMap(sku) {
  const p = getPool();
  if (!p || !sku) return false;
  try {
    await p.query('DELETE FROM sku_code_map WHERE sku = $1', [sku]);
    return true;
  } catch (e) {
    console.error('deleteSkuCodeMap:', e.message);
    return false;
  }
}

/** Todos los mapeos PACK→código confirmados (sin los sacados a mano), gemelo de getSkuCodeMap. */
export async function getPackCodeMap(supplier = 'punto_cero') {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(
      `SELECT pack_id AS "packId", code, supplier, match_source AS "matchSource", confirmed_at AS "confirmedAt"
       FROM pack_code_map WHERE ($1::text IS NULL OR supplier = $1) AND match_source <> '${CODE_MAP_REMOVED}'`, [supplier]);
    return r.rows.map((row) => ({
      ...row,
      confirmedAt: row.confirmedAt ? new Date(row.confirmedAt).toISOString() : null,
    }));
  } catch (e) {
    console.error('getPackCodeMap:', e.message);
    return [];
  }
}

/** Confirma (o corrige) el mapeo de un pack. Se hace una vez y no se vuelve a preguntar. */
export async function upsertPackCodeMap(packId, code, matchSource = 'manual', supplier = 'punto_cero') {
  const p = getPool();
  if (!p || !packId || !code) return false;
  try {
    await p.query(
      `INSERT INTO pack_code_map (pack_id, code, supplier, match_source, confirmed_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (pack_id, supplier) DO UPDATE SET code = EXCLUDED.code,
         match_source = EXCLUDED.match_source, confirmed_at = NOW()`,
      [packId, code, supplier, matchSource]
    );
    return true;
  } catch (e) {
    console.error('upsertPackCodeMap:', e.message);
    return false;
  }
}

/** Borra el mapeo de un pack (para rehacerlo). */
export async function deletePackCodeMap(packId) {
  const p = getPool();
  if (!p || !packId) return false;
  try {
    await p.query('DELETE FROM pack_code_map WHERE pack_id = $1', [packId]);
    return true;
  } catch (e) {
    console.error('deletePackCodeMap:', e.message);
    return false;
  }
}

/**
 * Saca el código de un SKU / pack a mano dejando la marca CODE_MAP_REMOVED (código vacío), para que
 * el mapeo automático no lo vuelva a mapear. Mapear a mano después pisa la marca (upsert).
 */
export async function markSkuCodeRemoved(sku, supplier = 'punto_cero') {
  const p = getPool();
  if (!p || !sku) return false;
  try {
    await p.query(
      `INSERT INTO sku_code_map (sku, code, supplier, match_source, confirmed_at)
       VALUES ($1, '', $2, '${CODE_MAP_REMOVED}', NOW())
       ON CONFLICT (sku, supplier) DO UPDATE SET code = '', match_source = '${CODE_MAP_REMOVED}', confirmed_at = NOW()`,
      [sku, supplier]
    );
    return true;
  } catch (e) {
    console.error('markSkuCodeRemoved:', e.message);
    return false;
  }
}

export async function markPackCodeRemoved(packId, supplier = 'punto_cero') {
  const p = getPool();
  if (!p || !packId) return false;
  try {
    await p.query(
      `INSERT INTO pack_code_map (pack_id, code, supplier, match_source, confirmed_at)
       VALUES ($1, '', $2, '${CODE_MAP_REMOVED}', NOW())
       ON CONFLICT (pack_id, supplier) DO UPDATE SET code = '', match_source = '${CODE_MAP_REMOVED}', confirmed_at = NOW()`,
      [packId, supplier]
    );
    return true;
  } catch (e) {
    console.error('markPackCodeRemoved:', e.message);
    return false;
  }
}

/** Claves (`sku:<sku>` / `pack:<id>`) de lo que la usuaria sacó a mano: el mapeo automático no lo toca. */
export async function getRemovedCodeMapKeys(supplier = 'punto_cero') {
  const p = getPool();
  if (!p) return [];
  try {
    const [skus, packs] = await Promise.all([
      p.query(`SELECT sku FROM sku_code_map WHERE supplier = $1 AND match_source = '${CODE_MAP_REMOVED}'`, [supplier]),
      p.query(`SELECT pack_id FROM pack_code_map WHERE supplier = $1 AND match_source = '${CODE_MAP_REMOVED}'`, [supplier]),
    ]);
    return [...skus.rows.map((r) => `sku:${r.sku}`), ...packs.rows.map((r) => `pack:${r.pack_id}`)];
  } catch (e) {
    console.error('getRemovedCodeMapKeys:', e.message);
    return [];
  }
}

// ── Alertas de stock (fase 5) ─────────────────────────────────────────────────

const STOCK_ALERT_SELECT = `SELECT sku, threshold, product_label AS "productLabel", state,
  muted_until AS "mutedUntil", created_at AS "createdAt", updated_at AS "updatedAt" FROM stock_alerts`;

function mapStockAlert(row) {
  return {
    sku: row.sku,
    threshold: Number(row.threshold),
    productLabel: row.productLabel,
    state: row.state,
    mutedUntil: row.mutedUntil ? new Date(row.mutedUntil).toISOString() : null,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
  };
}

export async function listStockAlerts() {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(`${STOCK_ALERT_SELECT} ORDER BY updated_at DESC`);
    return r.rows.map(mapStockAlert);
  } catch (e) {
    console.error('listStockAlerts:', e.message);
    return [];
  }
}

export async function getStockAlert(sku) {
  const p = getPool();
  if (!p || !sku) return null;
  try {
    const r = await p.query(`${STOCK_ALERT_SELECT} WHERE sku = $1`, [sku]);
    return r.rows[0] ? mapStockAlert(r.rows[0]) : null;
  } catch (e) {
    console.error('getStockAlert:', e.message);
    return null;
  }
}

/**
 * Alta/edición de una regla. En un alta nueva arranca en 'ok' (default de la columna); en una
 * edición NO toca `state` a propósito, para que evaluateStockAlerts decida en la próxima pasada
 * si hay que notificar según el umbral nuevo, en vez de resetear a ciegas una regla ya disparada.
 */
export async function upsertStockAlert(sku, { threshold, productLabel } = {}) {
  const p = getPool();
  if (!p || !sku || !Number.isFinite(Number(threshold))) return false;
  try {
    await p.query(
      `INSERT INTO stock_alerts (sku, threshold, product_label, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (sku) DO UPDATE SET
         threshold = EXCLUDED.threshold, product_label = EXCLUDED.product_label, updated_at = NOW()`,
      [sku, Number(threshold), productLabel ?? null]
    );
    return true;
  } catch (e) {
    console.error('upsertStockAlert:', e.message);
    return false;
  }
}

/** Borra una regla (no toca el historial de notificaciones ni el pack del SKU). */
export async function deleteStockAlert(sku) {
  const p = getPool();
  if (!p || !sku) return false;
  try {
    await p.query('DELETE FROM stock_alerts WHERE sku = $1', [sku]);
    return true;
  } catch (e) {
    console.error('deleteStockAlert:', e.message);
    return false;
  }
}

/**
 * Cambia el estado de una regla. Con `expectedState`, el UPDATE es condicional (mismo patrón que
 * tryClaimOrderProcessing): solo un caller concurrente gana la transición, así dos evaluaciones en
 * simultáneo (ej. dos webhooks seguidos) no insertan la misma notificación dos veces.
 */
export async function setStockAlertState(sku, state, { expectedState } = {}) {
  const p = getPool();
  if (!p || !sku) return false;
  try {
    const params = [state, sku];
    let sql = 'UPDATE stock_alerts SET state = $1, updated_at = NOW() WHERE sku = $2';
    if (expectedState) {
      params.push(expectedState);
      sql += ' AND state = $3';
    }
    sql += ' RETURNING 1';
    const r = await p.query(sql, params);
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    console.error('setStockAlertState:', e.message);
    return false;
  }
}

/** "Silenciar N días": no dispara notificación aunque cruce el umbral, hasta esa fecha. */
export async function muteStockAlert(sku, days) {
  const p = getPool();
  if (!p || !sku) return false;
  const n = Math.max(1, Number(days) || 7);
  try {
    await p.query(
      `UPDATE stock_alerts SET muted_until = NOW() + ($1 * INTERVAL '1 day'), updated_at = NOW() WHERE sku = $2`,
      [n, sku]
    );
    return true;
  } catch (e) {
    console.error('muteStockAlert:', e.message);
    return false;
  }
}

const NOTIFICATION_SELECT = `SELECT id, sku, product_label AS "productLabel", threshold,
  stock_ml AS "stockMl", stock_tn AS "stockTn", stock_effective AS "stockEffective",
  read_at AS "readAt", created_at AS "createdAt" FROM stock_notifications`;

function mapNotification(row) {
  return {
    id: row.id,
    sku: row.sku,
    productLabel: row.productLabel,
    threshold: Number(row.threshold),
    stockMl: row.stockMl == null ? null : Number(row.stockMl),
    stockTn: row.stockTn == null ? null : Number(row.stockTn),
    stockEffective: Number(row.stockEffective),
    readAt: row.readAt ? new Date(row.readAt).toISOString() : null,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
  };
}

/** Inserta un aviso disparado. `stockEffective` es min(ML, TN) al momento del disparo. */
export async function insertStockNotification(row) {
  const p = getPool();
  if (!p || !row?.sku || row.stockEffective == null) return false;
  try {
    await p.query(
      `INSERT INTO stock_notifications (sku, product_label, threshold, stock_ml, stock_tn, stock_effective)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [row.sku, row.productLabel ?? null, row.threshold, row.stockMl ?? null, row.stockTn ?? null, row.stockEffective]
    );
    return true;
  } catch (e) {
    console.error('insertStockNotification:', e.message);
    return false;
  }
}

/** Bandeja de notificaciones, más reciente primero. */
export async function listStockNotifications({ unreadOnly = false, limit = 50, offset = 0 } = {}) {
  const p = getPool();
  if (!p) return { rows: [], total: 0 };
  try {
    const where = unreadOnly ? 'WHERE read_at IS NULL' : '';
    const countResult = await p.query(`SELECT COUNT(*)::int AS total FROM stock_notifications ${where}`);
    const r = await p.query(
      `${NOTIFICATION_SELECT} ${where} ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
      [Math.min(limit, 200), offset]
    );
    return { rows: r.rows.map(mapNotification), total: countResult.rows[0]?.total ?? 0 };
  } catch (e) {
    console.error('listStockNotifications:', e.message);
    return { rows: [], total: 0 };
  }
}

/** Para el contador de la campanita. */
export async function countUnreadNotifications() {
  const p = getPool();
  if (!p) return 0;
  try {
    const r = await p.query('SELECT COUNT(*)::int AS n FROM stock_notifications WHERE read_at IS NULL');
    return r.rows[0]?.n ?? 0;
  } catch (e) {
    console.error('countUnreadNotifications:', e.message);
    return 0;
  }
}

/** Marca leídas por id, o todas con `{ all: true }`. */
export async function markNotificationsRead({ ids, all = false } = {}) {
  const p = getPool();
  if (!p) return false;
  try {
    if (all) {
      await p.query('UPDATE stock_notifications SET read_at = NOW() WHERE read_at IS NULL');
    } else if (Array.isArray(ids) && ids.length) {
      await p.query(
        'UPDATE stock_notifications SET read_at = NOW() WHERE id = ANY($1::int[]) AND read_at IS NULL',
        [ids.map(Number)]
      );
    }
    return true;
  } catch (e) {
    console.error('markNotificationsRead:', e.message);
    return false;
  }
}

const RESTOCK_CUTOFF_KEY = 'stock_alerts_last_order_at';

/** Fecha desde la que cuenta "Para reponer" (null = sin cerrar nunca un pedido, cuenta desde el principio). */
export async function getRestockCutoff() {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query('SELECT value FROM sync_settings WHERE key = $1', [RESTOCK_CUTOFF_KEY]);
    return r.rows[0]?.value || null;
  } catch (e) {
    console.error('getRestockCutoff:', e.message);
    return null;
  }
}

/** "Marcar pedido como hecho": corta el período desde ahora (o desde el valor que se pase). */
export async function setRestockCutoff(iso = new Date().toISOString()) {
  const p = getPool();
  if (!p) return false;
  try {
    await p.query(
      `INSERT INTO sync_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2`,
      [RESTOCK_CUTOFF_KEY, iso]
    );
    return true;
  } catch (e) {
    console.error('setRestockCutoff:', e.message);
    return false;
  }
}

/** Overrides vigentes de "Para reponer" — `Map<'sku:XXX' | 'pack:N', qty>`. */
export async function listRestockOverrides() {
  const p = getPool();
  const map = new Map();
  if (!p) return map;
  try {
    const r = await p.query('SELECT target_type AS "targetType", target_id AS "targetId", qty FROM restock_order_overrides');
    for (const row of r.rows) map.set(`${row.targetType}:${row.targetId}`, Number(row.qty));
    return map;
  } catch (e) {
    console.error('listRestockOverrides:', e.message);
    return map;
  }
}

/** Guarda el ajuste manual de "a pedir" para un SKU o un pack; `qty: null` lo borra (vuelve al sugerido). */
export async function setRestockOverride(targetType, targetId, qty) {
  const p = getPool();
  if (!p) return false;
  try {
    if (qty == null) {
      await p.query('DELETE FROM restock_order_overrides WHERE target_type = $1 AND target_id = $2', [targetType, targetId]);
    } else {
      await p.query(
        `INSERT INTO restock_order_overrides (target_type, target_id, qty, updated_at) VALUES ($1, $2, $3, NOW())
         ON CONFLICT (target_type, target_id) DO UPDATE SET qty = $3, updated_at = NOW()`,
        [targetType, targetId, qty]
      );
    }
    return true;
  } catch (e) {
    console.error('setRestockOverride:', e.message);
    return false;
  }
}

/** Limpia todos los ajustes manuales — se llama al "Marcar pedido como hecho" (ver closeRestockPeriod). */
export async function clearRestockOverrides() {
  const p = getPool();
  if (!p) return false;
  try {
    await p.query('DELETE FROM restock_order_overrides');
    return true;
  } catch (e) {
    console.error('clearRestockOverrides:', e.message);
    return false;
  }
}

/** SKUs descartados de "Para reponer" a mano (ya repuesto, no va en el pedido) — Map<sku, dismissedAtISO>. */
export async function listRestockDismissed() {
  const p = getPool();
  const map = new Map();
  if (!p) return map;
  try {
    const r = await p.query('SELECT sku, dismissed_at AS "dismissedAt" FROM restock_dismissed');
    for (const row of r.rows) map.set(row.sku, new Date(row.dismissedAt).toISOString());
    return map;
  } catch (e) {
    console.error('listRestockDismissed:', e.message);
    return map;
  }
}

/** Descarta (o restaura) una fila de "Para reponer" a mano. */
export async function setRestockDismissed(sku, dismissed) {
  const p = getPool();
  if (!p) return false;
  try {
    if (dismissed) {
      await p.query(
        `INSERT INTO restock_dismissed (sku, dismissed_at) VALUES ($1, NOW())
         ON CONFLICT (sku) DO UPDATE SET dismissed_at = NOW()`,
        [sku]
      );
    } else {
      await p.query('DELETE FROM restock_dismissed WHERE sku = $1', [sku]);
    }
    return true;
  } catch (e) {
    console.error('setRestockDismissed:', e.message);
    return false;
  }
}

/** Limpia todos los descartes — se llama al "Marcar pedido como hecho" (mismo motivo que restock_order_overrides). */
export async function clearRestockDismissed() {
  const p = getPool();
  if (!p) return false;
  try {
    await p.query('DELETE FROM restock_dismissed');
    return true;
  } catch (e) {
    console.error('clearRestockDismissed:', e.message);
    return false;
  }
}

/**
 * Candidatos a reponer: una fila por SKU con el primer disparo desde `since`, cuántas veces avisó
 * y el último umbral/etiqueta vistos (por si cambiaron entre medio). `since` en `null` trae todo
 * el historial (período "Todo").
 */
export async function listRestockCandidates(since) {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(
      `SELECT sku,
              (array_agg(product_label ORDER BY created_at DESC))[1] AS "productLabel",
              MIN(created_at) AS "firstTriggeredAt",
              MAX(created_at) AS "lastTriggeredAt",
              COUNT(*)::int AS "timesTriggered",
              (array_agg(threshold ORDER BY created_at DESC))[1] AS "threshold"
       FROM stock_notifications
       WHERE created_at >= $1
       GROUP BY sku
       ORDER BY "firstTriggeredAt" ASC`,
      [since || new Date(0).toISOString()]
    );
    return r.rows.map((row) => ({
      sku: row.sku,
      productLabel: row.productLabel,
      firstTriggeredAt: row.firstTriggeredAt ? new Date(row.firstTriggeredAt).toISOString() : null,
      lastTriggeredAt: row.lastTriggeredAt ? new Date(row.lastTriggeredAt).toISOString() : null,
      timesTriggered: row.timesTriggered,
      threshold: Number(row.threshold),
    }));
  } catch (e) {
    console.error('listRestockCandidates:', e.message);
    return [];
  }
}

// ── Packs: la unidad de compra al proveedor (fase 5) ──────────────────────────

/** Todos los packs, con la lista de SKUs que agrupa cada uno. */
export async function listPacks() {
  const p = getPool();
  if (!p) return [];
  try {
    const packs = await p.query(
      `SELECT id, name, sku, unit_count AS "unitCount", mode, created_at AS "createdAt", updated_at AS "updatedAt"
       FROM product_packs ORDER BY name ASC`
    );
    const skuRows = await p.query('SELECT sku, pack_id AS "packId" FROM pack_skus');
    const bySku = new Map();
    for (const row of skuRows.rows) {
      if (!bySku.has(row.packId)) bySku.set(row.packId, []);
      bySku.get(row.packId).push(row.sku);
    }
    return packs.rows.map((row) => ({
      id: row.id,
      name: row.name,
      sku: row.sku || null,
      unitCount: Number(row.unitCount),
      mode: row.mode,
      skus: bySku.get(row.id) || [],
      createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
      updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
    }));
  } catch (e) {
    console.error('listPacks:', e.message);
    return [];
  }
}

/** Alta/edición de un pack. Sin `id`, crea uno nuevo y devuelve su id (o `null` si falló). `sku` es opcional (el código propio del pack, distinto del de sus modelos). */
export async function upsertPack({ id, name, unitCount, mode, sku } = {}) {
  const p = getPool();
  if (!p || !name) return null;
  const units = Math.max(1, Number(unitCount) || 8);
  const packMode = mode === 'single' ? 'single' : 'assorted';
  const packSku = sku && String(sku).trim() ? String(sku).trim() : null;
  try {
    if (id) {
      const r = await p.query(
        `UPDATE product_packs SET name = $1, unit_count = $2, mode = $3, sku = $4, updated_at = NOW()
         WHERE id = $5 RETURNING id`,
        [name, units, packMode, packSku, id]
      );
      return r.rows[0]?.id ?? null;
    }
    const r = await p.query(
      `INSERT INTO product_packs (name, unit_count, mode, sku) VALUES ($1, $2, $3, $4) RETURNING id`,
      [name, units, packMode, packSku]
    );
    return r.rows[0]?.id ?? null;
  } catch (e) {
    console.error('upsertPack:', e.message);
    return null;
  }
}

/** Borra un pack; sus SKUs quedan "sin pack" (ON DELETE CASCADE en pack_skus). No toca reglas ni historial. */
export async function deletePack(id) {
  const p = getPool();
  if (!p || !id) return false;
  try {
    await p.query('DELETE FROM product_packs WHERE id = $1', [id]);
    return true;
  } catch (e) {
    console.error('deletePack:', e.message);
    return false;
  }
}

/** Mueve un SKU a un pack, o lo saca si `packId` es `null`. */
export async function setSkuPack(sku, packId) {
  const p = getPool();
  if (!p || !sku) return false;
  try {
    if (packId == null) {
      await p.query('DELETE FROM pack_skus WHERE sku = $1', [sku]);
    } else {
      await p.query(
        `INSERT INTO pack_skus (sku, pack_id) VALUES ($1, $2)
         ON CONFLICT (sku) DO UPDATE SET pack_id = EXCLUDED.pack_id`,
        [sku, packId]
      );
    }
    return true;
  } catch (e) {
    console.error('setSkuPack:', e.message);
    return false;
  }
}

// ── Depósito Marañón ──────────────────────────────────────────────────────

const DEPOSITO_SELECT = `SELECT id, sku, label, item_type AS "itemType", quantity, unit, notes,
  created_at AS "createdAt", updated_at AS "updatedAt" FROM deposito_stock`;

function mapDepositoItem(row) {
  return {
    id: row.id,
    sku: row.sku,
    label: row.label,
    itemType: row.itemType,
    quantity: Number(row.quantity),
    unit: row.unit,
    notes: row.notes,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
  };
}

/** Map<sku, cantidad> del stock de depósito Marañón, sumando filas 'producto' del mismo SKU (para "Para reponer"). */
export async function getDepositoStockBySku() {
  const p = getPool();
  const map = new Map();
  if (!p) return map;
  try {
    const r = await p.query(
      `SELECT sku, SUM(quantity)::int AS qty FROM deposito_stock
       WHERE item_type = 'producto' AND sku IS NOT NULL GROUP BY sku`
    );
    for (const row of r.rows) map.set(row.sku, row.qty);
    return map;
  } catch (e) {
    console.error('getDepositoStockBySku:', e.message);
    return map;
  }
}

/** Todo el stock de depósito, productos primero. */
export async function getDepositoItems() {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(`${DEPOSITO_SELECT} ORDER BY item_type, label`);
    return r.rows.map(mapDepositoItem);
  } catch (e) {
    console.error('getDepositoItems:', e.message);
    return [];
  }
}

const DEPOSITO_RETURNING = `RETURNING id, sku, label, item_type AS "itemType", quantity, unit, notes,
  created_at AS "createdAt", updated_at AS "updatedAt"`;

/**
 * Corre `fn(client)` en una transacción: el cambio de la fila y su movimiento en el historial
 * quedan juntos o no queda ninguno.
 */
async function withDepositoTx(name, fn, fallback) {
  const p = getPool();
  if (!p) return fallback;
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(`${name}:`, e.message);
    return fallback;
  } finally {
    client.release();
  }
}

// ── Cambio de SKU: se propaga a todo el hub ─────────────────────────────────
// Lo que el hub guarda por SKU con clave única: si el SKU nuevo ya tiene la fila, gana la suya y la
// del viejo se descarta (queda en sku_renames.discarded_json). `keys` = el resto de la clave.
const SKU_KEYED_TABLES = [
  { table: 'product_costs', col: 'sku', keys: [] },
  { table: 'price_overrides', col: 'sku', keys: ['channel'] },
  { table: 'sku_code_map', col: 'sku', keys: ['supplier'] },
  { table: 'stock_alerts', col: 'sku', keys: [] },
  { table: 'pack_skus', col: 'sku', keys: [] },
  { table: 'product_suppliers', col: 'target_id', keys: ['supplier_key'], filter: "target_type = 'sku'" },
  { table: 'restock_order_overrides', col: 'target_id', keys: [], filter: "target_type = 'sku'" },
  { table: 'restock_dismissed', col: 'sku', keys: [] },
];
// Sin clave única (filas del depósito e historial): se pasan todas al SKU nuevo. product_packs.sku
// NO va: es el código del proveedor para el pack, no un SKU de canal.
const SKU_PLAIN_TABLES = [
  'deposito_stock', 'sync_audit', 'price_audit', 'stock_notifications', 'sync_pending_returns',
  'ml_sales_items', 'price_apply_items', 'supplier_order_lines',
];

/**
 * Pasa todo lo que el hub tiene en el SKU `from` al SKU `to`, en una transacción. Idempotente:
 * correrlo de nuevo no encuentra nada en `from`. Devuelve `{ moved, discarded }` por tabla, o
 * `null` si no hay base o falló (se loguea; el cambio de SKU en el canal ya está hecho igual).
 */
export async function renameSkuEverywhere(from, to, source = null) {
  const a = String(from || '').trim();
  const b = String(to || '').trim();
  if (!a || !b || a === b) return null;
  return withDepositoTx('renameSkuEverywhere', async (client) => {
    const moved = {};
    const discarded = {};
    for (const { table, col, keys, filter } of SKU_KEYED_TABLES) {
      const f = filter ? ` AND ${filter}` : '';
      const f2 = filter ? ` AND ${filter.replace(/(\w+) =/, 't2.$1 =')}` : '';
      const sameKey = keys.map((k) => ` AND t2.${k} = ${table}.${k}`).join('');
      const up = await client.query(
        `UPDATE ${table} SET ${col} = $2
          WHERE ${col} = $1${f}
            AND NOT EXISTS (SELECT 1 FROM ${table} t2 WHERE t2.${col} = $2${f2}${sameKey})`,
        [a, b]
      );
      if (up.rowCount) moved[table] = up.rowCount;
      const del = await client.query(`DELETE FROM ${table} WHERE ${col} = $1${f} RETURNING *`, [a]);
      if (del.rowCount) discarded[table] = del.rows;
    }
    for (const table of SKU_PLAIN_TABLES) {
      const up = await client.query(`UPDATE ${table} SET sku = $2 WHERE sku = $1`, [a, b]);
      if (up.rowCount) moved[table] = up.rowCount;
    }
    if (Object.keys(moved).length || Object.keys(discarded).length) {
      await client.query(
        `INSERT INTO sku_renames (from_sku, to_sku, source, moved_json, discarded_json) VALUES ($1, $2, $3, $4, $5)`,
        [a, b, source, JSON.stringify(moved), Object.keys(discarded).length ? JSON.stringify(discarded) : null]
      );
    }
    return { moved, discarded };
  }, null);
}

async function insertDepositoMovement(client, item, kind, delta, actor) {
  await client.query(
    `INSERT INTO deposito_movements (item_id, kind, delta, quantity_after, label, unit, actor)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [item.id, kind, delta, item.quantity, item.label, item.unit, actor || null]
  );
}

/**
 * Alta de una fila de depósito (producto vinculado a un SKU o insumo de embalaje). Un producto en 0
 * no se lista (`GET /api/deposito`), así que volver a darlo de alta reusa esa fila en vez de dejar
 * una segunda escondida con el mismo SKU: el historial sigue en una sola fila.
 */
export async function createDepositoItem(data = {}, actor = null) {
  return withDepositoTx('createDepositoItem', async (client) => {
    const quantity = Number.isFinite(Number(data.quantity)) ? Number(data.quantity) : 0;
    if ((data.itemType || 'producto') === 'producto' && data.sku) {
      const empty = await client.query(
        `SELECT id FROM deposito_stock WHERE sku = $1 AND item_type = 'producto' AND quantity <= 0
         ORDER BY updated_at DESC LIMIT 1 FOR UPDATE`,
        [data.sku]
      );
      if (empty.rows[0]) {
        const u = await client.query(
          `UPDATE deposito_stock SET label = $2, quantity = $3, unit = $4, notes = $5, updated_at = NOW()
           WHERE id = $1 ${DEPOSITO_RETURNING}`,
          [empty.rows[0].id, data.label, quantity, data.unit || 'unidades', data.notes || null]
        );
        const item = mapDepositoItem(u.rows[0]);
        if (item.quantity !== 0) await insertDepositoMovement(client, item, 'alta', item.quantity, actor);
        return item;
      }
    }
    const r = await client.query(
      `INSERT INTO deposito_stock (sku, label, item_type, quantity, unit, notes)
       VALUES ($1, $2, $3, $4, $5, $6) ${DEPOSITO_RETURNING}`,
      [
        data.sku || null, data.label, data.itemType || 'producto', quantity,
        data.unit || 'unidades', data.notes || null,
      ]
    );
    const item = mapDepositoItem(r.rows[0]);
    await insertDepositoMovement(client, item, 'alta', item.quantity, actor);
    return item;
  }, null);
}

/**
 * Edición de una fila existente (pisa sku/label/tipo/unidad/notas y opcionalmente la cantidad).
 * Solo deja movimiento si la cantidad cambió: renombrar o cambiar la nota no es un movimiento de stock.
 */
export async function updateDepositoItem(id, data = {}, actor = null) {
  return withDepositoTx('updateDepositoItem', async (client) => {
    const prev = await client.query('SELECT quantity FROM deposito_stock WHERE id = $1 FOR UPDATE', [id]);
    if (!prev.rows[0]) return null;
    const r = await client.query(
      `UPDATE deposito_stock SET
         sku = $2, label = $3, item_type = $4, unit = $5, notes = $6,
         quantity = COALESCE($7, quantity), updated_at = NOW()
       WHERE id = $1 ${DEPOSITO_RETURNING}`,
      [
        id, data.sku || null, data.label, data.itemType || 'producto', data.unit || 'unidades',
        data.notes || null, Number.isFinite(Number(data.quantity)) ? Number(data.quantity) : null,
      ]
    );
    const item = mapDepositoItem(r.rows[0]);
    const delta = item.quantity - Number(prev.rows[0].quantity);
    if (delta !== 0) await insertDepositoMovement(client, item, 'edicion', delta, actor);
    return item;
  }, null);
}

/**
 * Suma (o resta, con delta negativo) a la cantidad. Nunca deja la cantidad por debajo de 0; el
 * movimiento registra lo que realmente cambió (restar 5 con 3 en stock queda como −3).
 */
export async function adjustDepositoQuantity(id, delta, actor = null) {
  return withDepositoTx('adjustDepositoQuantity', async (client) => {
    const prev = await client.query('SELECT quantity FROM deposito_stock WHERE id = $1 FOR UPDATE', [id]);
    if (!prev.rows[0]) return null;
    const r = await client.query(
      `UPDATE deposito_stock SET quantity = GREATEST(quantity + $2, 0), updated_at = NOW()
       WHERE id = $1 ${DEPOSITO_RETURNING}`,
      [id, Number(delta) || 0]
    );
    const item = mapDepositoItem(r.rows[0]);
    const real = item.quantity - Number(prev.rows[0].quantity);
    if (real !== 0) await insertDepositoMovement(client, item, 'ajuste', real, actor);
    return item;
  }, null);
}

/** Borra una fila de depósito (su historial queda, con un movimiento de baja al final). */
export async function deleteDepositoItem(id, actor = null) {
  return withDepositoTx('deleteDepositoItem', async (client) => {
    const r = await client.query(
      `DELETE FROM deposito_stock WHERE id = $1 RETURNING id, label, unit, quantity`,
      [id]
    );
    const row = r.rows[0];
    if (!row) return false;
    await insertDepositoMovement(client, { ...row, quantity: 0 }, 'baja', -Number(row.quantity), actor);
    return true;
  }, false);
}

/** Historial de una fila del depósito, del más nuevo al más viejo. */
export async function getDepositoMovements(itemId, limit = 100) {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(
      `SELECT id, item_id AS "itemId", kind, delta, quantity_after AS "quantityAfter",
         label, unit, actor, created_at AS "createdAt"
       FROM deposito_movements WHERE item_id = $1
       ORDER BY created_at DESC, id DESC LIMIT $2`,
      [itemId, limit]
    );
    return r.rows.map((row) => ({
      ...row,
      delta: Number(row.delta),
      quantityAfter: Number(row.quantityAfter),
      createdAt: new Date(row.createdAt).toISOString(),
    }));
  } catch (e) {
    console.error('getDepositoMovements:', e.message);
    return [];
  }
}

// ── Usuarios del hub ──────────────────────────────────────────────────────

// password_hash a propósito fuera de este SELECT: solo getAppUserByUsername (login) lo trae.
const APP_USER_SELECT = `SELECT id, username, display_name AS "displayName", activo, role,
  token_version AS "tokenVersion", last_login_at AS "lastLoginAt",
  created_at AS "createdAt", updated_at AS "updatedAt" FROM app_users`;

function mapAppUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.displayName,
    activo: row.activo,
    role: row.role || 'admin',
    tokenVersion: Number(row.tokenVersion),
    lastLoginAt: row.lastLoginAt ? new Date(row.lastLoginAt).toISOString() : null,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
  };
}

/** Todos los usuarios del hub (sin password_hash), para el panel de administración. */
export async function getAppUsers() {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(`${APP_USER_SELECT} ORDER BY username`);
    return r.rows.map(mapAppUser);
  } catch (e) {
    console.error('getAppUsers:', e.message);
    return [];
  }
}

/** Usuario por id, sin password_hash (para el panel / requireAuth). */
export async function getAppUserById(id) {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query(`${APP_USER_SELECT} WHERE id = $1`, [id]);
    return mapAppUser(r.rows[0]);
  } catch (e) {
    console.error('getAppUserById:', e.message);
    return null;
  }
}

/**
 * Usuario por nombre de usuario (case-insensitive), CON password_hash. Uso exclusivo del login —
 * en cualquier otro lugar hay que usar getAppUserById/getAppUsers, que no exponen el hash.
 */
export async function getAppUserByUsername(username) {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query(
      `SELECT id, username, password_hash AS "passwordHash", display_name AS "displayName", activo, role,
         token_version AS "tokenVersion", last_login_at AS "lastLoginAt",
         created_at AS "createdAt", updated_at AS "updatedAt"
       FROM app_users WHERE LOWER(username) = LOWER($1)`,
      [String(username || '').trim()]
    );
    const row = r.rows[0];
    if (!row) return null;
    return { ...mapAppUser(row), passwordHash: row.passwordHash };
  } catch (e) {
    console.error('getAppUserByUsername:', e.message);
    return null;
  }
}

/** Cuántos usuarios activos hay — para no permitir dejar el hub sin ningún usuario que pueda entrar. */
export async function countActiveAppUsers() {
  const p = getPool();
  if (!p) return 0;
  try {
    const r = await p.query(`SELECT COUNT(*)::int AS n FROM app_users WHERE activo`);
    return r.rows[0]?.n ?? 0;
  } catch (e) {
    console.error('countActiveAppUsers:', e.message);
    return 0;
  }
}

/** Cuántos admins activos hay — el hub nunca puede quedar sin nadie que pueda administrarlo. */
export async function countActiveAdmins() {
  const p = getPool();
  if (!p) return 0;
  try {
    const r = await p.query(`SELECT COUNT(*)::int AS n FROM app_users WHERE activo AND role = 'admin'`);
    return r.rows[0]?.n ?? 0;
  } catch (e) {
    console.error('countActiveAdmins:', e.message);
    return 0;
  }
}

/** Alta de un usuario. `passwordHash` ya viene hasheado (ver lib/authTokens.js). */
export async function createAppUser({ username, passwordHash, displayName, role = 'lectura' }) {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query(
      `INSERT INTO app_users (username, password_hash, display_name, role) VALUES ($1, $2, $3, $4) RETURNING id`,
      [String(username).trim(), passwordHash, displayName || null, role]
    );
    return getAppUserById(r.rows[0].id);
  } catch (e) {
    console.error('createAppUser:', e.message);
    return null;
  }
}

/**
 * Edición de un usuario. `passwordHash` y `role` son opcionales (null/undefined = no tocarlos).
 * Si viene `activo: false` o `passwordHash`, el caller debe además llamar bumpAppUserTokenVersion
 * para que los tokens ya emitidos dejen de valer — esta función no lo hace sola.
 */
export async function updateAppUser(id, { username, displayName, activo, passwordHash, role }) {
  const p = getPool();
  if (!p) return null;
  try {
    await p.query(
      `UPDATE app_users SET
         username = $2, display_name = $3, activo = $4,
         password_hash = COALESCE($5, password_hash), role = COALESCE($6, role), updated_at = NOW()
       WHERE id = $1`,
      [id, String(username).trim(), displayName || null, !!activo, passwordHash || null, role || null]
    );
    return getAppUserById(id);
  } catch (e) {
    console.error('updateAppUser:', e.message);
    return null;
  }
}

/** Borra un usuario definitivamente. */
export async function deleteAppUser(id) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query('DELETE FROM app_users WHERE id = $1', [id]);
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    console.error('deleteAppUser:', e.message);
    return false;
  }
}

/** Sube token_version en 1: invalida todos los tokens ya emitidos para este usuario. */
export async function bumpAppUserTokenVersion(id) {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query(
      `UPDATE app_users SET token_version = token_version + 1, updated_at = NOW()
       WHERE id = $1 RETURNING token_version AS "tokenVersion"`,
      [id]
    );
    return r.rows[0] ? Number(r.rows[0].tokenVersion) : null;
  } catch (e) {
    console.error('bumpAppUserTokenVersion:', e.message);
    return null;
  }
}

/** Registra el login. No crítico: si falla, no rompe el login. */
export async function touchAppUserLastLogin(id) {
  const p = getPool();
  if (!p) return;
  try {
    await p.query('UPDATE app_users SET last_login_at = NOW() WHERE id = $1', [id]);
  } catch (e) {
    console.error('touchAppUserLastLogin:', e.message);
  }
}

// ── Ventas de ML por provincia (dashboard /ventas) ────────────────────────────

/** Estado de la sync de ventas (para el botón "Actualizar" y la barra de progreso). Mismo patrón
 *  que getAnalysisSnapshot/setAnalysisSnapshot: una key en sync_settings con JSON adentro. */
export async function getSalesSyncState() {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query('SELECT value FROM sync_settings WHERE key = $1', [SALES_SYNC_STATE_KEY]);
    if (!r.rows?.length) return null;
    const raw = r.rows[0].value;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
}

export async function setSalesSyncState(state) {
  const p = getPool();
  if (!p) return;
  try {
    await p.query(
      `INSERT INTO sync_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2`,
      [SALES_SYNC_STATE_KEY, JSON.stringify(state)]
    );
  } catch (e) {
    console.error('setSalesSyncState:', e.message);
  }
}

/**
 * Guarda (o actualiza) una venta y sus ítems en una transacción. Es la unidad que usan las tres
 * capas de sincronización (webhook, barrido diario, backfill inicial) — todas terminan acá.
 * `order_id` es la clave: un UPSERT hace que reprocesar una orden ya guardada (porque cambió de
 * estado) sea seguro, y borrar+reinsertar los ítems evita arrastrar líneas viejas si la orden se
 * editó.
 */
export async function upsertSale(orderRow, items = []) {
  const p = getPool();
  if (!p) return false;
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO ml_sales_orders (
         order_id, pack_id, date_created, date_closed, ml_status, computed_status, exclusion_reason,
         shipment_id, shipment_status, shipment_substatus, state_id, state_name, city_name,
         items_amount, shipping_cost, total_amount, paid_amount, ml_fees, units, buyer_nickname, synced_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,NOW())
       ON CONFLICT (order_id) DO UPDATE SET
         pack_id = $2, date_created = $3, date_closed = $4, ml_status = $5, computed_status = $6,
         exclusion_reason = $7, shipment_id = $8, shipment_status = $9, shipment_substatus = $10,
         state_id = $11, state_name = $12, city_name = $13, items_amount = $14, shipping_cost = $15,
         total_amount = $16, paid_amount = $17, ml_fees = $18, units = $19, buyer_nickname = $20,
         synced_at = NOW()`,
      [
        orderRow.orderId, orderRow.packId ?? null, orderRow.dateCreated, orderRow.dateClosed ?? null,
        orderRow.mlStatus, orderRow.computedStatus, orderRow.exclusionReason ?? null,
        orderRow.shipmentId ?? null, orderRow.shipmentStatus ?? null, orderRow.shipmentSubstatus ?? null,
        orderRow.stateId ?? null, orderRow.stateName ?? null, orderRow.cityName ?? null,
        orderRow.itemsAmount ?? 0, orderRow.shippingCost ?? null, orderRow.totalAmount ?? null,
        orderRow.paidAmount ?? null, orderRow.mlFees ?? null, orderRow.units ?? 0, orderRow.buyerNickname ?? null,
      ]
    );
    await client.query('DELETE FROM ml_sales_items WHERE order_id = $1', [orderRow.orderId]);
    for (const it of items) {
      await client.query(
        `INSERT INTO ml_sales_items (order_id, item_id, variation_id, sku, title, quantity, unit_price, sale_fee)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [orderRow.orderId, it.itemId ?? null, it.variationId ?? null, it.sku ?? null, it.title ?? null,
         it.quantity, it.unitPrice, it.saleFee ?? null]
      );
    }
    await client.query('COMMIT');
    return true;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('upsertSale:', e.message);
    return false;
  } finally {
    client.release();
  }
}

/** Una venta ya guardada, para que el barrido decida si hace falta releer el envío. */
export async function getSaleByOrderId(orderId) {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query(
      `SELECT order_id AS "orderId", date_created AS "dateCreated", ml_status AS "mlStatus",
              computed_status AS "computedStatus", state_name AS "stateName"
       FROM ml_sales_orders WHERE order_id = $1`,
      [orderId]
    );
    return r.rows[0] ?? null;
  } catch (e) {
    console.error('getSaleByOrderId:', e.message);
    return null;
  }
}

/** Filas crudas para el informe: todas las órdenes con date_created dentro del rango (incluye
 *  todos los computed_status — quien agrega decide qué hacer con cada uno). */
export async function getSalesOrdersForReport(fromISO, toISO) {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(
      `SELECT order_id AS "orderId", pack_id AS "packId", date_created AS "dateCreated",
              computed_status AS "computedStatus", exclusion_reason AS "exclusionReason",
              state_name AS "stateName", items_amount AS "itemsAmount", units
       FROM ml_sales_orders
       WHERE date_created >= $1 AND date_created <= $2
       ORDER BY date_created ASC`,
      [fromISO, toISO]
    );
    return r.rows.map((row) => ({ ...row, itemsAmount: Number(row.itemsAmount), units: Number(row.units) }));
  } catch (e) {
    console.error('getSalesOrdersForReport:', e.message);
    return [];
  }
}

/** Top SKUs por facturación en el período (solo ventas facturadas). */
export async function getTopProductsForReport(fromISO, toISO, limit = 10) {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(
      `SELECT i.sku AS sku, MAX(i.title) AS title, SUM(i.quantity)::int AS units,
              SUM(i.quantity * i.unit_price) AS amount
       FROM ml_sales_items i
       JOIN ml_sales_orders o ON o.order_id = i.order_id
       WHERE o.computed_status = 'facturada' AND o.date_created >= $1 AND o.date_created <= $2
         AND i.sku IS NOT NULL
       GROUP BY i.sku
       ORDER BY amount DESC
       LIMIT $3`,
      [fromISO, toISO, limit]
    );
    return r.rows.map((row) => ({ ...row, units: Number(row.units), amount: Number(row.amount) }));
  } catch (e) {
    console.error('getTopProductsForReport:', e.message);
    return [];
  }
}

/** Facturado por día en el período (solo ventas facturadas) — para el gráfico de evolución diaria. */
export async function getDailySalesForReport(fromISO, toISO) {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(
      `SELECT date_trunc('day', date_created) AS day, SUM(items_amount) AS amount
       FROM ml_sales_orders
       WHERE computed_status = 'facturada' AND date_created >= $1 AND date_created <= $2
       GROUP BY day
       ORDER BY day ASC`,
      [fromISO, toISO]
    );
    return r.rows.map((row) => ({ day: new Date(row.day).toISOString(), amount: Number(row.amount) }));
  } catch (e) {
    console.error('getDailySalesForReport:', e.message);
    return [];
  }
}

/** Cambia solo el computed_status/exclusion_reason de una venta ya guardada (no toca sus ítems). */
export async function updateSaleStatus(orderId, computedStatus, exclusionReason = null) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(
      `UPDATE ml_sales_orders SET computed_status = $2, exclusion_reason = $3, synced_at = NOW()
       WHERE order_id = $1`,
      [String(orderId), computedStatus, exclusionReason]
    );
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    console.error('updateSaleStatus:', e.message);
    return false;
  }
}

/* ══════════════════ Crear producto: borradores + publicación en background ══════════════════
 * Ver product_drafts/product_publish_jobs/product_publish_units en initDb() y
 * services/publishWorker.js. El patrón de lock-con-latido es el mismo que ml_pending_tasks
 * (MLTASK_HEARTBEAT_MS/MLTASK_STALE_LOCK_MS más arriba), con un umbral más largo porque publicar
 * puede tardar varios minutos (varias variantes, dos canales, subida de fotos).
 */

/** Crea un borrador nuevo. `id` lo genera el caller (uuid). */
export async function createProductDraft({ id, name, sku, draftJson }) {
  const p = getPool();
  if (!p) return null;
  try {
    await p.query(
      `INSERT INTO product_drafts (id, name, sku, draft_json) VALUES ($1, $2, $3, $4)`,
      [id, name || null, sku || null, draftJson]
    );
    return id;
  } catch (e) {
    console.error('createProductDraft:', e.message);
    return null;
  }
}

/** Guarda cambios de un borrador ya existente (autosave). No toca `status`. */
export async function updateProductDraft(id, { name, sku, draftJson }) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(
      `UPDATE product_drafts SET name = $2, sku = $3, draft_json = $4, updated_at = NOW() WHERE id = $1`,
      [id, name || null, sku || null, draftJson]
    );
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    console.error('updateProductDraft:', e.message);
    return false;
  }
}

/** Cambia solo el `status` del borrador (draft|publishing|published|partial|error). */
export async function setProductDraftStatus(id, status) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(`UPDATE product_drafts SET status = $2, updated_at = NOW() WHERE id = $1`, [id, status]);
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    console.error('setProductDraftStatus:', e.message);
    return false;
  }
}

/** Un borrador por id, con `draft` ya parseado. null si no existe. */
export async function getProductDraft(id) {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query(
      `SELECT id, name, sku, draft_json AS "draftJson", status, created_at AS "createdAt", updated_at AS "updatedAt"
       FROM product_drafts WHERE id = $1`,
      [id]
    );
    const row = r.rows[0];
    return row ? { ...row, draft: JSON.parse(row.draftJson) } : null;
  } catch (e) {
    console.error('getProductDraft:', e.message);
    return null;
  }
}

/** Lista los borradores (sin el `draft_json` completo — pesado para una lista), más recientes primero. */
export async function listProductDrafts(limit = 50) {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(
      `SELECT id, name, sku, status, created_at AS "createdAt", updated_at AS "updatedAt"
       FROM product_drafts ORDER BY updated_at DESC LIMIT $1`,
      [Math.min(limit, 200)]
    );
    return r.rows;
  } catch (e) {
    console.error('listProductDrafts:', e.message);
    return [];
  }
}

/** Borra un borrador (y en cascada sus jobs/unidades — ON DELETE CASCADE). */
export async function deleteProductDraft(id) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(`DELETE FROM product_drafts WHERE id = $1`, [id]);
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    console.error('deleteProductDraft:', e.message);
    return false;
  }
}

/** Encola un job de publicación (`id` lo genera el caller). `channels`: 'ml', 'tn' o 'ml,tn'. */
export async function createPublishJob({ id, draftId = null, channels, payloadJson, kind = 'create', editId = null, productName = null, productSku = null }) {
  const p = getPool();
  if (!p) return null;
  try {
    await p.query(
      // `$5` repite el draftId a propósito: reusar `$2` como valor de columna y en la subconsulta
      // hace que Postgres deduzca dos tipos distintos (mismo bug que tuvo finishPublishJob).
      `INSERT INTO product_publish_jobs (id, draft_id, channels, payload_json, product_name, product_sku, kind, edit_id)
       SELECT $1, $2, $3, $4, COALESCE(d.name, $6), COALESCE(d.sku, $7), $8, $9
       FROM (SELECT 1) one LEFT JOIN product_drafts d ON d.id = $5`,
      [id, draftId, channels, payloadJson, draftId, productName, productSku, kind, editId]
    );
    wakeQueue('publish');
    return id;
  } catch (e) {
    console.error('createPublishJob:', e.message);
    return null;
  }
}

/**
 * Umbral de lock vencido para un job de publicación. Más largo que el de `ml_pending_tasks`
 * (2 min): publicar de verdad puede tardar varios minutos con muchas variantes y dos canales, y un
 * umbral corto reclamaría un job que sigue vivo y trabajando — duplicando publicaciones reales.
 */
export const PUBLISH_JOB_HEARTBEAT_MS = 30_000;
export const PUBLISH_JOB_STALE_LOCK_MS = 10 * PUBLISH_JOB_HEARTBEAT_MS; // 5 min
/**
 * Cuánto tiene que estar QUIETO el fan-out (ninguna unidad tocada) para dar por terminado un job
 * cuyas unidades están todas en estado terminal, sin esperar a que venza el lock. Ver
 * `reconcileStalePublishJobs`.
 */
export const PUBLISH_JOB_SETTLE_MS = 30_000;

/** Reclama el próximo job listo para procesar (mismo patrón que claimNextMlTask). */
export async function claimNextPublishJob() {
  const p = getPool();
  if (!p) return null;
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `SELECT id, draft_id AS "draftId", channels, payload_json AS "payloadJson", attempts, status
       FROM product_publish_jobs
       WHERE (
               (status = 'pending' AND attempts < 5)
               OR (status = 'processing' AND attempts < 5
                   AND locked_at IS NOT NULL AND locked_at < NOW() - ($1::int * INTERVAL '1 millisecond'))
             )
       ORDER BY created_at ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED`,
      [PUBLISH_JOB_STALE_LOCK_MS]
    );
    const job = r.rows[0];
    if (!job) { await client.query('COMMIT'); return null; }
    const reclaimed = job.status === 'processing';
    await client.query(
      `UPDATE product_publish_jobs
       SET status = 'processing', locked_at = NOW(), updated_at = NOW(),
           attempts = attempts + $2,
           last_error = CASE WHEN $2 = 1 THEN 'Recuperado: el worker anterior se cortó a mitad de la publicación' ELSE last_error END
       WHERE id = $1`,
      [job.id, reclaimed ? 1 : 0]
    );
    await client.query('COMMIT');
    if (reclaimed) {
      console.warn(`[PublishQueue] Job ${job.id} recuperado: lock vencido, el worker anterior no terminó.`);
    }
    const { status, ...claimed } = job;
    return { ...claimed, attempts: job.attempts + (reclaimed ? 1 : 0) };
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('claimNextPublishJob:', e.message);
    return null;
  } finally {
    client.release();
  }
}

/** Latido del worker sobre el job que está procesando (ver claimNextMlTask/touchMlTaskLock). */
export async function touchPublishJobLock(jobId) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(
      `UPDATE product_publish_jobs SET locked_at = NOW() WHERE id = $1 AND status = 'processing'`,
      [jobId]
    );
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    console.error('touchPublishJobLock:', e.message);
    return false;
  }
}

/** Marca un job como done/failed. Sin backoff con tiempo (a diferencia de ml_pending_tasks): el
 *  reintento de un job de publicación lo dispara la usuaria a mano, no un timer.
 *  `AND status <> 'cancelled'`: si la usuaria canceló mientras el worker todavía estaba creando
 *  unidades, el `finishPublishJob` del final NO debe revivir el job a done/error. */
export async function finishPublishJob(jobId, status, errorMsg = null) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(
      // `$1::text` en los dos usos: sin el cast, `SET status = $1` deduce varchar(16) (el tipo de
      // la columna) y `$1 IN (...)` deduce text — Postgres no unifica los dos y rechaza la query
      // entera con "inconsistent types deduced for parameter $1" (reproducido y confirmado contra
      // Postgres real). Bug histórico: nunca se pudo cerrar NINGÚN job por este camino.
      `UPDATE product_publish_jobs
       SET status = $1::text, last_error = $2, locked_at = NULL, updated_at = NOW(),
           finished_at = CASE WHEN $1::text IN ('done', 'error') THEN NOW() ELSE finished_at END
       WHERE id = $3 AND status <> 'cancelled'`,
      [status, errorMsg, jobId]
    );
    const ok = (r.rowCount ?? 0) > 0;
    if (!ok) console.warn(`finishPublishJob: ${jobId} → ${status} no actualizó ninguna fila (¿cancelado o inexistente?)`);
    return ok;
  } catch (e) {
    console.error('finishPublishJob:', e.message);
    return false;
  }
}

/**
 * Red de seguridad para jobs que quedaron trabados en `processing`/`pending` (worker que se cortó
 * justo antes del `finishPublishJob`, o un `finish` que falló en silencio). Corre desde el worker
 * cada ~10 s, y también a pedido desde `POST /publish-jobs/reconcile` (botón "Actualizar" de
 * /publicaciones). Dos casos:
 *  - Job con lock vencido/quieto cuyas unidades están TODAS en estado terminal (`ok`/`error`) → se
 *    cierra (`done` si todas ok, si no `error`) + recalcula el estado del borrador. Excluye jobs
 *    tocados hace menos de `PUBLISH_JOB_SETTLE_MS` (ver comentario del `SELECT`).
 *  - Job `pending`/`processing` con `attempts >= 5` (ya no lo toma `claimNextPublishJob`, quedaría
 *    zombi invisible) → se marca `error`.
 * Devuelve cuántos jobs cerró.
 */
export async function reconcileStalePublishJobs() {
  const p = getPool();
  if (!p) return 0;
  try {
    // 1) unidades todas terminales pero el job sigue abierto.
    //
    // NO alcanza con esperar a que venza el lock: mientras el worker está vivo, el latido lo
    // renueva cada 30 s hasta 15 min (PUBLISH_JOB_MAX_RUNTIME_MS), así que un job al que solo le
    // faltó el `finishPublishJob` del final quedaba entre 5 y 20 min con el panel en "Publicando…"
    // aunque las publicaciones ya estuvieran creadas. Por eso también se cierra cuando el fan-out
    // quedó QUIETO: ninguna unidad tocada en PUBLISH_JOB_SETTLE_MS.
    //
    // Es seguro porque `seedPublishUnits` siembra TODAS las unidades planificadas de un canal como
    // 'pending' antes de publicar ninguna, y los dos canales siembran a los pocos ms de arrancar el
    // job (ver runMlChannel/runTnChannel): "sin unidades pending" significa de verdad que el
    // fan-out terminó. Un reintento vuelve a sembrar 'pending' primero, así que tampoco puede
    // cerrar un job que sigue trabajando.
    //
    // `j.updated_at` recién tocado (reintento o claim) también lo excluye: sin esto, un job que
    // `retryPublishJob` acaba de re-encolar (status='pending', sin unidades 'pending' porque las
    // que fallaron quedan en 'error' hasta que el worker las vuelve a sembrar) matchea este SELECT
    // y el barrido lo cerraría como error ANTES de que el worker llegue a reprocesarlo — sobre todo
    // ahora que el botón "Actualizar" dispara este barrido a pedido, justo después de "Reintentar".
    const stale = await p.query(
      `SELECT j.id, j.draft_id AS "draftId"
       FROM product_publish_jobs j
       WHERE j.status IN ('pending', 'processing')
         AND j.updated_at < NOW() - ($2::int * INTERVAL '1 millisecond')
         AND (
               j.locked_at IS NULL
               OR j.locked_at < NOW() - ($1::int * INTERVAL '1 millisecond')
               OR NOT EXISTS (
                    SELECT 1 FROM product_publish_units u
                    WHERE u.job_id = j.id AND u.updated_at > NOW() - ($2::int * INTERVAL '1 millisecond')
                  )
             )
         AND EXISTS (SELECT 1 FROM product_publish_units u WHERE u.job_id = j.id)
         AND NOT EXISTS (SELECT 1 FROM product_publish_units u WHERE u.job_id = j.id AND u.status = 'pending')`,
      [PUBLISH_JOB_STALE_LOCK_MS, PUBLISH_JOB_SETTLE_MS]
    );
    let closed = 0;
    for (const job of stale.rows) {
      const units = await p.query(`SELECT status FROM product_publish_units WHERE job_id = $1`, [job.id]);
      const allOk = units.rows.length > 0 && units.rows.every((u) => u.status === 'ok');
      const finalStatus = allOk ? 'done' : 'error';
      // `$2::text` en los dos usos por el mismo motivo que en `finishPublishJob`: sin el cast,
      // Postgres deduce tipos distintos para `SET status = $2` (varchar(16), el tipo de columna) y
      // `$2 = 'error'` (text), y rechaza la query con "inconsistent types deduced for parameter
      // $2" — confirmado contra Postgres real. Este es el bug que dejaba los jobs trabados en
      // `processing` para siempre a pesar de que el barrido "cerraba" 0 en silencio.
      const r = await p.query(
        `UPDATE product_publish_jobs
         SET status = $2::text, locked_at = NULL, finished_at = NOW(), updated_at = NOW(),
             last_error = CASE WHEN $2::text = 'error' THEN COALESCE(last_error, 'Cerrado por el barrido: unidades terminales, job trabado') ELSE last_error END
         WHERE id = $1 AND status IN ('pending', 'processing')`,
        [job.id, finalStatus]
      );
      if ((r.rowCount ?? 0) > 0) {
        closed++;
        console.warn(`reconcileStalePublishJobs: ${job.id} cerrado como ${finalStatus} (unidades ya terminales).`);
        await recomputeDraftStatus(job.draftId).catch(() => {});
      }
    }
    // 2) zombis: demasiados intentos, ya fuera de la cola (`claimNextPublishJob` exige
    // `attempts < 5`). Incluye `pending` porque `retryPublishJob` puede reencolar ahí sin resetear
    // `attempts` en jobs viejos ya reintentados antes de este fix.
    const zombies = await p.query(
      `UPDATE product_publish_jobs
       SET status = 'error', locked_at = NULL, finished_at = NOW(), updated_at = NOW(),
           last_error = COALESCE(last_error, 'Sin más reintentos disponibles')
       WHERE status IN ('pending', 'processing') AND attempts >= 5
       RETURNING id, draft_id AS "draftId"`
    );
    for (const z of zombies.rows) {
      closed++;
      console.warn(`reconcileStalePublishJobs: ${z.id} marcado error (attempts >= 5, zombi).`);
      await recomputeDraftStatus(z.draftId).catch(() => {});
    }
    return closed;
  } catch (e) {
    console.error('reconcileStalePublishJobs:', e.message);
    return 0;
  }
}

/**
 * Cancela un job de publicación: lo saca de la cola (`claimNextPublishJob` solo toma
 * `pending`/`processing` con lock vencido) y del recálculo de estado del borrador
 * (`recomputeDraftStatus` solo mira `done`/`error`). NO revierte lo que ya se creó en ML/TN —
 * esas publicaciones son reales; las unidades ya `ok`/`error` quedan en el historial. Sirve para
 * un job trabado de una corrida anterior, o para frenar un fan-out en curso.
 */
export async function cancelPublishJob(jobId) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(
      `UPDATE product_publish_jobs
       SET status = 'cancelled', locked_at = NULL, finished_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND status IN ('pending', 'processing', 'error')`,
      [jobId]
    );
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    console.error('cancelPublishJob:', e.message);
    return false;
  }
}

/** true si el job fue cancelado — el worker lo consulta entre unidad y unidad para frenar el fan-out. */
export async function isPublishJobCancelled(jobId) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(`SELECT 1 FROM product_publish_jobs WHERE id = $1 AND status = 'cancelled'`, [jobId]);
    return r.rows.length > 0;
  } catch (e) {
    console.error('isPublishJobCancelled:', e.message);
    return false;
  }
}

/**
 * Re-encola un job para reintentar: vuelve a 'pending' con el lock limpio, `attempts` en 0 (lo pide
 * una persona a mano, no un timer — un job viejo con `attempts>=5` no debe quedar invisible para
 * `claimNextPublishJob`, que exige `attempts < 5`) y las unidades 'error' de vuelta a 'pending' (el
 * worker las saltea si quedan en 'error' — es `seedPublishUnits` con `ON CONFLICT DO NOTHING`, no
 * las vuelve a sembrar — y un job 'pending' sin ninguna unidad 'pending' matchea el barrido de
 * `reconcileStalePublishJobs`, que podría cerrarlo como error antes de que el worker lo retome).
 * Las unidades que ya quedaron 'ok' NO se tocan, así el reintento no duplica lo ya creado. Solo
 * tiene sentido sobre un job 'error' (o 'processing' con lock vencido, mismo criterio que
 * claimNextPublishJob — `locked_at IS NOT NULL` explícito: en SQL, `NULL < algo` da NULL, no true,
 * así que sin este chequeo un `processing` con el lock ya limpio no calificaba nunca).
 */
export async function retryPublishJob(jobId) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(
      `UPDATE product_publish_jobs
       SET status = 'pending', locked_at = NULL, last_error = NULL, attempts = 0, updated_at = NOW(), finished_at = NULL
       WHERE id = $1
         AND (status = 'error' OR (status = 'processing' AND locked_at IS NOT NULL AND locked_at < NOW() - ($2::int * INTERVAL '1 millisecond')))`,
      [jobId, PUBLISH_JOB_STALE_LOCK_MS]
    );
    const ok = (r.rowCount ?? 0) > 0;
    if (ok) {
      await p.query(`UPDATE product_publish_units SET status = 'pending', updated_at = NOW() WHERE job_id = $1 AND status = 'error'`, [jobId]);
      wakeQueue('publish');
    }
    return ok;
  } catch (e) {
    console.error('retryPublishJob:', e.message);
    return false;
  }
}

/** Un job por id (sin sus unidades — ver getPublishUnits). null si no existe. */
export async function getPublishJob(jobId) {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query(
      `SELECT id, draft_id AS "draftId", channels, payload_json AS "payloadJson", status, attempts,
              last_error AS "lastError", created_at AS "createdAt", updated_at AS "updatedAt", finished_at AS "finishedAt"
       FROM product_publish_jobs WHERE id = $1`,
      [jobId]
    );
    return r.rows[0] ?? null;
  } catch (e) {
    console.error('getPublishJob:', e.message);
    return null;
  }
}

/** Historial de jobs de un borrador (para el panel de borradores / detalle de publicación). */
export async function listPublishJobsForDraft(draftId) {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(
      `SELECT id, draft_id AS "draftId", channels, status, attempts, last_error AS "lastError",
              created_at AS "createdAt", updated_at AS "updatedAt", finished_at AS "finishedAt"
       FROM product_publish_jobs WHERE draft_id = $1 ORDER BY created_at DESC`,
      [draftId]
    );
    return r.rows;
  } catch (e) {
    console.error('listPublishJobsForDraft:', e.message);
    return [];
  }
}

/**
 * Historial de publicaciones de TODOS los borradores, paginado y filtrable (para la página
 * "Publicaciones"). Mismo molde que `getAuditLog`. NO trae `payload_json` (pesado). Trae el nombre
 * y SKU del borrador (JOIN) y un resumen de unidades por job (subqueries, para no hacer N+1).
 * `channel` filtra con LIKE porque `channels` es un string CSV ('ml' | 'tn' | 'ml,tn').
 */
export async function listPublishJobs(limit = 25, offset = 0, { search = '', status = '', channel = '' } = {}) {
  const p = getPool();
  if (!p) return { rows: [], total: 0 };
  try {
    const where = [];
    const params = [];
    const s = search && String(search).trim();
    if (s) {
      params.push('%' + s + '%');
      const i = params.length;
      where.push(`(COALESCE(d.name, j.product_name) ILIKE $${i} OR COALESCE(d.sku, j.product_sku) ILIKE $${i} OR j.id ILIKE $${i})`);
    }
    const st = status && String(status).trim();
    if (st && ['pending', 'processing', 'done', 'error', 'cancelled'].includes(st)) {
      params.push(st);
      where.push(`j.status = $${params.length}`);
    }
    const ch = channel && String(channel).trim();
    if (ch === 'ml' || ch === 'tn') {
      params.push('%' + ch + '%');
      where.push(`j.channels LIKE $${params.length}`);
    }
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : '';

    const count = await p.query(
      `SELECT COUNT(*)::int AS total FROM product_publish_jobs j LEFT JOIN product_drafts d ON d.id = j.draft_id${whereSql}`,
      params
    );
    const total = count.rows[0]?.total ?? 0;

    const r = await p.query(
      `SELECT j.id, j.draft_id AS "draftId", j.kind, j.edit_id AS "editId", COALESCE(d.name, j.product_name) AS "draftName",
              COALESCE(d.sku, j.product_sku) AS "draftSku",
              j.channels, j.status, j.attempts, j.last_error AS "lastError",
              j.created_at AS "createdAt", j.updated_at AS "updatedAt", j.finished_at AS "finishedAt",
              (SELECT COUNT(*)::int FROM product_publish_units u WHERE u.job_id = j.id) AS "unitsTotal",
              (SELECT COUNT(*)::int FROM product_publish_units u WHERE u.job_id = j.id AND u.status = 'ok') AS "unitsOk",
              (SELECT COUNT(*)::int FROM product_publish_units u WHERE u.job_id = j.id AND u.status = 'error') AS "unitsErr"
       FROM product_publish_jobs j
       LEFT JOIN product_drafts d ON d.id = j.draft_id${whereSql}
       ORDER BY j.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, Math.min(limit, 200), Math.max(offset, 0)]
    );
    return { rows: r.rows, total };
  } catch (e) {
    console.error('listPublishJobs:', e.message);
    return { rows: [], total: 0 };
  }
}

/** Borra un job del historial (ej. "listo, ya está publicado, no lo quiero ver más"). */
export async function deletePublishJob(jobId) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(`DELETE FROM product_publish_jobs WHERE id = $1`, [jobId]);
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    console.error('deletePublishJob:', e.message);
    return false;
  }
}

/**
 * Siembra TODAS las unidades planificadas de un canal como 'pending' antes de empezar a
 * publicarlas — así el front tiene el total desde la primera vuelta del polling y puede mostrar
 * "3 de 8" / barra de progreso en vez de solo un spinner. `ON CONFLICT DO NOTHING`: en un
 * reintento las que ya quedaron 'ok'/'error' de un intento anterior NO se pisan (el worker las
 * saltea igual por `getPublishUnits`).
 */
export async function seedPublishUnits(jobId, channel, unitKeys) {
  const p = getPool();
  if (!p || !unitKeys.length) return false;
  try {
    const values = [];
    const params = [];
    unitKeys.forEach((unitKey, i) => {
      const base = i * 3;
      values.push(`($${base + 1}, $${base + 2}, $${base + 3}, ${i}, 'pending')`);
      params.push(jobId, channel, unitKey);
    });
    await p.query(
      `INSERT INTO product_publish_units (job_id, channel, unit_key, seq, status)
       VALUES ${values.join(', ')}
       ON CONFLICT (job_id, channel, unit_key) DO NOTHING`,
      params
    );
    return true;
  } catch (e) {
    console.error('seedPublishUnits:', e.message);
    return false;
  }
}

/**
 * Registra o actualiza el estado de UNA unidad publicada (un ítem ML, un producto TN) dentro de
 * un job. Es la pieza de idempotencia: el worker la llama con status='ok' apenas confirma la
 * creación, y en un reintento arranca leyendo `getPublishUnits` para saltear las que ya están 'ok'.
 */
export async function upsertPublishUnit({ jobId, channel, unitKey, seq, status, externalId = null, detail = null }) {
  const p = getPool();
  if (!p) return false;
  try {
    await p.query(
      `INSERT INTO product_publish_units (job_id, channel, unit_key, seq, status, external_id, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (job_id, channel, unit_key) DO UPDATE
         SET seq = EXCLUDED.seq, status = EXCLUDED.status, external_id = EXCLUDED.external_id,
             detail = EXCLUDED.detail, updated_at = NOW()`,
      [jobId, channel, unitKey, seq, status, externalId, detail]
    );
    return true;
  } catch (e) {
    console.error('upsertPublishUnit:', e.message);
    return false;
  }
}

/** Unidades de un job, en orden de publicación (progreso + detalle por variante/canal). */
export async function getPublishUnits(jobId) {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(
      `SELECT channel, unit_key AS "unitKey", seq, status, external_id AS "externalId", detail,
              updated_at AS "updatedAt"
       FROM product_publish_units WHERE job_id = $1 ORDER BY channel, seq`,
      [jobId]
    );
    return r.rows;
  } catch (e) {
    console.error('getPublishUnits:', e.message);
    return [];
  }
}

/**
 * Recalcula `product_drafts.status` a partir del historial de jobs — no un flag que se pisa a
 * ciegas en cada job, porque un job de reintento puede cubrir SOLO un canal (`channels: ['ml']`)
 * y no debería borrar lo que ya se sabe del otro. Para cada canal, toma el job TERMINADO más
 * reciente que lo haya incluido y mira si TODAS sus unidades de ese canal quedaron 'ok'.
 *
 *   ambos 'ok'                        → 'published'
 *   ninguno intentado nunca            → 'draft'
 *   ninguno en 'ok' (algún error)      → 'error'
 *   uno 'ok' y el otro no              → 'partial'
 */
export async function recomputeDraftStatus(draftId) {
  const p = getPool();
  if (!p) return null;
  try {
    const jobs = await p.query(
      `SELECT id, channels FROM product_publish_jobs
       WHERE draft_id = $1 AND status IN ('done', 'error') ORDER BY created_at DESC`,
      [draftId]
    );
    const channelState = { ml: null, tn: null };
    for (const job of jobs.rows) {
      const chans = String(job.channels).split(',').map((s) => s.trim());
      for (const ch of chans) {
        if (channelState[ch] !== null || !(ch in channelState)) continue;
        const units = await p.query(`SELECT status FROM product_publish_units WHERE job_id = $1 AND channel = $2`, [job.id, ch]);
        channelState[ch] = units.rows.length && units.rows.every((u) => u.status === 'ok') ? 'ok' : 'error';
      }
      if (channelState.ml !== null && channelState.tn !== null) break;
    }
    const { ml, tn } = channelState;
    let status;
    if (ml === null && tn === null) status = 'draft';
    else if (ml === 'ok' && tn === 'ok') status = 'published';
    else if (ml !== 'ok' && tn !== 'ok') status = 'error';
    else status = 'partial';
    await p.query(`UPDATE product_drafts SET status = $2, updated_at = NOW() WHERE id = $1`, [draftId, status]);
    return status;
  } catch (e) {
    console.error('recomputeDraftStatus:', e.message);
    return null;
  }
}

/**
 * Todos los `draft_json` guardados (para el purgado de imágenes huérfanas — ver
 * backend/src/index.js scheduleTmpImagesPurge). Devuelve el texto crudo, sin parsear: alcanza con
 * buscar los ids de imagen (32 hex) como substring, no hace falta recorrer la estructura.
 */
export async function getAllDraftJsonBlobs() {
  const p = getPool();
  if (!p) return [];
  try {
    const r = await p.query(`SELECT draft_json FROM product_drafts`);
    return r.rows.map((row) => row.draft_json);
  } catch (e) {
    console.error('getAllDraftJsonBlobs:', e.message);
    return [];
  }
}

// ── Pedidos al proveedor ──────────────────────────────────────────────────────

const ORDER_DEFAULTS_KEY = 'supplier_order_defaults';
/** Descuentos que hace siempre el proveedor: 25% sobre los productos y después 5% sobre el total. */
export const DEFAULT_ORDER_DISCOUNTS = { discount1: 25, discount2: 5 };

/** Descuentos por defecto para un pedido nuevo (configurables desde la página de Pedidos). */
export async function getOrderDefaults() {
  const p = getPool();
  if (!p) return { ...DEFAULT_ORDER_DISCOUNTS };
  try {
    const r = await p.query('SELECT value FROM sync_settings WHERE key = $1', [ORDER_DEFAULTS_KEY]);
    const raw = r.rows[0]?.value;
    const parsed = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : {};
    return { ...DEFAULT_ORDER_DISCOUNTS, ...parsed };
  } catch (e) {
    console.error('getOrderDefaults:', e.message);
    return { ...DEFAULT_ORDER_DISCOUNTS };
  }
}

export async function setOrderDefaults({ discount1, discount2 }) {
  const p = getPool();
  if (!p) return false;
  try {
    await p.query(
      `INSERT INTO sync_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2`,
      [ORDER_DEFAULTS_KEY, JSON.stringify({ discount1, discount2 })]
    );
    return true;
  } catch (e) {
    console.error('setOrderDefaults:', e.message);
    return false;
  }
}

const iso = (v) => (v ? new Date(v).toISOString() : null);
const numOrNull = (v) => (v == null ? null : Number(v));

function mapOrderRow(row) {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    partial: !!row.partial,
    discount1: Number(row.discount_1),
    discount2: Number(row.discount_2),
    note: row.note ?? '',
    basedOnId: row.based_on_id ?? null,
    supplierKey: row.supplier_key ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    orderedAt: iso(row.ordered_at),
    receivedAt: iso(row.received_at),
  };
}

function mapOrderLineRow(row) {
  return {
    id: row.id,
    kind: row.kind,
    packId: row.pack_id ?? null,
    sku: row.sku ?? null,
    code: row.code ?? '',
    description: row.description ?? '',
    detail: row.detail ?? '',
    qty: Number(row.qty),
    unitPrice: numOrNull(row.unit_price),
    priceSource: row.price_source,
    unitsPerPack: row.units_per_pack == null ? null : Number(row.units_per_pack),
    origin: row.origin,
    receivedQty: row.received_qty == null ? null : Number(row.received_qty),
  };
}

/** Reemplaza todas las líneas de un pedido (dentro de la transacción del llamador). */
async function replaceOrderLines(client, orderId, lines) {
  await client.query('DELETE FROM supplier_order_lines WHERE order_id = $1', [orderId]);
  let position = 0;
  for (const l of lines || []) {
    await client.query(
      `INSERT INTO supplier_order_lines
         (order_id, position, kind, pack_id, sku, code, description, detail, qty, unit_price,
          price_source, units_per_pack, origin, received_qty)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        orderId, position++, l.kind, l.packId ?? null, l.sku ?? null, l.code ?? null, l.description ?? null,
        l.detail ?? null, l.qty, l.unitPrice ?? null, l.priceSource ?? 'precios', l.unitsPerPack ?? null,
        l.origin ?? 'manual', l.receivedQty ?? null,
      ]
    );
  }
}

/** Todos los pedidos (más nuevos primero), cada uno con sus líneas — son pocos y chicos. */
export async function listSupplierOrders({ status, supplierKey } = {}) {
  const p = getPool();
  if (!p) return [];
  try {
    const params = [];
    const conds = [];
    if (status) { params.push(status); conds.push(`status = $${params.length}`); }
    if (supplierKey) { params.push(supplierKey); conds.push(`supplier_key = $${params.length}`); }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const orders = await p.query(
      `SELECT * FROM supplier_orders ${where} ORDER BY COALESCE(ordered_at, created_at) DESC, id DESC`, params
    );
    if (!orders.rows.length) return [];
    const ids = orders.rows.map((o) => o.id);
    const lines = await p.query(
      `SELECT * FROM supplier_order_lines WHERE order_id = ANY($1::int[]) ORDER BY order_id, position`, [ids]
    );
    const byOrder = new Map();
    for (const row of lines.rows) {
      if (!byOrder.has(row.order_id)) byOrder.set(row.order_id, []);
      byOrder.get(row.order_id).push(mapOrderLineRow(row));
    }
    return orders.rows.map((o) => ({ ...mapOrderRow(o), lines: byOrder.get(o.id) || [] }));
  } catch (e) {
    console.error('listSupplierOrders:', e.message);
    return [];
  }
}

/** Un pedido con sus líneas, o `null` si no existe. */
export async function getSupplierOrder(id) {
  const p = getPool();
  if (!p) return null;
  try {
    const o = await p.query('SELECT * FROM supplier_orders WHERE id = $1', [id]);
    if (!o.rows[0]) return null;
    const lines = await p.query('SELECT * FROM supplier_order_lines WHERE order_id = $1 ORDER BY position', [id]);
    return { ...mapOrderRow(o.rows[0]), lines: lines.rows.map(mapOrderLineRow) };
  } catch (e) {
    console.error('getSupplierOrder:', e.message);
    return null;
  }
}

/** Crea un pedido (vacío o con líneas, ej. al duplicar). Devuelve el pedido creado o `null`. */
export async function createSupplierOrder({
  name, status = 'borrador', discount1, discount2, note = '', basedOnId = null, supplierKey = 'punto_cero', lines = [],
}) {
  const p = getPool();
  if (!p) return null;
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    // ordered_at se calcula acá y no con un CASE sobre $2: reusar el mismo parámetro como valor de
    // columna y en una comparación hace que Postgres deduzca dos tipos y rechace la query (ver
    // publishJobsRealDb.test.js).
    const r = await client.query(
      `INSERT INTO supplier_orders (name, status, discount_1, discount_2, note, based_on_id, ordered_at, supplier_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [name, status, discount1, discount2, note, basedOnId, status === 'pendiente' ? new Date() : null, supplierKey]
    );
    const id = r.rows[0].id;
    await replaceOrderLines(client, id, lines);
    await client.query('COMMIT');
    return getSupplierOrder(id);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('createSupplierOrder:', e.message);
    return null;
  } finally {
    client.release();
  }
}

/**
 * Guarda el contenido de un BORRADOR (nombre, nota, descuentos y todas sus líneas). Devuelve el
 * pedido, `'not_found'` o `'not_draft'` (un pedido ya mandado no se edita: es lo que se pidió).
 */
export async function updateSupplierOrderDraft(id, { name, note, discount1, discount2, lines }) {
  const p = getPool();
  if (!p) return null;
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query('SELECT status FROM supplier_orders WHERE id = $1 FOR UPDATE', [id]);
    if (!cur.rows[0]) { await client.query('ROLLBACK'); return 'not_found'; }
    if (cur.rows[0].status !== 'borrador') { await client.query('ROLLBACK'); return 'not_draft'; }
    await client.query(
      `UPDATE supplier_orders SET name = $2, note = $3, discount_1 = $4, discount_2 = $5, updated_at = NOW() WHERE id = $1`,
      [id, name, note, discount1, discount2]
    );
    await replaceOrderLines(client, id, lines);
    await client.query('COMMIT');
    return getSupplierOrder(id);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('updateSupplierOrderDraft:', e.message);
    return null;
  } finally {
    client.release();
  }
}

/** Borrador → pendiente. Devuelve `true` si cambió (no era borrador o no existe → `false`). */
export async function placeSupplierOrder(id) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(
      `UPDATE supplier_orders SET status = 'pendiente', ordered_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND status = 'borrador'`, [id]
    );
    return r.rowCount > 0;
  } catch (e) {
    console.error('placeSupplierOrder:', e.message);
    return false;
  }
}

/**
 * Anota cuántos packs llegaron de cada línea (`received`: Map/obj lineId → qty|null). Con
 * `close`, el pedido pasa a 'recibido' y `partial` queda en true si alguna línea llegó corta (sin
 * dato = no llegó). Solo sobre pedidos 'pendiente'. Devuelve el pedido, 'not_found' o 'not_pending'.
 */
export async function receiveSupplierOrder(id, received, { close = false } = {}) {
  const p = getPool();
  if (!p) return null;
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query('SELECT status FROM supplier_orders WHERE id = $1 FOR UPDATE', [id]);
    if (!cur.rows[0]) { await client.query('ROLLBACK'); return 'not_found'; }
    if (cur.rows[0].status !== 'pendiente') { await client.query('ROLLBACK'); return 'not_pending'; }
    for (const [lineId, qty] of Object.entries(received || {})) {
      await client.query(
        `UPDATE supplier_order_lines SET received_qty = $3 WHERE order_id = $1 AND id = $2`,
        [id, Number(lineId), qty]
      );
    }
    if (close) {
      await client.query(`UPDATE supplier_order_lines SET received_qty = 0 WHERE order_id = $1 AND received_qty IS NULL`, [id]);
      const short = await client.query(
        `SELECT 1 FROM supplier_order_lines WHERE order_id = $1 AND received_qty < qty LIMIT 1`, [id]
      );
      await client.query(
        `UPDATE supplier_orders SET status = 'recibido', partial = $2, received_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [id, short.rows.length > 0]
      );
    }
    await client.query('COMMIT');
    return getSupplierOrder(id);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('receiveSupplierOrder:', e.message);
    return null;
  } finally {
    client.release();
  }
}

/** Borra un borrador (los pedidos mandados son historial: no se borran). */
export async function deleteSupplierOrderDraft(id) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(`DELETE FROM supplier_orders WHERE id = $1 AND status = 'borrador'`, [id]);
    return r.rowCount > 0;
  } catch (e) {
    console.error('deleteSupplierOrderDraft:', e.message);
    return false;
  }
}

/** Mapa código → descripción del catálogo del proveedor (para precargar la descripción de una línea). */
export async function getSupplierCodeDescriptions(supplier = 'punto_cero') {
  const map = new Map();
  for (const c of await getSupplierCodes(supplier)) if (c.description) map.set(c.code, c.description);
  return map;
}

// ── Para despachar: marcas del hub sobre paquetes pendientes ─────────────────

/** Map<`${channel}:${saleId}`, { preparedAt, preparedBy, cancelSeenAt }> de todas las marcas vigentes. */
export async function getDispatchMarks() {
  const p = getPool();
  const map = new Map();
  if (!p) return map;
  try {
    const r = await p.query(
      `SELECT channel, sale_id, prepared_at, prepared_by, cancel_seen_at FROM dispatch_marks`
    );
    for (const row of r.rows) {
      map.set(`${row.channel}:${row.sale_id}`, {
        preparedAt: row.prepared_at ? new Date(row.prepared_at).toISOString() : null,
        preparedBy: row.prepared_by ?? null,
        cancelSeenAt: row.cancel_seen_at ? new Date(row.cancel_seen_at).toISOString() : null,
      });
    }
    return map;
  } catch (e) {
    console.error('getDispatchMarks:', e.message);
    return map;
  }
}

/** Tilda (prepared=true) o destilda un paquete como preparado. */
export async function setDispatchPrepared(channel, saleId, prepared, by = null) {
  const p = getPool();
  if (!p) return false;
  try {
    await p.query(
      `INSERT INTO dispatch_marks (channel, sale_id, prepared_at, prepared_by, updated_at)
       VALUES ($1, $2, CASE WHEN $3::boolean THEN NOW() END, CASE WHEN $3::boolean THEN $4::varchar END, NOW())
       ON CONFLICT (channel, sale_id) DO UPDATE SET
         prepared_at = EXCLUDED.prepared_at, prepared_by = EXCLUDED.prepared_by, updated_at = NOW()`,
      [channel, String(saleId), !!prepared, by]
    );
    return true;
  } catch (e) {
    console.error('setDispatchPrepared:', e.message);
    return false;
  }
}

/** "Entendido" sobre un paquete cancelado: deja de mostrarse en el aviso de cancelados. */
export async function setDispatchCancelSeen(channel, saleId) {
  const p = getPool();
  if (!p) return false;
  try {
    await p.query(
      `INSERT INTO dispatch_marks (channel, sale_id, cancel_seen_at, updated_at)
       VALUES ($1, $2, NOW(), NOW())
       ON CONFLICT (channel, sale_id) DO UPDATE SET cancel_seen_at = NOW(), updated_at = NOW()`,
      [channel, String(saleId)]
    );
    return true;
  } catch (e) {
    console.error('setDispatchCancelSeen:', e.message);
    return false;
  }
}

// ── Ediciones de publicaciones existentes ────────────────────────────────────

const EDIT_COLUMNS = `id, group_key AS "groupKey", name, draft_json AS "draftJson", baseline_json AS "baselineJson",
  refs_json AS "refsJson", status, job_id AS "jobId", created_by AS "createdBy",
  created_at AS "createdAt", updated_at AS "updatedAt"`;

function parseEditRow(row) {
  if (!row) return null;
  const { draftJson, baselineJson, refsJson, ...rest } = row;
  return { ...rest, draft: JSON.parse(draftJson), baseline: JSON.parse(baselineJson), refs: JSON.parse(refsJson) };
}

/** La edición abierta (editing/saving) de un producto del hub, o null. */
export async function getActivePublicationEdit(groupKey) {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query(
      `SELECT ${EDIT_COLUMNS} FROM publication_edits WHERE group_key = $1 AND status IN ('editing', 'saving') LIMIT 1`,
      [groupKey]
    );
    return parseEditRow(r.rows[0]);
  } catch (e) {
    console.error('getActivePublicationEdit:', e.message);
    return null;
  }
}

/** Una edición por id (cualquier estado), con draft/baseline/refs parseados. */
export async function getPublicationEdit(id) {
  const p = getPool();
  if (!p) return null;
  try {
    const r = await p.query(`SELECT ${EDIT_COLUMNS} FROM publication_edits WHERE id = $1`, [id]);
    return parseEditRow(r.rows[0]);
  } catch (e) {
    console.error('getPublicationEdit:', e.message);
    return null;
  }
}

/**
 * Crea una edición. Si ya hay una abierta para ese producto (dos pestañas abriendo a la vez), el
 * índice único la rechaza y se devuelve la existente: nunca hay dos ediciones del mismo producto.
 */
export async function createPublicationEdit({ id, groupKey, name, draft, baseline, refs, createdBy }) {
  const p = getPool();
  if (!p) return null;
  try {
    await p.query(
      `INSERT INTO publication_edits (id, group_key, name, draft_json, baseline_json, refs_json, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, groupKey, name || null, JSON.stringify(draft), JSON.stringify(baseline), JSON.stringify(refs), createdBy || null]
    );
    return getPublicationEdit(id);
  } catch (e) {
    if (e.code === '23505') return getActivePublicationEdit(groupKey);
    console.error('createPublicationEdit:', e.message);
    return null;
  }
}

/** Autoguardado del borrador de una edición abierta. false si no existe o ya no está en 'editing'. */
export async function updatePublicationEditDraft(id, draft) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(
      `UPDATE publication_edits SET draft_json = $2, name = $3, updated_at = NOW() WHERE id = $1 AND status = 'editing'`,
      [id, JSON.stringify(draft), draft?.common?.baseName || null]
    );
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    console.error('updatePublicationEditDraft:', e.message);
    return false;
  }
}

/** Reemplaza los ids externos/huellas de una edición (`refs_json`), sin tocar el borrador. */
export async function setPublicationEditRefs(id, refs) {
  const p = getPool();
  if (!p) return false;
  try {
    const r = await p.query(`UPDATE publication_edits SET refs_json = $2 WHERE id = $1`, [id, JSON.stringify(refs)]);
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    console.error('setPublicationEditRefs:', e.message);
    return false;
  }
}

/** Cambia el estado de una edición (editing → saving → done, o → discarded). */
export async function setPublicationEditStatus(id, status, { jobId } = {}) {
  const p = getPool();
  if (!p) return false;
  if (!['editing', 'saving', 'done', 'discarded'].includes(status)) return false;
  try {
    const r = await p.query(
      `UPDATE publication_edits SET status = $2, job_id = COALESCE($3, job_id), updated_at = NOW() WHERE id = $1`,
      [id, status, jobId || null]
    );
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    console.error('setPublicationEditStatus:', e.message);
    return false;
  }
}

/** Productos del hub con una edición abierta → { groupKey: { id, updatedAt } } (para el chip de la lista). */
export async function listActivePublicationEdits() {
  const p = getPool();
  if (!p) return {};
  try {
    const r = await p.query(
      `SELECT id, group_key AS "groupKey", status, updated_at AS "updatedAt" FROM publication_edits WHERE status IN ('editing', 'saving')`
    );
    return Object.fromEntries(r.rows.map((row) => [row.groupKey, { id: row.id, status: row.status, updatedAt: row.updatedAt }]));
  } catch (e) {
    console.error('listActivePublicationEdits:', e.message);
    return {};
  }
}

/**
 * Ventas de los últimos `days` días de un conjunto de SKUs, para sugerir el reparto de stock al
 * pasar una publi a Full (services/mlFullSetup.js). Devuelve
 * `{ ml: [{ sku, itemId, variationId, qty }], tn: Map<sku, qty> }`.
 * - ML sale de `ml_sales_items` (las facturadas; canceladas y devueltas no cuentan).
 * - TN sale de `sync_audit` (`channel_sale = 'tiendanube'`, origen venta). Una venta deja más de
 *   una fila (el espejo en ML y el lado TN), así que se toma una por orden + SKU.
 */
export async function getRecentSalesBySku(skus, days = 30) {
  const p = getPool();
  const out = { ml: [], tn: new Map() };
  const list = [...new Set((skus || []).filter(Boolean))];
  if (!p || !list.length) return out;
  try {
    const ml = await p.query(
      `SELECT i.sku, i.item_id, i.variation_id, SUM(i.quantity)::int AS qty
       FROM ml_sales_items i JOIN ml_sales_orders o ON o.order_id = i.order_id
       WHERE i.sku = ANY($1) AND o.date_created >= NOW() - ($2::int * INTERVAL '1 day')
         AND o.computed_status = 'facturada'
       GROUP BY i.sku, i.item_id, i.variation_id`,
      [list, days]
    );
    out.ml = ml.rows.map((r) => ({ sku: r.sku, itemId: r.item_id, variationId: r.variation_id || null, qty: Number(r.qty) || 0 }));
    const tn = await p.query(
      `SELECT sku, SUM(qty)::int AS qty FROM (
         SELECT sku, order_id, MAX(quantity) AS qty FROM sync_audit
         WHERE channel_sale = 'tiendanube' AND COALESCE(source, 'venta') = 'venta'
           AND sku = ANY($1) AND created_at >= NOW() - ($2::int * INTERVAL '1 day')
         GROUP BY sku, order_id
       ) t GROUP BY sku`,
      [list, days]
    );
    for (const r of tn.rows) out.tn.set(r.sku, Number(r.qty) || 0);
  } catch (e) {
    console.error('getRecentSalesBySku:', e.message);
  }
  return out;
}


// ─────────────────────────────────────────────────────────────────────────────
// Envíos Full por opción de venta (`ml_full_plans`). Ver lib/mlFull.js y services/mlFullPlans.js.
// ─────────────────────────────────────────────────────────────────────────────

function mapFullPlan(r) {
  if (!r) return null;
  const iso = (d) => (d ? new Date(d).toISOString() : null);
  return {
    id: r.id,
    groupKey: r.group_key,
    sku: r.sku,
    upId: r.up_id,
    fullItemId: r.full_item_id,
    normalItemId: r.normal_item_id,
    units: r.units,
    status: r.status,
    sentUnits: r.sent_units,
    sentAt: iso(r.sent_at),
    activeAt: iso(r.active_at),
    needsConfirm: !!r.needs_confirm,
    fullPrice: r.full_price != null ? Number(r.full_price) : null,
    priceAppliedAt: iso(r.price_applied_at),
    actor: r.actor,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

/**
 * Crea o actualiza el plan abierto del SKU (idempotente: reintentar el asistente no duplica).
 * Un plan ya `sent` solo actualiza los ids; las unidades de uno enviado no se cambian acá.
 */
export async function upsertFullPlan({ groupKey, sku, upId, fullItemId, normalItemId, units, actor = null, fullPrice = null }) {
  const p = getPool();
  if (!p) throw new Error('Sin base de datos');
  const r = await p.query(
    `INSERT INTO ml_full_plans (group_key, sku, up_id, full_item_id, normal_item_id, units, actor, full_price)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (sku) WHERE status IN ('planned', 'sent') DO UPDATE SET
       group_key = EXCLUDED.group_key,
       up_id = COALESCE(EXCLUDED.up_id, ml_full_plans.up_id),
       full_item_id = COALESCE(EXCLUDED.full_item_id, ml_full_plans.full_item_id),
       normal_item_id = COALESCE(EXCLUDED.normal_item_id, ml_full_plans.normal_item_id),
       units = CASE WHEN ml_full_plans.status = 'planned' THEN EXCLUDED.units ELSE ml_full_plans.units END,
       full_price = COALESCE(EXCLUDED.full_price, ml_full_plans.full_price),
       updated_at = NOW()
     RETURNING *`,
    [groupKey ?? null, sku, upId ?? null, fullItemId ?? null, normalItemId ?? null, Math.max(0, Math.floor(Number(units) || 0)), actor, Number(fullPrice) > 0 ? Number(fullPrice) : null]
  );
  return mapFullPlan(r.rows[0]);
}

/** Planes de Full. `open` = solo planned/sent (más los activos de los últimos `recentActiveDays`); `skus` filtra. */
export async function listFullPlans({ open = false, skus = null, recentActiveDays = 0 } = {}) {
  const p = getPool();
  if (!p) return [];
  const where = [];
  const params = [];
  if (open && recentActiveDays > 0) {
    params.push(String(recentActiveDays));
    where.push(`(status IN ('planned', 'sent') OR (status = 'active' AND active_at > NOW() - ($${params.length} || ' days')::interval))`);
  } else if (open) {
    where.push(`status IN ('planned', 'sent')`);
  }
  if (Array.isArray(skus)) {
    if (!skus.length) return [];
    params.push(skus);
    where.push(`sku = ANY($${params.length})`);
  }
  const r = await p.query(
    `SELECT * FROM ml_full_plans ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC`,
    params
  );
  return r.rows.map(mapFullPlan);
}

export async function getFullPlan(id) {
  const p = getPool();
  if (!p) return null;
  const r = await p.query(`SELECT * FROM ml_full_plans WHERE id = $1`, [id]);
  return mapFullPlan(r.rows[0]);
}

const FULL_PLAN_FIELDS = {
  units: 'units', status: 'status', sentUnits: 'sent_units', sentAt: 'sent_at', activeAt: 'active_at',
  needsConfirm: 'needs_confirm', fullPrice: 'full_price', priceAppliedAt: 'price_applied_at', fullItemId: 'full_item_id', normalItemId: 'normal_item_id', upId: 'up_id',
};

/**
 * Cambia campos del plan. `onlyStatus` (array) = solo si está en alguno de esos estados (evita
 * pisar un cambio concurrente). Devuelve el plan actualizado o null si no cambió nada.
 */
export async function updateFullPlan(id, fields, { onlyStatus = null } = {}) {
  const p = getPool();
  if (!p) throw new Error('Sin base de datos');
  const sets = [];
  const params = [id];
  for (const [k, col] of Object.entries(FULL_PLAN_FIELDS)) {
    if (!(k in fields)) continue;
    params.push(fields[k]);
    sets.push(`${col} = $${params.length}`);
  }
  if (!sets.length) return getFullPlan(id);
  let where = 'id = $1';
  if (onlyStatus?.length) {
    params.push(onlyStatus);
    where += ` AND status = ANY($${params.length})`;
  }
  const r = await p.query(`UPDATE ml_full_plans SET ${sets.join(', ')}, updated_at = NOW() WHERE ${where} RETURNING *`, params);
  return mapFullPlan(r.rows[0]);
}
