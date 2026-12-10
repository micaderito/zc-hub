import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HubFullPlan, HubProductsService } from '../../../core/services/hub-products.service';
import { FullPlansComponent } from './full-plans.component';

function plan(over: Partial<HubFullPlan> = {}): HubFullPlan {
  return {
    id: 1, sku: 'AURA-BEIGE', name: 'Beige', upId: 'U1', fullItemId: 'MLA1', normalItemId: 'MLA9', units: 6,
    status: 'planned', sentUnits: null, sentAt: null, activeAt: null, needsConfirm: false,
    own: 10, tn: 10, fullStock: null, fullPrice: 54100, priceAppliedAt: null, fullItemPrice: 48000, normalPrice: 48000,
    ...over,
  };
}

describe('FullPlansComponent', () => {
  let fixture: ComponentFixture<FullPlansComponent>;
  let c: FullPlansComponent;
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  beforeEach(async () => {
    const hub = jasmine.createSpyObj('HubProductsService', ['updateFullPlanUnits', 'cancelFullPlan', 'ackFullPlan']);
    await TestBed.configureTestingModule({
      imports: [FullPlansComponent],
      providers: [{ provide: HubProductsService, useValue: hub }],
    }).compileComponents();
    fixture = TestBed.createComponent(FullPlansComponent);
    c = fixture.componentInstance;
    fixture.componentRef.setInput('productKey', 'fam:Agenda Aura');
    fixture.componentRef.setInput('plans', [plan()]);
    fixture.detectChanges();
  });

  it('muestra el precio Full elegido y cuándo se aplica', () => {
    expect(text()).toContain('Precio Full elegido $54.100');
    expect(text()).toContain('hoy $48.000');
    expect(text()).toContain('cuando Mercado Libre reciba la mercadería');
  });

  it('avisa si en ML ya está ese precio', () => {
    expect(c.priceNote(plan({ fullItemPrice: 54100 }))).toContain('ya está así');
  });

  it('dice que se aplicó una vez activo, y nada sin precio elegido', () => {
    expect(c.priceNote(plan({ priceAppliedAt: '2026-12-10T00:00:00Z' }))).toContain('aplicado');
    expect(c.priceNote(plan({ fullPrice: null }))).toBeNull();
  });
});
