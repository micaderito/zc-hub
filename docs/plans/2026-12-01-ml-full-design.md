# Envíos Full de Mercado Libre en el hub — diseño

Fecha: 2026-12-01 · Prototipo: [`docs/prototype/ml-full.html`](../prototype/ml-full.html)

## Qué se quiere

Algunos productos van a pasar al depósito de ML (Full). ML los viene a buscar el **2026-12-11**. La
cuenta **no usa Flex** y despacha con drop_off. Hay tres cosas que tienen que pasar:

- La publicación actual de ML, que es la que tiene el historial de ventas y el mejor posicionamiento,
  pasa a Full.
- Para seguir vendiendo con la logística propia y sincronizado con TN, se crea una **copia** de esa
  publicación con el SKU de siempre.
- La original se renombra a `<SKU>-FULL` (sufijo reservado). Su stock no se sincroniza con nadie.

Hay casos en que solo algunas variantes de una publicación van a Full.

> **Actualización 2026-12-07: las fichas de User Products van por "opción de venta", no por copia.**
> Ver la sección [Opción de venta](#opción-de-venta-fichas-de-user-products-2026-12-07). Lo que sigue
> (copia + `-FULL` + reserva) sigue valiendo para publicaciones clásicas con variaciones y para ítems
> simples sin User Product.

## Lo que dice la API de ML (investigado 2026-12-01)

| Tema | Hallazgo | Confianza |
|---|---|---|
| Cómo se reconoce | El ítem (o cada variación) en Full tiene `inventory_id`. Además, `shipping.logistic_type = "fulfillment"`. | alta / media (ruta del campo) |
| ¿Se crea otra publi? | No. La misma publicación pasa a Full cuando ML recibe el primer envío. Conserva el id y las ventas. | alta |
| Stock en Full | Es de solo lectura: lo maneja ML. Se lee con `GET /inventories/{inventory_id}/stock/fulfillment` (disponible / no disponible + motivo). | alta |
| Avisos de stock Full | Llegan por el webhook `fbm_stock_operations` (ingreso, venta, cancelación, ajuste). | alta |
| Full + stock propio en la misma publi | Solo con Flex (`stock-distribuido`). **No aplica a esta cuenta: por eso hay que duplicar.** | alta |
| Duplicar | No hay endpoint para clonar: se hace con `POST /items` (User Products: `family_name`, un ítem por variante). | alta |
| Cancelaciones y devoluciones Full | Vuelven al depósito de ML. Nunca tocan el stock propio. | alta |
| Crear el envío a Full | No hay API pública en MLA: se arma desde el panel de ML. | alta |
| Cambiar el SKU de un ítem que ya está en Full | Sin documentar. **Por eso el SKU se cambia antes del envío.** | — |
| Variaciones no enviadas de una clásica | Sin documentar. Se asume que toda la publi queda con logística Full y las no enviadas quedan sin stock. | — |

Fuentes:

- developers.mercadolibre.com.ar/es_ar/envios-fulfillment
- developers.mercadolibre.com.ar/es_ar/stock-distribuido
- developers.mercadolibre.com.ar/es_ar/convivencia-full-y-flex
- developers.mercadolibre.com.ar/es_ar/planes-de-reposicion-para-fulfilment
- mercadolibre.com.ar/ayuda/19200 (devoluciones Full)

## Ciclo de vida de una publi Full

```
preparando ──(Mandé N a Full)──▶ enviado ──(aparece inventory_id)──▶ en_full
```

| Estado | La original (`-FULL`) | La copia (SKU original) | TN |
|---|---|---|---|
| `preparando` (hasta el 11/12) | Vende con drop_off y gasta **su reserva**. Nada la sincroniza. | Vende con drop_off. Sincroniza con TN. | Sincroniza con la copia. |
| `enviado` | ML la está recibiendo. No tiene stock propio. | Igual. | Igual. |
| `en_full` | Vende Full. Su stock es el del depósito de ML (solo lectura). | Igual. | Igual. |

### Período de preparación: reparto del stock

Ejemplo: con 4 unidades, se dejan **2 reservadas** en la original y **2 compartidas** entre la copia y
TN. Cada unidad física queda en un solo lugar, así que no hay sobreventa:

- Una venta en la copia descuenta en TN.
- Una venta en TN descuenta en la copia.
- Una venta en la original solo gasta su reserva.

**Sugerencia de reparto** (se puede editar al duplicar):

- Reserva de la original = `round(stock × peso)`.
- `peso` = ventas por esa publi de ML ÷ (ventas de ML + ventas de TN) del SKU en los últimos 30 días.
- Sin datos, `peso` = ½.
- Con stock ≥ 2, cada lado se queda con al menos 1.
- Con stock 1, la unidad va a la copia y se avisa que la original queda en 0.
- Se muestra de dónde sale el número, por ejemplo "el 70% de las ventas de este SKU fueron por esta publi".

**Huecos del plan y cómo los cubre el hub**

1. **Preparar los pedidos.** Para despachar muestra las ventas de las publis normales y las de la
   planeada para Full mientras todavía no es Full. Las despachadas por Full no aparecen. El criterio es
   la logística del **envío de cada venta** (`logistic.type = fulfillment`), que ya se usa para
   excluir:
   - Antes del 11/12, la original despacha con drop_off, así que sus ventas aparecen.
   - Después despacha con fulfillment, y desaparecen solas.
   - Se suma el chip "publi Full · en preparación".
2. **Ventas de la original sin aviso falso.** Hoy el hub buscaría en TN el SKU `-FULL`, no lo
   encontraría y avisaría "sin variante en TN". Con el vínculo, esa venta se registra como
   "Venta ML · publi Full", sin espejo y sin aviso. Si se cancela, no se toca TN ni se abre una
   devolución pendiente.
3. **La original se queda sin stock primero** (es la que más vende): ML la pausaría justo antes de
   pasar a Full. Las dos reservas se ven lado a lado, con **Pasar unidades** entre una y otra. Hay un
   aviso cuando la original queda en ≤ 1.
4. **Alertas y Pedidos** verían solo las unidades compartidas y avisarían de más. Mientras dura la
   preparación, el stock propio del SKU = las compartidas + la reserva de la original.
5. **Precios.** "Aplicar a ML y TN" busca por SKU y no llegaría a la `-FULL`. Precios trata `-FULL`
   como el mismo producto y aplica a las dos publis de ML.
6. **El día que se la llevan.** Con **Mandé N unidades a Full** (por variante):
   - si N = la reserva que queda, no se toca nada más;
   - si se mandan menos, la diferencia vuelve a la copia y a TN;
   - si se mandan más, la diferencia se descuenta de la copia y de TN.

   En el historial queda con `source: 'full'`.

   **El retiro se marca a mano; la activación de Full se detecta sola.** Son dos momentos distintos:
   - **Retiro (11/12):** la mercadería sale de casa, pero ML no avisa nada por API hasta que la recibe
     en su depósito, que puede ser días después. En ese tiempo la publi original sigue teniendo la
     reserva como stock propio y podría vender unidades que ya no están. Por eso "Mandé unidades a
     Full" es un solo botón para todo el envío, con las reservas precargadas. Al confirmar, la reserva
     de la original queda en 0 (deja de vender hasta que ML active Full) y se ajusta la copia + TN.
   - **Activación (detección automática):** cuando ML recibe la mercadería, el ítem pasa a tener
     `inventory_id` y llega un webhook `items` (la foto se refresca sola) y un `fbm_stock_operations`
     de tipo `INBOUND_RECEPTION` con la cantidad recibida. El hub pasa el vínculo a `en_full` solo. Si lo
     recibido no coincide con lo enviado (unidades rechazadas o dañadas), lo avisa.
   - Si la usuaria se olvida de marcar el retiro y ML activa Full, la detección automática igual corta
     la sincronización y pasa a `en_full`. Lo único que se pierde es el ajuste de la copia + TN, que el
     hub muestra como pendiente.
7. **Error humano.** Si alguien edita a mano el SKU de una de las dos y quedan iguales, la publi se
   marca con "revisar SKU de la publi Full".

## Modelo

- **`ml_full_links`** (una fila por variante que va a Full):
  - `sku` (el original) · `full_sku`
  - `full_item_id` / `full_variation_id` (la original)
  - `normal_item_id` / `normal_variation_id` (la copia)
  - `status` (`preparando` | `enviado` | `en_full` | `error`)
  - `reserved_initial` · `sent_qty`
  - fechas

  Es la marca explícita: hasta el 11/12, ML no dice nada.
- **`backend/src/lib/mlFull.js`**: `fullBaseSku(sku)`, `isFullSku(sku)` (solo el sufijo exacto
  `-FULL`, así no choca con `39000-CORAZONES`) e `isFullRow(row)`.
- **Snapshot del catálogo**: cada fila de ML suma un flag chico `full: true` cuando tiene
  `inventory_id` o logística `fulfillment` (en `mlPublicationFields`). El crawl ya trae ese dato y hoy
  se descarta. Se guarda lo mínimo por el egress de Supabase.

## Reglas de sincronización (el sufijo decide)

> **Cambio 2026-12-02.** Antes alcanzaba con la marca de ML. Pero ML le pone `inventory_id` a una
> publi apenas se la elige para una colecta, antes de que la mercadería salga, y eso desvinculaba de
> TN variantes con el SKU de siempre que la usuaria todavía no había pasado a Full. Ahora una publi es
> Full para el hub **solo con el sufijo `-FULL`**; la marca de ML solo separa `preparando` de `en_full`.
>
> | SKU `-FULL` | Marca de ML | Para el hub |
> |---|---|---|
> | sí | sí | `en_full`: stock de ML, no sincroniza |
> | sí | no | `preparando`: su reserva, no sincroniza |
> | no | sí | publi normal, vinculada y sincronizada con TN |
> | no | no | publi normal |

- **Índice SKU → ítem** (`store.js`): las filas Full no entran. Hoy, con un SKU repetido, gana un ítem
  cualquiera.
- **Venta, cancelación y devolución de ML** (`syncService.js`): si el ítem es Full (sufijo `-FULL`) o
  el envío de esa venta es fulfillment, no se toca TN.
- **Cola ML** (`mlTaskQueue.js`):
  - `stock_ml` sobre una publi **en Full** falla con un mensaje claro, sin reintentos.
  - En `preparando` sí se puede escribir: es su reserva.
- **Agregados por SKU** (alertas, Pedidos, packs, Conflictos): durante la preparación suman la reserva
  y después excluyen Full. Ventas suma por SKU base, con una columna "de Full".
- **Publicaciones** (`hubProductsService.js`): la publi `-FULL` va **en el mismo producto** que la
  publi normal de su SKU base. No hace falta un campo aparte: el sufijo es el vínculo. La fila Full no cuenta para "sin par" ni para "stock distinto", no ofrece Vincular
  y no se edita desde "Editar publicación" (se edita la normal). El producto trae `hasFull` y
  `fullStock`. Una publi Full sin normal queda sola con estado `full`. *(Hecho en la fase 1.)*

## Historial de stock y precio

Cada publi tiene el suyo. Como la Full tiene su propio SKU (`-FULL`), sus movimientos ya quedan
separados en `sync_audit` / `price_audit`. En el modal del producto se muestran como una sección
**Publi Full**, aparte de ML normal ↔ TN, sin chip de "desincronizado" (no tiene espejo). Las ventas
de la original se registran como "Venta ML Full". *(La sección del modal es de la fase 3.)*

## Celular y tablet

Todo lo nuevo de pantalla usa los mixins de `frontend/src/styles/_mobile.scss` (tablas → tarjetas,
modales → hoja, chips que envuelven). El asistente "Pasar a Full" en el celular es una hoja con un
paso por pantalla, y "Pasar unidades" / "Mandé N a Full" son hojas con el +/− grande, igual que
Depósito.

## Pantallas (ver prototipo)

1. **Publicaciones → producto.**
   - Las dos publis de ML, lado a lado, con la etapa del ciclo.
   - Las reservas, con **Pasar unidades**.
   - TN, sincronizado con la copia.
   - Una vez en Full, el stock del depósito de ML (disponible / no disponible).
2. **Asistente "Pasar a Full"** (solo admin, en un producto sin Full):
   1. Elegir variantes.
   2. Repartir el stock (con la sugerencia).
   3. Ver qué va a pasar.
   4. Ver el progreso de cada paso: crear la copia → renombrar la original → escribir los stocks.

   Corre en el publish worker, con una unidad por paso, así que se puede reintentar.
3. **Mandé N unidades a Full**, por variante, con el efecto sobre la copia y TN antes de confirmar.
4. **Para despachar**: chip en las ventas de la publi Full en preparación.
5. **Productos / Precio y stock**: chip "Full" con su stock, que no se puede editar.

## Precio de la publi Full (investigado 2026-12-01)

Costos de Full (centro de ayuda de ML, leído 2026-12-01; los montos van en Ajustes porque cambian):

- **Almacenamiento:** por unidad y por día, según tamaño. Pequeño (≤ 15×20×20 cm) $0,75/día;
  mediano (≤ 28×36×51 cm) $2,40/día. Un cuaderno A5 probablemente sea mediano. Se cobra desde que
  entra y hasta que se vende (ayuda/24253).
- **Stock antiguo:** recargo mensual por unidad desde los 120 días. Mediano: $470/mes de 4 a 6 meses,
  $4.485/mes de 6 a 12 meses (ayuda/15373). Es el costo que más pesa en lo que vende poco.
- **Colecta:** por retiro, según m³ y distancia. Hasta 0,05 m³ (~100 cuadernos A5): $8.976 a menos de
  5 km, $10.813 entre 5 y 20 km (ayuda/19988). Llevarlo vos al depósito no tiene costo.
- **Comisión:** la misma % de Clásica/Premium. El cargo fijo por unidad ahora depende de
  `logistic_type` y del peso facturable. Se consulta en vivo con
  `GET /sites/MLA/listing_prices?...&logistic_type=fulfillment&billable_weight=` (en vez de los tramos
  a mano de Ajustes).
- **Envío:** gratis obligatorio desde $33.000, igual que en drop_off. No hay descuento propio de Full
  en MLA.
- **Retiro / descarte de stock del depósito:** mediano $910 / $230 por unidad (ayuda/16645).

**Fórmula.** Es la misma de Precios (`lib/pricing.js`) más un costo extra por unidad:

```
extra_full = tarifa_diaria(tamaño) × días_estimados_en_depósito
           + costo_colecta ÷ unidades_en_la_colecta
           + recargo_stock_antiguo (si días_estimados > 120)
precio_full = ceil50((valor_final + fija_full + impuestos + extra_full [+ envío si ≥ umbral]) ÷ (1 − comisión))
```

- `días_estimados` = unidades mandadas ÷ ventas por día de la publi (de las ventas de 30 días). Con
  poca venta suben los días y el recargo, y la pantalla lo avisa.
- Ejemplo: costo $4.000 y precio actual $12.000 (neto ~$4.990). Mismo neto en pesos: Full ≈ $12.210
  (+1,7%). Mismo % de ganancia: ≈ $12.405. El costo de Full en un producto chico es bajo: lo que pesa
  son los saltos de precio ($15.000 sube el cargo fijo; $33.000 suma el envío gratis) y los días en
  depósito.
- La pantalla muestra, por variante: precio y neto actuales, precio Full para el mismo neto, precio
  Full para el mismo %, el neto si dejás el mismo precio, y el aviso de cada salto.

## Fases

**Antes del 11/12:**

1. *(Hecho 2026-12-01, sin tabla `ml_full_links`: el sufijo alcanza)* Guardas: `mlFull.js`, flag en el snapshot y las exclusiones de sync, cola y
   agregados.
2. *(Hecho 2026-12-01)* Asistente "Pasar a Full": duplicar, renombrar y repartir. Ventas de la original sin aviso. Chip en
   Para despachar.
3. Vista de las reservas con Pasar unidades. Alertas y Pedidos con la reserva. Precios aplicando a la
   `-FULL`.
4. Mandé N unidades a Full.

**Después:**

5. Stock Full: `getFulfillmentStock`, tabla `ml_full_stock` y webhook `fbm_stock_operations`, con su
   vista.
6. Historial y Ventas con el lado Full.

## Opción de venta: fichas de User Products (2026-12-07)

### Qué pasó

Con Agenda Aura (ficha UP con código universal) el asistente creó la copia con `POST /items` y ML la
colgó del **mismo User Product** que la original. En ese modelo el SKU (atributo `SELLER_SKU`) y el stock
son del User Product: renombrar la original a `-FULL` renombró la copia, y TN quedó sin par. Calendario
Carpita (sin código universal) quedó en dos User Products distintos y por eso había funcionado. No es un
error de ML: es su modelo. Su soporte recomienda exactamente esto, "agregar una opción de venta" al
producto, una con Full y otra con envío propio.

### Cómo funciona

- **Un User Product, dos opciones de venta** (ítems). Comparten título, atributos, SKU, fotos y stock;
  cada una tiene su precio, tipo de publicación y envío. El SKU **no cambia**.
- **Asistente** (`isOptionMode`): `option:<sku>` → `POST /user-products/{id}/items` con solo lo de la
  opción (precio, categoría, moneda, modo de compra, tipo de publicación, envío, garantía; el resto se
  hereda y ML rechaza que se mande). Es idempotente con `GET /users/{id}/items/search?user_product_id=`.
  Después `plan:<sku>` guarda las unidades a mandar en `ml_full_plans` y `price:<itemId>` le pone el
  precio Full a la original. La original es la que se manda a Full desde el panel de ML.
- **Stock antes del retiro**: uno solo, el que carga la usuaria (lo que va a Full + lo que se queda).
  Las dos opciones venden de ahí con envío propio.
- **"Mandé unidades a Full"**: vista previa con el stock de hoy en ML y TN y en cuánto queda; recién con
  la confirmación se resta en los dos (Cola ML + TN). Si el stock cambió entre la vista previa y la
  confirmación, 409 y se vuelve a mirar.
- **Stock con Full activo** (`GET /user-products/{id}/stock`): ubicaciones `meli_facility` (Full, lo maneja
  ML) y `selling_address` (lo propio, editable con `x-version`). Lo propio es lo que se sincroniza con TN.
  Cada venta descuenta del stock de su logística.
- **Ventas**: la opción Full se reconoce por la logística del ítem (`markFullOptions`); una venta suya se
  clasifica por el **envío** (`fulfillment` = no toca TN; otro = descuenta TN).
- **Activación**: ML todavía no manda el webhook `stock_locations` ("próximamente"), así que cada 10 min
  se mira el stock de los User Products con un envío abierto. Al aparecer `meli_facility` el envío pasa a
  `active` y se avisa para revisar el stock propio. El hub nunca descuenta solo.

### Lo que dice la doc de ML (MCP de developers, 2026-12-07)

| Tema | Hallazgo |
|---|---|
| `selling_address` | "Depósito de origen del vendedor que representa las logísticas que no son fulfillment tales como: crossdocking, xd_drop_off y flex". Editable por API en MLA ("Stock distribuido"). |
| Requisito de Flex | "Convivencia Full/Flex" dice que la cuenta debe tener Flex encendido para el PUT. Contradice lo anterior: sin confirmar. El hub, ante un 400, prueba `PUT /items` sobre la opción normal. |
| Errores del PUT | 400 "fulfillment only", 400 "without inventory id" / "full inbound first" (todavía no hay Full), 400 sin `x-version`, 409 versión vieja, 400 "single warehouse" (multi-origen: hay que usar `seller_warehouse`, que el hub no maneja y avisa). |
| Sin multi-origen ni Full | `PUT /items` con `available_quantity` sincroniza todas las opciones del User Product. |
| Rate limit | 100 RPM en `/user-products/{id}/stock`: solo se consulta para User Products con opción Full. |

### Publicaciones cerradas

Una publicación finalizada (`status: closed`) se saca de la foto en `storeSnapshot`: no vende, así que no
es par de TN, ni Full, ni SKU repetido. Las copias de Aura cerradas a mano seguían como "Full · no
sincroniza".

## Para confirmar con datos reales

- La forma de `inventory_id` y de `logistic_type` en el ítem real después del 11/12.
- Que ML acepte el cambio de SKU de la original antes del envío. Se espera que sí, porque todavía es
  una publi normal.
- Qué pasa con las variaciones no enviadas de una publi clásica.
- **Opción de venta (después del 11/12):** si `PUT selling_address` anda sin Flex (si no, se usa el
  `PUT /items`), qué `available_quantity` devuelve cada opción con Full activo, y si ML descuenta solo lo
  recibido del stock propio (el hub avisa con `needsConfirm` para revisarlo).
