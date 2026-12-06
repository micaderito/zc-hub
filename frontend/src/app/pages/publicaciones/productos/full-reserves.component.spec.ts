import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HubFullReserve, HubProductsService } from '../../../core/services/hub-products.service';
import { FullReservesComponent } from './full-reserves.component';

function reserve(over: Partial<HubFullReserve> = {}): HubFullReserve {
  return {
    sku: '39000', fullSku: '39000-FULL', name: 'Rosa',
    full: { itemId: 'MLA1', variationId: '10', stock: 3 },
    normal: { itemId: 'MLA2', variationId: null, stock: 2 },
    tn: { productId: 5, variantId: 50, stock: 2 },
    ...over,
  };
}

describe('FullReservesComponent', () => {
  let fixture: ComponentFixture<FullReservesComponent>;
  let c: FullReservesComponent;
  let hub: jasmine.SpyObj<HubProductsService>;
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  beforeEach(async () => {
    hub = jasmine.createSpyObj('HubProductsService', ['sentFull', 'splitFull']);
    hub.sentFull.and.resolveTo({ ok: true });
    await TestBed.configureTestingModule({
      imports: [FullReservesComponent],
      providers: [{ provide: HubProductsService, useValue: hub }],
    }).compileComponents();
    fixture = TestBed.createComponent(FullReservesComponent);
    c = fixture.componentInstance;
    fixture.componentRef.setInput('productKey', 'ml:MLA1');
    fixture.componentRef.setInput('reserves', [reserve()]);
    fixture.detectChanges();
  });

  it('muestra la reserva de la Full al lado de lo compartido con TN', () => {
    expect(text()).toContain('39000-FULL');
    expect(text()).toContain('Reserva Full');
    expect(c.shared(reserve())).toBe(2);
  });

  it('avisa cuando a la publi Full le queda 1 o menos', () => {
    fixture.componentRef.setInput('reserves', [reserve({ full: { itemId: 'MLA1', variationId: '10', stock: 1 } })]);
    fixture.detectChanges();
    expect(text()).toContain('ML la pausa');
  });

  it('"Repartir stock…" abre el diálogo y, al guardar, lo cierra y avisa', () => {
    const changed = jasmine.createSpy('changed');
    c.changed.subscribe(changed);
    expect(text()).toContain('Repartir stock');
    c.splitOpen.set(true);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('zc-full-split-dialog')).not.toBeNull();
    c.onSplitDone('Listo');
    expect(c.splitOpen()).toBeFalse();
    expect(changed).toHaveBeenCalledWith('Listo');
  });

  it('con la marca de ML (envío armado) la reserva sigue y lo dice', () => {
    fixture.componentRef.setInput('reserves', [reserve({ mlMarked: true })]);
    fixture.detectChanges();
    expect(text()).toContain('envío armado en ML');
  });

  it('"Mandé unidades a Full" arranca con la reserva, calcula el efecto y no deja pasar lo que no alcanza', async () => {
    c.openSent();
    fixture.detectChanges();
    expect(c.sentRows()[0]).toEqual(jasmine.objectContaining({ units: 3, delta: 0, after: 2 }));
    c.setSent(reserve(), 1);
    expect(c.sentRows()[0]).toEqual(jasmine.objectContaining({ delta: 2, after: 4 }));
    c.setSent(reserve(), 6);
    expect(c.sentInvalid()).toBeTrue();
    c.setSent(reserve(), 4);
    expect(c.sentInvalid()).toBeFalse();
    await c.confirmSent();
    expect(hub.sentFull).toHaveBeenCalledWith('ml:MLA1', [{ sku: '39000', units: 4 }]);
    expect(c.sentOpen()).toBeFalse();
  });
});
