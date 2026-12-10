import type { FullSettings, FullSize } from './pricing.service';
import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { lastValueFrom } from 'rxjs';
import { ApiService } from './api.service';

/**
 * Estado de un producto del hub (ver backend/src/services/hubProductsService.js):
 * - `orphan`: alguna variante está en un solo canal o no tiene SKU (no se sincroniza);
 * - `duplicate`: un SKU se repite en un mismo canal (no se sabe cuál es el par de cuál);
 * - `desync`: todo vinculado pero el stock no coincide;
 * - `only_ml` / `only_tn`: publicado en un solo canal;
 * - `full`: publicación de Full de ML (SKU `-FULL`): stock propio, no se sincroniza con TN;
 * - `linked`: todo vinculado y con el mismo stock.
 */
export type HubStatus = 'orphan' | 'duplicate' | 'desync' | 'only_ml' | 'only_tn' | 'linked' | 'full';

/** Fila de la lista de productos del hub. */
export interface HubProductSummary {
  key: string;
  name: string;
  thumbnail: string | null;
  status: HubStatus;
  mlCount: number;
  tnCount: number;
  variantCount: number;
  mlStock: number;
  tnStock: number;
  /** Tiene una publicación de Full de ML (SKU `-FULL`) junto a la normal. */
  hasFull?: boolean;
  /** Stock de la publi Full (reserva o depósito de ML): no se sincroniza con nadie. */
  fullStock?: number;
  /** Edición abierta (Publicaciones → Editar) que todavía no se guardó ni descartó. */
  edit?: HubOpenEdit | null;
}

export interface HubOpenEdit {
  id: string;
  status: 'editing' | 'saving';
  updatedAt: string;
}

export interface HubProductList {
  rows: HubProductSummary[];
  total: number;
  counts: Record<HubStatus | 'all', number>;
  mlConnected: boolean;
  tnConnected: boolean;
  /** Fecha (ms) de la foto del catálogo que se usó. */
  at: number | null;
}

/** Publicación de ML dentro de un producto del hub. `format` define cómo se edita (ver CLAUDE.md). */
export interface HubMlPublication {
  itemId: string;
  title: string;
  format: 'legacy' | 'up' | 'simple';
  familyName: string | null;
  soldQuantity: number | null;
  status: string | null;
  thumbnail: string | null;
  variantCount: number;
  /** Publicación de Full: stock propio, no se sincroniza con TN ni se edita desde el hub. */
  full?: boolean;
  /** Opción de venta Full que ML todavía no activó: vende con tu stock y sincroniza con TN. */
  fullPending?: boolean;
}

export interface HubTnPublication {
  productId: number;
  name: string;
  thumbnail: string | null;
  /** Variantes de este producto de TN que son de ESTE producto del hub. */
  variantCount: number;
  /** Todas las variantes del producto de TN (más que `variantCount` si es compartido). */
  totalVariants?: number;
  /** Tiene variantes de otra publicación de ML: aparece también en ese otro producto del hub. */
  shared?: boolean;
}

/** Fila cruda del catálogo de ML (una por variación), tal como la guarda el snapshot. */
export interface HubMlVariant {
  itemId: string;
  variationId: string | null;
  variationName: string | null;
  title: string;
  sku: string | null;
  price: number;
  stock: number;
  thumbnail: string | null;
}

export interface HubTnVariant {
  productId: number;
  variantId: number;
  variantName: string | null;
  productName: string;
  sku: string | null;
  price: number;
  stock: number;
  thumbnail: string | null;
}

/** Una variante del producto, unida por SKU. Una punta en null = no está en ese canal. */
export interface HubVariantRow {
  sku: string | null;
  ml: HubMlVariant | null;
  tn: HubTnVariant | null;
  duplicate: boolean;
  /** Publi Full de ML: tiene su propio stock y no se vincula con TN. */
  full?: boolean;
  /** Opción de venta Full que ML todavía no activó: vende con tu stock y sincroniza con TN. */
  fullPending?: boolean;
}

/**
 * Reserva de una publi Full en preparación (SKU `-FULL`, ML todavía no la tiene en Full): su stock
 * propio, aparte del compartido entre la copia (publi normal) y Tienda Nube.
 */
export interface HubFullReserve {
  sku: string;
  fullSku: string;
  name: string | null;
  /**
   * ML ya le puso su marca de Full (se armó el envío en ML). Hasta que retiren la mercadería la
   * reserva se puede seguir cambiando; si ML ya la tiene en su depósito, rechaza el cambio.
   */
  mlMarked?: boolean;
  full: { itemId: string; variationId: string | null; stock: number };
  normal: { itemId: string; variationId: string | null; stock: number } | null;
  tn: { productId: number; variantId: number; stock: number } | null;
}

/**
 * Envío a Full por opción de venta (ficha de User Products): el mismo producto de ML con dos opciones
 * de venta que comparten SKU y stock. `units` = lo que se piensa mandar; se descuenta del stock propio
 * cuando la usuaria confirma "Mandé unidades a Full".
 */
export interface HubFullPlan {
  id: number;
  sku: string;
  name: string | null;
  upId: string | null;
  fullItemId: string | null;
  normalItemId: string | null;
  units: number;
  /** planned = anotado · sent = confirmado el envío · active = ML ya tiene la mercadería. */
  status: 'planned' | 'sent' | 'active' | 'cancelled';
  sentUnits: number | null;
  sentAt: string | null;
  activeAt: string | null;
  /** ML ya tiene stock en Full: hay que revisar el stock propio (el hub no lo toca solo). */
  needsConfirm: boolean;
  /** Stock propio de hoy en ML (con Full activo, el de tu depósito). */
  own: number | null;
  tn: number | null;
  /** Stock en el depósito de ML (solo con Full activo). */
  fullStock: number | null;
  /** Precio Full guardado por el asistente: se pone en la opción Full recién al activarse Full. */
  fullPrice?: number | null;
  priceAppliedAt?: string | null;
  /** Precio de hoy en ML de cada opción de venta. */
  fullItemPrice?: number | null;
  normalPrice?: number | null;
}

/** Una de las dos opciones de venta del mismo producto en ML (la que va a Full y la de envío propio). */
export interface FullSaleOption {
  kind: 'full' | 'normal';
  label: string;
  /** Precio de hoy en ML, ya formateado. */
  price: string | null;
  /** Precio Full que se pone cuando ML recibe la mercadería (solo la opción Full, si todavía falta). */
  nextPrice: string | null;
  note: string;
}

/** Envío a Full en Productos: chip, explicación, las dos opciones de venta y a qué producto abrir. */
export interface FullPlanInfo {
  /** Producto del hub (para abrir el panel del envío). */
  key: string;
  productName: string;
  label: string;
  title: string;
  /** Todavía se pueden cambiar las unidades (no se registró el envío). */
  editable: boolean;
  options: FullSaleOption[];
}

/** Resultado de confirmar "Mandé unidades a Full": por plan, si ML encoló la resta y si TN la tomó. */
export interface FullSentResult {
  ok: boolean;
  results: { planId: number; sku: string; ml: { queued: boolean; qty: number }; tn: { ok: boolean; qty: number } | null }[];
}

/** Vista previa de "Mandé unidades a Full": stock de hoy y en cuánto queda, por plan. */
export interface FullSentPreviewItem {
  planId: number;
  sku: string;
  name: string | null;
  units: number;
  ml: { itemId: string; variationId: string | null; before: number; after: number };
  tn: { productId: number; variantId: number; before: number; after: number } | null;
}

export interface HubProductDetail {
  key: string;
  name: string;
  thumbnail: string | null;
  status: HubStatus;
  ml: HubMlPublication[];
  tn: HubTnPublication[];
  rows: HubVariantRow[];
  variantCount: number;
  mlStock: number;
  tnStock: number;
  hasFull?: boolean;
  fullStock?: number;
  edit?: HubOpenEdit | null;
  /** Reservas de las publis Full del producto (stock propio de la Full vs. copia + TN). */
  fullReserves?: HubFullReserve[];
  /** Envíos a Full por opción de venta (abiertos y los activados en los últimos 30 días). */
  fullPlans?: HubFullPlan[];
}

/** "Pasar a Full": una variante de la publicación, con la reserva sugerida. */
export interface FullPlanVariant {
  itemId: string;
  variationId: string | null;
  name: string | null;
  sku: string | null;
  fullSku: string | null;
  stock: number;
  tnStock: number | null;
  /** % de las ventas del SKU (30 días) que salieron por esta publicación; null sin ventas. */
  share: number | null;
  suggestedReserve: number;
  why: string;
  /** Motivo por el que no se puede mandar a Full (ej. "Sin SKU"). */
  blocked: string | null;
}

export interface FullPlanPublication {
  /** itemId, o `fam:<family_name>` para una ficha de User Products (un ítem por variante). */
  id: string;
  title: string;
  format: 'legacy' | 'up' | 'simple';
  soldQuantity: number;
  itemIds: string[];
  variants: FullPlanVariant[];
}

export interface FullPlan {
  publications: FullPlanPublication[];
  defaultId: string | null;
  hasFull: boolean;
}

export interface FullSetupRequest {
  publicationId: string;
  /** `reserve` = reserva (copia + `-FULL`); `units` = unidades a mandar (opción de venta). */
  variants: { itemId: string; variationId: string | null; full: boolean; reserve: number; units?: number }[];
  /** Precio de la publi Full por ítem de ML (opcional). */
  prices?: { itemId: string; price: number }[];
}

/** Una línea de la comparación de precios: precio, lo que deja ML y la ganancia (neto − costo). */
export interface FullPriceLine { price: number; net: number; profit: number | null }

/** Precio sugerido para la publi Full de una variante (POST /hub-products/:key/full-quote). */
export interface FullQuote {
  itemId: string;
  variationId: string | null;
  sku: string;
  unitCost: number | null;
  marginPct: number | null;
  units: number;
  days: number;
  estimatedDays: boolean;
  dailySales: number;
  size: FullSize;
  extra: { storage: number; oldStock: number; pickup: number; total: number; avgDays: number };
  current: FullPriceLine;
  target: FullPriceLine | null;
  keepProfit: FullPriceLine;
  samePrice: FullPriceLine;
  suggested: number;
  oldStockWarning: boolean;
  jumps: { kind: 'tier' | 'free_shipping'; at: number; text: string }[];
}

export interface FullQuoteRequest {
  variants: { itemId: string; variationId: string | null; units: number; size?: FullSize; selfDelivery?: boolean }[];
}

/** Variante sin par en el otro canal, ofrecida en el picker de "Vincular". */
export interface LinkCandidate {
  channel: 'ml' | 'tn';
  itemId?: string;
  variationId?: string | null;
  productId?: number;
  variantId?: number;
  name: string;
  variant: string | null;
  sku: string | null;
  stock: number;
  thumbnail: string | null;
}

export interface LinkRequest {
  sku: string;
  ml: { itemId: string; variationId?: string | null };
  tn: { productId: number; variantId: number };
}

@Injectable({ providedIn: 'root' })
export class HubProductsService {
  private readonly http = inject(HttpClient);
  private readonly api = inject(ApiService);

  list(opts: { search?: string; status?: string; limit?: number; offset?: number; refresh?: boolean } = {}): Promise<HubProductList> {
    let params = new HttpParams();
    if (opts.search) params = params.set('search', opts.search);
    if (opts.status) params = params.set('status', opts.status);
    if (opts.limit != null) params = params.set('limit', String(opts.limit));
    if (opts.offset != null) params = params.set('offset', String(opts.offset));
    if (opts.refresh) params = params.set('refresh', '1');
    return lastValueFrom(this.http.get<HubProductList>(`${this.api.baseUrl}/hub-products`, { params }));
  }

  get(key: string): Promise<HubProductDetail> {
    return lastValueFrom(this.http.get<HubProductDetail>(`${this.api.baseUrl}/hub-products/${encodeURIComponent(key)}`));
  }

  linkCandidates(channel: 'ml' | 'tn', search = ''): Promise<LinkCandidate[]> {
    let params = new HttpParams().set('channel', channel);
    if (search) params = params.set('search', search);
    return lastValueFrom(this.http.get<LinkCandidate[]>(`${this.api.baseUrl}/hub-products/link-candidates`, { params }));
  }

  link(body: LinkRequest): Promise<{ ok: boolean; sku: string; pendingMl: boolean }> {
    return lastValueFrom(this.http.post<{ ok: boolean; sku: string; pendingMl: boolean }>(`${this.api.baseUrl}/hub-products/link`, body));
  }

  /** "Pasar a Full": publicaciones y variantes que se pueden mandar, con la reserva sugerida. */
  fullPlan(key: string): Promise<FullPlan> {
    return lastValueFrom(this.http.get<FullPlan>(`${this.api.baseUrl}/hub-products/${encodeURIComponent(key)}/full-plan`));
  }

  /** Precio sugerido para la publi Full de cada variante (costos de Full + ganancia configurada). */
  fullQuote(key: string, body: FullQuoteRequest): Promise<{ full: FullSettings; quotes: FullQuote[] }> {
    return lastValueFrom(this.http.post<{ full: FullSettings; quotes: FullQuote[] }>(`${this.api.baseUrl}/hub-products/${encodeURIComponent(key)}/full-quote`, body));
  }

  /** "Pasar unidades": qty > 0 de la copia + TN a la reserva de la publi Full; qty < 0 al revés. */
  moveFull(key: string, sku: string, qty: number): Promise<{ ok: boolean }> {
    return lastValueFrom(this.http.post<{ ok: boolean }>(`${this.api.baseUrl}/hub-products/${encodeURIComponent(key)}/full/move`, { sku, qty }));
  }

  /**
   * "Repartir stock" con la publi Full: valores absolutos por SKU — `full` = reserva de la publi Full,
   * `shared` = la copia y TN (quedan iguales). Sirve para repartir el total o corregir los dos a mano.
   */
  splitFull(key: string, variants: { sku: string; full: number; shared: number }[]): Promise<{ ok: boolean }> {
    return lastValueFrom(this.http.post<{ ok: boolean }>(`${this.api.baseUrl}/hub-products/${encodeURIComponent(key)}/full/split`, { variants }));
  }

  /** Todas las reservas Full del catálogo, con el producto del hub de cada una (chip "Full" de Productos). */
  listFullReserves(): Promise<{ reserves: (HubFullReserve & { key: string; productName: string })[]; plans?: (HubFullPlan & { key: string; productName: string })[] }> {
    return lastValueFrom(this.http.get<{ reserves: (HubFullReserve & { key: string; productName: string })[]; plans?: (HubFullPlan & { key: string; productName: string })[] }>(`${this.api.baseUrl}/hub-products/full-reserves`));
  }

  private planUrl(key: string, rest: string): string {
    return `${this.api.baseUrl}/hub-products/${encodeURIComponent(key)}/full-plans${rest}`;
  }

  /** Cambia las unidades a mandar de un envío a Full todavía no confirmado. */
  updateFullPlanUnits(key: string, id: number, units: number): Promise<{ plan: HubFullPlan }> {
    return lastValueFrom(this.http.put<{ plan: HubFullPlan }>(this.planUrl(key, `/${id}`), { units }));
  }

  /** "Mandé unidades a Full": números de hoy y en cuánto queda. No escribe nada. */
  previewFullSent(key: string, sent: { planId: number; units: number }[]): Promise<{ items: FullSentPreviewItem[] }> {
    return lastValueFrom(this.http.post<{ items: FullSentPreviewItem[] }>(this.planUrl(key, '/sent/preview'), { sent }));
  }

  /** Confirma "Mandé unidades a Full". `expected` = el stock de ML que se vio (409 si cambió). */
  confirmFullSent(key: string, sent: { planId: number; units: number }[], expected: { planId: number; mlBefore: number }[]): Promise<FullSentResult> {
    return lastValueFrom(this.http.post<FullSentResult>(this.planUrl(key, '/sent'), { sent, expected }));
  }

  cancelFullPlan(key: string, id: number): Promise<{ plan: HubFullPlan }> {
    return lastValueFrom(this.http.post<{ plan: HubFullPlan }>(this.planUrl(key, `/${id}/cancel`), {}));
  }

  /** Saca el aviso "revisá tu stock" de un envío a Full. */
  ackFullPlan(key: string, id: number): Promise<{ plan: HubFullPlan }> {
    return lastValueFrom(this.http.post<{ plan: HubFullPlan }>(this.planUrl(key, `/${id}/ack`), {}));
  }

  /** "Mandé unidades a Full" (día del retiro): la reserva queda en 0 y la diferencia va/sale de la copia + TN. */
  sentFull(key: string, variants: { sku: string; units: number }[]): Promise<{ ok: boolean }> {
    return lastValueFrom(this.http.post<{ ok: boolean }>(`${this.api.baseUrl}/hub-products/${encodeURIComponent(key)}/full/sent`, { variants }));
  }

  /** Encola el job "Pasar a Full"; el progreso se lee con `CatalogService.getPublishJob`. */
  startFull(key: string, body: FullSetupRequest): Promise<{ jobId: string }> {
    return lastValueFrom(this.http.post<{ jobId: string }>(`${this.api.baseUrl}/hub-products/${encodeURIComponent(key)}/full`, body));
  }
}
