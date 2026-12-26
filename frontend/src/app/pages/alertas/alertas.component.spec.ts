import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { provideTanStackQuery, QueryClient } from '@tanstack/angular-query-experimental';
import { AlertsService, StockAlertRule } from '../../core/services/alerts.service';
import { OrdersService } from '../../core/services/orders.service';
import { AlertasComponent } from './alertas.component';

describe('AlertasComponent · Reglas', () => {
  let fixture: ComponentFixture<AlertasComponent>;
  let alerts: jasmine.SpyObj<AlertsService>;
  const el = (): HTMLElement => fixture.nativeElement;

  const rule = (sku: string): StockAlertRule => ({
    sku, threshold: 3, productLabel: 'Producto ' + sku, state: 'ok', mutedUntil: null, stockMl: 9, stockTn: 9, stockEffective: 9, pack: null,
  });

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 20));
    fixture.detectChanges();
  }

  beforeEach(async () => {
    // Escritorio: el navegador de Karma puede ser más angosto que 760px.
    spyOn(window, 'matchMedia').and.returnValue({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined } as unknown as MediaQueryList);
    alerts = jasmine.createSpyObj<AlertsService>('AlertsService', ['getRulesPromise', 'getNotificationsPromise', 'getUnwatchedPromise', 'deleteRule', 'saveRule']);
    alerts.getRulesPromise.and.resolveTo({ rules: [rule('AAA'), rule('BBB')] });
    alerts.getNotificationsPromise.and.resolveTo({ notifications: [], total: 0, unreadCount: 0 });
    alerts.getUnwatchedPromise.and.resolveTo({ products: [] });
    alerts.deleteRule.and.resolveTo();
    TestBed.configureTestingModule({
      imports: [AlertasComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideTanStackQuery(new QueryClient({ defaultOptions: { queries: { retry: false } } })),
        { provide: AlertsService, useValue: alerts },
        { provide: OrdersService, useValue: { catalog: () => Promise.resolve({ units: [] }), suppliers: () => Promise.resolve({ suppliers: [] }) } },
      ],
    });
    fixture = TestBed.createComponent(AlertasComponent);
    fixture.componentInstance.activeTab.set('reglas');
    await settle();
  });

  it('buscar una regla la abre para editar y desde ahí se puede quitar', async () => {
    const c = fixture.componentInstance;
    c.rulesSearch.set('AAA');
    await settle();
    expect(c.editingSku()).toBe('AAA');

    (el().querySelector('tr.editing [aria-label="Quitar alerta"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(alerts.deleteRule).not.toHaveBeenCalled();
    const confirm = Array.from(el().querySelectorAll('zc-confirm-dialog button')).find((b) => b.textContent?.trim() === 'Quitar') as HTMLButtonElement;
    confirm.click();
    await settle();
    expect(alerts.deleteRule).toHaveBeenCalledWith('AAA');
    expect(c.editingSku()).toBeNull();
    expect(c.deletingSku()).toBeNull();
  });
});
