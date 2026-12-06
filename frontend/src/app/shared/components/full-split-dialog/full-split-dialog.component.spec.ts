import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { HubFullReserve, HubProductsService } from '../../../core/services/hub-products.service';
import { FullSplitDialogComponent } from './full-split-dialog.component';

function reserve(over: Partial<HubFullReserve> = {}): HubFullReserve {
  return {
    sku: '39000', fullSku: '39000-FULL', name: 'Rosa',
    full: { itemId: 'MLA1', variationId: null, stock: 12 },
    normal: { itemId: 'MLA2', variationId: null, stock: 3 },
    tn: { productId: 5, variantId: 50, stock: 3 },
    ...over,
  };
}

describe('FullSplitDialogComponent', () => {
  let fixture: ComponentFixture<FullSplitDialogComponent>;
  let c: FullSplitDialogComponent;
  let hub: jasmine.SpyObj<HubProductsService>;
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  function create(reserves: HubFullReserve[]): void {
    fixture = TestBed.createComponent(FullSplitDialogComponent);
    c = fixture.componentInstance;
    fixture.componentRef.setInput('productKey', 'ml:MLA1');
    fixture.componentRef.setInput('reserves', reserves);
    fixture.detectChanges();
  }

  beforeEach(async () => {
    hub = jasmine.createSpyObj('HubProductsService', ['splitFull']);
    hub.splitFull.and.resolveTo({ ok: true });
    await TestBed.configureTestingModule({
      imports: [FullSplitDialogComponent],
      providers: [{ provide: HubProductsService, useValue: hub }],
    }).compileComponents();
    create([reserve()]);
  });

  it('arranca con lo de hoy y sin cambios no deja guardar', () => {
    expect(c.rows()[0]).toEqual(jasmine.objectContaining({ full: 12, shared: 3, total: 15, changed: false }));
    expect(c.anyChanged()).toBeFalse();
  });

  it('repartir: bajar la Full sube la normal + TN y el total no cambia', async () => {
    c.setFull(reserve(), 5);
    expect(c.rows()[0]).toEqual(jasmine.objectContaining({ full: 5, shared: 10 }));
    c.step(reserve(), 'shared', 1);
    expect(c.rows()[0]).toEqual(jasmine.objectContaining({ full: 4, shared: 11 }));
    c.setFull(reserve(), 99);
    expect(c.rows()[0]).toEqual(jasmine.objectContaining({ full: 15, shared: 0 }), 'no pasa del total');
    c.setFull(reserve(), 5);
    const done = jasmine.createSpy('done');
    c.done.subscribe(done);
    await c.save();
    expect(hub.splitFull).toHaveBeenCalledWith('ml:MLA1', [{ sku: '39000', full: 5, shared: 10 }]);
    expect(done.calls.mostRecent().args[0]).toContain('5 en la publi Full y 10');
  });

  it('a mano: los dos números libres', async () => {
    c.setMode('manual');
    c.setFull(reserve(), 6);
    c.setShared(reserve(), 4);
    expect(c.rows()[0]).toEqual(jasmine.objectContaining({ full: 6, shared: 4 }));
    await c.save();
    expect(hub.splitFull).toHaveBeenCalledWith('ml:MLA1', [{ sku: '39000', full: 6, shared: 4 }]);
  });

  it('volver a "Repartir" descarta lo cargado a mano', () => {
    c.setMode('manual');
    c.setShared(reserve(), 40);
    c.setMode('split');
    expect(c.rows()[0]).toEqual(jasmine.objectContaining({ full: 12, shared: 3 }));
  });

  it('normal y TN desparejas: cuenta el menor y guardar las iguala', () => {
    create([reserve({ normal: { itemId: 'MLA2', variationId: null, stock: 4 }, tn: { productId: 5, variantId: 50, stock: 3 } })]);
    expect(c.rows()[0]).toEqual(jasmine.objectContaining({ shared: 3, changed: true }));
    expect(text()).toContain('no coinciden');
  });

  it('con la marca de ML avisa que cambie también el envío en ML', () => {
    create([reserve({ mlMarked: true })]);
    expect(text()).toContain('ya la marcó para Full');
  });

  it('muestra el error del backend', async () => {
    hub.splitFull.and.rejectWith(new HttpErrorResponse({ status: 400, error: { error: '39000: no tiene una publi Full.' } }));
    c.setFull(reserve(), 5);
    await c.save();
    expect(c.error()).toBe('39000: no tiene una publi Full.');
  });
});
