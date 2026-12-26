import { Component, inject, effect, signal, computed, untracked, DestroyRef } from '@angular/core';
import { CurrencyPipe } from '@angular/common';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { toSignal, toObservable, takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { debounceTime, distinctUntilChanged, switchMap, takeUntil } from 'rxjs/operators';
import { timer, Subject, firstValueFrom } from 'rxjs';
import {
  ConflictsService,
  ConflictAnalysis,
  MlRow,
  TnRow,
  getPairId,
  mlLabel,
  getMlTaskKey,
  stockTaskKeys,
  ActiveTasksResponse,
} from '../../core/services/conflicts.service';
import { injectQuery, keepPreviousData, QueryClient } from '@tanstack/angular-query-experimental';
import { SearchBarComponent } from '../../shared/components/search-bar/search-bar.component';
import { PaginationComponent } from '../../shared/components/pagination/pagination.component';
import { ConfirmDialogComponent } from '../../shared/components/confirm-dialog/confirm-dialog.component';
import { TabsComponent, TabDef } from '../../shared/components/tabs/tabs.component';
import { ProductFiltersComponent, ProductFiltersValue, StockFilter, PresenceFilter } from './components/product-filters/product-filters.component';
import { PairCardComponent, PairPrices } from './components/pair-card/pair-card.component';
import { PairRowComponent } from './components/pair-row/pair-row.component';
import { PairSheetComponent } from './components/pair-sheet/pair-sheet.component';
import { PhoneFiltersComponent } from './components/product-filters/phone-filters.component';
import { PHONE_QUERY, mediaSignal } from '../../shared/utils/media-signal';
import { ProductHistoryDialogComponent } from './components/product-history-dialog/product-history-dialog.component';
import { PacksTabComponent } from './components/packs-tab/packs-tab.component';
import { PacksService } from '../../core/services/packs.service';
import { DepositoService } from '../../core/services/deposito.service';
import { FullPlanInfo, FullSaleOption, HubFullReserve, HubProductsService } from '../../core/services/hub-products.service';
import { FullPlansComponent } from '../publicaciones/productos/full-plans.component';
import { BottomSheetComponent } from '../../shared/components/bottom-sheet/bottom-sheet.component';
import { FullSplitDialogComponent } from '../../shared/components/full-split-dialog/full-split-dialog.component';
import { AlertsService, ALERTS_RULES_QUERY_KEY } from '../../core/services/alerts.service';
import { ThresholdSheetComponent, ThresholdTarget } from '../alertas/threshold-sheet/threshold-sheet.component';
import { PRODUCT_SUPPLIERS_QUERY_KEY, PricingService, SkuSupplierInfo } from '../../core/services/pricing.service';
import { SessionService } from '../../core/services/session.service';
import { ProductSupplierDialogComponent, supplierChipLabel } from '../../shared/components/product-supplier-dialog/product-supplier-dialog.component';

const PAGE_SIZE = 25;
const ANALYSIS_BASE_KEY = ['conflicts', 'analysis'] as const;
const FULL_RESERVES_QUERY_KEY = ['hub-products', 'full-reserves'];
/** Cuánto se muestra el reparto recién guardado si el catálogo todavía no lo confirma. */
const FULL_EXPECTED_MS = 90_000;

type FullReserveWithKey = HubFullReserve & { key: string; productName: string };

type SubTab = 'stock' | 'packs';

/** 'all' no viaja: el backend solo entiende with/without. */
const presenceParam = (v: PresenceFilter): 'with' | 'without' | undefined => (v === 'all' ? undefined : v);

const STOCK_FILTERS: StockFilter[] = ['all', 'mismatch', 'synced', 'no-stock', 'with-stock'];
const parseStock = (v: string | null): StockFilter => (STOCK_FILTERS.includes(v as StockFilter) ? (v as StockFilter) : 'all');
const parsePresence = (v: string | null): PresenceFilter => (v === 'with' || v === 'without' ? v : 'all');
const parsePage = (v: string | null): number => Math.max(1, Math.floor(Number(v)) || 1);

@Component({
  selector: 'app-precio-stock',
  standalone: true,
  imports: [RouterLink, CurrencyPipe, SearchBarComponent, PaginationComponent, ConfirmDialogComponent, TabsComponent, ProductFiltersComponent, PairCardComponent, ProductHistoryDialogComponent, PacksTabComponent, ProductSupplierDialogComponent, PairRowComponent, PairSheetComponent, PhoneFiltersComponent, FullSplitDialogComponent, FullPlansComponent, BottomSheetComponent, ThresholdSheetComponent],
  templateUrl: './precio-stock.component.html',
  styleUrl: './precio-stock.component.scss'
})
export class PrecioStockComponent {
  private readonly conflicts = inject(ConflictsService);
  private readonly packsSvc = inject(PacksService);
  private readonly alertsSvc = inject(AlertsService);
  private readonly depositoSvc = inject(DepositoService);
  private readonly hubSvc = inject(HubProductsService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  /** Pestaña, búsqueda, filtros y página viven en la URL: refrescar o compartir el link los conserva. */
  private readonly initialParams = this.route.snapshot.queryParamMap;

  /**
   * En el celular la tarjeta se reemplaza por una fila compacta (`zc-pair-row`) y una hoja por
   * producto (`zc-pair-sheet`); ver docs/prototype/productos-mobile.html (opción A). El escritorio no cambia.
   */
  readonly phone = mediaSignal(PHONE_QUERY);
  /** Par cuya hoja está abierta en el celular (por id: así toma el par fresco tras un refetch). */
  readonly phoneOpenId = signal<string | null>(null);
  readonly phoneOpenPair = computed(() => {
    const id = this.phoneOpenId();
    return id ? (this.currentPagePairs().find((p) => getPairId(p) === id) ?? null) : null;
  });
  /** En el celu los tildes de selección (asignar proveedor a varios) aparecen solo con "Seleccionar". */
  readonly phoneSelecting = signal(false);

  openPhonePair(pair: { ml: MlRow; tn: TnRow }): void {
    this.phoneOpenId.set(getPairId(pair));
  }

  togglePhoneSelecting(): void {
    if (this.phoneSelecting()) this.clearSelection();
    this.phoneSelecting.update((v) => !v);
  }

  readonly activeSubTab = signal<SubTab>(this.initialParams.get('tab') === 'packs' ? 'packs' : 'stock');
  readonly subTabs: TabDef[] = [
    { key: 'stock', label: 'Precio y stock' },
    { key: 'packs', label: 'Packs' },
  ];

  onSubTabChange(key: string): void {
    this.activeSubTab.set(key as SubTab);
  }

  readonly currentPage = signal(parsePage(this.initialParams.get('pagina')));
  readonly stockFilter = signal<StockFilter>(parseStock(this.initialParams.get('stock')));
  readonly searchQuery = signal(this.initialParams.get('q') ?? '');
  /** `''` = todos, `'none'` = sin proveedor, si no la key del proveedor. */
  readonly supplierFilter = signal(this.initialParams.get('proveedor') ?? '');
  readonly alertFilter = signal<PresenceFilter>(parsePresence(this.initialParams.get('alerta')));
  readonly packFilter = signal<PresenceFilter>(parsePresence(this.initialParams.get('pack')));

  readonly filters = computed<ProductFiltersValue>(() => ({
    stock: this.stockFilter(),
    supplier: this.supplierFilter(),
    alert: this.alertFilter(),
    pack: this.packFilter(),
  }));

  onFiltersChange(v: ProductFiltersValue): void {
    this.stockFilter.set(v.stock);
    this.supplierFilter.set(v.supplier);
    this.alertFilter.set(v.alert);
    this.packFilter.set(v.pack);
  }

  readonly debouncedSearch = toSignal(
    toObservable(this.searchQuery).pipe(debounceTime(350), distinctUntilChanged()),
    { initialValue: this.searchQuery() }
  );

  private get currentQueryKey() {
    return [...ANALYSIS_BASE_KEY, this.currentPage(), this.stockFilter(), this.debouncedSearch(), this.supplierFilter(), this.alertFilter(), this.packFilter()] as const;
  }

  readonly analysisQuery = injectQuery(() => ({
    queryKey: [...ANALYSIS_BASE_KEY, this.currentPage(), this.stockFilter(), this.debouncedSearch(), this.supplierFilter(), this.alertFilter(), this.packFilter()],
    queryFn: () => this.conflicts.getAnalysisPromise({
      page: this.currentPage(),
      limit: PAGE_SIZE,
      filter: this.stockFilter(),
      search: this.debouncedSearch() || undefined,
      supplier: this.supplierFilter() || undefined,
      alert: presenceParam(this.alertFilter()),
      pack: presenceParam(this.packFilter()),
    }),
    refetchOnWindowFocus: false,
    staleTime: 60 * 60 * 1000,
    placeholderData: keepPreviousData,
  }));

  /**
   * Cambios de stock todavía en cola, según el servidor. `savingPairIds` vive en el componente y
   * se pierde al navegar: al volver a la pantalla, una fila que estaba esperando al worker se veía
   * como "Stock distinto" — un conflicto que en realidad no existía, solo una escritura sin aplicar.
   * Esta query es la que sobrevive a la navegación.
   *
   * Solo trae pending/processing. Las fallidas quedan afuera a propósito: ahí ML nunca recibió el
   * cambio, los canales difieren de verdad y el badge tiene que decirlo. El rojo y el reintento
   * viven únicamente en Sincronización › Cola ML.
   */
  readonly activeTasksQuery = injectQuery<ActiveTasksResponse>(() => ({
    queryKey: ['sync', 'active-tasks'],
    queryFn: () => firstValueFrom(this.conflicts.getActiveTasks()),
    refetchOnWindowFocus: true,
    staleTime: 0,
    // Solo se sondea mientras hay algo en vuelo, para verlo salir de la cola. Con la cola vacía no
    // hay timer: las tareas que nacen acá ya disparan un refetch explícito, y las que nacen de una
    // venta las levanta el foco de la ventana. Un intervalo permanente sondearía de gusto.
    refetchInterval: (query) => ((query.state.data?.tasks?.length ?? 0) > 0 ? 3000 : false),
  }));

  private readonly queuedStockKeys = computed(() => stockTaskKeys(this.activeTasksQuery.data()?.tasks ?? []));

  /**
   * Packs, para mostrar "pertenece al pack X" en la cabecera de cada par. Se pide aparte de la
   * página de conflictos porque no depende de la paginación/filtro/búsqueda de esa lista.
   */
  readonly packsQuery = injectQuery(() => ({
    queryKey: ['products', 'packs'],
    queryFn: () => this.packsSvc.getPacksPromise(),
    staleTime: 5 * 60 * 1000,
  }));

  /** SKU → nombre del pack al que pertenece (si alguno). */
  private readonly skuPackIndex = computed<Map<string, string>>(() => {
    const idx = new Map<string, string>();
    for (const pack of this.packsQuery.data()?.packs ?? []) {
      for (const product of pack.products) idx.set(product.sku, pack.name);
    }
    return idx;
  });

  getPairPackName(pair: { ml: MlRow; tn: TnRow; sku?: string }): string | null {
    const sku = pair.sku || pair.ml.sku || pair.tn.sku;
    return sku ? (this.skuPackIndex().get(sku) ?? null) : null;
  }

  /**
   * Stock guardado en el depósito Marañón, para el chip con el iconito del depósito en cada par.
   * Misma query que la página Depósito (`['deposito','items']`): cambiar algo ahí la refresca acá.
   */
  readonly depositoQuery = injectQuery(() => ({
    queryKey: ['deposito', 'items'],
    queryFn: () => firstValueFrom(this.depositoSvc.getAll()),
    staleTime: 60 * 1000,
  }));

  /** SKU → unidades en el depósito (solo filas `producto`, sumadas si hay más de una). */
  private readonly depositoBySku = computed<Map<string, number>>(() => {
    const idx = new Map<string, number>();
    for (const it of this.depositoQuery.data()?.items ?? []) {
      if (it.itemType !== 'producto' || !it.sku || !(it.quantity > 0)) continue;
      idx.set(it.sku, (idx.get(it.sku) ?? 0) + it.quantity);
    }
    return idx;
  });

  getPairDepositoStock(pair: { ml: MlRow; tn: TnRow; sku?: string }): number {
    const sku = pair.sku || pair.ml.sku || pair.tn.sku;
    return sku ? (this.depositoBySku().get(sku) ?? 0) : 0;
  }

  /**
   * Publis Full con reserva propia (las que pasaron por "Pasar a Full"), para el chip "Full N" de
   * cada par y el diálogo "Repartir stock con Full". Lee la foto del catálogo (no le pega a ML/TN).
   */
  readonly fullReservesQuery = injectQuery(() => ({
    queryKey: FULL_RESERVES_QUERY_KEY,
    queryFn: () => this.hubSvc.listFullReserves(),
    staleTime: 60 * 1000,
  }));

  private readonly fullBySku = computed(() => {
    const idx = new Map<string, FullReserveWithKey>();
    for (const r of this.fullReservesQuery.data()?.reserves ?? []) idx.set(r.sku, r);
    return idx;
  });

  getPairFull(pair: { ml: MlRow; tn: TnRow; sku?: string }): FullReserveWithKey | null {
    const sku = pair.sku || pair.ml.sku || pair.tn.sku;
    const r = sku ? (this.fullBySku().get(sku) ?? null) : null;
    const exp = sku ? this.fullExpected().get(sku) : undefined;
    return r && exp ? { ...r, full: { ...r.full, stock: exp.full } } : r;
  }

  /**
   * Lo que se acaba de guardar en "Repartir stock", hasta que el catálogo lo confirme. TN cambia al
   * toque pero las dos publis de ML van por la Cola: sin esto el par se veía "Stock distinto" un
   * momento y el chip Full seguía con el número viejo. Si ML no lo aplica en `FULL_EXPECTED_MS`, se
   * vuelve a mostrar lo que diga el catálogo (y ahí sí, la diferencia real).
   */
  readonly fullExpected = signal<Map<string, { full: number; shared: number }>>(new Map());

  onFullSplitApplied(variants: { sku: string; full: number; shared: number }[]): void {
    const next = new Map(this.fullExpected());
    for (const v of variants) next.set(v.sku, { full: v.full, shared: v.shared });
    this.fullExpected.set(next);
    const skus = variants.map((v) => v.sku);
    setTimeout(() => this.dropFullExpected(skus), FULL_EXPECTED_MS);
    // Mientras haya algo esperando, se relee cada 3 s: no depende de ver la tarea pasar por la
    // cola (si ML la aplica antes de que se pidan las tareas activas, nunca se la ve salir).
    if (!this.fullExpectedPoll) {
      this.fullExpectedPoll = setInterval(() => {
        if (!this.fullExpected().size) {
          clearInterval(this.fullExpectedPoll);
          this.fullExpectedPoll = undefined;
          return;
        }
        this.refreshStockViews();
      }, 3000);
      const poll = this.fullExpectedPoll;
      this.destroyRef.onDestroy(() => clearInterval(poll));
    }
  }

  private fullExpectedPoll: ReturnType<typeof setInterval> | undefined;

  private dropFullExpected(skus: string[]): void {
    const next = new Map(this.fullExpected());
    let changed = false;
    for (const sku of skus) changed = next.delete(sku) || changed;
    if (changed) this.fullExpected.set(next);
  }

  /** SKUs cuyo reparto ya muestra el catálogo (la publi Full, la normal y TN en el número guardado). */
  private confirmedFullExpected(): string[] {
    const reserves = this.fullBySku();
    const out: string[] = [];
    for (const [sku, exp] of this.fullExpected()) {
      const r = reserves.get(sku);
      if (!r) continue;
      const fullOk = r.full.stock === exp.full;
      const sharedOk = (!r.normal || r.normal.stock === exp.shared) && (!r.tn || r.tn.stock === exp.shared);
      // El par de la página tiene que mostrarlo también: si no, al soltar se vería el valor viejo.
      const pageOk = (this.analysis()?.matched ?? [])
        .filter((p) => (p.sku || p.ml.sku || p.tn.sku) === sku)
        .every((p) => p.ml.stock === exp.shared && p.tn.stock === exp.shared);
      if (fullOk && sharedOk && pageOk) out.push(sku);
    }
    return out;
  }

  /** Envíos a Full por opción de venta (mismo SKU en ML), por SKU. */
  private readonly fullPlanBySku = computed(() => {
    const idx = new Map<string, FullPlanInfo>();
    const money = (n: number | null | undefined) => (n != null && n > 0 ? `$${Math.round(n).toLocaleString('es-AR')}` : null);
    for (const p of this.fullReservesQuery.data()?.plans ?? []) {
      let label: string;
      let title: string;
      if (p.status === 'planned') {
        label = `Full · a mandar ${p.units}`;
        title = `Envío a Full: ${p.units} u. a mandar. Tocá para cambiar las unidades o registrar el envío.`;
      } else if (p.status === 'sent') {
        label = `Full · mandaste ${p.sentUnits ?? p.units}`;
        title = `Mandaste ${p.sentUnits ?? p.units} u. a Full: esperando que Mercado Libre las reciba.`;
      } else if (p.status === 'active') {
        const n = p.fullStock != null ? ` ${p.fullStock}` : '';
        label = `Full${n}`;
        title = `Full activo${n ? `: ${p.fullStock} u. en el depósito de ML` : ''}. Su stock no se sincroniza con TN; lo tuyo sí.`;
      } else {
        continue;
      }
      const active = p.status === 'active';
      const nextPrice = money(p.fullPrice) && !p.priceAppliedAt && p.fullPrice !== p.fullItemPrice ? money(p.fullPrice) : null;
      const options: FullSaleOption[] = [
        {
          kind: 'full',
          label: 'Venta Full',
          price: money(p.fullItemPrice),
          nextPrice,
          note: active
            ? (p.fullStock != null ? `${p.fullStock} u. en el depósito de ML` : 'Stock en el depósito de ML')
            : 'Vende con tu stock hasta que ML reciba la mercadería',
        },
        {
          kind: 'normal',
          label: 'Venta normal',
          price: money(p.normalPrice),
          nextPrice: null,
          note: p.own != null ? `${p.own} u. ${active ? 'propias' : 'compartidas'} · sincroniza con TN` : 'Sincroniza con TN',
        },
      ];
      idx.set(p.sku, { key: p.key, productName: p.productName, label, title, editable: p.status === 'planned', options });
    }
    return idx;
  });

  /** Panel del envío a Full abierto desde el chip (unidades, "Mandé unidades", cancelar). */
  readonly fullPlanOpen = signal<{ key: string; productName: string } | null>(null);
  readonly fullPlanOpenPlans = computed(() => {
    const open = this.fullPlanOpen();
    return open ? (this.fullReservesQuery.data()?.plans ?? []).filter((p) => p.key === open.key) : [];
  });

  openFullPlan(pair: { ml: MlRow; tn: TnRow; sku?: string }): void {
    const fp = this.getPairFullPlan(pair);
    if (fp) this.fullPlanOpen.set({ key: fp.key, productName: fp.productName });
  }

  onFullPlanChanged(message: string): void {
    this.fullNotice.set(message);
    void this.queryClient.invalidateQueries({ queryKey: FULL_RESERVES_QUERY_KEY });
    void this.queryClient.invalidateQueries({ queryKey: [...ANALYSIS_BASE_KEY] });
  }

  getPairFullPlan(pair: { ml: MlRow; tn: TnRow; sku?: string }): FullPlanInfo | null {
    const sku = pair.sku || pair.ml.sku || pair.tn.sku;
    return sku ? (this.fullPlanBySku().get(sku) ?? null) : null;
  }

  /** Reserva abierta en "Repartir stock con Full". */
  readonly fullSplit = signal<FullReserveWithKey | null>(null);
  readonly fullNotice = signal<string | null>(null);

  openFullSplit(pair: { ml: MlRow; tn: TnRow; sku?: string }): void {
    const r = this.getPairFull(pair);
    if (r) this.fullSplit.set(r);
  }

  /**
   * Guardó el reparto: TN ya cambió y ML va por la Cola (tarda unos segundos). Se piden las tareas
   * activas para que el par diga "Actualizándose…" en vez de "Stock distinto", y cuando la tarea sale
   * de la cola se relee el catálogo (ver el effect de `queuedStockKeys`). Un stock que quedó fijo de
   * un "Sincronizar" anterior (`localOverrides`) ya no vale: lo nuevo viene de la foto.
   */
  onFullSplitDone(message: string): void {
    const sku = this.fullSplit()?.sku;
    this.fullSplit.set(null);
    if (sku) {
      const next = new Map(this.localOverrides());
      for (const pair of this.analysis()?.matched ?? []) {
        if ((pair.sku || pair.ml.sku || pair.tn.sku) === sku) next.delete(getPairId(pair));
      }
      this.localOverrides.set(next);
    }
    void this.activeTasksQuery.refetch();
    this.fullNotice.set(`${message} Mercado Libre se actualiza en unos segundos (Cola ML).`);
    this.refreshStockViews();
    setTimeout(() => this.refreshStockViews(), 5000);
  }

  /** SKUs con una regla de alerta configurada, para pintar la campanita de la cabecera del par. */
  readonly alertRulesQuery = injectQuery(() => ({
    queryKey: ALERTS_RULES_QUERY_KEY,
    queryFn: () => this.alertsSvc.getRulesPromise(),
    staleTime: 5 * 60 * 1000,
  }));

  private readonly skusWithAlert = computed<Set<string>>(() => {
    const rules = this.alertRulesQuery.data()?.rules ?? [];
    return new Set(rules.map(r => r.sku));
  });

  pairHasAlert(pair: { ml: MlRow; tn: TnRow; sku?: string }): boolean {
    const sku = pair.sku || pair.ml.sku || pair.tn.sku;
    return !!sku && this.skusWithAlert().has(sku);
  }

  /** Producto cuya alerta se está editando (modal abierto). */
  readonly alertTarget = signal<ThresholdTarget | null>(null);

  async openAlert(pair: { ml: MlRow; tn: TnRow; sku?: string }): Promise<void> {
    const sku = pair.sku || pair.ml.sku || pair.tn.sku;
    if (!sku) return;
    // Sin las reglas no se sabe si ya tiene alerta: ofrecer "Crear" pisaría el umbral guardado.
    const rules = this.alertRulesQuery.data()?.rules ?? (await this.alertRulesQuery.refetch()).data?.rules;
    if (!rules) {
      this.setPairError(getPairId(pair), 'No se pudieron cargar las alertas. Probá de nuevo.');
      return;
    }
    const rule = rules.find((r) => r.sku === sku);
    this.alertTarget.set({
      sku,
      label: rule?.productLabel ?? mlLabel(pair.ml),
      stockMl: this.getDisplayStock(pair, 'ml'),
      stockTn: this.getDisplayStock(pair, 'tn'),
      threshold: rule?.threshold ?? null,
      mutedUntil: rule?.mutedUntil,
      thumbnail: pair.ml.thumbnail || pair.tn.thumbnail || null,
    });
  }

  /**
   * El filtro Con/Sin alerta lo resuelve el backend: las listas guardadas quedan viejas. Solo se
   * vuelve a pedir la que se está viendo si tiene ese filtro; las demás, cuando se las abra.
   */
  onAlertChanged(): void {
    void this.queryClient.invalidateQueries({
      queryKey: [...ANALYSIS_BASE_KEY],
      refetchType: this.alertFilter() === 'all' ? 'none' : 'active',
    });
  }

  analysis = computed<ConflictAnalysis | null>(() => this.analysisQuery.data() ?? null);
  loading = computed(() => this.analysisQuery.isLoading());
  fetching = computed(() => this.analysisQuery.isFetching());
  /** Refresh manual en curso (crawl a los canales): el force va por fuera de la query, así que
   *  lo trackeamos aparte para mostrar el loading del botón desde el click y no solo al final. */
  readonly refreshing = signal(false);
  readonly busy = computed(() => this.fetching() || this.refreshing());
  error = computed<string | null>(() => {
    if (!this.analysisQuery.isError() || !this.analysisQuery.error()) return null;
    const err = this.analysisQuery.error() as { error?: { error?: string }; message?: string };
    return err?.error?.error ?? err?.message ?? 'Error al cargar.';
  });

  protected currentPagePairs = computed(() => this.analysis()?.matched ?? []);
  protected paging = computed(() =>
    this.analysis()?.paging ?? { page: 1, limit: PAGE_SIZE, total: 0, pages: 1 }
  );
  protected stockSummary = computed(() => this.analysis()?.stockSummary);
  protected stockTotal = computed(() => this.analysis()?.stockTotal);

  collapsedPairs = signal<Set<string>>(new Set());

  isPairCollapsed(pair: { ml: MlRow; tn: TnRow }): boolean {
    return this.collapsedPairs().has(getPairId(pair));
  }

  togglePair(pair: { ml: MlRow; tn: TnRow }): void {
    const id = getPairId(pair);
    this.collapsedPairs.update(s => {
      const n = new Set(s);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });
  }

  allCollapsed = computed(() => {
    const pairs = this.currentPagePairs();
    if (!pairs.length) return false;
    const collapsed = this.collapsedPairs();
    return pairs.every(p => collapsed.has(getPairId(p)));
  });

  toggleAll(): void {
    if (this.allCollapsed()) {
      this.collapsedPairs.set(new Set());
    } else {
      this.collapsedPairs.set(new Set(this.currentPagePairs().map(p => getPairId(p))));
    }
  }

  pairPrices: Map<string, PairPrices> = new Map();
  localOverrides = signal<Map<string, { stock?: number; priceML?: number; priceTN?: number }>>(new Map());
  savingPairIds = signal<Set<string>>(new Set());
  pairErrors = signal<Map<string, string>>(new Map());
  saveError: string | null = null;

  private readonly pollStop = new Map<string, Subject<void>>();

  pendingUpdatesCount = computed(() => this.savingPairIds().size);

  isPairPending(pair: { ml: MlRow; tn: TnRow }): boolean {
    return this.savingPairIds().has(getPairId(pair));
  }

  /**
   * El stock de este par tiene un cambio esperando en la cola de ML. No usa `savingPairIds` porque
   * ese set no distingue un update de precio de uno de stock, y un precio en vuelo no explica que
   * los stocks difieran: taparía un conflicto real.
   */
  isPairStockQueued(pair: { ml: MlRow; tn: TnRow }): boolean {
    return this.queuedStockKeys().has(getMlTaskKey(pair.ml.itemId, pair.ml.variationId));
  }

  /** SKU del par cuyo historial se está mirando; null = diálogo cerrado. */
  readonly historySku = signal<string | null>(null);
  /** Stock actual de cada canal para el par abierto: se lo pasamos al diálogo (ver su doc). */
  readonly historyStock = signal<{ ml: number | null; tn: number | null }>({ ml: null, tn: null });

  /** Proveedor de cada SKU (vigente + config), el mismo dato que Precios. No le pega a ML/TN. */
  private readonly pricingSvc = inject(PricingService);
  readonly suppliersQuery = injectQuery(() => ({
    queryKey: PRODUCT_SUPPLIERS_QUERY_KEY,
    queryFn: () => firstValueFrom(this.pricingSvc.getProductSuppliers()),
    staleTime: 60 * 1000,
    refetchOnWindowFocus: false,
  }));

  pairSupplierLabel(pair: { ml: MlRow; tn: TnRow; sku?: string }): string | null {
    const sku = pair.sku || pair.ml.sku || pair.tn.sku;
    const data = this.suppliersQuery.data();
    return sku && data ? supplierChipLabel(data.bySku[sku], data.suppliers) : null;
  }

  private readonly queryClient = inject(QueryClient);

  /**
   * Con el filtro de proveedor puesto, un cambio de proveedor puede sacar o meter productos en la
   * lista (el filtro lo resuelve el backend): se vuelve a pedir.
   */
  onSupplierSaved(): void {
    if (this.supplierFilter()) {
      void this.queryClient.invalidateQueries({ queryKey: [...ANALYSIS_BASE_KEY] });
    }
  }

  /** SKU cuyo proveedor se está eligiendo (diálogo abierto). */
  readonly supplierEdit = signal<{ sku: string; info: SkuSupplierInfo | null; note: string | null } | null>(null);

  openSupplier(pair: { ml: MlRow; tn: TnRow; sku?: string }): void {
    const sku = pair.sku || pair.ml.sku || pair.tn.sku;
    if (!sku) return;
    const pack = this.getPairPackName(pair);
    this.supplierEdit.set({
      sku,
      info: this.suppliersQuery.data()?.bySku[sku] ?? null,
      note: pack ? `Es del pack "${pack}": se asigna al pack entero (sus modelos lo heredan).` : null,
    });
  }

  /**
   * Selección para asignar proveedor a varios productos de una. Es por SKU y sobrevive a cambiar de
   * página, filtro o búsqueda (así se juntan productos de distintas búsquedas); se limpia al guardar.
   */
  readonly session = inject(SessionService);
  readonly selectedSkus = signal<Set<string>>(new Set());
  readonly selectedSkuList = computed(() => [...this.selectedSkus()]);
  readonly bulkSupplierOpen = signal(false);

  pairSku(pair: { ml: MlRow; tn: TnRow; sku?: string }): string {
    return pair.sku || pair.ml.sku || pair.tn.sku || '';
  }

  /** SKUs de la página (sin repetir: dos pares pueden compartir SKU). */
  private readonly pageSkus = computed(() => [...new Set(this.currentPagePairs().map((p) => this.pairSku(p)).filter(Boolean))]);
  readonly allPageSelected = computed(() => {
    const skus = this.pageSkus();
    const sel = this.selectedSkus();
    return skus.length > 0 && skus.every((s) => sel.has(s));
  });

  toggleSelected(pair: { ml: MlRow; tn: TnRow; sku?: string }): void {
    const sku = this.pairSku(pair);
    if (!sku) return;
    this.selectedSkus.update((cur) => {
      const next = new Set(cur);
      if (next.has(sku)) next.delete(sku); else next.add(sku);
      return next;
    });
  }

  togglePageSelection(): void {
    const all = this.allPageSelected();
    this.selectedSkus.update((cur) => {
      const next = new Set(cur);
      for (const s of this.pageSkus()) if (all) next.delete(s); else next.add(s);
      return next;
    });
  }

  clearSelection(): void {
    this.selectedSkus.set(new Set());
  }

  /** Cuántos de los seleccionados son de un pack (el aviso del diálogo: se asigna el pack entero). */
  readonly selectedInPacks = computed(() => [...this.selectedSkus()].filter((s) => this.skuPackIndex().has(s)).length);

  readonly bulkSupplierNote = computed(() => {
    const n = this.selectedSkus().size;
    const inPacks = this.selectedInPacks();
    const base = `${n} producto${n === 1 ? '' : 's'} seleccionado${n === 1 ? '' : 's'}.`;
    return inPacks ? `${base} ${inPacks === 1 ? 'Uno es' : `${inPacks} son`} de un pack: se aplica al pack entero (sus modelos lo heredan).` : base;
  });

  openHistory(pair: { ml: MlRow; tn: TnRow; sku?: string }): void {
    const sku = pair.sku || pair.ml.sku || pair.tn.sku;
    if (!sku) return;
    this.historyStock.set({ ml: this.getDisplayStock(pair, 'ml'), tn: this.getDisplayStock(pair, 'tn') });
    this.historySku.set(sku);
  }

  getPairError(pair: { ml: MlRow; tn: TnRow }): string | null {
    return this.pairErrors().get(getPairId(pair)) ?? null;
  }

  private setPairError(pairId: string, msg: string): void {
    this.pairErrors.update(m => { const n = new Map(m); n.set(pairId, msg); return n; });
  }

  clearPairError(pairId: string): void {
    this.pairErrors.update(m => { const n = new Map(m); n.delete(pairId); return n; });
  }

  constructor() {
    // La primera corrida es la carga: no pisa la página que vino en la URL.
    let firstRun = true;
    effect(() => {
      this.stockFilter();
      this.debouncedSearch();
      this.supplierFilter();
      this.alertFilter();
      this.packFilter();
      if (firstRun) { firstRun = false; return; }
      untracked(() => this.currentPage.set(1));
    });

    // Espejo en la URL (los valores por defecto no viajan). La búsqueda va con su debounce, para no
    // reescribir la URL en cada tecla.
    effect(() => {
      const queryParams = {
        tab: this.activeSubTab() === 'packs' ? 'packs' : null,
        q: this.debouncedSearch() || null,
        stock: this.stockFilter() === 'all' ? null : this.stockFilter(),
        proveedor: this.supplierFilter() || null,
        alerta: presenceParam(this.alertFilter()) ?? null,
        pack: presenceParam(this.packFilter()) ?? null,
        pagina: this.currentPage() > 1 ? String(this.currentPage()) : null,
      };
      untracked(() => void this.router.navigate([], { relativeTo: this.route, queryParams, queryParamsHandling: 'merge', replaceUrl: true }));
    });

    effect(() => {
      if (this.analysis()) this.initPairPrices();
    });

    // Una tarea de stock que sale de la cola (aplicada o fallada) cambió ML: se relee el catálogo y
    // las reservas Full. "Sincronizar" tiene su propio polling; esto cubre "Repartir stock" y las
    // tareas que nacieron en otra pantalla.
    effect(() => {
      const keys = this.queuedStockKeys();
      const gone = [...this.lastQueuedStockKeys].some((k) => !keys.has(k));
      this.lastQueuedStockKeys = keys;
      if (gone) {
        untracked(() => this.refreshStockViews());
      }
    });

    // El reparto esperado se suelta apenas el catálogo lo confirma.
    effect(() => {
      this.fullReservesQuery.data();
      this.analysis();
      if (!this.fullExpected().size) return;
      const done = untracked(() => this.confirmedFullExpected());
      if (done.length) untracked(() => this.dropFullExpected(done));
    });
  }

  /** Relee el catálogo, las reservas Full y el historial de stock (el de las dos publis y TN). */
  private refreshStockViews(): void {
    void this.queryClient.invalidateQueries({ queryKey: [...ANALYSIS_BASE_KEY] });
    void this.queryClient.invalidateQueries({ queryKey: FULL_RESERVES_QUERY_KEY });
    void this.queryClient.invalidateQueries({ queryKey: ['sync', 'stock-history'] });
  }

  private lastQueuedStockKeys = new Set<string>();

  async refreshAnalysis(): Promise<void> {
    if (this.refreshing()) return;
    this.localOverrides.set(new Map());
    this.refreshing.set(true);
    try {
      await this.conflicts.forceRefresh();
    } finally {
      this.refreshing.set(false);
    }
  }

  goToPage(page: number): void {
    const { pages } = this.paging();
    if (page >= 1 && page <= pages) this.currentPage.set(page);
  }

  getDisplayStock(pair: { ml: MlRow; tn: TnRow }, channel: 'ml' | 'tn'): number {
    const id = getPairId(pair);
    const ov = this.localOverrides().get(id);
    if (ov?.stock !== undefined) return ov.stock;
    const sku = (pair as { sku?: string }).sku || pair.ml.sku || pair.tn.sku;
    const exp = sku ? this.fullExpected().get(sku) : undefined;
    if (exp) return exp.shared;
    return channel === 'ml' ? (pair.ml.stock ?? 0) : (pair.tn.stock ?? 0);
  }

  private setLocalOverride(pairId: string, updates: { stock?: number; priceML?: number; priceTN?: number }): void {
    const next = new Map(this.localOverrides());
    next.set(pairId, { ...next.get(pairId), ...updates });
    this.localOverrides.set(next);
  }

  private addPendingPair(pairId: string): void {
    this.savingPairIds.update(s => { const n = new Set(s); n.add(pairId); return n; });
  }

  private removePendingPair(pairId: string): void {
    this.savingPairIds.update(s => { const n = new Set(s); n.delete(pairId); return n; });
  }

  /** Otras filas de la página actual que comparten el mismo producto TN (variantes hermanas). */
  private tnSiblingPairs(pair: { ml: MlRow; tn: TnRow }): { ml: MlRow; tn: TnRow }[] {
    return this.currentPagePairs().filter(p => p.tn.productId === pair.tn.productId);
  }

  /**
   * Pares afectados por un update de precio. En variaciones ML (legacy) el precio se aplica a
   * todas las variaciones del ítem sí o sí, así que se bloquean todas las filas del mismo itemId.
   * En TN el "aplicar a todas las variantes" es una elección del usuario (applyTnAll), así que
   * solo se bloquean las filas hermanas cuando esa elección fue confirmada.
   */
  private pairIdsForPriceUpdate(pair: { ml: MlRow; tn: TnRow }, applyTnAll: boolean): string[] {
    const ids = new Set<string>([getPairId(pair)]);
    if (pair.ml.variationId) {
      for (const p of this.currentPagePairs()) {
        if (p.ml.itemId === pair.ml.itemId) ids.add(getPairId(p));
      }
    }
    if (applyTnAll) {
      for (const p of this.tnSiblingPairs(pair)) ids.add(getPairId(p));
    }
    return [...ids];
  }

  private addPricePending(pair: { ml: MlRow; tn: TnRow }, applyTnAll: boolean): void {
    for (const id of this.pairIdsForPriceUpdate(pair, applyTnAll)) this.addPendingPair(id);
  }

  private removePricePending(pair: { ml: MlRow; tn: TnRow }, applyTnAll: boolean): void {
    for (const id of this.pairIdsForPriceUpdate(pair, applyTnAll)) this.removePendingPair(id);
  }

  /** Stock con el que se armó el input "Sincronizar stock" de cada par (el menor de los dos canales). */
  private readonly syncStockBase = new Map<string, number>();

  private initPairPrices(): void {
    for (const pair of this.analysis()?.matched ?? []) {
      const id = getPairId(pair);
      const base = Math.min(pair.ml.stock ?? 0, pair.tn.stock ?? 0);
      const prevBase = this.syncStockBase.get(id);
      this.syncStockBase.set(id, base);
      const cur = this.pairPrices.get(id);
      if (cur) {
        // El stock cambió (Repartir stock, una venta, un cambio en otra pantalla): el input sigue al
        // catálogo, salvo que la usuaria ya haya escrito otro número.
        if (prevBase !== undefined && prevBase !== base && cur.syncStock === prevBase) cur.syncStock = base;
        continue;
      }
      this.pairPrices.set(id, {
        priceML: pair.ml.price ?? 0,
        priceTN: pair.tn.price ?? 0,
        syncStock: Math.min(pair.ml.stock ?? 0, pair.tn.stock ?? 0),
      });
    }
  }

  getPairPrices(pair: { ml: MlRow; tn: TnRow }): PairPrices {
    const id = getPairId(pair);
    let p = this.pairPrices.get(id);
    if (!p) {
      p = {
        priceML: pair.ml.price ?? 0,
        priceTN: pair.tn.price ?? 0,
        syncStock: Math.min(pair.ml.stock ?? 0, pair.tn.stock ?? 0),
      };
      this.pairPrices.set(id, p);
    }
    return p;
  }

  updatePrices(pair: { ml: MlRow; tn: TnRow }): void {
    const p = this.getPairPrices(pair);
    if (p.priceML <= 0 && p.priceTN <= 0) {
      this.saveError = 'Ingresá al menos un precio mayor a 0.';
      return;
    }
    const priceMLChanged = p.priceML > 0 && Number(p.priceML) !== Number(pair.ml.price ?? 0);
    const priceTNChanged = p.priceTN > 0 && Number(p.priceTN) !== Number(pair.tn.price ?? 0);

    // ML no permite precio distinto por variación en ítems con variaciones (legacy):
    // aplicar el precio ML afecta a TODAS las variaciones. Si el precio ML cambió y es una
    // variación, pedir confirmación (modal de Mercado Libre) antes de seguir.
    if (priceMLChanged && pair.ml.variationId) {
      this.confirmPriceAllML.set({ pair, priceML: p.priceML, priceTN: p.priceTN, priceTNChanged });
      return;
    }
    this.continueAfterMlConfirmation(pair, p.priceML, p.priceTN, priceTNChanged);
  }

  /**
   * Segundo paso, independiente del de ML: en TN el precio SÍ se puede fijar por variante
   * (no hay limitación de la API), así que si el precio TN cambió le preguntamos al usuario
   * si quiere aplicarlo a todas las variantes del producto TN o solo a la variante editada
   * (modal separado y con el nombre de la plataforma explícito, distinto del de ML).
   */
  private continueAfterMlConfirmation(pair: { ml: MlRow; tn: TnRow }, priceML: number, priceTN: number, priceTNChanged: boolean): void {
    if (priceTNChanged && this.tnSiblingPairs(pair).length > 1) {
      this.confirmPriceAllTN.set({ pair, priceML, priceTN });
      return;
    }
    this.doUpdatePrices(pair, priceML, priceTN, false);
  }

  /** Confirmación pendiente de aplicar el precio ML a todas las variaciones de un ítem (Mercado Libre). */
  confirmPriceAllML = signal<{ pair: { ml: MlRow; tn: TnRow }; priceML: number; priceTN: number; priceTNChanged: boolean } | null>(null);

  confirmApplyPriceToAllML(): void {
    const c = this.confirmPriceAllML();
    if (!c) return;
    this.confirmPriceAllML.set(null);
    this.continueAfterMlConfirmation(c.pair, c.priceML, c.priceTN, c.priceTNChanged);
  }

  cancelApplyPriceToAllML(): void {
    this.confirmPriceAllML.set(null);
  }

  /** Confirmación pendiente de aplicar el precio TN a todas las variantes de un producto (Tienda Nube). */
  confirmPriceAllTN = signal<{ pair: { ml: MlRow; tn: TnRow }; priceML: number; priceTN: number } | null>(null);

  confirmApplyPriceToAllTN(): void {
    const c = this.confirmPriceAllTN();
    if (!c) return;
    this.confirmPriceAllTN.set(null);
    this.doUpdatePrices(c.pair, c.priceML, c.priceTN, true);
  }

  /** El usuario eligió aplicar el precio TN solo a la variante que editó, no a las demás. */
  applyPriceOnlyThisVariantTN(): void {
    const c = this.confirmPriceAllTN();
    if (!c) return;
    this.confirmPriceAllTN.set(null);
    this.doUpdatePrices(c.pair, c.priceML, c.priceTN, false);
  }

  private doUpdatePrices(pair: { ml: MlRow; tn: TnRow }, priceML: number, priceTN: number, applyTnAll: boolean): void {
    const id = getPairId(pair);
    this.saveError = null;
    this.clearPairError(id);
    this.addPricePending(pair, applyTnAll);
    this.conflicts.updatePricesAndStock({
      itemId: pair.ml.itemId,
      variationId: pair.ml.variationId,
      productId: pair.tn.productId,
      variantId: pair.tn.variantId,
      priceML,
      priceTN,
      applyTnToAllVariants: applyTnAll,
    }).subscribe({
      next: (res) => {
        if (res.mlTaskId) {
          // Precio ML encolado: mantener pending y hacer polling hasta que el worker confirme
          this.pollMlTask(pair, res.mlTaskId, { priceML, priceTN }, applyTnAll);
        } else {
          this.removePricePending(pair, applyTnAll);
          this.applyPricesLocally(pair, { priceML, priceTN }, applyTnAll);
        }
      },
      error: (e) => {
        this.removePricePending(pair, applyTnAll);
        this.setPairError(id, e.error?.error || e.message || 'No se pudieron actualizar los precios.');
      },
    });
  }

  /**
   * Refleja en la UI el resultado de un update de precio.
   * - Si el par ML es una variación, ML aplicó el precio a TODAS las variaciones del ítem
   *   (legacy), así que propagamos el nuevo precio ML a todas las filas del mismo itemId.
   * - Si el usuario eligió aplicar el precio TN a todas las variantes (applyTnAll), propagamos
   *   el nuevo precio TN a todas las filas del mismo producto TN.
   */
  private applyPricesLocally(pair: { ml: MlRow; tn: TnRow }, prices: { priceML: number; priceTN: number }, applyTnAll: boolean): void {
    const id = getPairId(pair);
    this.setLocalOverride(id, prices);
    const cur = this.pairPrices.get(id);
    if (cur) { cur.priceML = prices.priceML; cur.priceTN = prices.priceTN; }
    this.conflicts.updatePairInCache(id, prices, this.currentQueryKey);

    if (pair.ml.variationId) {
      // Precio aplicado a todas las variaciones del ítem: actualizar las demás filas.
      this.conflicts.updateItemVariationsPriceInCache(pair.ml.itemId, prices.priceML, this.currentQueryKey);
      for (const other of this.currentPagePairs()) {
        if (other.ml.itemId !== pair.ml.itemId) continue;
        const oid = getPairId(other);
        this.setLocalOverride(oid, { priceML: prices.priceML });
        const oc = this.pairPrices.get(oid);
        if (oc) oc.priceML = prices.priceML;
      }
    }

    if (applyTnAll) {
      // Precio TN aplicado a todas las variantes del producto: actualizar las demás filas.
      this.conflicts.updateProductVariantsPriceInCache(pair.tn.productId, prices.priceTN, this.currentQueryKey);
      for (const other of this.tnSiblingPairs(pair)) {
        const oid = getPairId(other);
        this.setLocalOverride(oid, { priceTN: prices.priceTN });
        const oc = this.pairPrices.get(oid);
        if (oc) oc.priceTN = prices.priceTN;
      }
    }
  }

  private pollMlTask(pair: { ml: MlRow; tn: TnRow }, taskId: number, intendedPrices: { priceML: number; priceTN: number }, applyTnAll: boolean): void {
    const pairId = getPairId(pair);
    this.pollStop.get(pairId)?.next();
    const stop$ = new Subject<void>();
    this.pollStop.set(pairId, stop$);

    timer(1500, 2000).pipe(
      switchMap(() => this.conflicts.getTaskStatus(taskId)),
      takeUntil(stop$),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe({
      next: (task) => {
        if (task.status === 'done') {
          stop$.next();
          this.pollStop.delete(pairId);
          this.removePricePending(pair, applyTnAll);
          this.applyPricesLocally(pair, intendedPrices, applyTnAll);
        } else if (task.status === 'failed') {
          stop$.next();
          this.pollStop.delete(pairId);
          this.removePricePending(pair, applyTnAll);
          this.setPairError(pairId, task.lastError || 'Error al actualizar el precio en Mercado Libre.');
        }
      },
      error: () => {
        stop$.next();
        this.pollStop.delete(pairId);
        this.removePricePending(pair, applyTnAll);
        this.setPairError(pairId, 'No se pudo verificar el estado de la actualización en ML.');
      },
    });
  }

  syncStock(pair: { ml: MlRow; tn: TnRow }): void {
    const id = getPairId(pair);
    const p = this.getPairPrices(pair);
    const stock = Math.max(0, Math.floor(p.syncStock));
    this.saveError = null;
    this.addPendingPair(id);
    this.conflicts.updatePricesAndStock({
      itemId: pair.ml.itemId,
      variationId: pair.ml.variationId,
      productId: pair.tn.productId,
      variantId: pair.tn.variantId,
      priceML: 0,
      priceTN: 0,
      stockML: stock,
      stockTN: stock,
    }).subscribe({
      next: (res) => {
        if (res.mlStockTaskId) {
          // El stock ML quedó encolado (se aplica en segundo plano, con reintentos ante 429):
          // esperar a que el worker confirme antes de reflejarlo como sincronizado.
          // El refetch hace que el badge diga "Actualizándose…" ya, sin esperar al próximo latido.
          this.activeTasksQuery.refetch();
          this.pollMlStockTask(pair, res.mlStockTaskId, stock);
        } else {
          this.removePendingPair(id);
          this.applyStockLocally(pair, stock);
        }
      },
      error: (e) => {
        this.removePendingPair(id);
        this.saveError = e.error?.error || e.message || 'No se pudo sincronizar el stock.';
      },
    });
  }

  private applyStockLocally(pair: { ml: MlRow; tn: TnRow }, stock: number): void {
    const id = getPairId(pair);
    this.setLocalOverride(id, { stock });
    const cur = this.pairPrices.get(id);
    if (cur) cur.syncStock = stock;
    this.conflicts.updatePairInCache(id, { stock }, this.currentQueryKey, this.stockFilter());
  }

  private pollMlStockTask(pair: { ml: MlRow; tn: TnRow }, taskId: number, stock: number): void {
    const pairId = getPairId(pair);
    const pollKey = `${pairId}::stock`;
    this.pollStop.get(pollKey)?.next();
    const stop$ = new Subject<void>();
    this.pollStop.set(pollKey, stop$);

    timer(1500, 2000).pipe(
      switchMap(() => this.conflicts.getTaskStatus(taskId)),
      takeUntil(stop$),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe({
      next: (task) => {
        if (task.status === 'done') {
          stop$.next();
          this.pollStop.delete(pollKey);
          this.removePendingPair(pairId);
          this.applyStockLocally(pair, stock);
          // La tarea salió de la cola: refrescar para que el badge deje de decir "Actualizándose…".
          this.activeTasksQuery.refetch();
        } else if (task.status === 'failed') {
          stop$.next();
          this.pollStop.delete(pollKey);
          this.removePendingPair(pairId);
          this.saveError = task.lastError || 'Mercado Libre no pudo actualizar el stock.';
          // Falló: ya no está en vuelo. El badge vuelve a mostrar el conflicto, que ahora es real.
          this.activeTasksQuery.refetch();
        }
      },
      error: () => {
        stop$.next();
        this.pollStop.delete(pollKey);
        this.removePendingPair(pairId);
        this.saveError = 'No se pudo verificar el estado de la actualización de stock en ML.';
      },
    });
  }

  protected getPairId = getPairId;
}
