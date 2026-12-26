import { ComponentFixture, TestBed, fakeAsync, tick, flush } from '@angular/core/testing';
import { of, throwError, Subject } from 'rxjs';
import { provideRouter, Router } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { AlertsService } from '../../core/services/alerts.service';
import { HubProductsService } from '../../core/services/hub-products.service';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideTanStackQuery, QueryClient } from '@tanstack/angular-query-experimental';
import { PrecioStockComponent } from './precio-stock.component';
import {
  ConflictsService,
  ConflictAnalysis,
  MlRow,
  TnRow,
  getPairId,
} from '../../core/services/conflicts.service';

type Pair = { ml: MlRow; tn: TnRow };

function makeMlRow(overrides: Partial<MlRow> = {}): MlRow {
  return {
    type: 'ml',
    itemId: 'MLA1',
    variationId: null,
    title: 'Cuaderno A4',
    sku: 'SKU1',
    hasSku: true,
    price: 100,
    stock: 10,
    ...overrides,
  };
}

function makeTnRow(overrides: Partial<TnRow> = {}): TnRow {
  return {
    type: 'tn',
    productId: 1,
    variantId: 11,
    productName: 'Cuaderno A4',
    sku: 'SKU1',
    hasSku: true,
    price: 100,
    stock: 10,
    ...overrides,
  };
}

/**
 * Fixture con 3 pares: uno sin variación (pair1) y dos variaciones del mismo ítem ML
 * (pair2a / pair2b), necesario para probar el bloqueo conjunto de precio por variación.
 */
function buildAnalysis(overrides: Partial<ConflictAnalysis> = {}): ConflictAnalysis {
  const pair1: Pair = { ml: makeMlRow(), tn: makeTnRow() };
  const pair2a: Pair = {
    ml: makeMlRow({ itemId: 'MLA2', variationId: 'V1', title: 'Repuesto', sku: 'SKU2', price: 50, stock: 5 }),
    tn: makeTnRow({ productId: 2, variantId: 22, productName: 'Repuesto', sku: 'SKU2', price: 50, stock: 3 }),
  };
  const pair2b: Pair = {
    ml: makeMlRow({ itemId: 'MLA2', variationId: 'V2', title: 'Repuesto', sku: 'SKU3', price: 50, stock: 4 }),
    tn: makeTnRow({ productId: 3, variantId: 33, productName: 'Repuesto', sku: 'SKU3', price: 50, stock: 4 }),
  };

  return {
    mlConnected: true,
    tnConnected: true,
    summary: {
      matched: 3,
      onlyML: 0,
      onlyTN: 0,
      noSkuML: 0,
      noSkuTN: 0,
      duplicateSkuML: 0,
      duplicateSkuTN: 0,
      resolved: 0,
    },
    matched: [pair1, pair2a, pair2b],
    onlyML: [],
    onlyTN: [],
    noSkuML: [],
    noSkuTN: [],
    duplicateSkuML: [],
    duplicateSkuTN: [],
    mappings: [],
    paging: { page: 1, limit: 25, total: 3, pages: 1 },
    stockSummary: { total: 3, mismatch: 1, synced: 2, noStock: 0, withStock: 3 },
    ...overrides,
  };
}

/**
 * Fixture con 2 pares que comparten producto TN (variantes hermanas) pero NO comparten
 * ítem ML: sirve para probar el modal de confirmación de Tienda Nube en aislamiento.
 */
function buildTnSiblingsAnalysis(): ConflictAnalysis {
  const pairA: Pair = { ml: makeMlRow({ itemId: 'MLA10', title: 'Producto TN multi' }), tn: makeTnRow({ productId: 10, variantId: 100 }) };
  const pairB: Pair = { ml: makeMlRow({ itemId: 'MLA11', title: 'Producto TN multi' }), tn: makeTnRow({ productId: 10, variantId: 101 }) };
  return {
    mlConnected: true,
    tnConnected: true,
    summary: { matched: 2, onlyML: 0, onlyTN: 0, noSkuML: 0, noSkuTN: 0, duplicateSkuML: 0, duplicateSkuTN: 0, resolved: 0 },
    matched: [pairA, pairB],
    onlyML: [],
    onlyTN: [],
    noSkuML: [],
    noSkuTN: [],
    duplicateSkuML: [],
    duplicateSkuTN: [],
    mappings: [],
    paging: { page: 1, limit: 25, total: 2, pages: 1 },
    stockSummary: { total: 2, mismatch: 0, synced: 2, noStock: 0, withStock: 2 },
  };
}

/**
 * Fixture para el caso "ambos canales cambian a la vez": pairA es una variación ML (con
 * hermana ML pairB) y además comparte producto TN con pairC (hermana TN). Permite probar que
 * los modales de ML y TN se encadenan y que cada uno bloquea/propaga solo sus propias filas.
 */
function buildBothModalsAnalysis(): ConflictAnalysis {
  const pairA: Pair = {
    ml: makeMlRow({ itemId: 'MLA20', variationId: 'V1', title: 'Multi', sku: 'SKU20', price: 50, stock: 10 }),
    tn: makeTnRow({ productId: 20, variantId: 200, sku: 'SKU20', price: 100, stock: 10 }),
  };
  const pairB: Pair = {
    ml: makeMlRow({ itemId: 'MLA20', variationId: 'V2', title: 'Multi', sku: 'SKU21', price: 50, stock: 8 }),
    tn: makeTnRow({ productId: 30, variantId: 300, sku: 'SKU21', price: 90, stock: 8 }),
  };
  const pairC: Pair = {
    ml: makeMlRow({ itemId: 'MLA40', title: 'Otro', sku: 'SKU22', price: 20, stock: 5 }),
    tn: makeTnRow({ productId: 20, variantId: 202, sku: 'SKU22', price: 100, stock: 5 }),
  };
  return {
    mlConnected: true,
    tnConnected: true,
    summary: { matched: 3, onlyML: 0, onlyTN: 0, noSkuML: 0, noSkuTN: 0, duplicateSkuML: 0, duplicateSkuTN: 0, resolved: 0 },
    matched: [pairA, pairB, pairC],
    onlyML: [],
    onlyTN: [],
    noSkuML: [],
    noSkuTN: [],
    duplicateSkuML: [],
    duplicateSkuTN: [],
    mappings: [],
    paging: { page: 1, limit: 25, total: 3, pages: 1 },
    stockSummary: { total: 3, mismatch: 0, synced: 3, noStock: 0, withStock: 3 },
  };
}

describe('PrecioStockComponent', () => {
  let fixture: ComponentFixture<PrecioStockComponent>;
  let component: PrecioStockComponent;
  let conflictsSpy: jasmine.SpyObj<ConflictsService>;
  let phone = false;

  beforeEach(() => {
    conflictsSpy = jasmine.createSpyObj<ConflictsService>('ConflictsService', [
      'getAnalysisPromise',
      'updatePricesAndStock',
      'updatePairInCache',
      'updateItemVariationsPriceInCache',
      'updateProductVariantsPriceInCache',
      'invalidateAnalysis',
      'forceRefresh',
      'getTaskStatus',
      'getActiveTasks',
    ]);
    conflictsSpy.forceRefresh.and.returnValue(Promise.resolve());
    conflictsSpy.getAnalysisPromise.and.returnValue(Promise.resolve(buildAnalysis()));
    conflictsSpy.updatePricesAndStock.and.returnValue(of({ ok: true, ml: true, tn: true }));
    conflictsSpy.getTaskStatus.and.returnValue(of({ id: 0, status: 'done' }));
    // Cola vacía por defecto: sin tareas en vuelo la query no deja timers y los tests con
    // fakeAsync pueden drenar el polling de las tareas puntuales sin chocar con este.
    conflictsSpy.getActiveTasks.and.returnValue(of({ tasks: [] }));
    // Escritorio por defecto: el navegador de Karma puede ser más angosto que 760px (ver `phone`).
    phone = false;
    spyOn(window, 'matchMedia').and.callFake(
      () => ({ matches: phone, addEventListener: () => undefined, removeEventListener: () => undefined }) as unknown as MediaQueryList,
    );

    TestBed.configureTestingModule({
      imports: [PrecioStockComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideTanStackQuery(new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })),
        { provide: ConflictsService, useValue: conflictsSpy },
      ],
    });
  });

  /** Crea el componente y espera a que la query de TanStack resuelva. */
  async function createAndLoad(analysis: ConflictAnalysis = buildAnalysis()): Promise<void> {
    conflictsSpy.getAnalysisPromise.and.returnValue(Promise.resolve(analysis));
    fixture = TestBed.createComponent(PrecioStockComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  describe('publi Full', () => {
    it('muestra el chip "Full N" en el par y abre "Repartir stock con Full"', async () => {
      const hub = jasmine.createSpyObj('HubProductsService', ['listFullReserves', 'splitFull']);
      hub.listFullReserves.and.resolveTo({ reserves: [{
        key: 'ml:MLA9', productName: 'Repuesto', sku: 'SKU2', fullSku: 'SKU2-FULL', name: null, mlMarked: true,
        full: { itemId: 'MLA9', variationId: null, stock: 12 },
        normal: { itemId: 'MLA2', variationId: 'V1', stock: 5 },
        tn: { productId: 2, variantId: 22, stock: 3 },
      }] });
      TestBed.overrideProvider(HubProductsService, { useValue: hub });
      await createAndLoad();
      await fixture.whenStable();
      fixture.detectChanges();
      const chip = (fixture.nativeElement as HTMLElement).querySelector('.full-chip') as HTMLButtonElement | null;
      expect(chip?.textContent).toContain('Full 12');
      chip!.click();
      fixture.detectChanges();
      expect(component.fullSplit()?.key).toBe('ml:MLA9');
      expect((fixture.nativeElement as HTMLElement).querySelector('zc-full-split-dialog')).not.toBeNull();
      component.onFullSplitDone('Listo.');
      expect(component.fullSplit()).toBeNull();
      expect(component.fullNotice()).toContain('Listo.');
    });

    it('al repartir, olvida el stock fijado por un "Sincronizar" anterior y pide las tareas de la cola', async () => {
      const hub = jasmine.createSpyObj('HubProductsService', ['listFullReserves', 'splitFull']);
      hub.listFullReserves.and.resolveTo({ reserves: [{
        key: 'ml:MLA9', productName: 'Repuesto', sku: 'SKU2', fullSku: 'SKU2-FULL', name: null, mlMarked: false,
        full: { itemId: 'MLA9', variationId: null, stock: 12 },
        normal: { itemId: 'MLA2', variationId: 'V1', stock: 5 },
        tn: { productId: 2, variantId: 22, stock: 3 },
      }] });
      TestBed.overrideProvider(HubProductsService, { useValue: hub });
      await createAndLoad();
      await fixture.whenStable();
      const pair = component.analysis()!.matched.find((p) => p.sku === 'SKU2' || p.ml.sku === 'SKU2')!;
      component.pairPrices.set(getPairId(pair), { priceML: 50, priceTN: 50, syncStock: 9 });
      component.syncStock(pair);
      expect(component.getDisplayStock(pair, 'ml')).toBe(9);

      conflictsSpy.getActiveTasks.calls.reset();
      component.openFullSplit(pair);
      component.onFullSplitDone('Listo.');
      expect(component.getDisplayStock(pair, 'ml')).toBe(5, 'vuelve a la foto del catálogo');
      expect(conflictsSpy.getActiveTasks).toHaveBeenCalled();
    });

    it('al repartir, muestra lo guardado (Full y los dos canales) hasta que el catálogo lo confirma', async () => {
      const reserve = (full: number, shared: number, tn: number) => ({
        key: 'ml:MLA9', productName: 'Repuesto', sku: 'SKU2', fullSku: 'SKU2-FULL', name: null, mlMarked: false,
        full: { itemId: 'MLA9', variationId: null, stock: full },
        normal: { itemId: 'MLA2', variationId: 'V1', stock: shared },
        tn: { productId: 2, variantId: 22, stock: tn },
      });
      const hub = jasmine.createSpyObj('HubProductsService', ['listFullReserves', 'splitFull']);
      hub.listFullReserves.and.resolveTo({ reserves: [reserve(12, 5, 3)] });
      TestBed.overrideProvider(HubProductsService, { useValue: hub });
      await createAndLoad();
      await fixture.whenStable();
      const pair = component.analysis()!.matched.find((p) => p.sku === 'SKU2' || p.ml.sku === 'SKU2')!;

      // TN ya cambió (4) y ML todavía no: sin el reparto esperado se vería "Stock distinto" y Full 12.
      const after = buildAnalysis();
      const p2 = after.matched.find((p) => p.sku === 'SKU2' || p.ml.sku === 'SKU2')!;
      p2.tn.stock = 4;
      conflictsSpy.getAnalysisPromise.and.returnValue(Promise.resolve(after));
      hub.listFullReserves.and.resolveTo({ reserves: [reserve(12, 5, 4)] });
      component.onFullSplitApplied([{ sku: 'SKU2', full: 8, shared: 4 }]);
      component.onFullSplitDone('Listo.');
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 20));
        fixture.detectChanges();
        await fixture.whenStable();
      }
      expect(component.analysis()!.matched.find((p) => p.sku === 'SKU2' || p.ml.sku === 'SKU2')!.tn.stock).toBe(4, 'el catálogo ya trae TN');
      expect(component.getDisplayStock(pair, 'ml')).toBe(4);
      expect(component.getDisplayStock(pair, 'tn')).toBe(4);
      expect(component.getPairFull(pair)?.full.stock).toBe(8);
      expect(component.fullExpected().has('SKU2')).toBeTrue();

      // ML aplicó las dos publis: el catálogo lo confirma y se suelta.
      const applied = buildAnalysis();
      const p3 = applied.matched.find((p) => p.sku === 'SKU2' || p.ml.sku === 'SKU2')!;
      p3.ml.stock = 4;
      p3.tn.stock = 4;
      conflictsSpy.getAnalysisPromise.and.returnValue(Promise.resolve(applied));
      hub.listFullReserves.and.resolveTo({ reserves: [reserve(8, 4, 4)] });
      component.onFullSplitDone('Listo.');
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 20));
        fixture.detectChanges();
        await fixture.whenStable();
      }
      expect(component.fullExpected().has('SKU2')).toBeFalse();
      expect(component.getPairFull(pair)?.full.stock).toBe(8);
      fixture.destroy();
    });
  });

  describe('input "Sincronizar stock en ambos"', () => {
    it('sigue al catálogo cuando el stock cambia, salvo que la usuaria haya escrito otro número', async () => {
      await createAndLoad();
      const [a, b] = component.analysis()!.matched;
      const before = component.getPairPrices(a).syncStock;
      component.getPairPrices(b).syncStock = 99; // la usuaria lo cambió a mano

      const next = buildAnalysis();
      next.matched = next.matched.map((p) => ({ ...p, ml: { ...p.ml, stock: (p.ml.stock ?? 0) + 20 }, tn: { ...p.tn, stock: (p.tn.stock ?? 0) + 20 } }));
      conflictsSpy.getAnalysisPromise.and.returnValue(Promise.resolve(next));
      await component.analysisQuery.refetch();
      // TanStack avisa a los signals en un setTimeout (notifyManager).
      await new Promise((r) => setTimeout(r, 10));
      fixture.detectChanges();
      expect(component.analysis()!.matched[0].ml.stock).toBe(30, 'recargó el catálogo');

      expect(component.getPairPrices(a).syncStock).toBe(before + 20);
      expect(component.getPairPrices(b).syncStock).toBe(99);
    });
  });

  describe('carga del análisis', () => {
    it('carga el análisis correctamente y expone los pares matcheados', async () => {
      const analysis = buildAnalysis();
      await createAndLoad(analysis);

      expect(component.loading()).toBeFalse();
      expect(component.error()).toBeNull();
      expect(component.analysis()).toEqual(analysis);
      expect(component.analysis()!.matched.length).toBe(3);
      expect(component.analysis()!.stockSummary).toEqual(analysis.stockSummary);
    });

    it('expone un mensaje de error cuando falla la carga del análisis', async () => {
      conflictsSpy.getAnalysisPromise.and.returnValue(Promise.reject({ message: 'Network error' }));
      fixture = TestBed.createComponent(PrecioStockComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(component.error()).toBe('Network error');
      expect(component.analysis()).toBeNull();
    });

    it('usa el mensaje por defecto cuando el error no trae detalle', async () => {
      conflictsSpy.getAnalysisPromise.and.returnValue(Promise.reject({}));
      fixture = TestBed.createComponent(PrecioStockComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(component.error()).toBe('Error al cargar.');
    });
  });

  describe('filtros (proveedor / alerta / pack)', () => {
    it('manda los filtros al backend y vuelve a la página 1', async () => {
      await createAndLoad(buildAnalysis({ paging: { page: 1, limit: 25, total: 60, pages: 3 } }));
      component.goToPage(2);
      conflictsSpy.getAnalysisPromise.calls.reset();

      component.onFiltersChange({ stock: 'mismatch', supplier: 'none', alert: 'without', pack: 'with' });
      fixture.detectChanges();
      await new Promise((r) => setTimeout(r));
      fixture.detectChanges();

      expect(component.currentPage()).toBe(1);
      const opts = conflictsSpy.getAnalysisPromise.calls.mostRecent().args[0]!;
      expect(opts).toEqual(jasmine.objectContaining({ page: 1, filter: 'mismatch', supplier: 'none', alert: 'without', pack: 'with' }));
    });

    it('sin filtros no manda supplier/alert/pack', async () => {
      await createAndLoad();
      const opts = conflictsSpy.getAnalysisPromise.calls.mostRecent().args[0]!;
      expect(opts.supplier).toBeUndefined();
      expect(opts.alert).toBeUndefined();
      expect(opts.pack).toBeUndefined();
    });

    it('el panel muestra los conteos de stock y los botones de filtro', async () => {
      await createAndLoad();
      const el: HTMLElement = fixture.nativeElement;
      expect(el.querySelector('zc-product-filters zc-search-bar')).not.toBeNull();
      expect(el.querySelector('zc-product-filters .sseg')?.textContent).toContain('Stock distinto');
      expect(el.textContent).toContain('Proveedor');
    });
  });

  describe('filtros en la URL', () => {
    it('restaura pestaña, búsqueda, filtros y página desde la URL', async () => {
      await TestBed.inject(Router).navigateByUrl('/?tab=packs&q=agenda&stock=no-stock&proveedor=none&alerta=with&pack=without&pagina=3');
      await createAndLoad(buildAnalysis({ paging: { page: 3, limit: 25, total: 80, pages: 4 } }));

      expect(component.activeSubTab()).toBe('packs');
      expect(component.searchQuery()).toBe('agenda');
      expect(component.filters()).toEqual({ stock: 'no-stock', supplier: 'none', alert: 'with', pack: 'without' });
      expect(component.currentPage()).toBe(3);
      expect(conflictsSpy.getAnalysisPromise).toHaveBeenCalledWith(jasmine.objectContaining({
        page: 3, filter: 'no-stock', search: 'agenda', supplier: 'none', alert: 'with', pack: 'without',
      }));
    });

    it('ignora valores inválidos de la URL', async () => {
      await TestBed.inject(Router).navigateByUrl('/?stock=cualquiera&alerta=x&pagina=-2');
      await createAndLoad();

      expect(component.filters()).toEqual({ stock: 'all', supplier: '', alert: 'all', pack: 'all' });
      expect(component.currentPage()).toBe(1);
    });

    it('escribe los filtros en la URL y saca los que vuelven al default', async () => {
      const router = TestBed.inject(Router);
      await createAndLoad();

      component.onFiltersChange({ stock: 'mismatch', supplier: 'bic', alert: 'without', pack: 'all' });
      fixture.detectChanges();
      await new Promise((r) => setTimeout(r, 10));
      expect(router.url).toBe('/?stock=mismatch&proveedor=bic&alerta=without');

      component.onFiltersChange({ stock: 'all', supplier: '', alert: 'all', pack: 'all' });
      fixture.detectChanges();
      await new Promise((r) => setTimeout(r, 10));
      expect(router.url).toBe('/');
    });
  });

  describe('paginación', () => {
    beforeEach(async () => {
      await createAndLoad(buildAnalysis({ paging: { page: 1, limit: 25, total: 75, pages: 3 } }));
    });

    it('goToPage avanza de página dentro de los límites', () => {
      expect(component.currentPage()).toBe(1);
      component.goToPage(2);
      expect(component.currentPage()).toBe(2);
    });

    it('goToPage ignora números de página menores a 1', () => {
      component.goToPage(2);
      component.goToPage(0);
      expect(component.currentPage()).toBe(2);
    });

    it('goToPage ignora números de página mayores al total', () => {
      component.goToPage(2);
      component.goToPage(10);
      expect(component.currentPage()).toBe(2);
    });
  });

  describe('colapsar y expandir pares', () => {
    beforeEach(async () => {
      await createAndLoad();
    });

    it('togglePair colapsa y luego expande un par individual', () => {
      const pair = component.analysis()!.matched[0];
      expect(component.isPairCollapsed(pair)).toBeFalse();

      component.togglePair(pair);
      expect(component.isPairCollapsed(pair)).toBeTrue();

      component.togglePair(pair);
      expect(component.isPairCollapsed(pair)).toBeFalse();
    });

    it('toggleAll colapsa todos los pares y, si ya estaban todos colapsados, los expande', () => {
      expect(component.allCollapsed()).toBeFalse();

      component.toggleAll();
      expect(component.allCollapsed()).toBeTrue();
      component.analysis()!.matched.forEach(p => expect(component.isPairCollapsed(p)).toBeTrue());

      component.toggleAll();
      expect(component.allCollapsed()).toBeFalse();
      component.analysis()!.matched.forEach(p => expect(component.isPairCollapsed(p)).toBeFalse());
    });

    it('allCollapsed() es false cuando no hay pares en la página actual', async () => {
      await createAndLoad(buildAnalysis({ matched: [] }));
      expect(component.allCollapsed()).toBeFalse();
    });
  });

  describe('refreshAnalysis', () => {
    it('limpia los overrides locales y fuerza un refresh del análisis', async () => {
      await createAndLoad();
      const pair = component.analysis()!.matched[0];
      component.syncStock(pair);
      expect(component.localOverrides().size).toBeGreaterThan(0);

      component.refreshAnalysis();

      expect(component.localOverrides().size).toBe(0);
      expect(conflictsSpy.forceRefresh).toHaveBeenCalled();
    });
  });

  describe('updatePrices', () => {
    beforeEach(async () => {
      await createAndLoad();
    });

    it('rechaza la actualización si ambos precios son <= 0', () => {
      const pair = component.analysis()!.matched[0];
      component.pairPrices.set(getPairId(pair), { priceML: 0, priceTN: 0, syncStock: 0 });

      component.updatePrices(pair);

      expect(component.saveError).toBe('Ingresá al menos un precio mayor a 0.');
      expect(conflictsSpy.updatePricesAndStock).not.toHaveBeenCalled();
    });

    it('actualiza directamente cuando el par no tiene variación (sin pedir confirmación)', () => {
      const pair = component.analysis()!.matched[0]; // sin variationId
      component.pairPrices.set(getPairId(pair), { priceML: 150, priceTN: 120, syncStock: 5 });

      component.updatePrices(pair);

      expect(component.confirmPriceAllML()).toBeNull();
      expect(component.confirmPriceAllTN()).toBeNull();
      expect(conflictsSpy.updatePricesAndStock).toHaveBeenCalledWith(
        jasmine.objectContaining({ itemId: pair.ml.itemId, priceML: 150, priceTN: 120 })
      );
      expect(component.isPairPending(pair)).toBeFalse();
      expect(conflictsSpy.updatePairInCache).toHaveBeenCalled();
    });

    it('pide confirmación cuando cambia el precio ML de una variación (ítem legacy)', () => {
      const pair = component.analysis()!.matched.find(p => p.ml.variationId === 'V1')!;
      component.pairPrices.set(getPairId(pair), { priceML: 70, priceTN: 50, syncStock: 3 });

      component.updatePrices(pair);

      expect(component.confirmPriceAllML()).toEqual({ pair, priceML: 70, priceTN: 50, priceTNChanged: false });
      expect(conflictsSpy.updatePricesAndStock).not.toHaveBeenCalled();
    });

    it('cancelApplyPriceToAllML descarta la confirmación sin llamar al backend', () => {
      const pair = component.analysis()!.matched.find(p => p.ml.variationId === 'V1')!;
      component.pairPrices.set(getPairId(pair), { priceML: 70, priceTN: 50, syncStock: 3 });
      component.updatePrices(pair);
      expect(component.confirmPriceAllML()).not.toBeNull();

      component.cancelApplyPriceToAllML();

      expect(component.confirmPriceAllML()).toBeNull();
      expect(conflictsSpy.updatePricesAndStock).not.toHaveBeenCalled();
    });

    it('confirmApplyPriceToAllML no hace nada si no hay una confirmación pendiente', () => {
      expect(component.confirmPriceAllML()).toBeNull();

      component.confirmApplyPriceToAllML();

      expect(conflictsSpy.updatePricesAndStock).not.toHaveBeenCalled();
    });

    it('getPairPrices calcula defaults (precios actuales y stock mínimo) para un par sin precargar', () => {
      const pair = component.analysis()!.matched.find(p => p.ml.variationId === 'V1')!;
      // Fuerza el camino "no precargado": initPairPrices ya lo pobló en el effect del
      // constructor, así que lo removemos explícitamente para ejercitar el branch `if (!p)`.
      component.pairPrices.delete(getPairId(pair));

      const prices = component.getPairPrices(pair);

      expect(prices).toEqual({ priceML: pair.ml.price!, priceTN: pair.tn.price!, syncStock: Math.min(pair.ml.stock!, pair.tn.stock!) });
      expect(component.pairPrices.get(getPairId(pair))).toEqual(prices);
    });

    it('confirmApplyPriceToAllML aplica el precio a todas las variaciones del mismo ítem', () => {
      const pairs = component.analysis()!.matched;
      const pair2a = pairs.find(p => p.ml.variationId === 'V1')!;
      const pair2b = pairs.find(p => p.ml.variationId === 'V2')!;
      component.pairPrices.set(getPairId(pair2a), { priceML: 70, priceTN: 50, syncStock: 3 });
      component.updatePrices(pair2a);
      expect(component.confirmPriceAllML()).not.toBeNull();

      const response$ = new Subject<{ ok: boolean; ml: boolean; tn: boolean; mlTaskId?: number }>();
      conflictsSpy.updatePricesAndStock.and.returnValue(response$.asObservable());

      component.confirmApplyPriceToAllML();

      expect(component.confirmPriceAllML()).toBeNull();
      // Ambas variaciones del mismo itemId quedan bloqueadas mientras se aplica el precio.
      expect(component.isPairPending(pair2a)).toBeTrue();
      expect(component.isPairPending(pair2b)).toBeTrue();

      response$.next({ ok: true, ml: true, tn: true });
      response$.complete();

      expect(component.isPairPending(pair2a)).toBeFalse();
      expect(component.isPairPending(pair2b)).toBeFalse();
      expect(conflictsSpy.updateItemVariationsPriceInCache).toHaveBeenCalledWith('MLA2', 70, jasmine.anything());
    });

    it('setea un error en el par cuando el backend rechaza la actualización de precios', () => {
      const pair = component.analysis()!.matched[0];
      component.pairPrices.set(getPairId(pair), { priceML: 200, priceTN: 150, syncStock: 5 });
      conflictsSpy.updatePricesAndStock.and.returnValue(throwError(() => ({ error: { error: 'ml rechazo' } })));

      component.updatePrices(pair);

      expect(component.getPairError(pair)).toBe('ml rechazo');
      expect(component.isPairPending(pair)).toBeFalse();
    });
  });

  describe('updatePrices - Tienda Nube (variantes hermanas)', () => {
    it('pide confirmación TN cuando cambia el precio y el producto tiene otras variantes', async () => {
      await createAndLoad(buildTnSiblingsAnalysis());
      const [pairA] = component.analysis()!.matched;
      component.pairPrices.set(getPairId(pairA), { priceML: 100, priceTN: 150, syncStock: 10 });

      component.updatePrices(pairA);

      expect(component.confirmPriceAllTN()).toEqual({ pair: pairA, priceML: 100, priceTN: 150 });
      expect(component.confirmPriceAllML()).toBeNull();
      expect(conflictsSpy.updatePricesAndStock).not.toHaveBeenCalled();
    });

    it('confirmApplyPriceToAllTN aplica el precio a todas las variantes del producto TN', async () => {
      await createAndLoad(buildTnSiblingsAnalysis());
      const [pairA, pairB] = component.analysis()!.matched;
      component.pairPrices.set(getPairId(pairA), { priceML: 100, priceTN: 150, syncStock: 10 });
      component.updatePrices(pairA);
      expect(component.confirmPriceAllTN()).not.toBeNull();

      const response$ = new Subject<{ ok: boolean; ml: boolean; tn: boolean; mlTaskId?: number }>();
      conflictsSpy.updatePricesAndStock.and.returnValue(response$.asObservable());

      component.confirmApplyPriceToAllTN();

      expect(component.confirmPriceAllTN()).toBeNull();
      expect(conflictsSpy.updatePricesAndStock).toHaveBeenCalledWith(
        jasmine.objectContaining({ priceTN: 150, applyTnToAllVariants: true })
      );
      // Ambas variantes del mismo producto TN quedan bloqueadas mientras se aplica el precio.
      expect(component.isPairPending(pairA)).toBeTrue();
      expect(component.isPairPending(pairB)).toBeTrue();

      response$.next({ ok: true, ml: true, tn: true });
      response$.complete();

      expect(component.isPairPending(pairA)).toBeFalse();
      expect(component.isPairPending(pairB)).toBeFalse();
      expect(conflictsSpy.updateProductVariantsPriceInCache).toHaveBeenCalledWith(10, 150, jasmine.anything());
    });

    it('applyPriceOnlyThisVariantTN aplica el precio solo a la variante editada', async () => {
      await createAndLoad(buildTnSiblingsAnalysis());
      const [pairA, pairB] = component.analysis()!.matched;
      component.pairPrices.set(getPairId(pairA), { priceML: 100, priceTN: 150, syncStock: 10 });
      component.updatePrices(pairA);
      expect(component.confirmPriceAllTN()).not.toBeNull();

      component.applyPriceOnlyThisVariantTN();

      expect(component.confirmPriceAllTN()).toBeNull();
      expect(conflictsSpy.updatePricesAndStock).toHaveBeenCalledWith(
        jasmine.objectContaining({ priceTN: 150, applyTnToAllVariants: false })
      );
      expect(component.isPairPending(pairB)).toBeFalse();
      expect(conflictsSpy.updateProductVariantsPriceInCache).not.toHaveBeenCalled();
    });

    it('confirmApplyPriceToAllTN no hace nada si no hay una confirmación pendiente', async () => {
      await createAndLoad(buildTnSiblingsAnalysis());
      expect(component.confirmPriceAllTN()).toBeNull();

      component.confirmApplyPriceToAllTN();

      expect(conflictsSpy.updatePricesAndStock).not.toHaveBeenCalled();
    });
  });

  describe('updatePrices - ML y TN cambian a la vez (dos modales encadenados)', () => {
    it('muestra primero el modal de ML y, tras confirmarlo, el de TN si también cambió ese precio', async () => {
      await createAndLoad(buildBothModalsAnalysis());
      const [pairA] = component.analysis()!.matched;
      component.pairPrices.set(getPairId(pairA), { priceML: 70, priceTN: 150, syncStock: 10 });

      component.updatePrices(pairA);

      // Primero pide confirmar Mercado Libre; Tienda Nube todavía no se preguntó.
      expect(component.confirmPriceAllML()).toEqual({ pair: pairA, priceML: 70, priceTN: 150, priceTNChanged: true });
      expect(component.confirmPriceAllTN()).toBeNull();
      expect(conflictsSpy.updatePricesAndStock).not.toHaveBeenCalled();

      component.confirmApplyPriceToAllML();

      // Al confirmar ML, recién ahí aparece el modal de Tienda Nube.
      expect(component.confirmPriceAllML()).toBeNull();
      expect(component.confirmPriceAllTN()).toEqual({ pair: pairA, priceML: 70, priceTN: 150 });
      expect(conflictsSpy.updatePricesAndStock).not.toHaveBeenCalled();
    });

    it('al confirmar ambos modales, bloquea y propaga las hermanas ML y TN de forma independiente', async () => {
      await createAndLoad(buildBothModalsAnalysis());
      const [pairA, pairB, pairC] = component.analysis()!.matched;
      component.pairPrices.set(getPairId(pairA), { priceML: 70, priceTN: 150, syncStock: 10 });

      const response$ = new Subject<{ ok: boolean; ml: boolean; tn: boolean; mlTaskId?: number }>();
      conflictsSpy.updatePricesAndStock.and.returnValue(response$.asObservable());

      component.updatePrices(pairA);
      component.confirmApplyPriceToAllML();
      component.confirmApplyPriceToAllTN();

      expect(conflictsSpy.updatePricesAndStock).toHaveBeenCalledWith(
        jasmine.objectContaining({ priceML: 70, priceTN: 150, applyTnToAllVariants: true })
      );
      // pairB (hermana ML) y pairC (hermana TN) quedan bloqueadas, cada una por su propio canal.
      expect(component.isPairPending(pairA)).toBeTrue();
      expect(component.isPairPending(pairB)).toBeTrue();
      expect(component.isPairPending(pairC)).toBeTrue();

      response$.next({ ok: true, ml: true, tn: true });
      response$.complete();

      expect(component.isPairPending(pairA)).toBeFalse();
      expect(component.isPairPending(pairB)).toBeFalse();
      expect(component.isPairPending(pairC)).toBeFalse();
      expect(conflictsSpy.updateItemVariationsPriceInCache).toHaveBeenCalledWith('MLA20', 70, jasmine.anything());
      expect(conflictsSpy.updateProductVariantsPriceInCache).toHaveBeenCalledWith(20, 150, jasmine.anything());
    });

    it('si se cancela el modal de ML, no se llega a preguntar por Tienda Nube ni se envía nada', async () => {
      await createAndLoad(buildBothModalsAnalysis());
      const [pairA] = component.analysis()!.matched;
      component.pairPrices.set(getPairId(pairA), { priceML: 70, priceTN: 150, syncStock: 10 });

      component.updatePrices(pairA);
      component.cancelApplyPriceToAllML();

      expect(component.confirmPriceAllML()).toBeNull();
      expect(component.confirmPriceAllTN()).toBeNull();
      expect(conflictsSpy.updatePricesAndStock).not.toHaveBeenCalled();
    });
  });

  describe('syncStock', () => {
    beforeEach(async () => {
      await createAndLoad();
    });

    it('sincroniza el stock y refleja el nuevo valor en el override local', () => {
      const pair = component.analysis()!.matched[0];
      const expectedStock = component.getPairPrices(pair).syncStock;

      component.syncStock(pair);

      expect(conflictsSpy.updatePricesAndStock).toHaveBeenCalledWith(
        jasmine.objectContaining({ stockML: expectedStock, stockTN: expectedStock })
      );
      expect(component.getDisplayStock(pair, 'ml')).toBe(expectedStock);
      expect(component.getDisplayStock(pair, 'tn')).toBe(expectedStock);
      expect(conflictsSpy.updatePairInCache).toHaveBeenCalled();
      expect(component.isPairPending(pair)).toBeFalse();
    });

    it('setea saveError cuando falla la sincronización de stock', () => {
      const pair = component.analysis()!.matched[0];
      conflictsSpy.updatePricesAndStock.and.returnValue(throwError(() => ({ message: 'fallo de red' })));

      component.syncStock(pair);

      expect(component.saveError).toBe('fallo de red');
      expect(component.isPairPending(pair)).toBeFalse();
    });
  });

  describe('pollMlTask (polling de actualización de precio en ML)', () => {
    it('cuando la tarea ML termina en done, aplica el precio y libera el pending', fakeAsync(() => {
      conflictsSpy.getAnalysisPromise.and.returnValue(Promise.resolve(buildAnalysis()));
      fixture = TestBed.createComponent(PrecioStockComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
      tick();
      fixture.detectChanges();

      const pair = component.analysis()!.matched[0];
      component.pairPrices.set(getPairId(pair), { priceML: 130, priceTN: 100, syncStock: 5 });
      conflictsSpy.updatePricesAndStock.and.returnValue(of({ ok: true, ml: true, tn: true, mlTaskId: 42 }));
      conflictsSpy.getTaskStatus.and.returnValues(
        of({ id: 42, status: 'pending' }),
        of({ id: 42, status: 'done' })
      );

      component.updatePrices(pair);
      expect(component.isPairPending(pair)).toBeTrue();

      tick(1500); // primer tick del timer -> todavía "pending"
      expect(component.isPairPending(pair)).toBeTrue();

      tick(2000); // segundo tick -> "done"
      expect(component.isPairPending(pair)).toBeFalse();
      expect(conflictsSpy.updatePairInCache).toHaveBeenCalled();

      flush();
    }));

    it('cuando la tarea ML falla, setea el error del par y libera el pending', fakeAsync(() => {
      conflictsSpy.getAnalysisPromise.and.returnValue(Promise.resolve(buildAnalysis()));
      fixture = TestBed.createComponent(PrecioStockComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
      tick();
      fixture.detectChanges();

      const pair = component.analysis()!.matched[0];
      component.pairPrices.set(getPairId(pair), { priceML: 130, priceTN: 100, syncStock: 5 });
      conflictsSpy.updatePricesAndStock.and.returnValue(of({ ok: true, ml: true, tn: true, mlTaskId: 99 }));
      conflictsSpy.getTaskStatus.and.returnValue(of({ id: 99, status: 'failed', lastError: 'ML devolvió 400' }));

      component.updatePrices(pair);
      tick(1500);

      expect(component.isPairPending(pair)).toBeFalse();
      expect(component.getPairError(pair)).toBe('ML devolvió 400');

      flush();
    }));

    it('cuando falla la consulta de estado de la tarea (error de red), libera el pending y setea un error genérico', fakeAsync(() => {
      conflictsSpy.getAnalysisPromise.and.returnValue(Promise.resolve(buildAnalysis()));
      fixture = TestBed.createComponent(PrecioStockComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
      tick();
      fixture.detectChanges();

      const pair = component.analysis()!.matched[0];
      component.pairPrices.set(getPairId(pair), { priceML: 130, priceTN: 100, syncStock: 5 });
      conflictsSpy.updatePricesAndStock.and.returnValue(of({ ok: true, ml: true, tn: true, mlTaskId: 77 }));
      conflictsSpy.getTaskStatus.and.returnValue(throwError(() => ({ message: 'network down' })));

      component.updatePrices(pair);
      tick(1500);

      expect(component.isPairPending(pair)).toBeFalse();
      expect(component.getPairError(pair)).toBe('No se pudo verificar el estado de la actualización en ML.');

      flush();
    }));
  });

  /**
   * El bug que motivó esto: al navegar fuera de la pantalla se pierde el estado local de "guardando",
   * así que al volver una fila que solo estaba esperando al worker se mostraba como "Stock distinto".
   * Estos tests cubren que el estado venga del servidor, que es lo que sobrevive a la navegación.
   */
  describe('cambios de stock en cola (estado del servidor)', () => {
    /** pair2a del fixture: MLA2/V1, con stock distinto entre canales (5 vs 3). */
    const pairEnCola = () => buildAnalysis().matched[1];

    it('marca el par como en cola cuando el servidor tiene una tarea de stock para su ítem/variación', async () => {
      conflictsSpy.getActiveTasks.and.returnValue(
        of({ tasks: [{ kind: 'stock_ml_set', itemId: 'MLA2', variationId: 'V1' }] })
      );
      await createAndLoad();

      expect(component.isPairStockQueued(pairEnCola())).toBeTrue();
    });

    it('no marca los demás pares: la tarea es de un ítem/variación puntual', async () => {
      conflictsSpy.getActiveTasks.and.returnValue(
        of({ tasks: [{ kind: 'stock_ml_set', itemId: 'MLA2', variationId: 'V1' }] })
      );
      await createAndLoad();

      const otraVariacion = buildAnalysis().matched[2]; // MLA2/V2: mismo ítem, otra variación
      expect(component.isPairStockQueued(otraVariacion)).toBeFalse();
      expect(component.isPairStockQueued(buildAnalysis().matched[0])).toBeFalse();
    });

    it('una tarea de PRECIO en vuelo no marca el par: no explica que los stocks difieran', async () => {
      conflictsSpy.getActiveTasks.and.returnValue(
        of({ tasks: [{ kind: 'price_ml', itemId: 'MLA2', variationId: 'V1' }] })
      );
      await createAndLoad();

      expect(component.isPairStockQueued(pairEnCola())).toBeFalse();
    });

    it('sin tareas en vuelo no hay ningún par en cola', async () => {
      conflictsSpy.getActiveTasks.and.returnValue(of({ tasks: [] }));
      await createAndLoad();

      expect(component.isPairStockQueued(pairEnCola())).toBeFalse();
    });
  });

  describe('historial de stock por producto', () => {
    it('openHistory() abre el diálogo con el SKU del par', async () => {
      await createAndLoad();
      expect(component.historySku()).toBeNull();

      component.openHistory(buildAnalysis().matched[1]);

      expect(component.historySku()).toBe('SKU2');
    });

    it('openHistory() no abre nada si el par no tiene SKU en ningún canal', async () => {
      await createAndLoad();

      component.openHistory({
        ml: makeMlRow({ sku: null, hasSku: false }),
        tn: makeTnRow({ sku: null, hasSku: false }),
      });

      expect(component.historySku()).toBeNull();
    });
  });

  describe('selección para asignar proveedor a varios', () => {
    it('tildar productos y "Seleccionar página" arma la selección por SKU', async () => {
      await createAndLoad();
      const [p1, p2a] = buildAnalysis().matched;

      component.toggleSelected(p1);
      component.toggleSelected(p2a);
      expect([...component.selectedSkus()]).toEqual(['SKU1', 'SKU2']);
      expect(component.allPageSelected()).toBeFalse();

      component.togglePageSelection();
      expect(component.allPageSelected()).toBeTrue();
      expect(component.selectedSkus().size).toBe(3);

      component.togglePageSelection();
      expect(component.selectedSkus().size).toBe(0);
    });

    it('muestra la barra con el conteo y abre el diálogo en modo masivo', async () => {
      await createAndLoad();
      const el: HTMLElement = fixture.nativeElement;
      expect(el.querySelectorAll('.pair-check').length).toBe(3);
      expect(el.querySelector('.selection-count')).toBeNull();

      (el.querySelector('.pair-check') as HTMLInputElement).click();
      fixture.detectChanges();
      expect(el.querySelector('.selection-count')?.textContent).toContain('1 seleccionado');
      expect(component.bulkSupplierNote()).toBe('1 producto seleccionado.');

      (el.querySelector('.selection-bar .zc-btn') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(component.bulkSupplierOpen()).toBeTrue();
      expect(el.querySelector('zc-product-supplier-dialog')).not.toBeNull();

      component.clearSelection();
      expect(component.selectedSkus().size).toBe(0);
    });
  });

  describe('alerta de stock desde Productos', () => {
    const rule = { sku: 'SKU1', threshold: 7, productLabel: 'Cuaderno A4', state: 'ok', mutedUntil: null, stockMl: 10, stockTn: 10, stockEffective: 10, pack: null };
    let alerts: jasmine.SpyObj<AlertsService>;
    const el = (): HTMLElement => fixture.nativeElement;
    const sheetButton = (text: string) =>
      Array.from(el().querySelectorAll('zc-threshold-sheet button')).find((b) => b.textContent?.includes(text)) as HTMLButtonElement;

    beforeEach(() => {
      alerts = jasmine.createSpyObj<AlertsService>('AlertsService', ['getRulesPromise', 'saveRule', 'deleteRule', 'muteRule']);
      alerts.getRulesPromise.and.resolveTo({ rules: [rule] } as never);
      alerts.saveRule.and.resolveTo();
      alerts.deleteRule.and.resolveTo();
      TestBed.overrideProvider(AlertsService, { useValue: alerts });
    });

    /** Como en los otros specs: tras cambiar una query, `whenStable()` puede no resolver. */
    const settle = () => new Promise((r) => setTimeout(r, 20));

    async function openBell(index: number): Promise<void> {
      (el().querySelectorAll('zc-pair-card .icon-btn .ti-bell')[index].parentElement as HTMLButtonElement).click();
      await settle();
      fixture.detectChanges();
    }

    it('la campanita abre el modal con el umbral de la regla y se puede quitar', async () => {
      await createAndLoad();
      await openBell(0);
      expect(component.alertTarget()).toEqual(jasmine.objectContaining({ sku: 'SKU1', threshold: 7 }));

      sheetButton('Quitar').click();
      fixture.detectChanges();
      expect(alerts.deleteRule).not.toHaveBeenCalled(); // primero pide confirmar
      sheetButton('¿Quitar la alerta?').click();
      await settle();
      fixture.detectChanges();
      expect(alerts.deleteRule).toHaveBeenCalledWith('SKU1');
      expect(el().querySelector('zc-threshold-sheet')).toBeNull();
    });

    it('sin regla ofrece crearla', async () => {
      await createAndLoad();
      await openBell(1);
      expect(component.alertTarget()?.threshold).toBeNull();
      sheetButton('Crear alerta').click();
      await settle();
      expect(alerts.saveRule).toHaveBeenCalledWith('SKU2', 3, jasmine.any(String));
    });

    it('si no se pueden leer las reglas avisa en vez de ofrecer crear', async () => {
      alerts.getRulesPromise.and.rejectWith(new Error('red'));
      await createAndLoad();
      await openBell(0);
      expect(component.alertTarget()).toBeNull();
      expect(component.getPairError(component.analysis()!.matched[0])).toContain('No se pudieron cargar las alertas');
    });

    it('con el filtro de alerta puesto vuelve a pedir la lista al cambiar una', async () => {
      await createAndLoad();
      const calls = () => conflictsSpy.getAnalysisPromise.calls.count();
      let before = calls();
      component.onAlertChanged();
      await settle();
      expect(calls()).toBe(before);

      component.alertFilter.set('with');
      fixture.detectChanges();
      await settle();
      before = calls();
      component.onAlertChanged();
      await settle();
      expect(calls()).toBe(before + 1);
    });

    it('en el celular se abre desde la hoja del producto, que se cierra', async () => {
      phone = true;
      await createAndLoad();
      (el().querySelector('zc-pair-row .pr-main') as HTMLButtonElement).click();
      fixture.detectChanges();
      (Array.from(el().querySelectorAll('zc-pair-sheet .ps-links button')).find((b) => b.textContent?.includes('Alerta de stock')) as HTMLButtonElement).click();
      await settle();
      fixture.detectChanges();
      expect(el().querySelector('zc-pair-sheet')).toBeNull();
      expect(el().querySelector('zc-threshold-sheet')).not.toBeNull();
    });
  });

  describe('en el celular (fila + hoja)', () => {
    beforeEach(() => (phone = true));

    const el = (): HTMLElement => fixture.nativeElement;

    it('cambia las tarjetas por filas compactas y saca el título y la explicación', async () => {
      await createAndLoad();
      expect(el().querySelectorAll('zc-pair-row').length).toBe(3);
      expect(el().querySelector('zc-pair-card')).toBeNull();
      expect(el().querySelector('.page-header')).toBeNull();
      expect(el().querySelector('zc-phone-filters')).not.toBeNull();
      expect(el().querySelector('zc-product-filters')).toBeNull();
    });

    it('la fila marca el stock distinto con los dos números', async () => {
      await createAndLoad();
      const rows = el().querySelectorAll('zc-pair-row');
      expect(rows[0].textContent).toContain('en los dos');
      expect(rows[1].querySelector('.pr-row')!.classList).toContain('diff');
      expect(rows[1].textContent).toContain('distinto');
    });

    it('tocar una fila abre la hoja; Sincronizar deja los dos en el número elegido y la cierra', async () => {
      await createAndLoad();
      (el().querySelectorAll('zc-pair-row .pr-main')[1] as HTMLButtonElement).click();
      fixture.detectChanges();
      const sheet = el().querySelector('zc-pair-sheet')!;
      expect(sheet).not.toBeNull();
      expect(sheet.textContent).toContain('SKU SKU2');

      (sheet.querySelector('[aria-label="Uno más"]') as HTMLButtonElement).click();
      fixture.detectChanges();
      const sync = Array.from(sheet.querySelectorAll('button')).find((b) => b.textContent?.includes('Sincronizar stock')) as HTMLButtonElement;
      sync.click();
      fixture.detectChanges();

      // Arranca en el stock de ML (5) y se le sumó uno.
      expect(conflictsSpy.updatePricesAndStock).toHaveBeenCalledWith(jasmine.objectContaining({ stockML: 6, stockTN: 6, itemId: 'MLA2' }));
      expect(el().querySelector('zc-pair-sheet')).toBeNull();
    });

    it('desde la hoja se abre el historial (y la hoja se cierra)', async () => {
      await createAndLoad();
      (el().querySelector('zc-pair-row .pr-main') as HTMLButtonElement).click();
      fixture.detectChanges();
      const hist = Array.from(el().querySelectorAll('zc-pair-sheet button')).find((b) => b.textContent?.includes('Historial')) as HTMLButtonElement;
      hist.click();
      fixture.detectChanges();
      expect(component.historySku()).toBe('SKU1');
      expect(component.phoneOpenId()).toBeNull();
    });

    it('los tildes aparecen con "Seleccionar" y "Listo" limpia la selección', async () => {
      await createAndLoad();
      expect(el().querySelector('.pr-check')).toBeNull();
      component.togglePhoneSelecting();
      fixture.detectChanges();
      (el().querySelector('.pr-check') as HTMLInputElement).click();
      fixture.detectChanges();
      expect(component.selectedSkus().has('SKU1')).toBeTrue();
      expect(el().querySelector('.bulk-bar-phone')).not.toBeNull();

      component.togglePhoneSelecting();
      fixture.detectChanges();
      expect(component.selectedSkus().size).toBe(0);
      expect(el().querySelector('.pr-check')).toBeNull();
    });

    it('el chip "Distinto" filtra por stock distinto', async () => {
      await createAndLoad();
      const chip = Array.from(el().querySelectorAll('zc-phone-filters .pf-chip')).find((b) => b.textContent?.includes('Distinto')) as HTMLButtonElement;
      chip.click();
      expect(component.stockFilter()).toBe('mismatch');
    });

    it('"Filtros" abre la hoja con Proveedor / Alerta / Pack', async () => {
      await createAndLoad();
      const chip = Array.from(el().querySelectorAll('zc-phone-filters .pf-chip')).find((b) => b.textContent?.includes('Filtros')) as HTMLButtonElement;
      chip.click();
      fixture.detectChanges();
      const sinAlerta = Array.from(el().querySelectorAll('zc-phone-filters zc-bottom-sheet .pf-chip')).find((b) => b.textContent?.includes('Sin alerta')) as HTMLButtonElement;
      sinAlerta.click();
      expect(component.alertFilter()).toBe('without');
    });
  });
});
