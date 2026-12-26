# Zona Cuaderno Hub

App que combina el stock de **Mercado Libre** y **Tienda Nube** en una sola interfaz,
sincroniza stock por webhooks y permite crear productos en ambos canales de una vez.

- `frontend/` — Angular 18 (standalone components, signals, TanStack Query), en español (es-AR).
- `backend/` — Node.js; clientes de las APIs de ML y TN en `backend/src/lib/`.

## Diseño y UI (leer antes de tocar la interfaz)

- **Guía de estilos:** [`docs/STYLEGUIDE.md`](docs/STYLEGUIDE.md) — tokens de color, tipografía,
  componentes, modo claro/oscuro, patrones del dominio (identidad de canal, override-on-demand,
  mapeo de variantes). Es la fuente de verdad del look & feel.
- **Prototipo de referencia:** [`docs/prototype/zona-cuaderno-hub.html`](docs/prototype/zona-cuaderno-hub.html)
  — maqueta navegable del rediseño (estática). Abrir en navegador; tiene modo claro/oscuro.
- **Tokens vivos:** [`frontend/src/styles.scss`](frontend/src/styles.scss). Siempre usar las CSS
  custom properties (`--bg`, `--surface`, `--brand`, `--ml`, `--tn`, etc.), nunca hex hardcodeados.

## Convenciones clave

- **El SKU es la unidad** que une ML ↔ TN (ML: `SELLER_SKU`/`seller_custom_field`, TN: `sku`).
- **Variantes (Opción B):** el hub tiene un "producto" con variantes y cada canal elige cómo se
  proyecta (`single_with_variants` o `one_per_variant`). El mapeo SKU↔SKU vive por debajo.
  Modelo en `frontend/src/app/pages/crear-producto/product-draft.model.ts`.
- Iconos: Tabler webfont, solo outline (`ti ti-…`).
- **Fotos de producto: siempre `<zc-product-thumb>`** (`shared/components/product-thumb/`), nunca
  un `<img>` suelto. Al tocarla abre la foto en grande (`zc-photo-lightbox`, colgado de `<body>` por
  `PhotoLightboxService`, así un click no le llega a la fila/label de atrás y Esc no cierra el modal
  de abajo). `photos` para recorrer varias, `title`/`subtitle` para el zoom, `zoomSrc` si la grande no
  sale de la URL (las de ML pasan de `-I` a `-O` solas, `largePhotoUrl`). `zoom="badge"` donde tocar
  la foto ya hace otra cosa (opción de un buscador, selector de fotos): ahí solo la lupita abre el
  zoom; `zoom="none"` sin zoom. Tamaño con `--thumb-size`, radio con `--thumb-radius`.

## Particularidades de la API de Mercado Libre

### Categorías (crear producto)

El selector de categoría vive en `crear-producto` y se apoya en `GET /api/products/categories/*`
(ver `backend/src/routes/products.js` + `frontend/.../core/services/catalog.service.ts`).

- **ML** (`category_id`, ej. `MLA388307`): hay que publicar en una **categoría HOJA**
  (`children_categories == []`); una intermedia rompe el `POST /items`. La UI ofrece dos caminos:
  **predictor por título** (`GET /sites/MLA/domain_discovery/search?q=…`, siempre devuelve hojas y
  atributos pre-inferidos) y **explorador de árbol** (`GET /categories/{id}`). Al fijar la categoría
  se traen sus atributos (`GET /categories/{id}/attributes`) y se precargan los `required`/`new_required`;
  para atributos tipo `list` se manda `value_id` (no solo `value_name`). Sitio fijo: `MLA` (Argentina).
- **TN** (`categories`): es un **array de IDs numéricos de categorías EXISTENTES**, NO un string de
  nombres. Se traen con `GET /v1/{store}/categories` (árbol plano: `parent` + `subcategories`) y la UI
  es un multi-select. Mandar nombres deja el producto sin categoría.

### Precio por variación: qué permite ML y qué no

La cuenta tiene el tag `user_product_seller` (verificable vía `GET /users/me`), y las
variaciones traen un `user_product_id` (ej. `MLAU2908014071`). **Eso NO alcanza para tener
precios distintos por variación.** Lo que manda es el FORMATO del ítem:

| Formato de ítem | Cómo se ve en `GET /items/{id}` | Precio por variación |
|---|---|---|
| **Legacy** | tiene array `variations[]` (cada una con su `user_product_id`) | ❌ **NO** — ML exige el mismo precio en todas |
| **User Products (PxV)** | SIN array `variations`; cada variación es un ítem `MLA` propio | ✅ Sí, editando cada ítem por separado |

Los ítems existentes de esta cuenta son **legacy** (tienen `variations[]`), así que **no
admiten precio distinto por variación**. La única operación que ML acepta para ellos es
aplicar el mismo precio a TODAS las variaciones. La app pide confirmación al usuario antes
de hacerlo ("se aplicará a todas las variaciones").
Ref: https://developers.mercadolibre.com.ar/en_us/price-per-variation

**Actualizar precio de una variación (ítem legacy):** `PUT /items/{itemId}` con el array
completo de `variations`, todas con el MISMO precio nuevo. Ver `updateItemOrVariationPrice`.

**Endpoints que NO funcionan** (probados y descartados):
- `PUT /items/{itemId}/variations/{varId}` con `{ price }` → ML reconcilia a nivel ítem y
  rechaza: *"Found different prices in variations; Item price was dropped by the highest-price variation"*.
- `PUT /items/{user_product_id}` (ej. `PUT /items/MLAU…`) → HTTP 400 `item.id.invalid`
  (el `MLAU…` no es un item id editable).
- `PUT /user-products/{user_product_id}` → 404 (no existe escritura; el `GET` sí existe pero
  devuelve metadata sin `price`).
- `GET /users/{seller}/items/search?user_product_id=MLAU…` devuelve el **mismo ítem padre**,
  no un item id por variación → confirma que en estos ítems no hay item separado por variante.

**Actualizar stock de una variación:** sí es por variación — `PUT /items/{itemId}` con el
array `variations` mandando la variación objetivo con su `available_quantity` y el resto solo
con `{ id }` (ML conserva su stock). Ver `updateItemOrVariationStock`. El stock por variación
nunca tuvo el problema del precio.

### Devoluciones: una entrega fallida NO genera un claim

Cuando el correo no puede entregar el paquete, ML **cancela la orden y devuelve el envío al
vendedor sin abrir ningún reclamo**. O sea: llega un webhook `orders_v2` con `status=cancelled`,
pero `GET /post-purchase/v1/claims/search?resource=order&type=return` devuelve **vacío**. Buscar
claims no alcanza para detectar estas devoluciones (incidente 2026-07-21: 11 órdenes de un mismo
pack restauraron stock con la mercadería todavía en viaje).

La señal real está en el **envío**: `order.shipping.id` → `GET /shipments/{id}` → `{ status, substatus }`.
El criterio que usa el hub es "¿la mercadería llegó a salir del depósito?":

| Envío | Qué significa | Stock |
|---|---|---|
| `pending`, `handling`, `ready_to_ship`, `to_be_agreed`, `cancelled` | nunca se despachó | ✅ restaura automático |
| sin `shipping.id` | no hay despacho que rastrear (a acordar, retiro en persona) | ✅ restaura automático |
| `shipped`, `delivered`, `not_delivered` (+ substatus `returning_to_sender`, `returned`, …) | la mercadería salió | ⏸ devolución pendiente de confirmar |

**El default es no restaurar.** `isSafeToAutoRestore` (`backend/src/lib/mlShipmentState.js`) mantiene
una lista blanca de estados seguros, no una lista negra de estados de devolución: un estado
desconocido cae del lado conservador. Una devolución pendiente de más la aprueba la usuaria y
termina restaurando igual; stock inventado, no.

Ojo con la excepción: **un 429 al consultar el envío no es información sobre la mercadería**. Las
cancelaciones que nunca se despacharon (y las órdenes cuyo pago ni entró) tienen que resolverse
solas, sin trabajo manual. Por eso, si ML no contesta, la orden se reencola y se reintenta hasta
`SHIPMENT_LOOKUP_MAX_ATTEMPTS` veces (worker de 1 min) en vez de decidir con datos que no tenemos;
recién agotados los reintentos queda como devolución pendiente, para que no se pierda en el limbo.
Las órdenes que nunca descontaron stock cortan antes de todo esto y no consultan nada.

Doble restauración: el flujo automático marca `restore` en `sync_processed_orders` y el manual
(`approvePendingReturn`) marca `return_restore`. Cada uno chequea la marca del otro antes de tocar
stock. Son operaciones distintas a propósito, para que aprobar el segundo ítem de una orden no se
bloquee con la marca que dejó el primero.

`sync_pending_returns` guarda `order_id` = nro de venta que ve la usuaria (el `pack_id` si la venta
salió de un carrito) y `sale_order_id` = id de la orden individual, que es el que traen los webhooks
y el que cruza con `sync_processed_orders`. Cruzar por `order_id` solo falla en ventas por pack.

Cada fila pendiente tiene dos salidas, porque no todas terminan en una restauración:
**Restaurar stock** (aprobar) suma en ML y en TN, y **Descartar** (`status = 'dismissed'`) la saca
de la lista sin tocar nada. Sin la segunda, una cancelación por falta de stock quedaría pendiente
para siempre y la lista dejaría de servir como aviso.

### Cancelación de ML: el stock de TN se espeja contra ML, no se suma a ciegas

En una venta de ML, ML descuenta su propio stock y el hub descuenta el de TN. La contracara
—cancelación → el hub le suma a TN— asumía que ML **siempre** devuelve la unidad a la publicación,
y no es así. Incidente 2026-08-11: la venta se canceló desde ML con motivo "no tengo stock"; ML
dejó su stock en 2 (correcto, la unidad no existía) y el hub dejó TN en 3, con stock real 2.

Dos cambios, en este orden:

1. **El motivo de la cancelación decide primero.** `needsManualReview`
   (`backend/src/lib/mlCancelReason.js`) lee `cancel_detail`: si la pidió el vendedor
   (`requested_by: seller`) o el motivo dice "sin stock", NO se restaura nada — queda como
   devolución pendiente para confirmar a mano. Sin `cancel_detail` (pago rechazado, timeout: la
   mayoría) sigue el camino automático, que igual verifica contra ML.
2. **El espejo.** `planMlCancellationMirror` (`syncService.js`) lee, antes de tocar nada, el
   `available_quantity` real del ítem/variación en ML y el stock de la variante en TN.
   `onMercadoLibreOrderCancelled` iguala TN al número de ML — nunca `TN + cantidad`. Si ML no sumó
   de su lado (`mlStock <= tnStock`), no se escribe nada y ese ítem sale marcado `mlNotRestored`,
   lo que deja una devolución pendiente **solo para ese ítem** (`insertPendingReturnsForOrder` con
   `only`). Como es un valor absoluto y no un delta, aplicarlo dos veces da lo mismo.

Si ML o TN no contestan, no hay espejo posible: la orden se reencola con el mismo contador que la
consulta del envío (`SHIPMENT_LOOKUP_MAX_ATTEMPTS`) y recién agotados los reintentos queda como
devolución pendiente. Un 429 no es información sobre el stock.

Dos detalles que evitan avisos de más:

- **Packs:** ML devuelve el stock de todas las órdenes del carrito de una, así que el espejo de la
  primera orden ya deja TN en el número final y las siguientes encuentran TN == ML. Eso NO es "ML
  no devolvió el stock": `mirroredPackSkus` (webhooks.js) recuerda por 10 min qué SKUs ya espejó
  cada pack.
- **Notificaciones repetidas:** ML manda varias por la misma orden. La revisión manual deja la
  marca `manual_review` en `sync_processed_orders`, porque descartar una devolución la saca del
  chequeo de duplicados y sin la marca volvería a aparecer con la próxima notificación.

### Devoluciones vía claim: el webhook de reclamos usaba el topic viejo de ML

Incidente 2026-08-12: dos devoluciones reales nunca aparecieron en `sync_pending_returns` (la
tabla estaba vacía en prod). Investigando con logs y la API real de la cuenta se encontraron tres
bugs apilados en el camino de "reclamo → devolución pendiente" (`backend/src/routes/webhooks.js`,
`backend/src/routes/sync.js`):

1. **ML migró el topic.** Ya no manda `topic: 'claims'`/`'claims_actions'`; manda
   `topic: 'post_purchase'` con el subtópico en el array `actions` (`actions: ['claims']`).
   Confirmado con logs reales de producción. El webhook filtraba por el topic viejo, así que
   **descartaba el 100% de las notificaciones de reclamos**. `isClaimsNotification()` en
   `webhooks.js` acepta ambos formatos.
2. **El discriminador de "es devolución" estaba mal.** Se filtraba por `claim.type === 'return'`,
   pero la doc de ML dice que lo correcto es `claim.related_entities.includes('return')` — un
   reclamo por producto defectuoso llega como `type: 'mediations'` con `related_entities:
   ['return']`, y ese caso se perdía. `claimHasReturn()` en `lib/mercadolibre.js` chequea ambos
   campos (el `type` se mantiene como respaldo porque la doc es inconsistente entre versiones).
3. **`ML_RETURN_CLOSED_STATUSES` excluía justo los estados donde hay que actuar.** Incluía
   `delivered` (= "devolución en manos del vendedor", el momento exacto de restaurar stock) y
   `expired` (= ML cerró la devolución sola al vencer el plazo de revisión). Una devolución
   real terminaba descartada en el momento en que dejaba de estar pendiente. Ahora la lista
   solo excluye estados donde no hay nada que restaurar (`cancelled`/`canceled`).

Las 2 devoluciones puntuales de ese incidente no perdieron stock: como el paquete no llegó a
destino, ML canceló la orden y esas cancelaciones sí pasaron por el camino de "entrega fallida"
(sección de arriba), que restauró el stock automáticamente sin depender del webhook de reclamos.
Los tres bugs de arriba solo afectan devoluciones que **sí** pasan por un claim de ML — arrepentimiento
o producto defectuoso sin que ML cancele la orden — que hasta este fix quedaban invisibles.

De paso se encontró que el filtro **"Devoluciones" del Historial** (`sync.component.ts`, columna
`source` de `sync_audit`) llevaba muerto desde siempre: la columna acepta `'venta' | 'manual' |
'devolucion'`, pero ningún camino de restauración por cancelación/devolución (`onMercadoLibreOrderCancelled`,
`onTiendaNubeOrderCancelled`, `approvePendingReturn`) le ponía `source: 'devolucion'` al insertar
en `sync_audit` — todo caía al default `'venta'`. Se agregó en los 4 puntos donde se restaura
stock por cancelación o devolución aprobada, así el filtro que ya existía en la UI queda con datos.

**Cancelación ≠ devolución** (2026-11-23): las restauraciones por orden cancelada (`Cancelación
ML`/`Cancelación TN`) se guardan con `source: 'cancelacion'` y tienen su propio filtro
"Cancelaciones" y tag en el Historial; `'devolucion'` queda solo para "Devolución aprobada"
(`approvePendingReturn`). La migración `2026-11-23_split_source_cancelacion` reetiquetó las filas
viejas por `product_label`, y `normalizeAuditSource` (`db.js`) corrige las tareas de la cola
encoladas antes con `'devolucion'`.

### Cola de tareas (`ml_pending_tasks`): locks que vencen

El worker (`backend/src/lib/mlTaskQueue.js`, tick cada 500 ms, espaciado hasta 5 s con la cola
vacía — ver "Egress de Supabase" más abajo) reclama una tarea y la pasa a
`processing`. Si el proceso se muere ahí en el medio — **un deploy es el caso típico** — nadie
vuelve a mirar esa fila: `claimNextMlTask` busca `pending`/`failed`, no `processing`. Incidente
2026-08-02: dos `stock_ml_set` quedaron "En proceso" con `intentos = 0` y sin error, esperando
para siempre.

El lock ahora **vence**. Dos piezas que van juntas:

- **Latido:** mientras la tarea corre, el worker refresca `locked_at` cada `MLTASK_HEARTBEAT_MS`
  (30 s) vía `touchMlTaskLock`.
- **Recuperación:** `claimNextMlTask` también toma las `processing` con `locked_at` más viejo que
  `MLTASK_STALE_LOCK_MS` (2 min = 4 latidos perdidos), sumando un intento para que una tarea que
  voltea al proceso una y otra vez termine en `failed` en vez de reiniciarlo en loop.

El latido no es un detalle: sin él, `locked_at` viejo también podría significar "tarea lenta" —
con ML en 429 sostenido el circuit breaker de `mlLimiter` pausa el caño hasta 5 min por intento —
y reclamar una tarea viva **duplicaría un `stock_ml`**, que es un delta, no un valor absoluto.
Con latido, un lock vencido solo puede significar que el proceso murió.

En la UI (tab **Cola ML**) esas tareas se muestran como **Trabada** (no "En proceso") y tienen
botón Reintentar; `retryMlTask` acepta `failed` o `processing` con lock vencido, nunca una
`processing` viva.

### Depósito Marañón: stock aparte de ML/TN

Sección (`/deposito`, tabla `deposito_stock`) para llevar el stock físico guardado en el depósito
Marañón — aparte del publicado en los canales. No es un espejo de nada: se carga y edita a mano.

Cada fila es `item_type = 'producto'` (vinculada a un SKU real del catálogo, con autocomplete que
reusa `GET /api/mapping/sources/{mercadolibre,tiendanube}` — los mismos endpoints que ya alimentan
el picker de mapeo) o `'embalaje'` (insumos sin canal — rollos de burbupack, cartón corrugado — que
nunca fueron ni van a ser un producto publicado, por eso `sku` es `NULL`). La ruta valida que un
`producto` tenga SKU y que un `embalaje` no lo tenga.

Los dos insumos de embalaje se precargan en `initDb()`, pero **solo si la tabla está vacía**
(mismo patrón que `ml_fee_tiers`): así una fila borrada a mano porque se dejó de comprar ese
insumo no resucita en cada reinicio del backend.

El ajuste rápido de cantidad (`PATCH /:id/ajustar`, botones +/-1 de la tabla) es un delta sobre el
valor guardado, no pisa un valor absoluto — evita que dos clics simultáneos se pisen entre sí.

**Productos en 0 no se listan** (2026-11-23): `GET /api/deposito` (`isListedDepositoItem`) y el
front esconden las filas `producto` con cantidad 0 — escritorio y celu, siempre (sin tilde para
verlas, a pedido de la usuaria). No se borran: el historial queda y volver a darlo de alta con ese
SKU **reusa la fila en 0** (`createDepositoItem`) en vez de dejar otra escondida. El embalaje en 0 sí
se ve (es el aviso de que hay que comprar). Un 0 no cambia `getDepositoStockBySku`.

**En Productos** (2026-12-06): cada par muestra un chip con el iconito del depósito y las unidades
(tarjeta, fila y hoja del celu). Sale de `GET /api/deposito` con la misma clave de query que la página
Depósito (`['deposito','items']`), sumado por SKU en el front: no cambia `GET /api/conflicts`.

**Historial por fila** (2026-11-17, `deposito_movements`): cada alta, ajuste (+/−), cambio de
cantidad al editar y baja deja una fila con `delta`, `quantity_after` y quién (`req.user.username`),
en la MISMA transacción que el cambio (`withDepositoTx` en `db.js`). El ajuste registra lo que cambió
de verdad (restar 5 con 3 en stock = −3; con 0 no deja nada) y editar sin tocar la cantidad no es
movimiento. Sin FK a propósito: al borrar la fila su historial queda, con label/unidad copiados.
`GET /api/deposito/:id/movimientos`; en el front `zc-deposito-history` (`pages/deposito/deposito-history/`),
que usan el relojito de la tabla (escritorio) y la hoja de detalle (celular). Lo anterior al
2026-11-17 no se pudo reconstruir: el historial arranca vacío.

**En el celular** (prototipo `docs/prototype/deposito-mobile.html`, opción B): en vez de la tabla
apilada, una lista compacta por tipo (Productos / Embalaje) con la cantidad a la derecha y la foto
del catálogo (el mismo de `/mapping/sources`, que ahora se carga al abrir la página); tocar una fila
abre una hoja con el +/− grande, atajos ±5/±10, Editar, Borrar (con confirmación) y el historial.
Agregar es un botón flotante. El formulario va por encima de la hoja (`.modal-backdrop.top`).

### Historial: el movimiento de LOS DOS canales

El hub solo escribe el canal espejo (vende ML → descuenta TN), así que el historial contaba media
historia: no mostraba lo que hacía el canal donde se vendió. Eso hacía invisible el caso "se
descontó en TN pero ML nunca descontó lo suyo".

Ahora cada venta registra **las dos caras**, y la del canal se toma de un dato **observado**:

1. `refreshMlItemInSnapshot` / `refreshTnProductInSnapshot` (`conflictsService.js`) leen el ítem real
   y diffean contra el snapshot; cada diferencia de stock entra al historial como
   `source: 'externo'` / `actor: 'plataforma'`. Esto también captura ediciones hechas desde el panel
   de ML/TN, que es la otra fuente típica de desincronización.
2. `attributeStockChangeToSale` (`db.js`) reetiqueta esa fila como "Venta ML"/"Venta TN" si matchea
   canal + SKU + delta dentro de 30 min. Si NO matchea, queda como cambio externo a propósito: un
   movimiento que no se corresponde con ninguna venta conocida es justo lo que hay que poder ver.

Separar detección de atribución hace que dé igual quién llegue primero, si el webhook del ítem o el
de la orden. `stockEcho.js` evita contar dos veces lo que escribió el propio hub: cada
`patchMlStock`/`patchTnStock` deja un eco (canal+ítem+valor, TTL 2 min) que el diff consume.

**Nada de esto puede perderse por un 429.** Dos guardas:

- `ml.getItemOrStatus` expone el status en vez de colapsar todo a `null`: `refreshMlItemInSnapshot`
  solo vacía las filas del snapshot ante un **404 confirmado**; ante 429 agotado o 5xx no toca nada
  (si no, una racha de 429 borraba el producto del catálogo y marcaba el evento como desincronizado
  sin que ML hubiera hecho nada). El lado TN ya distinguía 404 real de falla transitoria.
- Si la lectura falla, la venta encola una tarea **`stock_probe`** (única kind que no escribe nada:
  solo relee y registra). Reintenta con el backoff de la cola y, agotados los 5 intentos, queda
  visible en **Cola ML** con botón Reintentar. Que no haya nada que atribuir NO es error: significa
  que el canal no movió stock, y eso es exactamente lo que el historial debe mostrar.

En el modal de historial por SKU las dos caras se muestran agrupadas como un solo evento, con el
número en que quedó cada canal y un chip **desincronizado** cuando no coinciden o falta una cara.

#### El valor previo se lee ANTES de escribir en el canal, no después

Incidente 2026-09-05: se sincronizó a mano el stock de un producto (mismo valor en ML y TN) y quedó
actualizado en los dos canales, pero el historial solo registró la fila de TN — el modal mostraba
"Desincronizado" arrastrando un número de ML de días atrás. Confirmado con logs reales de
producción: el webhook `items` de ML (disparado por nuestro propio `PUT`) llegaba y refrescaba el
snapshot **antes** de que el worker mirara "de cuánto venía" para armar el audit. Como el snapshot
ya tenía el valor nuevo, el cambio parecía un no-op y la fila se descartaba.

`readMlSnapshotRow` / `readTnSnapshotRow` (`conflictsService.js`) leen el valor previo de la foto
**antes** de mandar el `PUT`/`PATCH` al canal — a diferencia de `patchMlStock`/`patchTnStock`/
`patchMlPrice`/`patchTnPrice`, que corren después y solo sirven para mantener la foto al día (su
valor de retorno ya no se usa para el historial). El eco (`rememberStockWrite`) también se anota
antes de escribir, y se olvida (`forgetStockWrite`) si el canal rechaza el write, para no tapar un
cambio externo real que después deje el stock en ese mismo valor. **Esto no adelanta cuándo se
escribe el historial**: la fila se sigue insertando solo después de que el canal confirma el
cambio (la regla que evita registrar un cambio que ML terminó rechazando con un 409 de concurrencia
sigue intacta) — lo único que cambia es de dónde sale el "antes". Sin requests extra a ML/TN: el
valor previo sale de la foto local, no de un GET adicional.

Aplica a los 4 puntos donde se lee "de cuánto venía" antes de escribir manualmente: stock ML
(`mlTaskQueue.js`, kind `stock_ml_set`), stock TN (`routes/conflicts.js`), precio ML
(`mlTaskQueue.js`, kind `price_ml`) y precio TN masivo (`pricingService.js`). No se tocó el camino
de venta/devolución (`stock_ml`, `deductStockTiendaNube`, etc.): ahí no hay una escritura manual del
usuario que dispare esta carrera de la misma forma, y ya tienen su propia cobertura de tests.

En el modal, `missingChannel()` (`product-history-dialog.component.ts`) ahora también muestra
"sin cambio" para un cambio **manual** de una sola cara (antes solo lo hacía para ventas, con
`packId`) — sigue sin mostrarlo para un cambio **externo** suelto (alguien editó un canal desde su
panel), porque ahí no hay espejo que esperar. El chip del header (`latestState()`) puede recibir el
stock real de catálogo por input (`mlStock`/`tnStock`, pasado desde Precio y stock) y lo prefiere
sobre el valor arrastrado del historial — así un evento viejo sin fila no deja "mintiendo" el chip
de arriba aunque los canales ya estén iguales.

No se hizo backfill de los eventos ya perdidos (no hay dato real que reconstruir) ni se agregó diff
en el crawl completo (nadie edita stock a mano en los paneles de ML/TN; todo pasa por la app o por
webhooks de venta/devolución).

#### Historial de PRECIOS (`price_audit`): todos los caminos que cambian un precio

Hasta 2026-10-12 solo lo escribía "Precios" (aplicar lista). Ahora cada camino deja su fila, con
`source`: `bulk` (Precios), `manual` (Precio y stock → `/conflicts/update-prices` y el editor de
publicaciones, que rotula "Edición de publicación"; el `price_ml` viaja con
`contextJson: {source:'manual'}` y TN pasa por `setTnPriceManual` en `services/tnManualWrites.js`), `sync` ("Sincronizar precios" del Dashboard,
`syncPricesForSku`, ML → TN) y `externo` (cambiado desde el panel de ML/TN o una promoción de ML,
detectado por `diffPriceRows` en `refreshMlItemInSnapshot`/`refreshTnProductInSnapshot`, solo por
webhook — igual que el stock, el crawl completo no diffea). Mismas reglas que el stock: previo leído
de la foto ANTES de escribir, no se registra si el precio no se movió, y un **eco de precio**
(`rememberPriceWrite`/`matchPriceEcho` en `stockEcho.js`) para que el webhook no registre como
externo lo que escribió el hub. A diferencia del de stock, el eco de precio **no se consume** al
primer match (vence por TTL): en ML el precio es del ítem entero, así que un write produce N filas en
el diff. Por lo mismo, un cambio de precio en un ítem legacy registra **una fila por cada SKU del
ítem** (`readMlSnapshotRows`), y "aplicar a todas las variantes" en TN una por cada SKU del producto
(`readTnSnapshotRows`). Precio 0 en la foto = desconocido, no cuenta como cambio.

El modal de historial del producto tiene dos pestañas, **Stock** y **Precio** (`initialTab`; desde
Precios abre en Precio). Las filas de ML y TN de un mismo "aplicar" (mismo `source`, < 60 s) se
muestran como un solo evento; las externas van sueltas.

#### Estructura de la página "Historial y cola" (`/sincronizacion`, `pages/sync/`)

2026-10-16: el `.scss` único pasó el tope de 16 kB por hoja y el build de prod fallaba (mismo caso que
Precios). `sync.component` quedó como página contenedora (encabezado, pestañas con `?tab=`, pestaña
Estado) y provee `SyncStore` (`sync.store.ts`: el historial —filtros, página, filas—, que sobrevive a
cambiar de pestaña y que recarga "Restaurar stock" desde Devoluciones, y las queries de devoluciones y
Cola ML, que alimentan los contadores). `historial/`, `devoluciones/` y `cola/` son `OnPush` y se montan
solo mientras se ven: Devoluciones crawlea ML al montarse (una vez por apertura, igual que antes). La
base de estilos va sin encapsulación bajo `:where(.sync-page)`; cada pestaña trae lo suyo. Fixtures de
los specs en `sync.testing.ts`.

**En el celular** (2026-11-20, prototipo `docs/prototype/sync-mobile.html`, opción B): sin pestañas.
`SyncComponent` elige con `mediaSignal(PHONE_QUERY)` y muestra `zc-sync-phone` (`phone/`): tres números
arriba que filtran (Devoluciones · Con error · En cola — las `stuck` cuentan como error aunque el backend
las cuente activas), debajo lo que espera algo (devoluciones con Restaurar/Descartar, tareas falladas o
trabadas con Reintentar) y después el historial compacto por día. Tocar un movimiento abre una hoja con el
antes → después, los ids, Revertir y "Ver todo el historial de este SKU" (el `zc-product-history-dialog` de
Precio y stock); una tarea, su error completo. Reintentar una venta / agregar una devolución son botones
flotantes con hoja, y Estado va en una hoja que abre el engranaje (mismo `ng-template` que la pestaña). El
acceso directo "Devoluciones" del menú abre el celu filtrado en devoluciones (`initialFocus`). Como las
devoluciones están en la pantalla principal, en el celu el crawl de reclamos corre al abrir la página (el
backend se protege igual). Las etiquetas que comparten las dos vistas están en `sync.utils.ts`. En tablet la
tabla de la Cola ML esconde Variación e Intentos. Specs: `mockPhone()` de `sync.testing.ts`.
**Usuarios en el celu**: lista compacta (avatar, rol, último ingreso) + hoja con Editar / Cerrar sesiones /
Borrar, y "Nuevo" flotante (`phone()` en `usuarios.component`).

### Actualizar precios: varias listas del proveedor + pestaña "Mapeo con el proveedor"

Incidente 2026-10-13: al importar una lista, "34 mapeos automáticos · 0 costos actualizados", y la
planilla mostraba todo "sin mapear". Tres causas (`services/pricingService.js`):

1. **Índice SKU → canal vacío tras un deploy.** `store.js` lo llena solo al correr el análisis de
   Conflictos / Precio y stock; Precios lo usaba sin poblarlo (la tabla marcaba "sin mapear", el
   import no tenía productos contra qué matchear y "Aplicar" decía "sin ítem de ML"). Ahora
   `loadCatalogContext()` lee la foto (`getCatalogRows`, sin pegarle a ML/TN) y, si el índice está
   vacío, lo puebla con `setResolutionFromAnalysis` — lo llaman `getPreview`, `previewImport`,
   `confirmImport`, `getMappingState` y `enqueueApply`. Arma también sku → nombre de la
   publicación (`buildSkuNames`) y se cachea 60 s (la foto se lee entera de Postgres = egress).
2. **"Mapeos automáticos" contaba los de OTRAS listas.** La usuaria importa 3 listas; el matcher
   da por `auto` todo mapeo ya guardado aunque su código no venga en esta lista.
   `splitMappingByList` separa `inList` (toma precio de acá) / `otherLists` / `review` /
   `unmatched` / `codesWithoutProduct`. `confirmImport` devuelve ese `summary` y el modal ya no se
   cierra: muestra qué tomó precio, qué es de otra lista y qué quedó sin código.
3. **No había forma de ver lo que no mapeó.** La planilla lista solo SKUs con costo cargado (no es
   paginación). Pestaña nueva **Mapeo con el proveedor** (`?tab=mapeo`,
   `pages/precios/mapeo/`): todos los productos de la tienda + los packs con código propio, con su
   código, de qué lista sale (`getLatestPriceListItems`: lista más reciente que trae el código) y si
   tienen costo; filtros Con/Sin código y por lista; asignar/cambiar/sacar un código a mano.
   `confirmMapping`/`confirmPackMapping` ahora **vuelcan el costo al momento** desde esa lista (un
   pack no pisa a sus modelos con mapeo individual, mismo criterio que `applyListCosts`).

Los productos sueltos llevan `name` solo para mostrar: NO va en `label`, que es lo que usa el
escalón "parecido por descripción" del matcher (con 3 listas llenaría el import de sugerencias
falsas). En la planilla los packs arrancan **plegados** (rango de precios TN/ML en el encabezado,
checkbox que selecciona todo el pack, se abren solos al buscar), y la etiqueta "sin mapear" pasó a
"no publicado" (es "el SKU no está en ML ni TN", no "sin código del proveedor").

**Pendiente de aplicar.** Importar una lista guarda los costos al toque, pero en ML/TN no cambia
nada hasta "Aplicar". Para saber qué falta, `getPreview` compara el precio a aplicar (el ajustado si
lo hay) contra el publicado hoy, leído de la foto (`buildSkuPrices`, usando la publicación que
resuelve el índice — con un SKU repetido no compara contra otra; precio 0 = desconocido):
`pendingMl`/`pendingTn` (tolerancia de medio peso). `mlQueued` = hay un `price_ml` activo para el
ítem (`getActiveMlTasks`): ya se aplicó y la cola no terminó — no cuenta como pendiente, y mientras
haya alguno la planilla se refresca cada 10 s. La caché de la foto bajó a 15 s y `enqueueApply` la
invalida. En el front: "hoy $X +Y%" bajo cada precio, chip "pendiente de aplicar", conteo por pack,
filtro **Solo pendientes** (abre los packs) y **Seleccionar pendientes**. Hasta acá la columna de
delta existía pero nunca se mostraba: la ruta no le pasaba los precios actuales a `getPreview`.
La línea de cada pack (aunque esté plegado) lleva por canal un chip **sube** (verde) / **baja**
(rojo) / mezcla (ámbar) con el % o el rango de lo pendiente contra lo publicado hoy (`priceTrend` en
`precios.utils.ts`; lo que está en cola de ML no cuenta). En esa misma línea, TN y ML son inputs:
un precio ahí es el ajuste de TODOS los modelos del pack (`PUT /api/pricing/override` con
`items`, `saveOverrides`); en un modelo cuyo calculado ya es ese precio no queda ajuste, y vacío
saca los ajustes del pack. Con modelos a distinto precio el input va vacío con el rango de
placeholder. La barra de acciones de la planilla es
`sticky` dentro del contenido, no `fixed` contra la ventana: así tapaba el pie del menú lateral.

#### Códigos con letras y mapeo automático (2026-10-14)

Incidente: la pestaña Mapeo mostraba packs "sin código" con el SKU (`39000`) tal cual en la lista.
Las 3 listas reales (Mi Punto Cero, Escolar, Be Positive; fixtures `backend/test/pdf*.fixture.txt`,
texto extraído con pdfjs igual que el front) destaparon cuatro problemas:

1. **El parser solo entendía dígitos** (`supplierListParser.js`). `BP700V` salía `700` y las filas
   siguientes, "sin código", lo **heredaban**: las 46 filas de Be Positive con código `700`, todas
   "válidas". Escolar igual (`V100`→`100`, `CARPETASV100` se comía la `V`). Ahora `CODE` admite
   prefijo (`BP`/`BPN`/`V`/`R`/`LV`/`REP`/`FULL `, también en minúscula), sufijo `V` y rangos
   (`BP3505-3507`), y se guarda en mayúsculas (`canonicalCode`). El encabezado de sección pegado
   se corta lo más corto posible y no puede arrancar donde arranca un código. **Solo hereda una
   fila que no empieza con nada parecido a un código** (`CODE_LIKE`); si no, se marca "código no
   reconocido". El `*` de "no se fracciona" puede venir con un espacio antes.
2. **El mapeo solo se calculaba al importar.** `autoMapFromLists` (pricingService) corre en
   `getMappingState`, en `getPreview` (con throttle de 60 s) y en `confirmImport`: mapea lo que
   coincide con un código de alguna lista importada (`price_list_items`, no `supplier_codes`) y no
   tiene mapeo, y le vuelca el costo de la lista más reciente. Nunca pisa un mapeo existente. Si un
   pack con SKU propio no matchea, prueba con cada modelo.
   **Modelos sumados a un pack ya mapeado** (2026-10-18): como el mapeo del pack ya existía, no era
   "nuevo" y a esos modelos nunca se les volcaba el precio — quedaban "del pack · sin costo".
   `fillPackMembersWithoutCost` (en el mismo pase) les vuelca el de la lista más reciente, solo si no
   tienen ningún costo, ni mapeo propio, ni el código sacado a mano.
3. **`savedMap` indexado por SKU**: los packs no tienen SKU único (Viejos/Nuevos comparten `39000`)
   y el mapeo de uno se le pegaba al otro como "ya confirmado" → nunca se guardaba. Ahora la clave
   es `entityKey` (`pack:<id>` / `sku:<sku>`).
4. **`CODIGO-variante` (`39000-CORAZONES`) es automático** (`base`, y `group` dentro de un código
   múltiple): es la convención de la usuaria y el código base tiene que coincidir exacto. Solo el
   parecido por descripción (`text`) queda como sugerencia.

**Sacar un código a mano deja una marca** (`match_source = 'removed'`, código vacío;
`markSkuCodeRemoved`/`markPackCodeRemoved`) para que el mapeo automático no lo vuelva a poner;
`getSkuCodeMap`/`getPackCodeMap` la ignoran (Pedidos y Precios no la ven). Mapear a mano la pisa.
En un modelo de pack, sacar su código propio lo devuelve al del pack.

En la pestaña Mapeo un pack con código propio es un grupo plegable: el encabezado tiene el código
del pack y adentro van sus modelos (`members` en `getMappingState`) con el código del que sale su
precio — "del pack" o uno propio ("Código propio" lo asigna por SKU). Lo que se mapeó solo en esa
lectura vuelve en `autoMapped` y la UI lo avisa.

**Borrar una lista** (`DELETE /api/pricing/lists/:id`, ícono en Historial de listas): borra sus
ítems y poda de `supplier_codes` los códigos que ya no están en ninguna lista ni mapeo. Los costos
ya volcados no se tocan. Las importaciones de Be Positive / Escolar anteriores a este fix tienen
códigos inventados: hay que borrarlas y volver a importar.

#### Aplicar a ML y TN: tandas de TN, detalle de fallos y pestaña "Aplicaciones" (2026-10-18)

Antes de aplicar 361 productos de una, tres huecos de `enqueueApply` (`pricingService.js`):

- **TN por tanda** (`applyTnPrices`): el bulk va de a 50 variantes y cada tanda es independiente.
  Antes, si fallaba la 5.ª tanda, las 4 anteriores ya estaban publicadas en TN pero TODO se marcaba
  fallido, se olvidaban los ecos y no se escribía `price_audit` (el webhook las registraba como
  "externo"). Ahora lo aplicado se registra y parchea en la foto, y las tandas siguientes se siguen
  mandando.
- **Detalle de lo que falló**: la planilla mostraba solo "N con problemas"; ahora lista SKU, canal y
  motivo (`applyFailures`) con link a Aplicaciones.
- **Registro de cada "Aplicar"** (`price_apply_runs` + `price_apply_items`, una fila por SKU y canal,
  con el precio que se mandó y los ids de ML/TN). El estado de ML NO se copia: se resuelve en vivo
  contra su tarea de `ml_pending_tasks` (`APPLY_ITEM_STATUS_SQL` en `db.js`: `queued` → `retrying`
  mientras la cola reintenta sola → `ok` / `failed` con 5 intentos, el motivo es su `last_error`).
  TN guarda el suyo. `skipped` = sin costo / sin publicación mapeada (no se reintenta: se corrige y
  se vuelve a aplicar). Pestaña **Aplicaciones** de Precios (`?tab=aplicaciones`,
  `pages/precios/aplicaciones/`, se refresca cada 10 s mientras haya algo en cola) con
  **Reintentar fallidos** por aplicación o por fila (`POST /api/pricing/apply-runs/:id/retry`,
  `retryApplyRun`): reintenta con el MISMO precio de esa vez — ML reencola con la misma clave
  (`price_ml:<item>:<precio>`, la cola la vuelve a `pending` con intentos en 0), TN reenvía el bulk.
  El registro va al final y en su propio `catch`: si falla, lo aplicado no se ve afectado (sin `runId`).

#### Proveedores y configuraciones de descuento (2026-10-15)

Hasta acá "proveedor" era el string fijo `'punto_cero'` y el descuento venía de la lista importada
(copiado a cada `product_costs`): no había forma de tener agendas al 30+5 y el resto al 25+5 del
mismo proveedor, ni Bic sin descuento, ni de ver qué descuento llevaba cada producto. Diseño:
`docs/plans/2026-10-15-precios-proveedores-descuentos.md`.

- **Tablas** (`initDb()`, migración `2026-10-15_suppliers_discount_profiles`): `suppliers` (`key`
  slug inmutable — los `'punto_cero'` ya guardados siguen valiendo), `discount_profiles` (configs de
  CADA proveedor, una `is_default`), `product_suppliers` (pack o SKU ↔ proveedor, con su config o
  `NULL` = sin config propia) y `product_costs.supplier_key` = **proveedor vigente**, el que manda el
  costo. La migración crea "General" con el default viejo de Ajustes y una config por cada combinación
  de % que ya tenían los costos (asignada al pack entero si todos sus modelos la comparten), así
  ningún costo se movió.
- **El descuento se resuelve en vivo** (`lib/discountResolver.js`, puro): config del SKU para su
  proveedor vigente → la del pack → la default del proveedor → sin proveedor = 0. No se copia al
  costo: editar una config mueve el precio de todo lo que la usa (y queda "pendiente de aplicar").
  `product_costs.discount_1/2` y `pricing_settings.default_discount_*` quedan sin uso. Un costo
  unitario directo no lleva descuento (ya es neto).
- **Un código por proveedor**: `sku_code_map` / `pack_code_map` / `supplier_codes` pasaron a PK
  compuesta con `supplier`. Importar, el mapeo automático (`autoMapFromLists`, ahora un pase por
  proveedor), `applyListCosts` y mapear a mano trabajan con los mapas de ESE proveedor, y solo
  vuelcan costo a un SKU cuyo vigente es ese proveedor o que todavía no tiene (y pasa a serlo): con
  dos proveedores, la lista del que no es vigente no pisa nada. **El vigente se elige a mano**
  (`PUT /api/pricing/vigente`): toma el precio de la última lista de ese proveedor con su código;
  sin precio de lista, deja el costo y lo devuelve en `withoutPrice`. A la fábrica (Pedidos) va el
  código del proveedor DEL PEDIDO (ver "Pedidos al proveedor"); `pickVigenteCodes` solo queda para
  el catálogo pedido sin proveedor.
- **Importar**: el modal pide proveedor + config (precargada con la default). La elegida va **solo**
  a lo de la lista sin config propia (`onlyIfMissing`); lo que ya tiene una (los packs de agendas)
  la conserva, y el resumen lo dice.
- **Asignación masiva** (`PUT /api/pricing/assignments`): un pack seleccionado entero se asigna como
  pack y eso limpia la config propia de sus modelos para ese proveedor (si no, una fila suelta
  vieja taparía la del pack). Elegir la default guarda `NULL`.
- **UI** (`pages/precios/`): una pestaña por proveedor (`?proveedor=`, "Todos" = todo) con tarjetas de
  sus configs (editar, hacer default, borrar — la default no se borra; borrar una deja lo que la usaba
  en la del pack/default). La tabla muestra **precio del bulto** ("12 u. · $X c/u"), columna
  **Descuento** (chip de la config + "−25% −5%", tooltip con la cadena hasta el costo unitario) y el
  valor final pasó como línea secundaria de "Te queda". Barra: "Asignar descuento…" y "Proveedor
  vigente…". Mapeo: en un proveedor edita sus códigos; en "Todos" es de solo lectura y muestra el
  código de cada proveedor. Borrar un proveedor con listas o productos vigentes da 409.
- **Fuera de Precios** (2026-10-16): el proveedor + config también se eligen en **Crear/Editar
  producto** ("Precios y ganancia": selects Proveedor y Descuento en vez de los % sueltos, que quedan
  sin uso en `DraftCost`) y en **Productos** (chip en cada tarjeta y en cada pack de la pestaña
  Packs → `zc-product-supplier-dialog`). En Productos también se puede tildar varios (por SKU, la selección sobrevive a
  cambiar de página/búsqueda) y "Asignar proveedor…" los manda juntos con `bulk: true`: cada SKU de un
  pack asigna su pack (una vez) y los sueltos van por SKU (`bulkSupplierTargets`), en vez de tratar
  la lista como las variantes de UN producto. Todo pasa por `setProductSupplier` (`PUT
  /api/pricing/product-supplier`): se asigna al pack si el producto es un pack o todos sus SKUs son
  de uno (`supplierTargets`, `discountResolver.js`), si no a cada SKU; con costo lo guarda con ese
  proveedor como vigente, sin costo solo mueve el vigente de lo que ya tenía costo de otro. Se lee
  con `GET /api/pricing/product-suppliers` (`getProductSupplierOverview`). Al crear viaja en
  `payload.supplier` y lo aplica el publish worker (`publishSupplier.js`) después de la alerta (que
  puede crear el pack), solo con alguna unidad `ok`. En la edición NO es una operación de ML/TN: se
  carga desde Precios al abrir y tiene su propio botón "Guardar en Precios".
- **Varios proveedores por producto** (2026-10-17). La base ya lo soportaba (`product_suppliers` es
  N:N); lo que faltaba era la UI. El diálogo de Productos (`zc-product-supplier-dialog`) es UNO solo
  para un producto, un pack y la selección masiva: una lista con TODOS los proveedores con tildes
  (botones `role="checkbox"`, no `<input>`: el tilde a medias no se sincroniza bien con `[checked]`);
  cada tildado lleva su select de config y un radio de vigente. Hasta 2026-10-17 el individual tenía
  un select + botón "Agregar" y, con "sin proveedor", elegir en el select y Guardar sin tocar Agregar
  mandaba la lista vacía: no guardaba nada. Un producto viaja como `suppliers: [{supplierKey, profileId}]` en `PUT /pricing/product-supplier`
  (`supplierKey` = vigente, 400 si hay proveedores sin vigente): los que ya no están se sacan y, si
  el vigente cambia sin costo cargado, toma el precio de su última lista (`setVigenteSupplier`, con
  `withoutPrice` si no hay). Con varios productos tildados (cada uno tiene su lista, `bySku`) solo se
  aplica lo tocado: un proveedor que tienen algunos sale a medias (a medias → todos → ninguno → a
  medias) y no se toca si no se cambia; destildar → `POST /pricing/product-supplier/remove` por
  proveedor; tildar o cambiar config → `PUT` con `bulk` (`makeVigente: false` salvo el vigente, que
  va al final). Config "Mantener la de cada uno" = `keepProfile: true` (upsert `onlyIfMissing`, no
  pisa la config propia de nadie). Vigente opcional ("No cambiar el vigente"). En Crear/Editar producto: "Proveedor vigente" + "También
  se compra a" (`DraftCost.otherSuppliers`; un borrador viejo sin ese campo manda solo el vigente,
  como antes, y no saca nada). En Precios, en la pestaña de un proveedor: **Quitar de X…**
  (`/assignments/remove`). `GET /product-suppliers` suma `discounts` (la config con cada proveedor).
  **Quitar un proveedor** (`detachSupplier`) borra la asignación (del pack y de sus modelos) y deja la
  marca de código "sacado" para ese proveedor en el pack y en cada modelo: si no, el código mapeado
  lo seguiría contando como proveedor (`suppliersOf` cuenta códigos) y el mapeo automático lo volvería
  a poner con la próxima lista. Lo que lo tenía de vigente queda sin vigente (costo intacto, sin
  descuento) y vuelve en `lostVigente` para avisar. Sacar un SKU suelto de un pack cuyo pack tiene
  código de ese proveedor no alcanza (el pack lo sigue trayendo): se saca el pack.
- **Proveedor al crear/editar un pack** (2026-10-18). El formulario de alta y el de edición de
  Productos → Packs traen la misma lista de proveedores con tilde + config + vigente que el diálogo
  `zc-product-supplier-dialog`: la lista y sus reglas (qué arranca tildado, el ciclo del tilde a
  medias, quién queda de vigente, el pedido a mandar, el aviso de `withoutPrice`/`lostVigente`) viven
  en `SupplierPicker` + `<zc-supplier-picker>` (`shared/components/product-supplier-dialog/supplier-picker.ts`)
  y el diálogo es solo la cáscara. Al crear, si se tildó alguno, después de sumar los modelos va
  `PUT /pricing/product-supplier` con `packId` y `skus: []` (el backend toma los modelos del pack);
  nada tildado = no se toca nada. Al editar solo se manda si la lista cambió (`picker.dirty()`). Si el
  proveedor falla, el pack queda creado/guardado y se avisa arriba de la lista. **Un pack sin modelos
  ya puede tener proveedor**: `setProductSupplier` acepta `packId` de un pack existente con la lista
  vacía (antes 400 "Faltan los productos"), y para saber qué proveedores sacar también mira lo
  asignado al pack mismo (un pack vacío no tiene SKUs de donde leerlo). Del lado del front, un pack
  vacío lee sus proveedores de `byPack` (chip e ícono de tienda, que ya no está deshabilitado).
- **"Costo del producto" dice qué config se aplica** (2026-10-18). La opción sin config propia del
  select Descuento decía "La del pack o la default". Ahora dice cuál en concreto, con el mismo orden
  que `discountResolver` (sin config propia del SKU → la del pack para ese proveedor → la default):
  "La del pack (Agendas · −30% −5%)" / "La default del proveedor (General · −25% −5%)" / "Sin
  descuento" (`inheritedDiscountLabel`, `cost-form-dialog.component.ts`). El pack sale de
  `row.pack` o de `packBySku`, que ahora devuelve `GET /pricing/product-suppliers` junto a `byPack`.
- **Filtros de Productos** (2026-10-17, `components/product-filters/`, diseño en
  `docs/prototype/productos-filtros.html`, opción D): una sola tarjeta con el buscador arriba y una
  hilera abajo — Stock como segmentado con sus conteos de siempre y botones Proveedor (uno o "Sin
  proveedor") / Alerta (con/sin regla) / Pack (modelo de algún pack del hub o no; hasta 2026-10-18 miraba
  `bulk_qty` de Precios y un modelo de pack sin bulto salía como "sin"). Se filtra en
  `GET /api/conflicts` ANTES de paginar (`supplier=<key>|none`, `alert=with|without`,
  `pack=with|without`; `getSkuFilterFacets` en pricingService). Proveedor = cualquiera de los suyos
  (`suppliersOf`), no solo el vigente. `withoutAlertRule=1` sigue siendo alias de `alert=without`.
- **Productos de un proveedor sin costo** (2026-10-17): la planilla se arma solo con `product_costs`,
  así que un proveedor con productos asignados (desde Productos / Crear producto) pero sin costo
  mostraba "0" y la planilla vacía. `GET /pricing/preview` suma `uncosted`
  (`getUncostedSupplierProducts`: SKUs con proveedor y sin costo); cuentan en la pestaña y la planilla
  los lista abajo, "Sin costo cargado", agrupados por pack, con "Cargar costo" (costo nuevo con el
  proveedor de la pestaña como vigente). En Mapeo cada producto trae `suppliers` y la pestaña de un
  proveedor arranca en **De X** (sus productos) si tiene alguno; **Toda la tienda** es la vista de
  siempre, para asignarle códigos a lo que todavía no es suyo. Ojo: "Punto Cero" = todo lo que tenía
  costo antes de que existieran los proveedores (la migración lo dejó de vigente).
- **Cargar costo masivo** (2026-10-18): en la planilla se pueden tildar también los productos de
  "Sin costo cargado" (por fila, por pack o todos) y la barra suma **Cargar costo…**: abre el mismo
  `zc-cost-form-dialog` con `prefill.bulkLabels` y guarda el mismo bulto/costo en cada SKU tildado
  (con o sin costo previo). Cada SKU conserva su nombre (el campo Nombre no se muestra) y la config de
  descuento arranca en "Mantener la de cada uno" (no se manda `profileId`). Con uno solo tildado es el
  formulario de siempre. "Aplicar a ML y TN" solo toma lo tildado que ya tiene costo.
- `@for (…; track …)` con `??` rompe el compilador de Angular (`tmp_N is not defined` en runtime):
  usar `track a + '|' + b`.
- **En el celular** (2026-11-20, prototipo `docs/prototype/precios-mobile.html`, opción B): la
  planilla (`planilla/planilla-phone.component.*`, `zc-planilla-phone`) reemplaza la tabla: tres
  números arriba que filtran (Por aplicar / En cola ML / Fallaron = fallidos de la última aplicación,
  lleva a Aplicaciones), tarjetas por pack o producto separadas en Suben / Bajan / Por aplicar / En la
  cola de ML con hoy → nuevo por canal, y "Al día" y "Sin costo cargado" plegados abajo. Un botón fijo
  **Aplicar los N** abre una hoja de confirmación (destildar alguno, Solo TN / Solo ML vía `channels`
  de `POST /pricing/apply`). Tocar una tarjeta abre una hoja con los precios TN/ML (en un pack, el
  mismo para todos los modelos; igual al calculado o vacío = sin ajuste, como en la compu), sus
  modelos, editar costo e historial. Tildar, asignar descuento/proveedor y quitar en masa siguen
  siendo de la compu. Aplicaciones: tarjetas + hoja con lo que falló y Reintentar. Las configs del
  proveedor pasan a una línea "Descuento: …" que abre `zc-supplier-panel` en una hoja. Mapeo y los
  diálogos quedan como antes. Se elige con `mediaSignal(PHONE_QUERY)`; tablet y escritorio no cambian.
  En los specs, `precios.component.spec.ts` mockea `matchMedia` (escritorio por defecto) y
  `fakeViewport` recrea la página.
- **Estructura de la página** (2026-10-15, el `.scss` único pasó el tope de 16 kB por hoja de
  `angular.json` y el build de producción fallaba): `precios.component` es solo la página contenedora
  (encabezado, pestañas, qué diálogo está abierto) y provee `PreciosStore` (`precios.store.ts`: las
  queries de config y planilla, pestaña de proveedor / vista en la URL, `changedSkus`, `notice`,
  `dialog`). Adentro, todos `OnPush`: `planilla/` (tabla, selección, aplicar, `zc-assign-dialog`),
  `proveedor/` (tarjetas de configs) y `dialogs/` (Ajustes, Importar, Costo, Historial de listas,
  Proveedor, Configuración), cada diálogo solo existe mientras está abierto. Helpers puros en
  `precios.utils.ts`. Los estilos de base (botones, badges, modales, campos) van una sola vez en
  `precios.component.scss` sin encapsulación y bajo `:where(.pr-page)` — especificidad cero, así el
  estilo propio de cada componente (y los de Mapeo) los pisa; cada componente trae solo lo suyo.

### Alertas de stock: sugerencia de reposición por pack, no por modelo

En "Para reponer" (`backend/src/services/alertsService.js`, `frontend/.../pages/alertas/`), cuando
un producto tiene pack la sugerencia de "a pedir" es del PACK completo, no de cada modelo por
separado. Antes se calculaba por SKU y se sumaban los packs de cada fila del grupo, lo que
multiplicaba la cantidad real por la cantidad de modelos en el pack (un pack surtido de 8 modelos
con 3 disparados de una pedía "3 packs" en vez de 1).

- **`computeShortfall(threshold, stockEffective) = max(threshold - stock, 1)`**: cuánto falta para
  llegar justo al umbral (sin colchón del doble; es un default editable, no impuesto).
- **`computePackSuggestedQty(members, pack)`**: la cantidad de packs es `ceil(max(faltante de cada
  modelo del pack) / unidades de ESE modelo por pack)` — manda el modelo con MENOS stock, porque
  pedir lo que él necesita también cubre a los demás. Las unidades de un modelo por pack son
  `floor(unitCount / modelCount)`: el pack reparte sus `unitCount` unidades entre TODOS sus modelos
  (`modelCount` = `pack.skus.length`, el total del pack, no solo los que hoy están bajos) a partes
  iguales — un pack de 8 con 3 modelos trae ~2,6 de cada uno, se cuentan **2** (piso, nunca menos de
  1, para no sobreestimar). Con `modelCount === unitCount` da 1 (1 modelo por unidad); con un pack
  `single` (`modelCount = 1`) da `unitCount` entero — mismo cálculo para los dos `mode`, no hace
  falta bifurcar. `modelCount` se arma en `buildSkuPackIndex` a partir del pack completo, no de los
  SKUs que aparecen en la lista de "Para reponer" (que pueden ser menos si no todos dispararon alerta).
- **Un SKU con pack no tiene sugerencia propia** (`RestockRow.suggested = null`): la sugerencia real
  es la del pack, repetida en `row.pack.suggestedPacks` de cada fila del grupo para que agrupar en
  el front sea trivial. La celda "A pedir" de ese modelo queda vacía y editable a mano (para pedir
  un extra puntual de un modelo específico), no lo pisa la sugerencia calculada.
- **Ajustes manuales (`restock_order_overrides`, `PUT /alerts/restock/override`)**: la usuaria puede
  pisar tanto la sugerencia de un SKU como la de un pack completo; `qty: null` borra el ajuste y
  vuelve al valor calculado. Son del pedido en curso, no config permanente — "Marcar pedido como
  hecho" los limpia (`clearRestockOverrides` en `closeRestockPeriod`).
- **SKU propio del pack** (`product_packs.sku`, opcional, NO único): el proveedor a veces le pone
  su propio código al pack armado, distinto del SKU de cada modelo. Se edita en Productos → Packs
  y se muestra al lado del nombre del pack en "Para reponer". Puede repetirse entre packs: un
  mismo producto a veces viene en pack de modelos viejos y en pack de modelos nuevos, y el
  proveedor le da el mismo código a los dos — sigue siendo el mismo producto, solo cambian los
  modelos que trae. Por eso NO hay constraint de unicidad en la columna (se sacó el índice único
  que había).
- **Stock en Depósito Marañón** (`RestockRow.depositoStock`, sumando filas `producto` de
  `deposito_stock` con ese SKU): se muestra en la fila para saber, antes de pedirle al proveedor,
  si ya hay unidades a mano guardadas en el depósito. Es informativo — no descuenta del faltante
  calculado ni cambia el estado de la fila.
- **Descartar una fila (`restock_dismissed`, `PUT /alerts/restock/:sku/dismiss`)**: una vez que el
  estado pasa a "Ya repuesto" la usuaria puede sacar esa fila del pedido en curso a mano (no la
  quiere pedir de nuevo). El descarte no es un default global: vuelve a aparecer solo si el SKU
  dispara una alerta NUEVA después de descartarla (`dismissed_at` comparado contra el último
  `created_at` de `stock_notifications` para ese SKU en `getRestockList`) — así un yo-yo de stock
  (repuesto → bajo otra vez) no la esconde para siempre. Se limpia al cerrar el período, mismo
  motivo que `restock_order_overrides`: es del pedido en curso, no config permanente.

**Editar la alerta sin salir de Productos** (2026-12-26): la campanita de cada par (y "Alerta de stock"
en la hoja del celu) abre `zc-threshold-sheet` ahí mismo —crear, cambiar, silenciar o quitar— en vez de
ir a `/alertas`. Si las reglas no se pudieron leer, avisa y no abre (ofrecer "Crear" pisaría el umbral
guardado). En Alertas → Reglas, la fila en edición (la que abre el buscador) también tiene Quitar.

### Pedidos al proveedor (`/pedidos`): las alertas sugieren, la usuaria decide

"Para reponer" mezclaba avisar con armar el pedido, y el pedido no quedaba guardado. Pero no todo lo
que avisa se pide (hay en el depósito; en un pack surtido de 8 modelos se agotó uno solo) y a veces
se pide algo que no avisó (compra para tener). Ahora el pedido es una entidad propia
(`supplier_orders` + `supplier_order_lines`, `services/ordersService.js`, `routes/orders.js`,
`frontend/.../pages/pedidos/`) y la pestaña "Para reponer" de Alertas se reemplazó por un aviso con
link (`/alertas?tab=reponer` redirige a `/pedidos`). Diseño: `docs/plans/2026-10-08-pedidos-proveedor-design.md`.

- **Nada entra solo al pedido.** El catálogo (`GET /api/orders/catalog`, `buildCatalog`) lista cada
  unidad de compra con filtro *Con alerta / Todos*: stock ML/TN, depósito, estado de la alerta,
  último pedido y si ya está **en camino** en uno pendiente. "Agregar sugeridos" es un atajo
  explícito y saltea lo que ya está en camino (sigue con alerta hasta que llegue; se agrega a mano).
- **La alerta dura hasta que se repone** (`alertStateFor`, 2026-11-03): "con alerta" = la regla del
  SKU con stock de AHORA ≤ umbral (mismo criterio que el disparo; umbral 3: con 3 sigue, con 4 sale).
  No depende de cuándo se disparó, de si se marcó como leída ni del corte del último pedido. Antes
  salía de `getRestockList` desde el último pedido —un corte único para todos los proveedores—, así
  que cerrar un pedido borraba del siguiente las alertas que seguían con stock bajo.
  La misma lista se ve en **Alertas → Disparadas** (pestaña por defecto,
  `pages/alertas/disparadas/`): usa el mismo `GET /api/orders/catalog` sin proveedor y muestra solo
  las unidades `alerted`, con filtro por proveedor, depósito y si ya está en camino.
  **En el celular** (2026-11-17, prototipo `docs/prototype/alertas-mobile.html`, opción B): la tabla se
  reemplaza por `zc-disparadas-phone` — tres números arriba que filtran (Agotados / Bajos / En camino),
  secciones por urgencia (lo que tiene pedido pendiente va en "Ya pedido" aunque esté en 0) y una hoja
  con depósito, último pedido y los modelos del pack. Tocar un modelo, una regla o el "+" de Sin alerta
  abre `zc-threshold-sheet` (crear/cambiar/silenciar/quitar). "Vigilar productos" va en una hoja,
  Notificaciones sale de las pestañas (está en la campanita de arriba) y el aviso de Pedidos no se
  muestra. Se elige con `mediaSignal(PHONE_QUERY)` (`shared/utils/media-signal.ts`), no con CSS: el
  escritorio no cambia.
  **Fotos, Notificaciones y alta en masa** (2026-11-22). Disparadas muestra la foto real de cada
  producto con `<zc-product-thumb>` (celu, tablet y compu): el catálogo de Pedidos ahora trae
  `members[].thumbnail` (`buildThumbBySku` en alertsService, de la foto del catálogo, ML primero); la
  de un pack es la del primer modelo con alerta y el zoom recorre las de todos (`unitThumb`/`unitPhotos`).
  **Notificaciones** (`notificaciones/`) agrupa por día y cada aviso trae foto, con cuánto avisó y cómo
  está HOY (sin stock / quedan N / repuesto): pide `GET /alerts/notifications?enrich=1` con su propia
  clave de caché. `enrich` es opt-in a propósito: lee el snapshot entero (egress) y la campanita sondea
  cada minuto sin él. **Sin alertas** (`sin-alerta/`): se tildan varios (tabla con tildes en tablet y
  compu, filas que se tocan en el celu) y "Configurar alerta" les crea la misma regla de una
  (`zc-threshold-sheet` con `items`). Esa hoja, con `dialog`, es un diálogo centrado fuera del celu
  (`zc-bottom-sheet` acepta `[dialog]`). Ojo en los specs: el navegador de Karma es más angosto que 760px, así que un
  spec que espera la tabla tiene que mockear `matchMedia` (ver `alertas-disparadas.component.spec.ts`).
- **Siempre se pide por pack.** La unidad es el pack del hub; un SKU sin pack se pide por el bulto de
  Precios (`product_costs.bulk_qty`, 1 si no hay). Un pack surtido muestra TODOS sus modelos aunque
  haya avisado uno; los diseños/colores que se quieren van en la columna libre **Detalle**.
- **Código** (lo que necesita la fábrica): `pack_code_map` → `product_packs.sku` → (pack de un solo
  modelo) `sku_code_map` del modelo; SKU suelto: `sku_code_map`. **Descripción**: la de
  `supplier_codes` para ese código, si no el nombre. Ambos se copian a la línea y son editables.
  **Lista vs. SKU del pack** (`packCodeOptions`, 2026-11-03): la lista a veces agrupa varios
  productos en un código (`39021/22/33/…`, `isMultiCode`) y el pack tiene su SKU propio (`39137`) que
  dice cuál puntual se pide. El catálogo manda `codeOptions` (lista / pack / modelo, sin repetidos) y
  en la línea del pedido hay chips **Lista** / **Pack** para cambiarlo. Arranca elegido el de la lista,
  salvo que agrupe varios y el pack tenga SKU propio: ahí el del pack. Elegir el código no toca el
  título: el título se elige aparte (`titleOptions`, chips **Lista** / **Pack** / **Producto** debajo
  de la descripción: la de la lista, que puede ser genérica, el nombre del pack y el del producto,
  sin repetidos). Arranca con la de la lista, como antes.
- **Precio de lista por pack** = precio por unidad del bulto de Precios (`bulk_price / bulk_qty`) ×
  unidades del pack. Editable por línea **solo para ese pedido** (nunca escribe en Precios):
  `price_source = 'manual'`. Las líneas `'precios'` de un borrador se refrescan al abrirlo
  (`refreshLinePrices`) y al duplicar; las editadas no. Ítems libres (productos que el hub no tiene)
  son siempre `'manual'`.
- **Descuentos encadenados por pedido**: `discount_1` sobre el subtotal y `discount_2` sobre lo que
  queda. Default 25% + 5% en `sync_settings` (`supplier_order_defaults`), editable desde la lista.
- **Estados**: `borrador` (varios a la vez, autoguardado con `PUT /:id` que reemplaza las líneas) →
  `pendiente` (`POST /:id/place`, corre el corte de alertas como el viejo "Marcar pedido como hecho")
  → `recibido` (`PUT /:id/receive` con `close`; `partial` si alguna línea llegó corta, sin dato = no
  llegó). **Recibir no toca stock** (ni ML/TN ni depósito): solo registra. Solo un borrador se edita
  o se borra (409 si no).
- **Repetir / Duplicar** (`POST /:id/duplicate`): `mode: 'missing'` copia solo lo que faltó con la
  cantidad faltante; `status: 'pendiente'` es "Repetir y marcar como pedido".
- **Vista para la fábrica** (`factory-sheet.ts`): hoja con código · descripción · cantidad · detalle,
  siempre en fondo blanco (sin tokens, es lo que se manda afuera). "Descargar imagen" la dibuja en
  canvas (sin dependencias) y "Copiar como tabla" pone HTML + TSV en el portapapeles.
- **Proveedor del pedido** (`supplier_orders.supplier_key`, 2026-10-15; los anteriores quedaron
  `'punto_cero'` — el `UPDATE … WHERE supplier_key IS NULL` corre en cada `initDb()` a propósito, por
  si un backend viejo sigue creando pedidos). Se elige al crear ("Nuevo pedido" abre un modal con los
  proveedores; con uno solo crea directo) y no se cambia después; duplicar/repetir lo conserva. Sin FK
  (el pedido es historial): borrar un proveedor con pedidos da 409 (`getSupplierUsage().orders`).
  - **Descuentos**: el pedido nuevo arranca con la config **default del proveedor** (misma cadena:
    el 1.º sobre la lista, el 2.º sobre lo que queda); `supplier_order_defaults` es solo el fallback
    de un proveedor sin config, y la lista ya no muestra su editor. `GET /api/orders/suppliers`
    devuelve cada proveedor con su descuento default y todas sus configs (`profiles`). En el editor
    del pedido (borrador) un selector **Config de descuento** ofrece las configs de ese proveedor:
    elegir una pisa los dos %. Los % siguen editables a mano para un pedido especial. La config NO se
    guarda en el pedido (sin migración): el selector muestra la que coincide con los % del pedido, o
    "Personalizado" si ninguna coincide.
  - **Catálogo** (`GET /api/orders/catalog?supplier=`): solo las unidades que se le compran a ese
    proveedor según `buildDiscountContext`/`suppliersOf` (asignación en Precios, código mapeado o
    vigente; en un pack, la unión de sus modelos — `unitSuppliers`) **más las que no tienen ningún
    proveedor** (`suppliers: []`), que el editor esconde detrás del tilde "Sin proveedor". El código y
    la descripción son los de ESE proveedor (`codesForSupplier`); el SKU propio del pack
    (`product_packs.sku`) solo se usa si el pack no tiene otro proveedor vigente. El precio sigue
    siendo el de Precios (= del vigente): si el vigente es otro, la fila dice "precio de X".
  - Lista: filtro por proveedor (los chips de estado cuentan sobre él) y el proveedor en cada fila.
- **En el celular** (2026-11-20, prototipo `docs/prototype/pedidos-mobile.html`: lista opción 2 + editor
  opción A). Se elige con `mediaSignal(PHONE_QUERY)`; el escritorio y la tablet siguen con la tabla.
  **Lista** (`pedidos-list-phone/`): tres números arriba que filtran (Borradores / En camino / Recibidos),
  secciones con "En camino" primero (con "hace N días" y "recepción a medias"), los recibidos cortados con
  "Ver más", chip de proveedor (un `<select>` nativo encima) y **Nuevo pedido** flotante. Repetir/Duplicar
  pasan adentro del pedido. **Editor** (mismo `PedidoEditorComponent`, rama `@if (phone())` del template,
  estilos en `pedido-editor.phone.scss`): lista finita de líneas; tocar una abre una hoja (`zc-bottom-sheet`)
  con +/− de packs, detalle, código y título con sus chips, precio con "volver a $X" y Quitar (solo lectura
  si no se edita). Catálogo, estimado (config, %, nota) y el menú ⋯ (fábrica, duplicar, repetir y marcar
  como pedido, borrar) son hojas. Barra fija abajo: total (abre el estimado) + la acción del estado
  (Marcar como pedido / Registrar recepción / Vista para la fábrica). Recibir: "Llegó [− n +] de N ✓" por
  línea y la barra cuenta las completas. Specs: mockear `matchMedia` (`create(..., phone)`).
- `createSupplierOrder` calcula `ordered_at` en JS: reusar un `$n` como valor de columna y en un
  `CASE` hace que Postgres deduzca dos tipos (mismo bug que tuvo `finishPublishJob`).

Los endpoints viejos de "Para reponer" (`/api/alerts/restock*`, overrides, descartes) siguen en el
backend pero ya no tienen UI (el catálogo de Pedidos ya no usa `getRestockList`).

### Para despachar (`/despachos`): pendientes de envío de ML y TN, en vivo

Lista de paquetes que todavía no salieron, para armar y llevar al correo (la cuenta usa
`drop_off`: se lleva al correo/punto antes de un horario). `services/dispatchService.js`,
`routes/dispatch.js`, `frontend/.../pages/despachos/`. **Se lee en vivo de las APIs**, no de webhooks
ni de una tabla: son pocos pedidos por día y lo que importa es el estado de ahora.

- **ML no tiene "envíos pendientes del vendedor"** y `/orders/search` no filtra por estado del envío.
  Se traen las órdenes de los últimos `ML_LOOKBACK_DAYS` (15) con `getOrdersWindow`, se descartan las
  que no son `paid` (o tienen tag `delivered`), y por cada envío distinto `GET /shipments/:id`:
  pendiente = `handling`/`ready_to_ship` y `logistic.type` ≠ `fulfillment` (Full lo despacha ML).
- **Horario límite**: `GET /shipments/:id/sla` → `expected_date` (fecha + hora, el "antes de las X")
  y `status` (`delayed` = atrasado). Sin SLA cae al `lead_time.estimated_handling_limit` (solo día).
- **"Despachá el X día"** = **`pending/buffered`** (confirmado en los logs: el status es `pending`, no
  `ready_to_ship` — hasta 2026-10-10 se descartaban y faltaban en Próximos días) = substatus `buffered`: la etiqueta recién se habilita en
  `lead_time.buffering.date`. Va a la pestaña "Próximos días", no a "Hoy". **Ojo, feriados**:
  `buffering.date` no los salta (lun 12/10/2026 feriado: buffering = lunes, SLA = martes, ML dice
  "despachar mañana"), así que el día que se muestra es el más tardío entre buffering y el SLA
  (`mlDeadlineInfo`).
- **Carritos**: un paquete = `pack_id ?? order_id` (mismo criterio que ventas), con todas las líneas.
  **Producto repetido y otro de menos** (2026-12-07): las órdenes de un carrito tienen la misma
  `date_created` y `getOrdersWindow` pide las páginas en paralelo con `sort=date_asc`; ML desempata
  distinto en cada request, así que un carrito en el corte de página traía una orden dos veces y otra
  ninguna (cambiaba en cada recarga). `getOrdersWindow` ahora saca repetidas (`uniqueOrders`) y, si
  faltan, vuelve a pedir ±1 s alrededor de cada corte (`fillPageBoundaryTies`); `buildMlPackages`
  tampoco repite una orden. Arregla también el conteo de Ventas.
- **Tilde que se perdía con la recarga de fondo**: los tildes optimistas se borraban con CUALQUIER
  lista nueva, incluida una recarga que salió antes del tilde (desbloquear el celu). Ahora cada lista
  lleva `requestedAt` (solo del front) y un tilde vale hasta que llega una pedida después de guardarlo.
- **Despachado ≠ atrasado**: con drop_off, al dejar el paquete en el punto el envío **sigue
  `ready_to_ship`** hasta que el correo lo levanta y pasa a `shipped`. **Confirmado con los logs de la
  cuenta (2026-10-10): el substatus real es `in_packing_list`** (el punto lo escaneó en su lista) —
  se toma como despachado SOLO con `logistic.type` `drop_off`/`xd_drop_off`, porque en Colecta
  significa "entró en la lista de retiro". También `dropped_off`/`in_hub`/`picked_up`. `mlDispatchInfo` lo da por despachado y `isPendingShipment` lo excluye (si no, con
  el SLA vencido aparecía "Atrasado" algo que ya se había entregado). Lo entregado **hoy** (hora AR)
  va a la sección plegada "Ya despachados" (`bucket: 'dispatched'`); lo de días anteriores no se
  muestra. La hora sale de `substatus_history` y si no de `status_history.date_shipped`.
  **`authorized_by_carrier`** (2026-12-05): la doc de ML lo da como "El vendedor despachó tu paquete"
  y no estaba en la lista: ventas ya entregadas salían "Atrasado" (en ML no) hasta que pasaban a
  `shipped` horas después. Se sumó junto a `in_transit`/`in_warehouse`/`waiting_for_last_mile_authorization`.
  Y "Atrasado" ahora exige un substatus conocido de "sigue con la vendedora" (`ML_AT_SELLER_SUBSTATUSES`,
  lista de la doc): uno desconocido vencido va a Hoy sin alarma y loguea `[Despachos] … substatus desconocido`.
  "Atrasado" = venció **y** no se despachó. El chip de logística ("Llevar al punto") no se muestra
  para drop_off/xd_drop_off: es lo de siempre.
- **Fotos**: `getItems` multiget → `pictures[].secure_url` de la variación (por `picture_ids`, en su
  orden) o del ítem; thumbnail = misma URL con sufijo `-I`. TN trae `products[].image.src` en la orden.
  **Fotos que faltaban** (2026-11-23): `getItems` saltea en silencio una tanda de 20 que falla (429,
  5xx) y esos productos salían sin foto durante toda la caché. Ahora `loadItemPhotos` recuerda las fotos
  por ítem 6 h (`ITEM_PHOTOS_TTL_MS`, solo lo que usa `mlPicturesFor`) y pide solo lo que no tiene;
  lo que ML no devolvió se pide una segunda vez, y si igual falta se usa la foto vencida. Si quedó
  algún producto sin foto, la caché de la lista dura 10 s en vez de 60. En el navegador,
  `zc-product-thumb` reintenta una vez una foto que no cargó y si no muestra el ícono de "sin foto".
  **Todo sin foto tras pasar a `/items/bulk`** (2026-12-06): `getItems` pedía solo
  `body.id,body.pictures,…` y los ítems volvían sin foto (log: `31 ítems … 31 sin foto`, sin ningún
  error). Ahora Despachos pide el ítem entero (como el crawl, que anda) y `bulkItemBodies` toma el `id`
  de la raíz si el body no lo trae.
- **El "504 Gateway Timeout" de la consola era del service worker**, no de Railway: el SW de la PWA
  intercepta todos los GET y cambia cualquier `fetch` cortado por un 504 falso. Los pedidos a la API
  van con `ngsw-bypass` (`ngswBypassInterceptor`) y no pasan por el SW, así se ve el error real.
- **TN**: `listOrders` (`lib/tiendanube.js`) con `status=open&payment_status=paid` y
  `shipping_status=unpacked` + `unfulfilled` (dedupe por id). TN no tiene horario límite: va a "Hoy",
  por antigüedad. TN contesta 404 a una página vacía: es lista vacía, no error.
- **Cancelados**: lo cancelado en las últimas 48 h que nunca salió (ML: pagado alguna vez + envío que
  `isSafeToAutoRestore` da por no despachado; TN: `status=cancelled&updated_at_min`) se muestra arriba
  en rojo "Cancelado, no despachar", con "desarmalo" si estaba tildado como preparado. "Entendido" lo oculta.
- **Marcas del hub** (`dispatch_marks`, PK `channel + sale_id`): `prepared_at`/`prepared_by` (tilde
  "Preparado") y `cancel_seen_at`. Se purgan a los 30 días en `initDb()`. Se mergean en cada request,
  así un tilde se ve al instante aunque la lista venga de la caché.
- **Costo para ML**: caché en memoria de 60 s (`?refresh=1` la saltea — botón "Actualizar") y los
  envíos en estado final (`shipped`, `delivered`, …) se memorizan por proceso: no se reconsultan.
  El front refresca solo cada 5 min y al volver a la pestaña.
- **Velocidad**: todo pasa por `mlLimiter`, así que el piso es la cantidad de requests; lo que se
  evitó son las barreras entre etapas. `loadMl` es un pipeline **por envío** (llega el envío →
  arrancan su SLA y las notas de sus órdenes) en vez de envíos (todos) → SLA (todos) → notas
  (todas); `getOrdersWindow` pide las páginas 2..N en paralelo; y una carga en vuelo se comparte
  (`inFlight`): abrir la página + "Actualizar" no dispara dos tandas. Cada carga loguea
  `[Despachos] ML en X ms — órdenes … · envíos+SLA+notas … · fotos …` para ver en prod dónde va el tiempo.
- **Notas = 2 de cada 3 pedidos** (logs de prod 2026-10-13: 133 pedidos por carga, 89 de notas →
  ~20 s, justo 133 × 150 ms del limitador). `GET /orders/:id/notes` es por ORDEN y no hay endpoint
  por pack ni campo `notes` en `/orders/search` (campos reales logueados 2026-10-13; trae un
  `comment`, sin verificar qué contiene — no se usa). Pero la usuaria carga la nota a la venta entera y **ML la repite en todas las órdenes del
  carrito** (confirmado en prod 2026-10-13), así que se pide **una orden por envío**, no una por
  producto (`noteOrderId` en cada paquete). Igual es un pedido por VENTA (no hay forma de pedir las
  notas de varias de una), así que **van aparte**: `GET /api/dispatch/notes` (`getDispatchNotes`) y
  el front las pide recién cuando llegó la lista (query con `generatedAt` en la clave) — la lista se
  ve sin esperarlas, con "Cargando notas de ML…", y si alguna falló (`failed`) se avisa. Se piden
  DESPUÉS y no en paralelo a propósito: comparten el limitador de ML y le sacarían turnos a los
  envíos. Siempre frescas (sin memo, a pedido de la usuaria; se comparten solo entre requests de la
  misma lista) y también para los despachados de hoy; a esos no se les pide el SLA. El SLA
  por envío sí se recuerda 10 min (`SLA_TTL_MS`): casi no cambia y "atrasado" igual se calcula
  contra la hora. El estado del envío se pide SIEMPRE (es lo que dice si ya salió).
- Si un canal falla (429, token), el otro se devuelve igual con `errors.{ml,tn}` y la UI lo avisa:
  una lista vacía nunca debe significar "no hay pedidos" cuando en realidad ML no contestó.
- **Notas de la venta**: las mismas que se cargan en el panel de cada canal, en un recuadro arriba
  de los productos. ML: `GET /orders/:id/notes` (`ml.getOrderNotes`) de una orden pagada por venta,
  aparte de la lista (ver arriba); si falla (429), el paquete sale igual sin nota.
  TN: `owner_note` (la de la vendedora) y `note` (la del comprador, rotulada "Comprador:"), que ya
  vienen en la orden, así que llegan con la lista.
- **Buscador** (2026-11-23, `despachos.search.ts`): por nro de venta (pack u orden de ML, número o
  id de TN; se puede pegar "Venta #…"), SKU, comprador (apodo de ML + `buyerName`, nombre y apellido
  de la orden o el destinatario del envío; en TN quien pagó si no es quien recibe) y título/variante,
  sin mayúsculas ni acentos, todas las palabras. **Filtra en el navegador**, no en el backend: la
  lista ya llega entera (no se pagina, ~150 paquetes), así cada tecla no le pega al backend ni a
  ML/TN; el texto normalizado se arma una vez por lista y hay debounce de 200 ms. Un número corto
  tiene que arrancar donde arranca un número ("1234" no matchea en el medio de una venta de ML).
  Buscando se ve TODO (Hoy, Próximos días, despachados desplegados, cancelados), los números y las
  pestañas cuentan lo encontrado y elegir una pestaña / tocar un número del celu borra la búsqueda.
- **En el celular** (2026-11-19, prototipo `docs/prototype/despachos-mobile.html`, opción B): en vez de
  las tarjetas, `zc-despachos-phone` (`pages/despachos/despachos-phone.component.*`) — tres números
  arriba que filtran (Atrasados = solo esa sección dentro de Hoy / Para hoy / Próximos días, que cambia
  la pestaña), barra "X de Y preparados", chips de canal y "Ocultar preparados", y una fila por paquete
  (foto del primer producto con "+N", un producto → su nombre, varios → comprador y cuántos; ícono si
  hay nota) con el tilde redondo a la derecha, que tilda sin abrir nada. Tocar la fila abre una hoja
  (`zc-bottom-sheet`) con cuándo despachar, cuándo compró, envío, notas, los productos en grande, "Ver
  en ML" y "Marcar preparado" (tilda y cierra). Todo el estado sigue en `DespachosComponent` (el hijo
  solo pinta y emite); el formato compartido está en `despachos.format.ts`. Se elige con
  `mediaSignal(PHONE_QUERY)`: el escritorio no cambia; en la tablet sigue la vista de escritorio (solo
  los 4 números van en una fila). Los specs mockean `matchMedia` (Karma es más angosto que 760px).
- `zc-photo-lightbox` (`shared/components/photo-lightbox/`) es reusable: foto grande, flechas/teclado, Esc.
  Ojo: las flechas se centran con `top: calc(50% - 18px)`, NO con `transform` — el `button:active`
  global (`transform: scale(.98)`) pisaba el `translateY(-50%)`, el botón saltaba al apretarlo y el
  click caía afuera (con el teclado andaba, con el mouse no). Mismo cuidado con cualquier botón
  posicionado con `transform`.

**Sin verificar contra la cuenta real** (las credenciales locales son de un usuario de prueba sin
órdenes): la forma exacta de `/shipments/:id/sla` y de `lead_time.buffering` en el formato nuevo,
y que `logistic.type` de la cuenta sea `drop_off`. Tampoco los substatus de "entregado en el punto" ni la
forma de `substatus_history`/`status_history` con `x-format-new`: `loadMl` loguea
`[Despachos] envíos ML: {status/substatus: n}` para confirmarlo en prod. Confirmar la primera vez en prod comparando con
"Ventas → Preparar envío" de ML. El webhook `shipments` de ML podría invalidar la caché antes; no
hace falta para que funcione.

### Dashboard de ventas por provincia (`/ventas`): duplica ventas de ML localmente

Informe mensual para el contador: total facturado por provincia, sin canceladas ni devoluciones.
El hub no guardaba ventas —es un sistema de stock, no de facturación— y armar esto on-the-fly
costaría 1 request a ML por orden en cada visita (`GET /orders/:id` no trae provincia; hace falta
un `GET /shipments/:id` extra). Por eso se duplica localmente en `ml_sales_orders`/`ml_sales_items`
(`backend/src/db.js`) y **navegar a `/ventas` nunca le pega a ML** — `salesService.getSalesReport`
solo lee esas tablas. "Facturado" = Σ `unit_price × quantity` de los ítems, **sin envío** (acuerdo
explícito con la usuaria); el resto de los montos (`shipping_cost`, `total_amount`, `ml_fees`) se
guarda igual por si hace falta después. Se guardan también las canceladas y devueltas
(`computed_status`), para que la exclusión sea auditable sin volver a pegarle a ML.

**"Ventas" cuenta paquetes, no líneas de orden.** Incidente 2026-08-19: la usuaria comparó el
informe contra el Excel de ML de julio y el dashboard mostraba 236 ventas contra ~75-76 que había
contado a mano. Causa: cuando una compra tiene varios productos (carrito/pack), ML le da a **cada
producto su propio `order_id`** — todos comparten el mismo `pack_id`, pero son órdenes separadas
en `/orders/search`. Contar filas de `ml_sales_orders` cuenta productos disfrazados de ventas: un
pack de 9 productos aparecía como "9 ventas". Confirmado con el Excel real de la cuenta: 237 líneas
"Entregado" ≈ las 236 que mostraba la app, contra 51 paquetes en las mismas ~3 semanas (~78
proyectado al mes, en línea con el conteo a mano).

`aggregateSalesReport` (`salesService.js`) arma la clave de venta como `pack_id ?? order_id`
(`saleKey`) y cuenta paquetes **distintos**, no filas — tanto para el KPI total como por provincia
(`Set` por provincia, no un contador que suma 1 por fila). "Productos vendidos" (`kpis.unidades`)
NO cambió: sigue siendo la suma de `quantity` de todos los ítems, y es justamente lo que hace
visible la diferencia con "Ventas" en la UI (dos tiles separados, con el rótulo "Ventas
(paquetes)"). El total facturado tampoco cambió — nunca fue el problema, ya sumaba bien todas las
líneas; el bug era solo de conteo.

**Por qué duplicar obliga a mantenerlo sincronizado**: un comprador puede cancelar o devolver una
compra hasta 30 días después. `backend/src/services/salesService.js` resuelve esto en tres capas:

1. **Webhooks (tiempo real, capa principal)**: `upsertSaleFromOrder` se llama desde
   `routes/webhooks.js` al principio de `processMlOrderPayload` (venta pagada y cancelada) y desde
   `approvePendingReturn` en `syncService.js` (`markSaleReturned`, para devoluciones vía claim —
   ahí ML no cancela la orden, así que `classifyOrder` no la reclasifica sola). Reusa la orden que
   esos caminos ya trajeron: **cero requests extra a ML**. Va en su propio `try/catch`
   (fire-and-forget) para que un fallo acá nunca frene el descuento/restauración de stock.
2. **Barrido de seguridad** (`sweepRecentSales`): reprocesa (orden + envío) los últimos
   `REPROCESS_WINDOW_DAYS` (30) — la ventana coincide con el plazo de cancelación/devolución del
   comprador. Corre solo (chequeo cada hora contra `lastSyncAt` persistido, dispara si pasaron más
   de 24h — `scheduleSalesSweep` en `index.js`) y también con el botón "Actualizar"
   (`POST /api/sales/sync` → `triggerSync`, que dispara el backfill si nunca corrió). Una orden ya
   guardada con el mismo `ml_status` y fuera de esa ventana se saltea SIN pedir el envío — es lo
   que hace barato el "Actualizar" mensual.
3. **Backfill inicial** (`syncMlSales`, una sola vez): año en curso completo.

`ml.getOrdersWindow` (`backend/src/lib/mercadolibre.js`) pagina `orders/search` con los filtros de
fecha nuevos (`order.date_created.from/to`, `sort`) y, si `paging.total` supera 1000 (el tope de
`offset` de ML), parte el rango de fechas al medio y recursa — con el volumen de esta cuenta
(cientos de órdenes/mes) casi nunca se llega, pero sin la guarda se perderían órdenes en silencio.

**Ojo, sin verificar contra un payload real de esta cuenta**: la forma exacta de la provincia en
`GET /shipments/:id` (`extractShipmentLocation` en `salesService.js`, cubre
`destination.shipping_address` y `receiver_address`) y si `orders/search` respeta
`order.date_last_updated.from` (por eso el barrido usa solo reproceso por `date_created`, no ese
filtro). Confirmar la primera vez que corra el backfill contra la cuenta real.

`GET /api/sales/report` agrega KPIs + comparativa contra el período anterior (mismo largo en
días, no el mes calendario — ver el comentario en `computePreviousPeriod`) + provincias + top
productos + evolución diaria, todo del rango pedido. `GET /api/sales/export` arma el mismo cálculo
en CSV (separador `;`, coma decimal) para mandarle al contador.

**En el celular** (2026-11-20, prototipo `docs/prototype/ventas-conexiones-mobile.html`, opción B):
`zc-ventas-phone` (`pages/ventas/ventas-phone.component.*`) reemplaza encabezado, toolbar y tablas —
los meses en chips (los 6 últimos; "Otro…" abre una hoja con todos y el rango a mano), lo facturado
en grande contra el mes anterior, y **Provincias / Productos / Por día** de a uno (tocar una provincia
abre su detalle en una hoja). Abajo, fijo, "Exportar para el contador" (en el iPhone abre Compartir).
El estado sigue en `VentasComponent`; se elige con `mediaSignal(PHONE_QUERY)`. De paso: el gráfico
diario mostraba "30/9" para el 1/10 (el backend manda el día como medianoche UTC y `new Date()` lo
corría a la hora argentina); `formatDay` (`ventas.utils.ts`) usa la fecha tal cual, también en el escritorio.

### Crear producto: modelo User Products de ML, publicación en background e historial

Incidente 2026-09-06: publicar un producto con variantes en ML fallaba siempre con *"The body does
not contains some or none of the following properties [family_name, price, available_quantity];
The field variations is invalid with family name"*. No era un bug de armado del payload: la cuenta
ya está migrada al modelo **User Products** (`user_product_seller` en `GET /users/me`, ver
`backend/src/lib/mlUserProducts.js`, cacheado 1 h). En ese modelo `POST /items` **rechaza**
`variations[]` y **rechaza** que el vendedor mande `title` — hay que mandar `family_name` y crear
**un ítem por variación**; ML agrupa los que comparten `family_name` + dominio + condición +
atributos PARENT_PK en una sola familia (una ficha con selectores para el comprador). Por eso
`single_with_variants` bajo User Products también termina en N `POST /items`, no en uno solo — la
diferencia con `one_per_variant` es que ahí cada ítem lleva su **propio** `family_name` (no
comparten ficha). `buildMlItems` (`backend/src/services/productPublish.js`) bifurca por
`opts.userProducts`; el modelo legacy (`variations[]`, un producto = un ítem) se mantiene intacto
para cuentas que no estén migradas.

Como consecuencia, cada eje de variante necesita mapear a un atributo REAL de la categoría de ML
(ej. `COLOR`) para que ML pueda agrupar la familia — antes el eje era texto libre. En "Variantes"
cada eje tiene un selector con los atributos `allowVariations` de la categoría elegida (la ruta de
atributos, `GET /categories/mercadolibre/:id/attributes`, ya no los excluye: los devuelve marcados
con `allowVariations: true` en vez de esconderlos). `axisAttributes()` arma el atributo del ítem —
`value_id` si el valor coincide con una opción cerrada del atributo (lo que ML prefiere, normalizado
sin acentos/mayúsculas), si no `value_name`; sin mapeo, atributo personalizado (`{name, value_name}`,
sin `id` de categoría, que ML también acepta). `categoryAttrs()` excluye el atributo ya usado como
eje de la lista general, para no mandarlo dos veces.

**`allowVariations` que NO es eje = característica normal.** `loadMlAttributes` mete TODOS los
atributos a `d.ml.attributes` (antes filtraba los `allowVariations`). El store los esconde de
`mlRequiredAttrs`/`mlOptionalAttrs` **solo si están mapeados a un eje** (`attrUsedAsAxis`), y
`buildPayloads` no los manda dos veces. Así un atributo como `YEAR` ("Año" en agendas, que ML marca
`allow_variations`) que la usuaria NO usa como eje aparece en "Más características (opcionales)" para
completar una vez (`Año = 2027`) y viaja en todas las publicaciones. `refreshMlVariationAttrs` (path
de restaurar un borrador) ahora además **mergea** los atributos de la categoría que falten en
`d.ml.attributes` sin pisar los valores ya cargados — así un borrador migrado toma campos que ML
agregó después.

**Atributos `conditional_required` (par `SALE_FORMAT` ↔ `UNITS_PER_PACK`).** Incidente 2026-09-07:
publicar en categorías de librería (cuadernos, agendas) fallaba con *"Attribute [UNITS_PER_PACK] to
be added…; 'Unidades por pack': Completá este campo porque completaste 'Unidad'"*. Causa: el
predictor de categoría pre-infiere `SALE_FORMAT` ("Formato de venta": Unidad/Pack), y ML marca
`UNITS_PER_PACK` con el tag `conditional_required` — obligatorio SOLO cuando `SALE_FORMAT` tiene
valor, cosa que la ruta de atributos ignoraba (`required` solo miraba `required`/`new_required`), así
que `UNITS_PER_PACK` caía en la sección "opcionales" plegada y nunca se completaba. ML no publica la
condición en el payload (solo el tag), así que el par conocido va hardcodeado en
`CONDITIONAL_REQUIRED_TRIGGERS` (`product-draft.model.ts`). Tres piezas:
- **Ruta** `GET /categories/mercadolibre/:id/attributes`: expone `conditionalRequired` (tag
  `conditional_required`), aparte de `required`.
- **Front**: `store.attrIsRequired(attr)` = `required || (conditionalRequired && su disparador tiene
  valor)` — sube el atributo a la sección de obligatorios y le pone el asterisco.
  `prefillConditionalRequired()` precarga `UNITS_PER_PACK` en `1` (lo llama `setMlAttributeValue` y
  la carga inicial de atributos) — correcto para "Unidad" y para esta app (se publica por unidad).
- **Backend, red de seguridad**: `withUnitsPerPack()` en `productPublish.js` — si el body lleva
  `SALE_FORMAT` y `UNITS_PER_PACK` falta, viene vacío, con basura o con un `value_id` espurio (que
  ML rechaza con *"El valor que ingresaste … es incorrecto"*, típico de un borrador migrado de
  antes del fix), lo **normaliza** a un entero positivo por `value_name` (default `1`). No pisa un
  entero válido que ya mandó el usuario.

**Otros tres bugs del mismo reporte, sin relación con User Products:**

- **Descripción de TN corrida**: TN renderiza `description` como HTML, y se le mandaba texto plano
  tal cual. `plainTextToHtml()` (`backend/src/lib/richText.js`) convierte doble salto de línea en
  párrafo y salto simple en `<br>` — pero si el texto YA trae una etiqueta reconocible, lo deja
  pasar intacto (el campo admite HTML a mano). TN modela `description` como objeto por idioma
  (`{es, pt?}`, igual que `name`): se aplica a CADA idioma presente, no al objeto entero.
- **Orden de fotos de TN equivocado**: en `one_per_variant`, la galería de cada producto salía
  filtrando la galería GENERAL (`galleryIds.filter(id => assigned.has(id))`), que preserva el
  orden de la galería, no el que la usuaria eligió PARA ESA VARIANTE en el modal
  (`variant-photos-dialog`). Ahora usa `variant.tn.image_ids` en su propio orden — la portada es la
  primera foto de ESE orden.
- **`"Color: Rojo"` en vez de `"Color"` + `"Rojo"`**: el front metía el nombre del eje dentro del
  valor de cada variante TN para compensar que nunca se mandaba `attributes` (nombres de eje) a
  nivel producto. Ahora `buildPayloads()` arma `tn.attributes` desde `d.axes` y los valores de
  variante viajan limpios; `buildTnProducts` solo lo manda en `single_with_variants` (un producto
  con variantes adentro) — en `one_per_variant` cada producto es una sola variante y no aplica.

**Instagram / Google Shopping en TN**: `mpn`, `age_group` y `gender` son campos de VARIANTE en la
API de TN. Se cargan una única vez en "Datos comunes" (`common.mpn/ageGroup/gender`, default
`'adult'`/`'unisex'`) y se copian a cada variante al publicar (`normalizeTnVariant`).

**Publicar un solo canal**: ya existía de punta a punta (`channels` en el payload, `publishProduct`
público) pero sin botón — el único disparador era "Reintentar" tras un fallo. El botón "Publicar en
ambos" pasa a ser un botón partido con menú ("Solo Mercado Libre" / "Solo Tienda Nube"). De paso,
`publish-results.component.html` indexaba `results()[1].status` asumiendo SIEMPRE 2 resultados —
con un solo canal (`results()[1]` es `undefined`) explotaba; ahora usa `results().every(...)`.

#### Imágenes en Supabase Storage (Fase 0: habilita el resto)

Railway (Hobby) tiene disco efímero: `data/tmp-images/` se borraba en cada deploy y rompía
borradores no publicados. `backend/src/services/imageStore.js` mantiene su interfaz (`saveImage`,
`getImage`, `saveThumbBuffer`, `getThumb`, `removeImage`, `purgeOld` — todas ASYNC ahora) pero
elige backend según haya `SUPABASE_URL`/`SUPABASE_SERVICE_KEY`: con esas variables, Supabase
Storage (bucket público `SUPABASE_BUCKET`, default `product-images`, un objeto `<id>/original.<ext>`
+ `<id>/meta.json` + `<id>/thumb.jpg` por imagen); sin ellas, cae al disco de siempre (solo sirve
para dev). `getImageUrl(id)` da la URL pública si hay Supabase, `null` si no.

Con URL pública, ML y TN descargan la foto solos en vez de recibirla por multipart/base64 — con 10
fotos por variación esto es la diferencia entre 1 request y 10. `resolveMlImages()` intenta
`getImageUrl` antes de subir por multipart; el body de ML mezcla refs `{source: url}` y `{id:
picture_id}` sin problema. Para TN, `embedTnImages()` arma `images:[{src,position}]` para el propio
`POST /products` (confirmado que la API lo acepta en la creación) — si falta la URL de alguna
imagen, cae entero al camino viejo (`uploadTnImages`, un POST por foto + reconciliación de orden).
Con URLs, la posición la fija TN al crear; igual queda una verificación final contra
`GET .../images` que corrige con PUT si el orden real no coincidió (`reconcileTnImageOrder`) —
**sin verificar en vivo contra la API real**, a confirmar la primera vez que se publique con
Supabase configurado.

Borrado de huérfanas: `purgeOld(isReferenced, now)` — con Supabase no hace nada (el borrado es en
cascada al borrar el borrador, ver abajo); en disco, solo borra lo vencido (72 h) que además no
aparezca en ningún `draft_json` (`backend/src/index.js`, `collectReferencedImageIds` arma un Set
con TODOS los ids de imagen de TODOS los borradores buscando el patrón de 32 hex como substring —
barato, no hace falta parsear la estructura del draft).

**Aviso de capacidad (tope de 1 GB del plan Free de Supabase Storage — los 50 MB son el máximo por
ARCHIVO, un límite aparte y no configurable, no la capacidad total).** `getStorageUsage()` suma
recursivamente TODO lo que hay en el bucket (no solo lo referenciado por un borrador: una foto
subida y nunca guardada, o restos de un fallo a mitad de publicar, ocupan espacio real igual y no
se limpian solas en Supabase). La API de Storage lista un nivel por vez (como S3 con delimitador
"/"): cada carpeta es un id de imagen y hay que bajar un nivel más para sumar sus archivos — con
1 GB de tope y fotos de un par de MB, el nivel raíz puede superar sin problema las 1000 entradas
por llamada, así que pagina con `offset` hasta que una página vuelve incompleta. Se cachea 60 s
(`GET /api/products/storage-usage`) para no recorrer el bucket entero en cada polling del panel. El
panel "Mis borradores" (`drafts-panel.component.*`) muestra un aviso a partir del 85% (crítico
desde el 90%) — se refresca solo junto con la lista de borradores (entrar a la página, guardar o
borrar uno), sin acción extra de la usuaria.

#### Publicación en background con historial (Fase 2)

Publicar tardaba varios minutos (varias variantes, dos canales, fotos) de forma SÍNCRONA — cerrar
la pestaña cortaba todo — y reintentar un canal fallido duplicaba lo ya creado (no había memoria de
qué se había publicado). Los borradores vivían solo en `localStorage`, así que tampoco había forma
de retomarlos desde otro navegador ni de conservar qué pasó.

**Tablas nuevas** (`backend/src/db.js`, `initDb()`): `product_drafts` (el `ProductDraft` como
`draft_json`, más `status`: `draft|publishing|published|partial|error`), `product_publish_jobs` (un
intento de publicar — `channels`, `payload_json` INMUTABLE, el snapshot exacto que se publicó, no
el borrador que pudo seguir editándose mientras el job corría) y `product_publish_units` (una fila
por ítem ML / producto TN dentro de un job — `unit_key` es el SKU, o `''` cuando el job entero es
una sola unidad atómica, ver `mlUnitKey`/`planTnUnits` en `productPublish.js`).

`product_publish_units` es a la vez el PROGRESO y la IDEMPOTENCIA: reintentar re-encola el MISMO
job y el worker (`backend/src/services/publishWorker.js`) saltea las `unit_key` que ya están `'ok'`
— así fallar en la unidad 3 de 5 y reintentar no duplica las 2 primeras. Mismo patrón de lock que
`ml_pending_tasks` (`claimNextPublishJob`: `FOR UPDATE SKIP LOCKED`, latido cada 30 s, lock vencido
a los 5 min — más largo que los 2 min de la cola de ML porque publicar de verdad tarda más), pero
es una tabla e idempotencia APARTE: `ml_pending_tasks.idempotency_key` hace coalescing con `DO
UPDATE` (la tarea más nueva pisa a la anterior), que es exactamente lo que NO se quiere para una
creación (pisar una publicación encolada con otra). `recomputeDraftStatus(draftId)` arma el
`status` del borrador mirando, POR CANAL, el job terminado más reciente que lo haya incluido —
así un reintento de un solo canal (`channels: ['tn']`) no pisa lo que ya se sabía del otro.

Endpoints nuevos bajo `/api/products` (`routes/products.js`): CRUD de `/drafts` (borrar limpia en
cascada jobs/unidades Y las imágenes referenciadas, vía el mismo regex de 32 hex que el purgado),
`POST /drafts/:id/publish` (encola, devuelve `202 { jobId }`), `GET /jobs/:id` (progreso, para
polling), `POST /jobs/:id/retry`, `DELETE /jobs/:id`. El `POST /` síncrono viejo se mantiene
mientras dure la migración del front; el plan es retirarlo.

**Frontend**: los borradores pasan de `localStorage` al backend. `ProductDraftStore.saveDraft()` /
`openDraft()` / `deleteDraft()` / `restoreMostRecentDraft()` / `refreshSavedDraftsList()` ahora son
async y pegan a `CatalogService` (`createDraft`/`updateDraft`/`getDraft`/`deleteDraft`/`listDrafts`).
Migración ÚNICA de lo que hubiera en `localStorage` (`migrateLocalDraftsToBackend`, flag
`zc-crear-producto-drafts-migrated-to-backend`): si no hay nada que migrar, NO marca el flag —
representa "ya subí datos reales", no "ya miré una vez", así que no se "gasta" en un chequeo vacío.
Dos cosas del borrador NO se persisten (son metadata de la categoría de ML, no del producto):
`mlMaxPictures`/`mlMaxPicturesPerVar` y los candidatos a eje (`mlVariationAttrs`) — al restaurar un
borrador con categoría, `crear-producto.component.ts` los vuelve a pedir (`refreshMlCategoryLimits`/
`refreshMlVariationAttrs`).

`publish()` guarda el borrador (crea el id si hace falta), encola el job y pollea `GET /jobs/:id`
cada 1,5 s hasta `done`/`error`, actualizando `publishProgress` (una fila por unidad) en cada
vuelta — visible en pantalla mientras corre, sin bloquear si se cierra la pestaña (el job sigue en
el servidor). El borrador YA NO SE BORRA al publicar con éxito (antes sí): el `status` que ve "Mis
borradores" lo recalcula el propio backend cuando el job termina, y el historial de publicación
queda conservado para poder reintentar un canal después. "Editar publicación" (mismo form cargando
una publicación ya creada, actualizando ambos canales) queda fuera de esta rama — editar en ML
tiene reglas propias (no se puede tocar `title`, `family_name` solo se cambia sin ventas) que
ameritan su propio diseño.

**El panel de publicación sobrevive a cerrar la pantalla.** Antes, `publishing`/`publishProgress`/
`publishResults` eran señales en memoria: salir de `/crear` y volver cargaba el borrador y nada más
—no se sabía si el último intento anduvo, falló o seguía corriendo—. Ahora `GET /drafts/:id` ya
traía `jobs[]`; `ProductDraftStore.lastPublishJob` guarda el más reciente y un `effect` en
`crear-producto.component.ts` (una sola vía para el restore de `ngOnInit` y para "Mis borradores",
que llama a `store.openDraft` sin pasar por el componente) llama a `resumeLastPublishJob`: si el
job sigue `pending`/`processing` retoma el polling (el job vive en el server), y si ya terminó
repuebla `publishProgress` + `publishResults` desde `GET /jobs/:id` **sin republicar**. El guard
`resumedJobId` evita rehacerlo; el `effect` usa `allowSignalWrites` porque el resume pone
`publishing` en true antes del primer await. "Reintentar" desde ese panel reusa `publish([canal])`
(job nuevo con los datos actuales del borrador) — así toma una corrección de datos (ej. el atributo
que faltaba), a diferencia de `POST /jobs/:id/retry`, que reusa el `payload_json` congelado.

**Progreso real "X de Y" + barra.** `runChannel` solo insertaba una fila en `product_publish_units`
al confirmar/fallar cada unidad, así que el front nunca tenía el total. Ahora `runMlChannel`/
`runTnChannel` llaman a `seedPublishUnits(jobId, canal, unitKeys)` **antes** de publicar —
`INSERT ... ON CONFLICT DO NOTHING`, así un reintento no pisa las que ya quedaron `ok`/`error`—.
Con eso `publishTotals()` (computed) da `total`/`done`/`ok`/`err`/`pending` desde la primera vuelta
y `publishPhase()` (`running`/`partial`/`done`/`idle`) decide el encabezado (spinner "Publicando…
(3 de 8)" / alerta "Se publicó con errores" / check "Publicado"). El viejo `<zc-publish-results>`
se fusionó en este panel (`.publish-progress`): las filas en error muestran un chip "Falló", un
resumen en castellano (`publishErrorSummary`, ej. `UNITS_PER_PACK` → "Falta completar 'Unidades por
pack'") y el texto crudo de la API colapsado en `<details>`; con todo `ok` las N filas se pliegan.

**Cancelar una publicación (en curso o trabada).** El worker corta el fan-out de un canal en el
primer error, así que las unidades que venían después quedan `pending` para siempre; y un deploy a
mitad de un job lo deja en `processing` hasta que vence el lock (~5 min). `cancelPublishJob()`
(`db.js`) marca el job `cancelled` — `claimNextPublishJob` no lo re-toma (solo mira
`pending`/`processing` con lock vencido), `recomputeDraftStatus` lo ignora (solo `done`/`error`), y
`finishPublishJob` no lo revive (`WHERE status <> 'cancelled'`). El worker consulta
`isPublishJobCancelled(job.id)` **entre unidad y unidad** (`runChannel`) para frenar un fan-out en
vivo — lo ya creado en ML/TN NO se revierte (son publicaciones reales). Ruta
`POST /api/products/jobs/:id/cancel` (409 si el job ya terminó). En el front: `publishPhase()` suma
`'cancelled'`, hay botón "Cancelar" mientras corre (`cancelPublish()` → corta el polling ya, sin
esperar la respuesta) y el panel explica que lo publicado queda.

**Validación pre-publicar (botón deshabilitado).** `ProductDraftStore.publishBlockers` (computed)
arma la lista de faltantes que ML/TN rechazan sí o sí — nombre, SKU, categoría de ML, atributos
obligatorios de ML sin completar (usa `attrIsRequired`, así entran los `conditionalRequired`
disparados), categorías de TN, precio/stock (base o por variante), SKUs de variante repetidos, ejes
sin variantes generadas. `canPublish` = lista vacía. La lista se muestra arriba de las acciones y
**el botón "Publicar en ambos" (y el ▾) quedan deshabilitados** con `!canPublish()`. `publish()` no
se auto-bloquea (el gate es el botón; el reintento de un canal no pasa por la validación).

**Idempotencia de la creación en TN + fotos de a una.** Dos problemas encontrados probando en prod:
TN devolvía 500 en `POST /products` (baja las imágenes DENTRO del request; su doc recomienda máx. 9
y nosotros mandábamos 10+) dejando el producto creado con fotos incompletas, y el reintento
re-encolado volvía a llamar `createProduct` → "me creó 3 veces la misma variante". Cambios en
`productPublish.js` + `tiendanube.js`:
- **`publishTnUnit` crea el producto PELADO** (sin `images` en el body) y sube las fotos **de a una**
  con `tn.createProductImage({src, position})` — `src` = URL pública de Supabase (descarga
  server-to-server). Función nueva `syncTnProductImages`: lee las que el producto ya tiene
  (`getProductImages`), sube solo las que faltan (por posición, en orden) y corrige el orden. Reusa
  `getImageUrl`/`getImage` de `imageStore`. Reemplaza a `embedTnImages` + `tnImageMapFromCreated`
  (que mapeaba por índice y descolocaba las fotos si TN creaba menos de las pedidas) +
  `uploadTnImages` + `reconcileTnImageOrder`.
- **Idempotencia**: busca por SKU (`tn.findProductBySku`, `GET /products?q=<sku>`, con `retries` por
  el lag del índice de TN) **antes** de crear —y **después** si `createProduct` tira— y adopta el
  producto existente; en el camino adoptado **igual completa las fotos que falten** (antes las
  salteaba todas). Si `q` no matchea el SKU en la tienda, `findProductBySku` devuelve `null` y el
  flujo cae al de antes (sin verificar contra la API real).
- **`fetchTn`**: ahora tiene `AbortSignal.timeout` (30s, 60s en `createProductImage`) y reintenta
  5xx transitorio, además de 429. `fetchWith429Retry` de ML también tiene timeout (`mlFetch`). Sin
  esto un request colgado dejaba a `processJob` esperando para siempre.

**El job que quedaba en `processing` para siempre.** Un request colgado (sin timeout, ver arriba) o
un `finishPublishJob` que fallaba en silencio dejaban el job abierto y el panel "Publicando…" con
spinner eterno. Tres piezas:
- **Timeouts de red** en ML y TN (arriba).
- **Techo al latido** (`publishWorker.processJob`): pasado `PUBLISH_JOB_MAX_RUNTIME_MS` (15 min) el
  latido deja de refrescar `locked_at`, así el job vuelve a ser reclamable por lock vencido.
- **`reconcileStalePublishJobs()`** (`db.js`, la corre el worker 1 vez/min): cierra jobs
  `pending`/`processing` con lock vencido cuyas unidades están **todas** en estado terminal
  (`done` si todas ok, si no `error`) y marca `error` los zombis (`processing` con `attempts >= 5`,
  que `claimNextPublishJob` ya no toma). `finishPublishJob` ahora devuelve `rowCount > 0` y loguea
  cuando no actualizó nada.
- **Front**: `getPublishJob` tiene `timeout(10s)` + reintentos; `pollJob` cuenta fallos consecutivos
  y tras 5 pasa a la fase nueva **`unknown`** ("No pudimos confirmar el estado" + botón
  **Actualizar** = `retryPoll()`), en vez de spinner infinito.

**Producto simple (sin variantes): el modo de mapeo no aplica.** Incidente 2026-09-27: un producto
de una sola cosa publicado con TN en "1 producto por variante" se creaba en TN **sin fotos**.
`buildTnProducts` ya armaba UN producto en cualquier modo cuando no hay variantes, pero
`planTnUnits` entraba igual a la rama `one_per_variant` y buscaba las fotos en `variants[0]` (que no
existe) → `uploadIds = []`. Ahora, sin variantes, sube la galería general del canal sin importar el
modo. De paso: la usuaria cambiaba a ese modo porque con el default le seguía apareciendo "Falta el
stock" ya cargado — no era por el modo, sino porque los `[(ngModel)]` sin `(ngModelChange)` no
renuevan la referencia de `draft()` y el `computed` `publishBlockers` quedaba viejo hasta que otra
acción llamaba a `touch()` (cambiar el modo lo hacía). El handler delegado de `input`/`change` de la
raíz de la página ahora llama a `store.touch()` (antes solo `scheduleAutosave()`), así cualquier
campo recalcula los bloqueadores al tipear.

**Medidas y características con unidad que ML descartaba en silencio.** Incidente 2026-09-27: las
publicaciones salían sin alto/ancho y sin algunas características opcionales, sin ningún error.
Dos causas:
- **`number_unit` sin unidad**: atributos como `WIDTH` ("Ancho") o `LENGTH` ("Largo") de cuadernos
  son `number_unit` (default `cm`). Con `"20"` pelado ML crea la publicación igual y **tira el
  atributo**. `mlAttrPayload` (store) y `withDefaultUnit` (`productPublish.js`, dentro de
  `sanitizeMlAttributeValues` — cubre borradores viejos y `POST /jobs/:id/retry`) le ponen la
  unidad por defecto de la categoría (`defaultUnit`, NO `allowedUnits[0]`: en algunas categorías
  la primera es `"` = pulgadas); coma decimal → punto; si ya trae unidad, se respeta. En la UI el
  campo muestra la unidad al lado.
- **Paquete todo-o-nada con mínimo inventado**: `packageAttributes` exigía dim ≥ 3 cm y peso ≥ 50 g
  (no sale de la API de ML) y si una medida no cumplía no mandaba NINGUNA `SELLER_PACKAGE_*` — un
  cuaderno de 2 cm de alto salía sin medidas. Ahora manda cada medida con dato, redondeando para
  ARRIBA (nunca declara un paquete más chico que el real). Sin verificar en vivo que ML acepte
  medidas < 3 cm: si las rechazara, el error ahora se ve en el panel de publicación en vez de
  perderse.

**Medidas del paquete (Largo × Ancho × Grosor).** Se cargan una vez como paquete, igual que ML:
Largo → `SELLER_PACKAGE_LENGTH`, Ancho → `_WIDTH`, Grosor → `_HEIGHT`. TN, en cambio, muestra el
producto PARADO, así que ahí va rotado (`tnDims` en `crear-producto.component.ts`): Largo → `height`
("Alto"), Ancho → `width`, Grosor → `depth` ("Profundidad"). Un cuaderno 20×15×1 se ve en TN como
Alto 20 · Ancho 15 · Profundidad 1. Hasta 2026-09-27 el Largo iba a `depth` y el grosor a `height`
(al revés de como lo lee la usuaria). Al costo de envío no le cambia nada (usa el volumen). Los 4
casilleros tienen etiqueta visible: con solo placeholder, al escribir el número se perdía cuál era cuál.

**Atributos que ML descarta en silencio + medidas heredadas.** ML puede crear el ítem OK y no
guardar un atributo (sin error). `publishMlUnit` compara lo mandado contra el ítem que devuelve
`POST /items` (`mlDroppedAttributes`) y suma al `detail` de la unidad "ML no guardó: X" + los
`warnings` de la respuesta — visible en la página Publicaciones y en los logs (`[Publish]`). En el
form, los atributos de medida que repiten Datos comunes (`ML_ATTR_FROM_COMMON`: `LENGTH`/
`PAPER_HEIGHT` ← Largo, `WIDTH`/`PAPER_WIDTH` ← Ancho, en cm) se mandan con ese valor si quedan
vacíos (se ve como placeholder); escribir uno propio lo pisa.

**"No aplica" en características de ML.** Sin él, ML cuenta la característica como incompleta. Se
manda como `{ id, value_id: "-1", value_name: null }` (si `value_name` no es null, ML lo ignora).
**ML no informa por atributo cuáles lo admiten** — verificado 2026-09-27: ni `GET
/categories/{id}/attributes` ni la ficha técnica (`/domains/{domain}/technical_specs/input`) traen
esa marca. La regla, genérica para cualquier categoría, sale de lo que rechaza `POST /items`
(probado con `POST /items/validate`): no en un `required` (*"X is a required attribute … and
cannot be not applicable"*), no en un `conditional_required` ya disparado (`UNITS_PER_PACK` con
`SALE_FORMAT` completo) y no en `allow_variations` (doc de ML). `store.canBeNotApplicable()` la
implementa (además de no ofrecerlo en heredados, `BRAND`). En la UI cada característica es un
bloque parejo (etiqueta + chip "No aplica" arriba, campo a todo el ancho abajo); marcado, el campo
se reemplaza por una caja punteada "No aplica a este producto" (mismo patrón de solo lectura que
"del común"). "No aplica" gana sobre la medida heredada de Datos comunes, un disparador en "No
aplica" no dispara su condicional (front `attrIsRequired` y back `withUnitsPerPack`), y si el
atributo pasa a obligatorio después, el N/A se ignora al armar el payload. Backend:
`sanitizeMlAttributeValues` deja pasar el `-1` normalizado (antes lo descartaba por no estar en
`values[]`) salvo en `allow_variations`, y `mlDroppedAttributes` no lo cuenta como descartado (ML
no devuelve los N/A sin `include_internal_attributes=true`).

**Default de tipo de publicación = "Clásica" (`gold_special`).** Antes era `gold_pro` ("Premium"),
que activa "cuotas sin interés" (las financia ML y el vendedor paga más comisión) — salía sin que
la usuaria lo pidiera. Se puede subir a Premium por producto en el form.

**`LOCAL_TEST_MODE=1`** (`backend/src/index.js`): para levantar el backend LOCAL contra el `.env` de
PROD y probar el flujo de publicación de punta a punta. Arranca **solo la API + el publish worker**;
NO el worker de `ml_pending_tasks` (haría cambios de stock reales), NI el auto-refresh del token de
ML (el refresh token es de un solo uso — si local lo rota, prod pierde la sesión), NI el barrido de
ventas ni el purgado de imágenes. Nunca ponerla en el deploy. Durante la prueba conviene pausar
Railway para que el job lo tome el worker local (`FOR UPDATE SKIP LOCKED` lo da a cualquiera de los dos).

**Alerta de stock al crear el producto.** Sección "Alerta de stock" (`components/stock-alert-section`,
`d.alert` en el borrador): checkbox, umbral y cómo se le compra al proveedor — suelto, pack
existente (`packId`) o pack nuevo (nombre, unidades, surtido/un modelo, SKU del pack). Es la misma
regla de Alertas → Reglas: una por SKU (con variantes, una por SKU de variante, mismo umbral). Viaja
en `payload.alert` del job y la aplica el publish worker (`applyPublishAlert`,
`backend/src/services/publishAlert.js`) **solo si quedó al menos una unidad `ok`** — sin nada
publicado el SKU no existe. Es idempotente para que reintentar no duplique: `upsertStockAlert`,
`setSkuPack` (upsert) y el pack nuevo se busca por nombre (sin mayúsculas) antes de crearlo. Va en
su propio `try` después de cerrar el job: un fallo acá nunca cambia el resultado de la publicación.
Con la alerta activada, `alertBlockers` (umbral, pack elegido, nombre/unidades del pack nuevo) se
suma a `publishBlockers`.

**En el celular** (2026-11-19, prototipo `docs/prototype/crear-producto-mobile.html`, opción B; vale
también para Editar publicación): cada sección es una tarjeta plegable (`zc-phone-section`,
`components/phone-section/`) que cerrada muestra un resumen de una línea, o lo primero que le falta,
con ✓ / cantidad de faltantes; se abre una a la vez. Arriba, un índice fijo de chips para saltar a
cada sección. Abajo, una barra fija (`.mbar`, estilos en `crear-producto-phone.component.scss`) con
"Faltan N datos" —abre una hoja con la lista; cada faltante lleva a su sección— y Publicar con el
menú de canal; en Editar dice "N cambios · Revisar y guardar" (lleva a "Cambios a aplicar"). La
sección de cada faltante sale de `store.publishBlockerItems` (`{ section, text }`; `publishBlockers`
es la misma lista como texto) y los resúmenes de `phoneSectionStates` (`phone-sections.ts`). La
tablet (≤ 1023px) usa el formulario de escritorio + la misma barra fija. Se elige con
`mediaSignal(...)`; fuera del celular la tarjeta es `display: contents` y el escritorio no cambia.
Las secciones cerradas siguen montadas (solo se esconden). Specs: mockear `matchMedia` (los de
Crear producto arrancan en escritorio, ver `media()` en `crear-producto.component.spec.ts`).

### Página "Publicaciones" (`/publicaciones`): productos del hub + historial

Diseño completo (incluye las fases siguientes: editor y aplicar cambios):
`docs/plans/2026-10-12-publicaciones-mapeo-edicion-design.md`. Prototipo:
`docs/prototype/publicaciones-mapeo.html`.

Dos pestañas (`publicaciones-page.component.ts`, `?tab=historial`):

**Productos** (`pages/publicaciones/productos/`, `GET /api/hub-products`, `routes/hubProducts.js`,
`services/hubProductsService.js`): cada producto del hub junta sus publicaciones de ML y de TN. Una
publi de ML con 4 colores puede ser 4 productos de TN, o 3 ítems de una ficha de ML ser 1 producto
de TN — no es 1:1.
- **El mapeo no se guarda: se calcula** en cada lectura desde la foto del catálogo
  (`getCatalogRows`, todas las filas crudas, también sin SKU o repetidas). Es un grafo:
  nodos = publicaciones (`ml:<itemId>`, `tn:<productId>`), aristas = SKU presente en las dos puntas
  + ítems de ML de la misma ficha de User Products (`family_name` + `domain_id`). Cada componente
  conexa es un producto. El id del grupo es el menor nodo (`ml:MLA…` gana), así no depende del orden
  de las filas y sirve de link (`?p=`).
- **Manda la publicación de ML** (2026-11-08): dos publicaciones de ML distintas nunca se juntan.
  Antes un producto de TN con variantes de las dos (caso real: "Mármol rosa" con la rayada `39000`
  y la cuadriculada `C39000`, que en ML son la clásica y la ficha) las unía en un solo producto. Ahora
  sus variantes se reparten por SKU y el producto de TN aparece en los dos (`shared`, "de N, las otras
  son de otra publicación de ML"); sus variantes sin par van a la publicación con la que comparte más.
  Un SKU repetido en dos publicaciones de ML tampoco las junta: las dos quedan `duplicate`. Al editar,
  un producto de TN compartido trae solo las variantes de ese grupo (`otherVariants` en `refs`) y
  quitarlas nunca borra el producto entero (`delete_variant`, no `delete_product`).
- Estado por grupo: `orphan` (variante en un solo canal o sin SKU) · `duplicate` (SKU repetido en un
  canal) · `desync` (stock distinto) · `only_ml` · `only_tn` · `linked`. La lista ordena lo que
  necesita atención primero; los chips cuentan sobre la búsqueda, sin el filtro de estado.
- **Vincular** (`POST /api/hub-products/link`): a una variante sin par le busca otra sin par del otro
  canal (`/link-candidates`) y les pone el mismo SKU. Solo escribe el canal cuyo SKU cambia; 409 si
  el SKU ya lo usa otra variante. ML va por la cola (`sku_ml`, parchea la foto al terminar); TN se
  escribe directo y se parchea la foto (`patchTnSku`) en el momento.
- La foto del catálogo suma por fila de ML `format` (`legacy` = `variations[]`, `up` = User Products,
  `simple`), `soldQuantity`, `status` y, solo en `up`, `familyName`/`domainId`. Se guarda lo mínimo
  a propósito: el snapshot entero se lee de Postgres en cada consulta y cuenta para el egress (ver
  abajo). El permalink se arma desde el id. Un snapshot viejo sin `format` se lee como `legacy` si la
  fila tiene variación.
- Navegar no le pega a ML/TN; "Actualizar" (`?refresh=1`) fuerza el crawl completo, igual que
  Conflictos.
- **En el celular** (2026-11-20, prototipo `docs/prototype/publicaciones-mobile.html`, opción B): arriba
  tres números que filtran (Sin par / Stock distinto / SKU repetido; los demás estados en chips) y la
  lista en secciones — Para revisar, Solo en un canal, Vinculados (plegada salvo que se filtre o busque).
  Las secciones agrupan la página actual: el backend ya ordena lo que necesita atención primero. Tocar un
  producto lo abre a **pantalla completa** (sigue siendo `?p=`; el encabezado y las pestañas de la página
  se esconden) con pestañas Variantes · Publicaciones: cada variante es una tarjeta con un renglón por
  canal, las que tienen problema primero, Vincular en la punta que falta y "Editar publicación" fijo
  abajo. El Historial es una lista compacta y cada intento abre una hoja (`zc-bottom-sheet`) con sus
  publicaciones y Reintentar/Cancelar/Borrar. Mismo componente, elegido con `mediaSignal(PHONE_QUERY)`;
  los estilos del celu van en `*-phone.component.scss` aparte (tope de 16 kB). La tablet usa la vista
  de la web.

**Editar publicación** (`/publicaciones/:key/editar`, solo admin; Fase 2 del diseño). Es el mismo
`CrearProductoComponent` con `data.mode = 'edit'`: `ProductDraftStore.mode` decide adónde se
autoguarda y qué se muestra (sin "Mis borradores", sin Alerta de stock, sin Publicar; en su lugar
el panel `zc-edit-review` "Cambios a aplicar").
- **No se duplican publicaciones.** Al abrir, `publicationImport.js` lee EN VIVO los ítems de ML
  (`getItemOrStatus` + `getItemDescription` + nombre de la categoría) y los productos de TN
  (`getProduct`) del grupo, y los convierte en un `ProductDraft`: `mappingMode` por canal sale de la
  forma real (1 ítem con `variations[]` → `single_with_variants`; N ítems/productos →
  `one_per_variant`), los ejes de `attribute_combinations` (legacy), de los atributos que cambian
  entre ítems de una ficha (User Products) o de `attributes` de TN, y las variantes se unen por SKU.
  En una ficha, "cambia entre ítems" no alcanza (2026-11-01: "Es lavable" cargado en unos y vacío en
  otros salió como segundo eje y los nombres quedaron "Pastel No"): un valor vacío no cuenta, el
  atributo tiene que estar en todos los ítems y solo cuentan los `allow_variations` de la categoría
  (`variationAttrIds`, con caída a lo que cambia si la categoría no marca ninguno).
  Si un canal no contesta (429/5xx), no se arma la edición (502): nunca se edita con datos a medias.
- **Lo que se guarda** es la edición a medio terminar (`publication_edits`: `draft_json`,
  `baseline_json` = cómo estaba al importarla, `refs_json` = ids externos + `last_updated`/`updated_at`
  + `locks` + `notes`). Una sola abierta por producto (índice único parcial; abrir de nuevo la
  retoma). `done`/`discarded` se purgan a los 30 días. La lista de Publicaciones marca "Edición sin
  guardar". Al retomar una, `remote-check` avisa si alguien cambió la publicación en ML/TN mientras.
  El aviso compara una huella del contenido (`mlFingerprint`/`tnFingerprint`) y solo cuenta lo que el
  guardado pisa: una publicación sin operaciones no avisa, y el stock/precio movido (una venta) solo si
  se escribe stock/precio ahí. En un producto de TN compartido la huella es solo de sus variantes
  (`ownVariantIds`; hasta 2026-11-08 se comparaba contra el producto entero y avisaba siempre).
- **Fotos ya publicadas**: `DraftImage.remote = { channel, id, url }`, id `ml-<picture_id>` /
  `tn-<image_id>`, preview = URL del canal. `persistable()` del store las guarda con `remote` (antes
  el autoguardado descartaba todo menos `{id,name}`). Las nuevas se suben como en Crear producto.
- **Fotos en "una publicación por variante"** (2026-11-01): cada variante es un ítem de ML, así que
  el tope de la categoría (`max_pictures`) es POR VARIANTE (`mlVariantPictureLimit`) y la galería de
  ML es solo el banco de fotos (`mlGalleryIsPool`, tope = tope × variantes). Antes el tope estaba en
  la galería y una publicación de 6 ítems importada (la galería junta las fotos de todos) no dejaba
  subir ninguna más. En ese modo `publicationDiff` ya no manda la galería entera a cada ítem, y
  publicar con más fotos en el banco que el tope pide que cada variante tenga las suyas.
  **También en la clásica con variaciones** (2026-11-08): ahí el tope por variante es
  `max_pictures_per_var` y el ítem junta las fotos de todas, así que la galería también es un banco
  (tope × variaciones). Con el tope de un ítem solo (12), una clásica importada ya venía pasada y el
  botón de subir fotos de ML no aparecía.
- **Qué cambió** (`publicationDiff.js`, `POST /:id/plan` con el borrador en pantalla, debounce de
  600 ms en el store): una operación por cosa a cambiar en una publicación concreta, con `key`
  estable (será el `unit_key` del job). Lo que no se tocó no genera nada, así guardar no pisa cambios
  hechos desde el panel de ML/TN en otros campos. Compara valores EFECTIVOS (mismas reglas que el
  front: `effective`, `variantTitle`). Un atributo que la categoría suma vacío al refrescarla, o un
  `value_id` que se cae, no cuenta como cambio (se compara el texto).
- **Bloqueos** (`locks`, candado en el form): cómo está armado cada canal (siempre — cambiarlo es
  volver a publicar), categoría (siempre), título y condición con ventas, y título en una ficha de
  User Products (lo arma ML). Agregar/quitar variantes sí se puede (la usuaria confirmó que ML lo
  permite); quitar una variación con ventas avisa en la operación.
- **Guardar** (`POST /:id/apply`, Fase 3): encola un job `kind: 'update'` en el publish worker
  (`publicationUpdate.js`), una unidad por operación (reintentar saltea las ok; un error no frena
  las demás). Stock/precio/SKU van por los caminos de siempre (Cola ML, `tnManualWrites.js`) para
  conservar el historial. Ítems legacy: todo PUT con `variations` lleva TODOS los ids
  (`mlVariationsBody`). Si la publicación cambió afuera, 409 `remote_changed` y la UI pide "Guardar
  igual". Al terminar sin errores la edición queda `done`; con errores sigue `saving` (Reintentar o
  `POST /:id/close`). **Sin probar todavía contra ML/TN reales**: solo con tests.
- **Revisión de las llamadas (2026-11-01).** Reglas que salieron de revisar cada operación:
  - **Lo común no se copia de la primera publicación.** El form muestra los datos de la primera, pero
    descripción, envío, garantía y tipo de publicación (ML) y descripción, categorías, SEO, etiquetas,
    video, envío gratis, URL y nombre (TN) van solo a las publicaciones que tenían el valor que se vio
    (`spread` en `publicationDiff.js`, con `refs.*.current` de cada una); a las demás no se les toca y
    el cambio avisa. La marca va a toda la que no la tenga ya. El envío manda solo el dato que cambió.
  - **TN se decide por producto, no por grupo**: en un producto con varias variantes (aunque el grupo
    tenga varios productos) quitar una es `delete_variant`, su foto es la foto de la variante y su
    nombre es el del producto; `delete_product` solo si al producto no le queda ninguna variante.
  - TN: `variants_common` y `variant` mandan solo los campos que cambiaron (sin nulls).
  - ML: un cambio de precio por ítem legacy (con precios distintos avisa cuál se aplica); el título de
    un ítem User Products no se manda ni con un solo ítem (y queda bloqueado); renombrar la variante
    de un ítem de ficha cambia su atributo del eje; `create_item` busca por SKU antes y después del
    POST (`findItemIdsBySellerSku`), usa `family_name` en cuentas User Products (la de la ficha, o el
    título si son ítems sueltos), toma el tipo de publicación del form y falla si la descripción no entra.
  - Stock/precio/SKU de ML esperan hasta 45 s a la Cola ML: "ok" solo si la cola lo aplicó, error si
    agotó los intentos, y si sigue en curso lo dice.
  - **Confirmado en la doc de ML** (2026-11-01, leída con el navegador; WebFetch da 403):
    - `PUT attributes` **no hace merge**: hay que reenviar los que ya tenía el ítem o se pierden
      (`mergedMlAttributes` lo hace; uno con varios valores va solo con `{id}`, que ML conserva).
    - Vaciar un atributo o un `sale_term` = `value_id` y `value_name` en null (vacíos no cuentan).
      Uno en "No aplica" no se puede vaciar, solo reemplazar por un valor: el diff no lo manda y avisa.
      "Sin garantía" borra `WARRANTY_TIME` así.
    - `GET /users/{id}/items/search?seller_sku=` existe (lo usa `create_item`).
    - El tipo de publicación se cambia una sola vez: la operación lo avisa.
    - Sacar el envío gratis cuando es obligatorio por precio (`mandatory_free_shipping`) ML lo ignora
      en silencio: la operación compara con el ítem que devuelve el PUT y falla si no cambió.
  - Fotos de un ítem legacy: las de una variación que se borra en el mismo guardado se dejan en la
    galería hasta que se borra (si no, ML rechaza `picture_ids` que no están en el ítem).
  - **Fotos de TN de variantes que no se editan** (2026-11-08): la galería de TN es del producto
    entero, y `syncTnImages` dejaba el producto con las fotos del form y borraba el resto. En un
    producto compartido con otra publicación de ML (rayada + cuadriculada) borraba la foto de la
    variante que no se estaba editando. Ahora nunca borra una foto que es el `image_id` de una
    variante sin `refs.variants[*].tn` en esta edición (`imagesOfOtherVariants`), y la unidad lo
    dice en su detalle. En "Cambios a aplicar" la operación de fotos dice cuántas agrega y quita, y
    avisa si el producto es compartido.
  - **Borrar pide confirmación** (2026-11-08): si el guardado trae `delete_variation`/`close_item`/
    `delete_variant`/`delete_product`, "Guardar" abre un diálogo que lista qué se borra en cada canal.
  - Sigue sin doc: vaciar la descripción de ML (el cliente no lo manda; la operación avisa).

**Historial de publicación** (lo que era toda la página): `product_publish_jobs` +
`product_publish_units` (incl. `external_id` = id de ML/TN por unidad).
**Borrar un borrador ya no borra su historial.** Hasta 2026-10-12 `draft_id` era `ON DELETE CASCADE`
y la página quedó vacía al limpiar borradores. Ahora es `ON DELETE SET NULL` (migración
`2026-10-12_publish_jobs_keep_on_draft_delete`) y el job guarda `product_name`/`product_sku`
(copiados del borrador en `createPublishJob`; `listPublishJobs` usa `COALESCE`). Con un job
`pending`/`processing`, `DELETE /drafts/:id` responde 409: el job necesita las imágenes del borrador
para terminar. En `createPublishJob` el draftId va repetido como `$5` a propósito (mismo bug de
tipos que `finishPublishJob`; lo cubre `publishJobsRealDb.test.js`).

`db.listPublishJobs(limit, offset, {search, status, channel})` (molde de `getAuditLog`:
`where[]`/`params[]` + `COUNT(*)` + `{ rows, total }`) hace JOIN a `product_drafts` para nombre/SKU
y subqueries de conteo de unidades (sin `payload_json`); `channels` es CSV, se filtra con `LIKE`.
Ruta `GET /api/products/publish-jobs`. Front: `pages/publicaciones/publicaciones.component.*`
(standalone + `injectQuery`) reusa `zc-search-bar`/`zc-pagination`. Cada fila es un job; al
expandirla (`getPublishJob`) muestra las unidades con su id externo (link a ML; TN sin URL pública
deducible, solo el id) y `detail`. Reintentar/cancelar/borrar reusan `/jobs/:id/*`.

### Egress de Supabase: el polling de las colas era el piso de consumo

Incidente 2026-09-27: la organización de Supabase pasó el cupo de egress del plan Free (6,46 GB de
5 GB; grace period hasta 2026-10-23, después las requests pueden volver 402). El egress cuenta TODO
lo que sale de Supabase — base (pooler), Storage, API — no el espacio ocupado (ese es 1 GB aparte,
`STORAGE_LIMIT_BYTES`). El gráfico por día mostró un piso fijo de ~110 MB/día de "Shared Pooler"
todos los días, más picos de Storage solo en la semana de pruebas de publicación con fotos.

El piso eran los dos workers (`mlTaskQueue.js` y `publishWorker.js`) preguntando a la base cada
500 ms aunque no hubiera nada (~350k consultas/día por backend prendido). `lib/queuePolling.js`
mantiene el `setInterval` de 500 ms (así no cambia cuántas tareas corren en paralelo) pero con la
cola vacía saltea ticks: 1 s → 2 s → 4 s → tope `QUEUE_IDLE_MAX_MS` (5 s). `tick()` de cada worker
devuelve si encontró trabajo. Encolar o reintentar desde el mismo proceso (`enqueueMlTask`,
`retryMlTask`, `createPublishJob`, `retryPublishJob` en `db.js`) llama a `wakeQueue()` y vuelve al
ritmo rápido al instante — los webhooks los recibe el mismo backend, así que en la práctica la
demora de hasta 5 s solo aplica a reintentos programados (`next_run_at`) o a otro proceso. El
barrido de jobs trabados del publish worker va cada 20 ticks reales: 10 s con actividad, ~100 s
con la cola quieta.

Ojo al levantar backends locales contra la base de Supabase: cada uno suma su propio polling al
mismo cupo (es por organización, no por proyecto).

### App instalable (PWA): iPhone, iPad y Android

La web es también una app instalable, sin pasar por App Store / Play Store: en iPhone/iPad, Safari →
Compartir → **Agregar a inicio**; en Android, Chrome → **Instalar app**. Sigue funcionando igual como
página web. Es el mismo build de GitHub Pages (`/zc-hub/`), no hay un deploy aparte.

- **Service worker de Angular** (`@angular/service-worker`, `frontend/ngsw-config.json`): solo en los
  builds `production`/`github` (`serviceWorker` en `angular.json`; en dev y en los tests no existe).
  Cachea solo el "cascarón" (JS, CSS, `index.html`, íconos, fuentes de Google y Tabler). **La API no se
  cachea nunca** (no hay `dataGroups`): stock y precios siempre van en vivo al backend. Los deep links
  (`/zc-hub/pedidos`) los resuelve el service worker con `index.html`.
- **Se actualiza sola en cada deploy** (`core/services/app-update.service.ts`): cada build genera un
  `ngsw.json` nuevo; la app lo chequea al abrir, al volver a primer plano y cada 15 min. Con la versión
  nueva descargada: si todavía no se tocó nada (recién abre) o se vuelve después de 10 min afuera,
  recarga sola; si se está usando, aparece el aviso **"Hay una versión nueva · Actualizar"**
  (`zc-update-banner`) en vez de recargar, para no perder un formulario a medio cargar.
- `manifest.webmanifest` e íconos en `frontend/public/` (rutas relativas: `start_url`/`scope` = `./`
  para que respeten el `baseHref`). Íconos generados desde `logo.png` con `sips` (cuadrado con fondo
  blanco; el maskable con margen seguro).
- `viewport-fit=cover`: el contenido puede ir debajo del notch / indicador de inicio. El layout usa
  `env(safe-area-inset-*)` (vale 0 en el navegador, así que el escritorio no cambia). Usar `dvh`, no
  solo `vh`, para altos de pantalla completa.
- `theme-color` (color de la barra de estado) sigue el tema del hub (`syncThemeColor` en
  `theme.service.ts` + el script de `index.html`).
- **iOS: la app instalada tiene su propio `localStorage`**, aparte de Safari: hay que loguearse una vez
  adentro de la app.
- **Celular y tablet** (2026-11-16). Regla: el escritorio (> 1023px con mouse) se ve igual que antes;
  todo lo de celular/tablet va en los mixins de `frontend/src/styles/_mobile.scss` (`@use 'mobile' as m;`,
  `includePaths` en `angular.json`): `m.phone` (≤ 760px), `m.tablet-down` (≤ 1023px), `m.touch`
  (pointer: coarse, incluye el iPad apaisado), `m.hover` (envolver los `:hover`: en iOS quedan pegados),
  `m.sheet` (modal → hoja que sube desde abajo), `m.stack-table` (tabla → una tarjeta por fila; cada `<td>`
  con `data-label`, `cell-main`, `cell-actions`) y `m.scroll-row` (chips/pestañas en una fila que se
  desliza). Globales en `styles.scss`: campos a 16px en táctil con `!important` (si no, iOS hace zoom al enfocar y no vuelve; los estilos de componente lo pisaban), `.zc-btn` ≥ 40px. Además `index.html` suma `maximum-scale=1` al viewport solo en iOS (Safari igual deja el zoom con dos dedos; en Android bloquearía el pellizco, por eso no va). No achicar la letra de un campo en táctil.
  - **Navegación en el celu**: barra fina arriba (logo, página actual, campanita) y **barra de pestañas
    abajo** (Preparar, Productos, Pedidos, Alertas + "Más", una hoja con el resto, el usuario, el tema y
    salir). `PHONE_TAB_PATHS` en `layout.component.ts`; estilos en `layout-phone.component.scss` (hoja
    aparte por el tope de 16 kB). En iPad vertical (761–1023px) la barra lateral arranca angosta.
  - Barras pegajosas de las páginas: `top: var(--zc-topbar-h)` / `bottom: var(--zc-tabbar-h)` (valen 0
    fuera del celu).
  - Compartir en iOS: la imagen para la fábrica (Pedidos) y el CSV de Ventas usan `navigator.share` con el
    archivo cuando el dispositivo táctil lo permite (un `a.download` en la PWA de iOS no anda bien).
  - Conexiones: OAuth de ML/TN desde la app instalada en iOS puede volver a Safari; la página recarga el
    estado al volver a la app (`visibilitychange`/`focus`), la verdad es la del servidor.
  - El aviso de presupuesto del bundle inicial pasó a 560 kB (el service worker suma ~15 kB).
  - **Conexiones y Vincular SKUs en el celu** (2026-11-20, mismo prototipo que Ventas, opción B en las
    dos). Conexiones (`pages/dashboard/`, estilos en `dashboard-phone.scss`): lista tipo Ajustes, un
    canal por fila; vencido/desconectado trae Reconectar/Conectar en la misma fila, conectado abre una
    hoja con Desconectar (pide confirmar). "Sincronizar precios" es otra fila con su hoja. Vincular SKUs
    (`/conflictos`, `pages/conflicts/phone/`): tres números que filtran (Sin par / Sin SKU / Duplicados),
    secciones por problema, "N pares coinciden" al final, y una hoja con Editar SKU / Vincular que abre
    los mismos formularios del escritorio. En el celu pide siempre la pestaña `resumen` (trae todo sin
    paginar) y busca en el navegador. Ojo: esta página se pisa con Publicaciones → Productos ("Vincular").
  - **Productos en el celular** (2026-11-20, prototipo `docs/prototype/productos-mobile.html`, opción A):
    en vez de `zc-pair-card` (una pantalla por producto), una fila compacta por par (`zc-pair-row`: foto,
    nombre, variante, SKU, pack, precios chicos y a la derecha el stock — un número si coinciden, los dos
    en ámbar si no, rojo en 0) y tocarla abre `zc-pair-sheet`: stock de cada canal, +/− grande para dejar
    los dos en un número (arranca en el de ML) + "Sincronizar stock", los dos precios + "Actualizar
    precios", y Historial / Alerta / Proveedor. Cada acción **cierra la hoja y llama al mismo método de la
    página** (`syncStock`, `updatePrices`, …) que usa la tarjeta, así las confirmaciones de precio de ML/TN
    y el historial no quedan debajo de la hoja. Filtros: chips de stock con conteo + "Filtros" (hoja con
    Proveedor / Alerta / Pack, `zc-phone-filters`, mismo `ProductFiltersValue`). Sin título ni explicación
    arriba; Actualizar es un ícono al lado de las pestañas. Los tildes de "asignar proveedor a varios"
    salen con "Seleccionar" ("Listo" limpia). Se elige con `mediaSignal(PHONE_QUERY)` en
    `precio-stock.component`; escritorio y tablet no cambian (en tablet la tarjeta ya entra bien), y
    Packs queda igual. Specs: `describe('en el celular …')` en `precio-stock.component.spec.ts`
    (mockea `matchMedia`).

### Envíos Full de ML: publis con stock propio que no sincronizan

Diseño: `docs/plans/2026-12-01-ml-full-design.md` (prototipo `docs/prototype/ml-full.html`). Sin
Flex, una publi en Full solo tiene el stock del depósito de ML, así que la publi original (la que
posiciona) pasa a Full con SKU `<SKU>-FULL` y una copia nueva con el SKU de siempre sigue vendiendo
con drop_off, sincronizada con TN. Primer retiro de ML: 2026-12-11.

**Fase 1 (guardas, 2026-12-01).** `lib/mlFull.js`: una publi es Full **solo si su SKU termina en
`-FULL`** (exacto: `39000-CORAZONES` no). La marca de ML (`inventory_id` en el ítem/variación, o
`shipping.logistic_type = fulfillment`; la foto guarda `full: true` solo cuando aplica, por egress)
**sola no alcanza**: ML la pone apenas se elige la publi para una colecta, antes de que la mercadería
salga, y desvinculaba publis que la usuaria todavía no había pasado (incidente 2026-12-02). Dentro de
una publi `-FULL`, la marca de ML separa `preparando` (sin marca: es su reserva) de `en_full`
(`mlItemIsInFull`: marca de ML + sufijo).
- `store.js`: una fila Full nunca entra a `skuToMlItem` (una venta de TN descuenta la publi normal),
  sigue en el índice inverso y queda en `fullMlKeys` (`isFullMlItem`).
- Venta de ML de una publi Full (`onMercadoLibreOrderPaid`): no toca TN, se registra el lado ML como
  "Venta ML Full". Cancelación (webhook + `planMlCancellationMirror`) y devolución
  (`insertPendingReturnsForOrder`): no tocan TN ni abren devolución pendiente.
- Cola ML: `stock_ml`/`stock_ml_set` sobre una publi `-FULL` que ML ya tiene en Full falla con mensaje
  claro (en preparación sí se escribe: es su reserva; una con la marca de ML y el SKU de siempre, también).
- Conflictos (`computeAnalysis`): las filas Full van aparte en `fullML`, no son "solo ML" ni duplicados.
  Alertas/Pedidos (`buildStockBySku`, sueltos de Pedidos) no cuentan su stock como propio.
- Publicaciones: la publi Full va en el MISMO producto que la normal de su SKU base (excepción a
  "dos publis de ML nunca se juntan"), con chip "Full", sin Vincular, `hasFull`/`fullStock`; "Editar
  publicación" edita solo la normal.
- Para despachar no cambia: excluye por la logística del envío, así que las ventas de la original se
  ven hasta el retiro y las despachadas por Full desaparecen solas.

**Fase 2: asistente "Pasar a Full" (2026-12-01).** Botón en Publicaciones → producto (admin, solo si
todavía no tiene publi Full) → `zc-full-setup-dialog` (hoja en el celular). `GET
/api/hub-products/:key/full-plan` arma las publicaciones elegibles (una ficha UP = una publicación con
un ítem por variante) con la reserva sugerida (`suggestReserve`: stock × parte de las ventas de 30
días por esa publi, `getRecentSalesBySku`; sin ventas la mitad; ≥ 1 por lado con stock ≥ 2).
`POST /:key/full` encola un job del publish worker (`kind: 'full'`, `services/mlFullSetup.js`), una
unidad por paso y en este orden: `copy:<sku>` (POST /items de la copia con el SKU de siempre y el
stock de la copia; idempotente con `findItemIdsBySellerSku` excluyendo las originales; si falla, no
sigue) → `rename:<sku>` (original a `-FULL`) → `stock:<sku>` (original = reserva por Cola ML, TN =
stock de la copia). Una clásica se copia entera como ficha UP (la cuenta no puede crear
`variations[]`); las variantes que no van a Full quedan en 0 en la original. Progreso con
`GET /api/products/jobs/:id`; reintentar desde Publicaciones → Historial no duplica lo hecho.
La reserva de la original viaja con `contextJson.fullReserve` (ML puede tener ya su marca de Full
porque se la eligió para un envío, y sin eso la Cola ML la frenaba) y `stock:<sku>` espera hasta 45 s
a la Cola ML: queda en error si ML no la aplicó. Incidente 2026-12-06: el paso daba "Full 12" al
encolar, la tarea fallaba en la cola y la original de Negro quedó con sus 25.
**Fichas de User Products: opción de venta, no copia (incidente 2026-12-07, Agenda Aura).** Confirmado
contra ML real: la copia de una ficha UP con un código universal (GTIN) quedó en el MISMO User Product que
la original. Ahí el SKU y el stock son del User Product (solo el precio, el tipo de publicación y el envío
son de cada ítem), así que renombrar la original a `-FULL` renombró las copias y TN quedó sin par. Es el
modelo de ML a propósito ("Agregar opción de venta", lo que recomienda su soporte), así que el hub se
adapta en vez de pelearlo:
- **Asistente** (`isOptionMode`, `format === 'up'`): pasos `option:<sku>` (`POST
  /user-products/{id}/items` con `buildOptionBody`: precio, categoría, moneda, modo de compra, tipo de
  publicación, envío y garantía; el resto lo hereda y ML rechaza que se mande; idempotente con
  `findItemIdsByUserProduct`) → `plan:<sku>` (guarda en `ml_full_plans` cuántas unidades se mandan y el
  precio Full, `full_price`). No se renombra ni se toca stock: la usuaria carga TODO su stock en la
  publicación y la original es la que manda a Full desde ML.
  **Ficha migrada desde una clásica** (2026-12-09): en esas, ML rechaza la opción nueva con *"The attributes
  [seller_package_height, …] are all required"*. `addOption` reintenta una vez mandando las medidas de la
  original (`packageAttrsOf`: sus `SELLER_PACKAGE_*` o `shipping.dimensions`); si no tiene las cuatro, el
  paso falla pidiendo cargarlas en ML. El aviso de `UNITS_PER_PACKAGE` que viene en el mismo error es solo
  una advertencia. Sin verificar todavía contra ML real que con eso la acepte.
  **El precio Full se pone recién cuando ML recibe la mercadería** (2026-12-08): ponerlo al crear la opción
  dejaba a la original vendiendo con envío propio al precio de Full (Aura a $54.100 mientras tanto).
  `checkFullActivations` lo encola por la Cola ML (`applyPlanFullPrice`, una vez, `price_applied_at`) al
  detectar `meli_facility`. **Una clásica (o un ítem sin User
  Product) NUNCA se duplica** (2026-12-08, a pedido de la usuaria: la copia de la agenda 39000 creó dos
  fichas y le cambió el SKU a la original): el asistente la muestra bloqueada ("migrala en Mercado Libre"),
  `buildFullSetupPayload` da 400 y `runFullSetup` falla sin tocar nada si le llega un job viejo de copia.
  Se migra desde ML (UPtin) y recién ahí se le agrega la opción de venta.
- **Cuál es la Full** (`markFullOptions`, en cada `storeSnapshot`): en un User Product con 2+ ítems, el de
  logística `fulfillment`, si no el `full_item_id` de su plan de Full (`fullPlanItemIds`), y si no el único
  con la marca de ML queda `fullOption: true`. La marca de ML (`inventory_id`) es del User Product: apenas se
  arma el envío la tienen TODAS las opciones (Aura 2026-12-08: Productos las escondía como repetidas), por eso
  manda el plan. `isFullRow` lo cuenta
  como Full (fuera de `skuToMlItem`, así una venta de TN escribe la opción normal) y `upHasFullOption`
  marca el User Product. Las dos opciones con el mismo `upId` no son "SKU repetido" (`countMlBySku`); la
  segunda que ML todavía no marcó va como `sameUpOption`, sin pedir vínculo.
- **Ventas**: una venta de la opción Full se clasifica por el ENVÍO (`isFullOptionSale`,
  `orderShipmentLogistic`, memo por envío): `fulfillment` no toca TN, envío propio sí (antes de que ML
  reciba la mercadería vende del mismo stock). Igual en el espejo de cancelación y en devoluciones.
- **"Todavía sincroniza"** (2026-12-09): hasta que ML recibe la mercadería la opción Full vende con envío
  propio del stock compartido y sus ventas descuentan TN (`isFullOptionSale`), pero Publicaciones decía
  "Full · no sincroniza". `applySharedUpLocations` marca `fullActive` en las filas del User Product
  recién cuando aparece `meli_facility` (y lo saca si no está); `isPendingFullOptionRow` (sin
  `fullActive` ni logística `fulfillment`) da `fullPending` en la fila y la publicación del grupo, y la
  UI dice "Full · todavía sincroniza".
- **Stock con Full activo**: el User Product tiene ubicaciones `meli_facility` (Full, no editable) y
  `selling_address` (lo propio). `applySharedUpLocations` (crawl y refresh) pone en la fila normal lo
  propio y en la Full lo de ML; la Cola ML (`readOwnUpStock`/`writeOwnUpStock`) y el espejo
  (`ownStockOfUpItem`) leen/escriben `selling_address` con `x-version` (reintento ante 409). Solo para User
  Products con opción Full (el recurso de stock tiene tope de 100 RPM), salvo con el índice vacío (backend
  recién reiniciado, antes del primer análisis): ahí se le pregunta a ML, para no escribir con `PUT /items`
  el stock que suma Full + lo propio.
- **Reintentar el asistente** adopta una opción de venta ya creada solo si sigue viva (no `closed`) y no es
  de Full: las copias de Aura cerradas siguen en el mismo User Product. Si ML no lista las opciones, el paso
  falla en vez de crear otra a ciegas. El precio Full se registra con `<SKU>-FULL` (pestaña Publi Full).
- **En Productos** el par muestra el chip del envío (a mandar / mandaste / Full N) y debajo el detalle de
  cada opción: "Venta Full" (precio de hoy, el precio Full pendiente, stock) y "Venta normal" (precio, stock
  compartido o propio). Sale de `plans` de `GET /api/hub-products/full-reserves` (`plansForGroup` suma
  `fullItemPrice`/`normalPrice`).
- **Envío** (`services/mlFullPlans.js`, tarjeta `zc-full-plans` en Publicaciones): "Mandé unidades a Full"
  es en dos pasos, vista previa (`/full-plans/sent/preview`: ML y TN antes → después) y confirmación (409 si
  el stock de ML cambió entre medio). Nunca se descuenta solo. Un plan en 0 no se registra (sigue
  pendiente para el próximo retiro). Con la resta de ML encolada el plan queda `sent` aunque TN falle
  (repetirlo restaría dos veces en ML): la respuesta trae `tn.ok = false` con el número a poner a mano. `checkFullActivations` (cada 10 min,
  `index.js`) mira el stock del User Product: con `meli_facility` un plan `sent` pasa a `active` y queda
  `needsConfirm` para que la usuaria revise su stock propio (no sabemos si ML además descuenta lo recibido),
  y uno `planned` queda avisando que falta registrar el envío.
- **Cancelar un envío finaliza la opción de venta** (2026-12-08, `cancelFullPlanWithOption` en
  `mlFullPlans.js`): con el envío `planned`, cierra en ML el `normalItemId` del plan (solo si es otro
  ítem del mismo User Product y sin logística Full; con uno `sent` no cierra nada: la mercadería puede
  estar yendo a Full y la opción propia vende el resto) y recién ahí cancela el plan; si ML no la cierra, 502 y no se cancela
  nada. La original queda sola, como antes. Además el plan cancelado sigue diciendo cuál opción es la
  Full (`fullPlanItemIds` incluye los cancelados): si la opción sigue viva, las dos opciones no quedan
  como "SKU repetido" (el producto desaparecía de Productos).
- **Clásica con variantes que no van a Full** (2026-12-08): quedan en la original con el SKU de siempre
  y stock 0, igual que su copia. `markFullLeftovers` (`lib/mlFull.js`, en `storeSnapshot`) las marca
  `fullLeftover` (cuentan como fila Full: ni par de TN, ni duplicado, ni reserva, ni precio Full) solo
  si el SKU está en otra publicación de ML.
- **Publicaciones cerradas** (`status: 'closed'`, "Finalizada") se sacan de la foto en `storeSnapshot`: no
  venden, así que no son par, ni Full, ni duplicado (las copias de Aura cerradas seguían como "Full · no
  sincroniza"). Una **inactiva** (`inactive`) sale solo si su SKU ya lo vende otra publicación (la
  clásica vieja después de migrarla, 2026-12-08; `dropGoneMlRows`): ML también deja inactiva una por
  moderación y la reactiva, y esa tiene que seguir recibiendo los descuentos de las ventas de TN.
- La doc de ML se contradice sobre si escribir `selling_address` pide Flex ("Stock distribuido" dice que
  cubre xd_drop_off; "Convivencia Full/Flex" pide Flex): ante un 400 la Cola ML prueba el `PUT /items` de
  siempre sobre la opción normal. Una cuenta multi-origen (`seller_warehouse`) falla con un mensaje claro.
- Sin verificar contra ML real: qué camino de escritura acepta ML para esta cuenta, qué
  devuelve `available_quantity` de cada ítem con Full activo y si ML descuenta lo recibido. Mirar los logs
  `[Full]` y la tarjeta después del primer retiro.

**Precio de la publi Full (2026-12-01).** Full cobra lo mismo que una publi normal (comisión, cargo
fijo, envío gratis desde el umbral) más depósito y colecta, por unidad. `lib/pricing.js`:
`computeFullExtra` (almacenamiento por tamaño × la MITAD de los días que tarda en venderse el envío
—una unidad promedio—, recargo de stock antiguo desde los 120 días, colecta ÷ unidades por retiro; 0
si la lleva ella) y `computeFullMlPrice` (el extra entra al numerador como los impuestos);
`compareFullPrice` arma hoy / Full con la ganancia configurada / Full ganando lo mismo que hoy / Full
con el precio de hoy, y avisa los saltos de cargo fijo y de envío gratis. Los montos son del centro de
ayuda de ML (no hay API que los dé) y se editan en **Precios → Ajustes → Envíos Full**
(`pricing_settings.full_settings`, JSONB, `buildFullSettings`).
- Asistente "Pasar a Full": paso **Precio Full** (`POST /api/hub-products/:key/full-quote`,
  `quoteFull`): unidades a mandar (default la reserva) y tamaño por variante; los días salen de las
  ventas de 30 días de esa publicación. Sugiere el MAYOR entre la ganancia configurada y ganar lo mismo
  que hoy (la publi Full no arranca dejando menos). El precio va en el job como unidad `price:<itemId>`
  (último paso, `price_ml` por la Cola ML); en una clásica es uno para todo el ítem.
- Precios: cada fila con publi Full (`buildFullBySku`) muestra "Full $X" debajo de ML
  (`fullPreview`: mismo valor final + extra con el tamaño y los días por default de Ajustes) y cuenta
  como pendiente; "Aplicar a ML y TN" también le pone ese precio (fila `<sku>-FULL` en Aplicaciones).
- Sin verificar: comisión y cargo fijo de ML con logística Full (se asumen iguales a los de Ajustes;
  `GET /sites/MLA/listing_prices?...&logistic_type=fulfillment&billable_weight=` lo confirmaría).

**Período de preparación (2026-12-01).** Una publi `-FULL` SIN la marca de ML (`row.full`) está "en
preparación": vende con drop_off y su stock es una RESERVA propia, aparte del compartido entre la copia
y TN. `fullReserves(group)` (`mlFullSetup.js`) las arma y vienen en `GET /api/hub-products/:key`
(`fullReserves`); en Publicaciones → producto, la tarjeta `zc-full-reserves` las muestra.
- **Repartir stock** (2026-12-06, `zc-full-split-dialog` en `shared/components/full-split-dialog/`,
  `POST /:key/full/split {variants:[{sku, full, shared}]}`, valores absolutos, `planFullSplit`): cuánto
  vende la publi Full y cuánto la copia + TN (quedan iguales, también si estaban desparejas). Dos modos:
  **Repartir lo que hay** (el total no cambia) y **Cargar a mano** (los dos libres). Se abre desde la
  tarjeta de la reserva en Publicaciones y desde Productos: chip **Full N** en la tarjeta, la fila y la
  hoja del celu (`GET /api/hub-products/full-reserves`, todas las reservas con el `key` de su producto).
  Reemplazó en la UI a **Pasar unidades** (`POST /:key/full/move`, sigue en el backend).
  Al guardar, Productos muestra lo repartido (chip Full y los dos canales) hasta que el catálogo lo
  confirma (`fullExpected`, se relee cada 3 s, máx. 90 s): TN cambia al toque y ML va por la Cola, y
  se veía "Stock distinto" un momento con el chip Full viejo (2026-12-07). De paso, `stock_ml_set`
  parchea la foto y escribe el historial ANTES de marcarse `done`: el front relee apenas la tarea
  sale de la cola y, si no, leía el valor viejo y no volvía a mirar.
- **La marca de ML no esconde la reserva** (incidente 2026-12-06): ML pone `inventory_id` apenas se
  arma el envío a Full, días antes del retiro, y la reserva desaparecía (no se podía mandar menos).
  Ahora `fullReserves` lista toda publi `-FULL` con `mlMarked` y las escrituras de la reserva viajan con
  `contextJson.fullReserve`: `stock_ml_set` las intenta aunque la foto diga `full` y decide ML (si ya
  tiene la mercadería, rechaza y la tarea falla con un mensaje claro). Cualquier otra escritura sobre
  una `-FULL` marcada se sigue frenando. Cambiar la reserva NO cambia las unidades del envío armado en ML.
- **Mandé unidades a Full** (`POST /:key/full/sent {variants:[{sku, units}]}`, día del retiro): la
  reserva queda en 0 (no vende hasta que ML active Full con su depósito) y la diferencia con lo mandado
  vuelve a (o sale de) la copia + TN. La activación no se marca y desde la foto no se distingue
  "envío armado" de "ya en el depósito de ML" (las dos tienen `inventory_id`).
- Escrituras: ML por `stock_ml_set` (con el SKU de cada publi en el historial), TN con
  `setTnStockManual`; valores absolutos calculados desde la foto.
- **Alertas / Pedidos / packs:** `buildStockBySku` suma la reserva en `entry.reserve` y
  `effectiveStock` = min(ML, TN) + reserva. Lo que ya está en el depósito de ML no suma.
- **Para despachar:** las líneas con SKU `-FULL` traen `full: true` y muestran el chip "publi Full · en
  preparación" (después del retiro no aparecen: su envío es fulfillment).
- **Historial del producto** (`product-history-dialog`): pestaña **Publi Full** con el stock y el
  precio de `<SKU>-FULL` (pide los dos historiales de ese SKU; la pestaña aparece solo si hay
  movimientos), sin el chip de desincronizado.

Falta (después del retiro): stock del depósito de ML (`GET /inventories/{id}/stock/fulfillment` +
webhook `fbm_stock_operations`) en Publicaciones y Productos, y Ventas sumando la publi Full al SKU base.

### Roles de usuario: `admin` y `lectura`

`app_users.role` (`'admin' | 'lectura'`). La migración agrega la columna con default `admin`, así
que los usuarios que ya existían quedaron admin; las altas nuevas desde el panel son `lectura` salvo
que se elija otra cosa.

- **La guarda vive en `requireAuth`** (`middleware/requireAuth.js`), no en cada router: un usuario
  de lectura no puede mandar nada que no sea `GET/HEAD/OPTIONS` (403 `code: 'read_only'`), salvo
  `READ_ONLY_ALLOWED_WRITES` — su propia sesión (logout, cambiar contraseña), los "Actualizar" que
  refrescan datos de ML/TN (`/sales/sync`, `/sync/returns/fetch`, `/products/publish-jobs/reconcile`)
  y los tildes de Para preparar (`prepared`, `cancel-seen`). Una ruta de escritura nueva queda
  bloqueada para lectura sin hacer nada; una nueva excepción hay que sumarla a esa lista.
- **`requireAdmin`** para lo que es solo admin aunque sea GET: `/api/users` entero y las URLs de
  OAuth de ML/TN (`/auth/*/url`).
- El rol se lee de la base con la misma caché de 60 s que `activo`/`token_version`, no del JWT:
  cambiar el rol aplica al toque (`invalidateAuthUserCache`), sin re-login.
- Panel de usuarios: nadie se cambia el rol a sí misma y nunca puede quedar el hub sin un **admin
  activo** (`countActiveAdmins`, reemplaza al viejo chequeo de "al menos un usuario activo").
- **Front:** `SessionService.isAdmin()/isReadOnly()`. La directiva `*zcCanWrite`
  (`shared/directives/can-write.directive.ts`) es el patrón para esconder botones de escritura;
  `adminGuard` saca a lectura de Crear producto, Actualizar precios y Usuarios (y el menú no las
  muestra). Inputs editables inline (precios en Productos, editor de pedidos) pasan a solo lectura.
  `SessionService` resuelve `HttpClient` de forma perezosa a propósito: la directiva lo inyecta en
  casi todas las pantallas y así sus specs no necesitan proveer `HttpClient`.

### Cambio de SKU: se propaga a todo el hub

Hasta 2026-11-23, cambiarle el SKU a una variante (Vincular SKUs, Publicaciones → Vincular, Editar
publicación, la Cola ML, o desde el panel de ML/TN) solo escribía el canal y parchaba la foto: el
costo, el código del proveedor, la alerta, el pack, el proveedor, el depósito y el historial quedaban
huérfanos en el SKU viejo.

**Se detecta en un solo lugar: `storeSnapshot`** (`conflictsService.js`), por donde pasan todos los
cambios (parches, webhooks y el crawl). `detectSkuRenames` (`services/skuRename.js`, puro) compara la
foto anterior con la nueva: la misma fila (variación de ML / variante de TN) pasa de A a B **y A ya
no la usa ninguna fila de ningún canal**. Si TN sigue con A porque solo se cambió ML, no se mueve nada
todavía (A sigue en uso); se mueve cuando cambie la otra punta. No es renombre: una publicación que
desaparece, un SKU vaciado, A que pasa a dos SKUs distintos (ambiguo) ni un intercambio A ↔ B (los dos
siguen en uso): se loguea `[SkuRename]` y no se toca. El índice previo (`lastSkuIndex`) se arma al
CARGAR la foto, porque `patchSnapshot` la muta en el lugar; tras reiniciar el backend sin foto cargada
no hay contra qué comparar.

`renameSkuEverywhere(from, to, source)` (`db.js`) lo mueve en una transacción, idempotente, ANTES de
evaluar las alertas. **Gana el nuevo**: en las tablas con clave única (`product_costs`,
`price_overrides`, `sku_code_map` —incluye las marcas de "sacado"—, `stock_alerts`, `pack_skus`,
`product_suppliers` y `restock_order_overrides` con `target_type = 'sku'`, `restock_dismissed`), si B
ya tiene la fila se queda la suya y la de A se borra. El resto pasa entero: `deposito_stock` y el
historial (`sync_audit`, `price_audit`, `stock_notifications`, `sync_pending_returns`,
`ml_sales_items`, `price_apply_items`, `supplier_order_lines` — solo el SKU; el código que se mandó a
la fábrica no cambia). Cada renombre queda en `sku_renames` (`source`: `parche` / `webhook` / `crawl`,
lo movido y lo descartado). No se tocan `product_packs.sku` (es el código del proveedor del pack),
`ml_pending_tasks` ni los borradores (`product_drafts`, `publication_edits`).

Ojo: `ml_sales_items` se reescribe con el SKU que trae la orden de ML cada vez que el barrido de
ventas reprocesa una orden de los últimos 30 días, así que una venta reciente puede volver al SKU
viejo en el informe de Ventas. No afecta stock ni nada de lo de arriba. La caché de la foto de Precios
(15 s) no se invalida: el renombre se ve ahí en la próxima lectura.

### Crawl del catálogo: `/items/bulk` y nunca perder una publicación por una falla

Incidente 2026-12-05: Vincular SKUs mostraba ~180 variantes "Solo en TN" que sí tenían par, y cada
Actualizar cambiaba el número. ML deprecó el multiget `/items?ids=` (migración pedida para octubre
2026, doc "Ítems y Búsquedas" → "Migración de consultas múltiples") y desde el 2026-11-30 contesta
**403 a tandas enteras, al azar**. El crawl completo (`fetchRawRows`, cada 6 h solo o con
Actualizar) trataba una tanda fallida como vacía y guardaba la foto así: lo que faltaba de ML quedaba
sin par, y la resolución SKU → ítem que usa la sincronización tampoco lo tenía.

- **`/items/bulk?ids=`** (máx. 20): `code` → `status_code`, `id` en la raíz de cada elemento, y los
  campos de `attributes` con prefijo `body.` (`getItems` lo agrega solo). Lo usan el crawl y
  `ml.getItems` (fotos de Despachos).
- **Reintento en tandas**: lo que no llegó (tanda no-ok, timeout, ítem con status ≠ 200/404) se pide
  de nuevo en tandas de 20, de a una por vez, hasta 2 pasadas con espera creciente. Un 404 es un ítem
  borrado, no una falla.
- **`mergeIncompleteCrawl`** (`crawlAndStore`): lo que siga fallando conserva sus filas de la foto
  anterior; un ítem que ML ya no lista en el scan sí sale. Si el scan se corta o TN no contesta, ese
  canal queda entero como estaba. La foto guarda `mlStaleItems`/`tnStale` y Vincular SKUs lo avisa.
- **Red en la venta** (`ensureSkuResolved` → `findMlItemForSku`, `syncService.js`): si una venta de
  TN no encuentra el SKU en la foto, se busca en ML por `seller_sku`, se mete en la foto
  (`refreshMlItemInSnapshot`) y se descuenta. Una venta nunca depende de que la foto esté completa.
- Los logs de una tanda fallida traen el cuerpo de la respuesta (`[ML] multiget failed: 403 …`).
### Campanita: aviso cuando ML o TN empiezan a rechazar un endpoint

El 403 del multiget estuvo en los logs desde el 2026-11-30 y nadie lo vio hasta que se rompió el
catálogo (ver arriba). `lib/apiHealth.js` cuenta, en memoria (sin egress), las respuestas que suelen
ser "la API cambió": **403, 410 y cualquier respuesta con `Deprecation`/`Sunset`**, por canal +
método + endpoint normalizado (`/items/:id`). No cuentan 401 (sesión, tiene su aviso), 404 ni 429.
Con `MIN_HITS` (5) en una hora el endpoint queda como problema activo hasta 24 h sin rechazos.
Lo registran `fetchWith429Retry` (ML) y `fetchTn` (TN); viaja como `apiIssues` en
`GET /alerts/notifications` (la campanita ya la sondea cada minuto: cero requests nuevos) y el cajón
lo muestra arriba de todo, con una muestra del cuerpo, y lo suma al número de la campanita. Un deploy
lo vacía; un endpoint que de verdad cambió vuelve a juntar rechazos enseguida.

### Tests
`backend/test/mercadolibre.test.js` cubre `updateItemOrVariationPrice` y
`updateItemOrVariationStock` (con variación, sin variación, ítem sin variaciones, y error de
ML). `backend/test/mlShipmentState.test.js` cubre la regla de restauración por estado de envío,
`backend/test/mlCancelReason.test.js` qué motivos de cancelación van a revisión manual,
`backend/test/syncService.test.js` el espejo de stock (ML devolvió / ML no devolvió / sin plan /
por variación) y la atribución/encolado del reintento del historial, `backend/test/db.test.js` la
recuperación de locks vencidos, `backend/test/mlTaskQueue.test.js` el latido y `stock_probe`,
`backend/test/routesWebhooks.test.js` el flujo completo de cancelación (entrega fallida, envío
despachado, envío no consultable, caché por pack, cancelación del vendedor, reintento del espejo),
`backend/test/skuRename.test.js` + los casos de cambio de SKU al final de `conflictsService.test.js` la detección de renombres (y `renameSkuEverywhere` contra Postgres real en `publishJobsRealDb.test.js`), y `backend/test/routesDeposito.test.js` el CRUD de Depósito Marañón (validación producto/embalaje,
ajuste rápido de cantidad, filas inexistentes, la usuaria que llega al historial y
`GET /:id/movimientos`; el SQL del historial contra Postgres real en `publishJobsRealDb.test.js`, y
en el front `deposito.component.spec.ts` + `deposito-history.component.spec.ts`). El historial de los dos canales está cubierto
además en `backend/test/conflictsService.test.js` (diff + eco + 429/5xx que no tocan el snapshot),
y el fix de leer el valor previo ANTES de escribir (`readMlSnapshotRow`/`readTnSnapshotRow`, sin
esperar un crawl en curso). El caso puntual del incidente 2026-09-05 (la foto ya movida cuando se
arma el audit del cambio manual, y el eco anotado/olvidado alrededor del PUT) está cubierto en
`backend/test/mlTaskQueue.test.js` (stock y precio de ML), `backend/test/routesConflicts.test.js`
(stock de TN) y `backend/test/pricingService.test.js` (precio TN masivo); el frontend lo cubre
`product-history-dialog.component.spec.ts` ("sin cambio" en un evento manual de una sola cara y el
chip del header con el stock real por input). La sugerencia de "Para reponer" (por SKU sin pack,
por pack completo tomando el mayor faltante,
ajustes manuales por SKU/pack y su borrado, stock de Depósito Marañón por SKU, descartar una fila
y que vuelva sola tras un nuevo disparo, limpieza al cerrar el período) en
`backend/test/alertsService.test.js`. El dashboard de ventas por provincia está cubierto en
`backend/test/ordersService.test.js` (Pedidos: código/descr./precio por pack y suelto, sugerido,
último pedido / en camino, totales con descuentos encadenados, refresco de precios, duplicar todo /
faltantes, validación) y `backend/test/routesOrders.test.js` (ciclo borrador → pendiente → recibido
incompleto, 409 fuera de estado, repetir como pendiente, descuentos por defecto) + el SQL real en
`backend/test/publishJobsRealDb.test.js` (mismo archivo a propósito: dos archivos con `initDb()` en
paralelo chocan creando tablas); en el front
`orders.service.spec.ts`, `factory-sheet.spec.ts`, `pedido-editor.component.spec.ts` y
`pedidos-list.component.spec.ts`. Proveedor del pedido: `ordersService.test.js` (`codesForSupplier`,
`unitSuppliers`, catálogo filtrado con lo sin proveedor y el SKU propio del pack de otro vigente),
`routesOrders.test.js` (descuentos de la config default, 400 con proveedor inexistente, filtro de la
lista, duplicar conserva el proveedor, catálogo por proveedor con su código), el SQL real en
`publishJobsRealDb.test.js`; en el front el catálogo por proveedor, "Sin proveedor" y "precio de X"
en `pedido-editor.component.spec.ts` y el modal/filtro en `pedidos-list.component.spec.ts`.
`backend/test/salesService.test.js` (clasificación, armado de la fila, período anterior,
agregación por provincia con comparativa y excluidas, y que un pack de varios productos cuente
como 1 venta y no una por línea de orden), `backend/test/routesSales.test.js`
(validación de fechas, forma del CSV, que `POST /sync` no bloquee), y la extensión de
`getOrdersWindow` en `backend/test/mercadolibre.test.js` (paginación y split por más de 1000
órdenes); `backend/test/routesWebhooks.test.js` suma que la venta se registra y que un fallo ahí
no rompe el descuento de stock.

El modelo User Products de ML, la publicación en background y las fotos por Supabase están
cubiertos en `backend/test/productPublish.test.js` (family_name vs. title, misma familia en
`single_with_variants`, familia propia por variante en `one_per_variant`, `axisAttributes` con y
sin `mlAttributeId`, matcheo de `value_id` ignorando acentos/mayúsculas, `attributes`/`mpn`/
`age_group`/`gender` de TN, la descripción como objeto por idioma, y `withUnitsPerPack`:
`SALE_FORMAT` sin `UNITS_PER_PACK` → agrega `=1`, respeta un entero válido que ya vino, **normaliza**
uno inválido (vacío / `value_id` espurio) a `1`, no lo inventa sin `SALE_FORMAT`, aplica a cada ítem
de una familia `one_per_variant`), `backend/test/richText.test.js`
(texto plano → HTML, HTML existente intacto), `backend/test/mlUserProducts.test.js` (detección del
tag + caché), `backend/test/productPublishTnEmbed.test.js` (imágenes embebidas por URL, portada =
orden de la variante y no de la galería, ahora subidas de a una y NO embebidas en el POST),
`backend/test/publishTnUnit.test.js` (el POST de creación va sin `images`; idempotencia: adopta un
producto que ya existe por SKU y **le completa las fotos que falten** / 5xx-pero-creado lo adopta y
completa / 5xx real propaga / camino feliz sube las N),
`backend/test/tiendanube.test.js` (`fetchTn` aborta por timeout con `.timeout=true` / reintenta 5xx),
`backend/test/imageStore.test.js` +
`imageStoreSupabase.test.js` (backend de disco vs. Supabase, purgado respetando lo referenciado,
`getStorageUsage` sumando carpetas del bucket recursivamente, con paginación por `offset` y con
caché de 60 s),
`backend/test/publishWorker.test.js` (skip de unidades ya `ok` en un reintento, error parcial que
no frena el otro canal, latido sin dejar intervals colgados, que `seedPublishUnits` siembre TODAS
las unidades planificadas como `pending` antes de publicar / no siembre nada si falla el
planificado, y que un job `cancelled` corte el fan-out entre unidad y unidad / desde el arranque),
`backend/test/db.test.js` (lock vencido de `product_publish_jobs` con umbral propio,
`recomputeDraftStatus` con reintento de un solo canal, `cancelPublishJob` sobre
`pending`/`processing`/`error`, `finishPublishJob` que no revive un cancelado y que devuelve `false`
con `rowCount 0`, `isPublishJobCancelled`, `reconcileStalePublishJobs` cierra un job trabado con
unidades terminales y marca `error` los zombis, `listPublishJobs` pagina y filtra con `LIKE` de
canal / ignora status y canal inválidos) y `backend/test/routesProductsDrafts.test.js` (CRUD de
borradores + jobs por HTTP, `POST /jobs/:id/cancel` 200/409, `GET /publish-jobs` con paginación y
filtros, borrar un borrador limpia sus imágenes). El frontend lo cubre
`crear-producto.component.spec.ts` (borradores en el backend en vez de `localStorage`, migración
única, polling de `publish()` con progreso parcial, selector de eje, el panel persistente:
reabrir un borrador reconstruye un job terminado sin republicar / retoma el polling de uno en
curso / no muestra nada sin jobs previos, `publishErrorSummary`, `cancelPublish()` que corta el
polling y pasa a `cancelled`, el poll que tras N fallos pasa a fase `unknown` y `retryPoll()` que lo
recupera, `publishBlockers`/`canPublish` (borrador completo sin bloqueadores /
lista de faltantes / atributo obligatorio de ML / SKU+precio por variante / botón deshabilitado),
`UNITS_PER_PACK`
condicional: sube a obligatorios + se precarga en 1 cuando `SALE_FORMAT` tiene valor, sigue
opcional si no, y los atributos `allowVariations`: entran a `ml.attributes` + son candidatos a eje,
se ven como opcionales si NO son eje y se esconden si lo son, y `refreshMlVariationAttrs` mergea
atributos nuevos de la categoría sin pisar valores) y `catalog.service.spec.ts` (los endpoints
nuevos, incl. `listPublishJobs` con y sin filtros y `cancelPublishJob`). `product-draft.model.spec.ts`
fija el default `gold_special`. `publicaciones.component.spec.ts` cubre el historial (carga y
pinta el historial, expandir una fila trae el detalle con el id externo, `externalUrl` arma el link
de ML y no el de TN, reset de página al cambiar un filtro, Reintentar refetchea).
Productos del hub: `backend/test/hubProductsService.test.js` (1 ML → 4 TN, ficha UP → 1 TN, misma
`family_name` en otro dominio no se mezcla, cada estado, id estable, snapshot viejo sin `format`,
búsqueda sin acentos y conteos, candidatos a vincular), `backend/test/routesHubProducts.test.js`
(lista/detalle/404, `refresh=1`, vincular solo el canal que cambia, 409 por SKU usado, 502 si el
canal falla), los campos nuevos de la foto en `conflictsService.test.js`, el 409 al borrar un
borrador que se está publicando en `routesProductsDrafts.test.js` y el historial que sobrevive al
borrado contra Postgres real en `publishJobsRealDb.test.js`; en el front
`hub-products.component.spec.ts`, `link-variant-dialog.component.spec.ts` y
`hub-products.service.spec.ts`.
Editar publicación: `backend/test/publicationImport.test.js` (clásica con variaciones ↔ TN uno por
color, ficha de User Products ↔ TN con variantes, ítems sueltos de ML ↔ TN con variantes, producto
simple, avisos, 404/502 sin edición a medias, `checkRemoteChanges`), `publicationDiff.test.js` (sin
cambios → nada; descripción, stock/precio por variante, agregar/quitar variantes, fotos,
características, medidas, títulos por variante, producto simple, canal no publicado),
`routesPublicationEdits.test.js` (abrir/retomar, autoguardar, descartar, plan, remote-check) y
`publishJobsRealDb.test.js` (una sola edición abierta por producto contra Postgres real); en el front
`crear-producto.edit.spec.ts` (abre la edición de la ruta, candados, fotos remotas en el
autoguardado, panel de cambios, aviso al retomar, descartar, error de importación).
`backend/test/routesProducts.test.js` cubre que la ruta de atributos exponga `conditionalRequired`.
Actualizar precios con varias listas: `backend/test/pricingService.test.js` (índice vacío tras un
deploy que se puebla desde la foto en import/preview/aplicar, caché de 60 s de la foto, mapeo de
otra lista que no cuenta como de esta, resumen de `confirmImport`, mapear a mano toma el costo de la
lista más reciente / sin lista guarda sin tocar costos / pack respeta mapeos individuales, estado de
mapeo por producto, `buildSkuNames`, `buildSkuPrices`, pendiente/en cola en `getPreview`, invalidar la foto al aplicar) + `getLatestPriceListItems` contra Postgres real en
`publishJobsRealDb.test.js`; en el front `precios.component.spec.ts` (packs plegados, rango de
precios, selección por pack, resumen del import, Solo pendientes / en cola ML) y `mapeo-proveedor.component.spec.ts`.
Códigos con letras y mapeo automático: `supplierListParser.test.js` (las 3 listas de julio 2026 —
Be Positive 46 filas `BP…` sin heredar, Escolar con `V`/`R`/`LV` y encabezados pegados, Punto Cero
igual que antes—, fila con código no reconocido marcada), `skuMatcher.test.js` (`base`/`group`
automáticos, prefijos, dos packs con el mismo SKU), `pricingService.test.js` (`autoMapFromLists`:
pack `39000` → se mapea y pasa el costo a sus modelos, `CODIGO-variante` suelto, no pisa manual,
ignora códigos sin lista, modelos de un pack que no matcheó, lo sacado a mano no vuelve, throttle de
`getPreview`), `deletePriceList` + la marca de "sacado" en `publishJobsRealDb.test.js`; en el front
`mapeo-proveedor.component.spec.ts` (pack con sus modelos, código propio de un modelo, aviso del
mapeo automático) y `precios.component.spec.ts` (borrar una lista).
Proveedores y descuentos: `discountResolver.test.js` (SKU > pack > default, una fila sin config no
tapa la del pack, solo cuenta el proveedor vigente, a qué proveedores pertenece un SKU),
`pricingService.test.js` (descuento y precio del bulto en el preview, editar una config mueve el costo
y marca pendiente, asignar a un pack limpia sus modelos, el import aplica la config solo a lo sin config
propia, la lista de otro proveedor no pisa al vigente, cambiar el vigente toma su lista, ABM con 409) y
el SQL real en `publishJobsRealDb.test.js` (configs, `onlyIfMissing`, default que se desasigna, código por
proveedor, borrado en cascada); en el front `precios.component.spec.ts` (pestañas, columnas, asignación,
import con proveedor/config) y `mapeo-proveedor.component.spec.ts` ("Todos" de solo lectura). Proveedor al
crear/editar un pack: `pricingService.test.js` (pack sin modelos con proveedor, `packBySku`),
`packs-tab.component.spec.ts` (crear con/sin proveedor, falla del proveedor, edición sin cambios no
manda nada, pack vacío desde `byPack`) y `cost-form-dialog.component.spec.ts` (rótulo de la config
heredada: pack / default / sin configs).

"Para despachar" está cubierto en `backend/test/dispatchService.test.js` (pendiente vs. despachado y
Full, carrito = un paquete con un solo GET de envío, buckets atrasado/hoy/próximos con `now`
inyectado y hora argentina, `buffered` en su día, `stateLabel`, fotos por variación, cancelados
recientes sí / pago rechazado no / "Entendido" los oculta, un preparado no cambia de lugar, TN sin duplicar entre
filtros, un canal caído no tumba al otro, caché de 60 s y memo de envíos despachados),
`backend/test/routesDispatch.test.js`, `getShipmentSla` en `mercadolibre.test.js` y `listOrders` en
`tiendanube.test.js`; en el front `despachos.component.spec.ts` (secciones de Hoy / Próximos días,
filtro por canal, cancelados, tilde optimista, lightbox, aviso de canal caído, y la vista de celular)
y `despachos-phone.component.spec.ts` (filas, "+N", tilde sin abrir, hoja, Atrasados, Ya despachados).

Correr con `npm test` en `backend/` (necesita Node ≥ 24: con Node 20/22 el mockeo de módulos de `node:test` rompe los imports de `pg` y `node-fetch`).

**CI de los PR** (`.github/workflows/ci.yml`): backend `npm run lint` + `npm test` con un Postgres 16
de servicio (así `publishJobsRealDb.test.js` corre de verdad en vez de saltearse); frontend
`npm run lint` + `npm run test:ci` (Chrome headless sin sandbox, `karma.conf.js`) + `npm run build:prod`
(el único que chequea el tope de 16 kB por hoja). ESLint: `eslint.config.js` de cada carpeta
(recomendado de ESLint / typescript-eslint / angular-eslint, con `any` permitido, selectores `zc-`/`app-`
y `!= null` en templates). Correr los dos `lint` antes de abrir un PR.
