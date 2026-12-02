import { ComponentFixture, TestBed } from '@angular/core/testing';
import { FullPlan, HubProductsService } from '../../../core/services/hub-products.service';
import { CatalogService } from '../../../core/services/catalog.service';
import { FullSetupDialogComponent } from './full-setup-dialog.component';

const settle = (ms = 10) => new Promise((r) => setTimeout(r, ms));

function plan(): FullPlan {
  return {
    defaultId: 'MLA1',
    hasFull: false,
    publications: [{
      id: 'MLA1', title: 'Mármol A5', format: 'legacy', soldQuantity: 300, itemIds: ['MLA1'],
      variants: [
        { itemId: 'MLA1', variationId: '10', name: 'Rosa', sku: '39000', fullSku: '39000-FULL', stock: 4, tnStock: 4, share: 70, suggestedReserve: 3, why: 'El 70%…', blocked: null },
        { itemId: 'MLA1', variationId: '11', name: 'Lila', sku: '39001', fullSku: '39001-FULL', stock: 7, tnStock: 7, share: null, suggestedReserve: 4, why: 'Sin ventas…', blocked: null },
        { itemId: 'MLA1', variationId: '12', name: 'Verde', sku: null, fullSku: null, stock: 2, tnStock: null, share: null, suggestedReserve: 1, why: '', blocked: 'Sin SKU' },
      ],
    }],
  };
}

describe('FullSetupDialogComponent', () => {
  let fixture: ComponentFixture<FullSetupDialogComponent>;
  let c: FullSetupDialogComponent;
  let hub: jasmine.SpyObj<HubProductsService>;
  let catalog: jasmine.SpyObj<CatalogService>;

  beforeEach(async () => {
    hub = jasmine.createSpyObj('HubProductsService', ['fullPlan', 'startFull', 'fullQuote']);
    hub.fullPlan.and.resolveTo(plan());
    hub.startFull.and.resolveTo({ jobId: 'job1' });
    hub.fullQuote.and.callFake(async (_key, body) => ({
      full: { defaultSize: 'medium' } as never,
      quotes: body.variants.map((v) => ({
        itemId: v.itemId, variationId: v.variationId, sku: v.variationId === '10' ? '39000' : '39001',
        unitCost: 4000, marginPct: 100, units: v.units, days: 30, estimatedDays: true, dailySales: 0.5, size: 'medium',
        extra: { storage: 36, oldStock: 0, pickup: 108, total: 144, avgDays: 15 },
        current: { price: 12000, net: 8785, profit: 4785 },
        target: { price: v.variationId === '10' ? 11250 : 11600, net: 8004, profit: 4004 },
        keepProfit: { price: 12200, net: 8811, profit: 4811 },
        samePrice: { price: 12000, net: 8641, profit: 4641 },
        suggested: 12200,
        oldStockWarning: false,
        jumps: [],
      })),
    }));
    catalog = jasmine.createSpyObj('CatalogService', ['getPublishJob']);
    catalog.getPublishJob.and.resolveTo({
      job: { id: 'job1', draftId: '', channels: 'ml', status: 'done', attempts: 1, lastError: null, createdAt: '', updatedAt: '', finishedAt: '' },
      units: [
        { channel: 'ml', unitKey: 'rename:39000', seq: 2, status: 'ok', externalId: 'MLA1', detail: 'Original → 39000-FULL', updatedAt: '' },
        { channel: 'ml', unitKey: 'copy:39000', seq: 0, status: 'ok', externalId: 'MLA9', detail: null, updatedAt: '' },
      ],
    });
    await TestBed.configureTestingModule({
      imports: [FullSetupDialogComponent],
      providers: [{ provide: HubProductsService, useValue: hub }, { provide: CatalogService, useValue: catalog }],
    }).compileComponents();
    fixture = TestBed.createComponent(FullSetupDialogComponent);
    c = fixture.componentInstance;
    fixture.componentRef.setInput('productKey', 'ml:MLA1');
    fixture.componentRef.setInput('productName', 'Mármol A5');
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();
  });

  it('arranca con la publicación que más vende, la reserva sugerida y lo que no tiene SKU destildado', () => {
    expect(hub.fullPlan).toHaveBeenCalledWith('ml:MLA1');
    const rows = c.rows();
    expect(rows.map((r) => [r.full, r.reserve, r.copy])).toEqual([[true, 3, 1], [true, 4, 3], [false, 0, 2]]);
    const text = fixture.nativeElement.textContent;
    expect(text).toContain('39000-FULL');
    expect(text).toContain('Sin SKU');
  });

  it('la reserva se acota al stock y destildar deja la variante entera en la copia', () => {
    c.setReserve('MLA1:10', 9, 4);
    expect(c.rows()[0].reserve).toBe(4);
    c.setReserve('MLA1:10', -2, 4);
    expect(c.rows()[0].reserve).toBe(0);
    c.toggle('MLA1:11');
    expect(c.rows()[1]).toEqual(jasmine.objectContaining({ full: false, reserve: 0, copy: 7 }));
  });

  it('sin nada tildado no deja seguir', () => {
    c.toggle('MLA1:10');
    c.toggle('MLA1:11');
    expect(c.canContinue()).toBeFalse();
  });

  it('confirmar manda lo elegido, muestra el progreso en orden y avisa al terminar', async () => {
    const finished = jasmine.createSpy('finished');
    c.finished.subscribe(finished);
    c.toggle('MLA1:11');
    c.step.set('review');
    await c.start();
    await settle();
    fixture.detectChanges();
    expect(hub.startFull).toHaveBeenCalledWith('ml:MLA1', {
      publicationId: 'MLA1',
      variants: [
        { itemId: 'MLA1', variationId: '10', full: true, reserve: 3 },
        { itemId: 'MLA1', variationId: '11', full: false, reserve: 0 },
        { itemId: 'MLA1', variationId: '12', full: false, reserve: 0 },
      ],
      prices: [],
    });
    expect(c.units().map((u) => u.unitKey)).toEqual(['copy:39000', 'rename:39000']);
    expect(finished).toHaveBeenCalled();
    const text = fixture.nativeElement.textContent;
    expect(text).toContain('Crear la publicación normal (39000)');
    expect(text).toContain('Renombrar la original a 39000-FULL');
    expect(text).toContain('Listo');
  });

  it('paso Precio Full: cotiza con la reserva como unidades, muestra la comparación y manda el precio del ítem', async () => {
    c.goToPrice();
    await settle();
    fixture.detectChanges();
    const body = hub.fullQuote.calls.mostRecent().args[1];
    expect(body.variants.map((v) => [v.variationId, v.units])).toEqual([['10', 3], ['11', 4]]);
    const text = fixture.nativeElement.textContent;
    expect(text).toContain('Full con tu ganancia (100%)');
    expect(text).toContain('Full ganando lo mismo que hoy');
    expect(text).toContain('Full dejando el precio de hoy');
    // Clásica: un solo precio para el ítem, el mayor de las variantes.
    expect(c.priceItems().length).toBe(1);
    expect(c.prices()['MLA1']).toBe(12200);

    c.setPrice('MLA1', 12500);
    c.step.set('review');
    await c.start();
    expect(hub.startFull.calls.mostRecent().args[1].prices).toEqual([{ itemId: 'MLA1', price: 12500 }]);
  });

  it('sin tildar "Cambiar el precio" no manda precio', async () => {
    c.goToPrice();
    await settle();
    c.applyPrice.set(false);
    await c.start();
    expect(hub.startFull.calls.mostRecent().args[1].prices).toEqual([]);
  });
});
