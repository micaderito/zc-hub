import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { PairCardComponent, PairPrices } from './pair-card.component';
import { MlRow, TnRow } from '../../../../core/services/conflicts.service';
import { PhotoLightboxService } from '../../../../shared/components/photo-lightbox/photo-lightbox.service';

function makeMlRow(overrides: Partial<MlRow> = {}): MlRow {
  return {
    type: 'ml',
    itemId: 'MLA123',
    variationId: null,
    title: 'Cuaderno Rivadavia Tapa Dura',
    sku: 'CUAD-RIV-01',
    hasSku: true,
    price: 5000,
    stock: 10,
    thumbnail: null,
    ...overrides,
  };
}

function makeTnRow(overrides: Partial<TnRow> = {}): TnRow {
  return {
    type: 'tn',
    productId: 1,
    variantId: 1,
    productName: 'Cuaderno Rivadavia Tapa Dura',
    sku: 'CUAD-RIV-01',
    hasSku: true,
    price: 5000,
    stock: 10,
    thumbnail: null,
    ...overrides,
  };
}

describe('PairCardComponent', () => {
  let fixture: ComponentFixture<PairCardComponent>;
  let component: PairCardComponent;

  afterEach(() => TestBed.inject(PhotoLightboxService).close());

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PairCardComponent],
      providers: [provideRouter([])],
    }).compileComponents();

    fixture = TestBed.createComponent(PairCardComponent);
    component = fixture.componentInstance;
  });

  function setInputs(overrides: {
    pair?: { ml: MlRow; tn: TnRow; sku?: string };
    prices?: PairPrices;
    displayStockML?: number;
    displayStockTN?: number;
    isPending?: boolean;
    isStockQueued?: boolean;
    isCollapsed?: boolean;
    syncError?: string | null;
  } = {}) {
    fixture.componentRef.setInput('pair', overrides.pair ?? { ml: makeMlRow(), tn: makeTnRow() });
    fixture.componentRef.setInput('prices', overrides.prices ?? { priceML: 5000, priceTN: 5000, syncStock: 10 });
    fixture.componentRef.setInput('displayStockML', overrides.displayStockML ?? 10);
    fixture.componentRef.setInput('displayStockTN', overrides.displayStockTN ?? 10);
    if ('isPending' in overrides) fixture.componentRef.setInput('isPending', overrides.isPending);
    if ('isStockQueued' in overrides) fixture.componentRef.setInput('isStockQueued', overrides.isStockQueued);
    if ('isCollapsed' in overrides) fixture.componentRef.setInput('isCollapsed', overrides.isCollapsed);
    if ('syncError' in overrides) fixture.componentRef.setInput('syncError', overrides.syncError);
    fixture.detectChanges();
  }

  it('debería mostrar el SKU del par cuando está definido', () => {
    setInputs({ pair: { ml: makeMlRow(), tn: makeTnRow(), sku: 'SKU-PAR' } });

    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.pair-sku code')?.textContent?.trim()).toBe('SKU-PAR');
  });

  it('muestra el stock del depósito Marañón con el iconito, y nada si no hay', () => {
    setInputs();
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.deposito-chip')).toBeNull();
    fixture.componentRef.setInput('depositoStock', 7);
    fixture.detectChanges();
    const chip = el.querySelector('.deposito-chip')!;
    expect(chip.querySelector('.ti-building-warehouse')).not.toBeNull();
    expect(chip.textContent?.trim()).toBe('7 en depósito');
  });

  it('con envío a Full por opción de venta muestra las dos opciones y el chip abre el panel del envío', () => {
    setInputs();
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.sale-opts')).toBeNull();
    fixture.componentRef.setInput('fullPlan', {
      key: 'ml:MLA1',
      productName: 'Agenda Aura',
      label: 'Full · a mandar 6',
      title: 'Envío a Full',
      editable: true,
      options: [
        { kind: 'full', label: 'Venta Full', price: '$50.000', nextPrice: '$54.100', note: 'Vende con tu stock hasta que ML reciba la mercadería' },
        { kind: 'normal', label: 'Venta normal', price: '$50.000', nextPrice: null, note: '10 u. compartidas · sincroniza con TN' },
      ],
    });
    fixture.detectChanges();
    const opts = Array.from(el.querySelectorAll('.sale-opt'));
    expect(opts.length).toBe(2);
    expect(opts[0].classList).toContain('is-full');
    expect(opts[0].textContent).toContain('→ $54.100 al activarse Full');
    expect(opts[1].textContent).toContain('10 u. compartidas');

    let opened = 0;
    let collapsed = 0;
    component.editFullPlan.subscribe(() => opened++);
    component.toggleCollapse.subscribe(() => collapsed++);
    const chip = Array.from(el.querySelectorAll<HTMLButtonElement>('button.full-chip')).find((b) => b.textContent?.includes('a mandar 6'))!;
    chip.click();
    expect(opened).toBe(1);
    expect(collapsed).toBe(0, 'tocar el chip no pliega la tarjeta');
  });

  it('debería usar el SKU de ML como fallback cuando el par no tiene sku propio', () => {
    setInputs({ pair: { ml: makeMlRow({ sku: 'SKU-ML' }), tn: makeTnRow({ sku: null }) } });

    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.pair-sku code')?.textContent?.trim()).toBe('SKU-ML');
  });

  it('debería mostrar "—" cuando ningún lado tiene SKU', () => {
    setInputs({ pair: { ml: makeMlRow({ sku: null }), tn: makeTnRow({ sku: null }) } });

    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.pair-sku code')?.textContent?.trim()).toBe('—');
  });

  it('debería mostrar el badge "Mismo stock" cuando displayStockML y displayStockTN coinciden', () => {
    setInputs({ displayStockML: 10, displayStockTN: 10 });

    const el: HTMLElement = fixture.nativeElement;
    const badge = el.querySelector('.pair-header .zc-badge');
    expect(badge?.classList.contains('ok')).toBeTrue();
    expect(badge?.textContent).toContain('Mismo stock');
  });

  it('debería mostrar el badge "Stock distinto" cuando displayStockML y displayStockTN difieren', () => {
    setInputs({ displayStockML: 10, displayStockTN: 3 });

    const el: HTMLElement = fixture.nativeElement;
    const badge = el.querySelector('.pair-header .zc-badge');
    expect(badge?.classList.contains('warn')).toBeTrue();
    expect(badge?.textContent).toContain('Stock distinto');
  });

  it('con un cambio de stock en cola, dice "Actualizándose" en vez de avisar de un conflicto falso', () => {
    setInputs({ displayStockML: 10, displayStockTN: 3, isStockQueued: true });

    const el: HTMLElement = fixture.nativeElement;
    const badge = el.querySelector('.pair-header .zc-badge');
    expect(badge?.classList.contains('busy')).toBeTrue();
    expect(badge?.classList.contains('warn')).toBeFalse();
    expect(badge?.textContent).toContain('Actualizándose');
    expect(badge?.textContent).not.toContain('Stock distinto');
  });

  it('cuando el cambio en cola termina (o falla y sale de la cola), vuelve a mostrar el conflicto real', () => {
    setInputs({ displayStockML: 10, displayStockTN: 3, isStockQueued: true });
    setInputs({ displayStockML: 10, displayStockTN: 3, isStockQueued: false });

    const el: HTMLElement = fixture.nativeElement;
    const badge = el.querySelector('.pair-header .zc-badge');
    expect(badge?.classList.contains('warn')).toBeTrue();
    expect(badge?.textContent).toContain('Stock distinto');
  });

  it('emite showHistory sin colapsar la tarjeta (el click no debe burbujear a la cabecera)', () => {
    setInputs();
    const toggleSpy = jasmine.createSpy('toggleCollapse');
    const historySpy = jasmine.createSpy('showHistory');
    component.toggleCollapse.subscribe(toggleSpy);
    component.showHistory.subscribe(historySpy);

    const el: HTMLElement = fixture.nativeElement;
    el.querySelector<HTMLButtonElement>('.pair-history-btn')!.click();

    expect(historySpy).toHaveBeenCalled();
    expect(toggleSpy).not.toHaveBeenCalled();
  });

  it('debería mostrar los stocks de cada canal en sus chips', () => {
    setInputs({ displayStockML: 7, displayStockTN: 3 });

    const el: HTMLElement = fixture.nativeElement;
    const chips = el.querySelectorAll('.stock-chip');
    expect(chips[0].textContent?.trim()).toBe('7');
    expect(chips[1].textContent?.trim()).toBe('3');
  });

  it('debería ocultar los canales y el footer cuando isCollapsed es true', () => {
    setInputs({ isCollapsed: true });

    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.channels')).toBeNull();
    expect(el.querySelector('.pair-footer')).toBeNull();
    expect(el.querySelector('.pair-card')?.classList.contains('pair-collapsed')).toBeTrue();
  });

  it('debería mostrar los canales y el footer cuando isCollapsed es false', () => {
    setInputs({ isCollapsed: false });

    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.channels')).not.toBeNull();
    expect(el.querySelector('.pair-footer')).not.toBeNull();
  });

  it('debería emitir toggleCollapse al hacer click en el header', () => {
    setInputs();

    let emitted = false;
    component.toggleCollapse.subscribe(() => (emitted = true));

    (fixture.nativeElement.querySelector('.pair-header') as HTMLElement).click();

    expect(emitted).toBeTrue();
  });

  it('debería mostrar la imagen del producto cuando hay thumbnail y el placeholder cuando no hay', () => {
    setInputs({ pair: { ml: makeMlRow({ thumbnail: 'https://example.com/ml.jpg' }), tn: makeTnRow({ thumbnail: null }) } });

    const el: HTMLElement = fixture.nativeElement;
    const mlCard = el.querySelector('.ch-card.ml-card');
    const tnCard = el.querySelector('.ch-card.tn-card');
    expect(mlCard?.querySelector('img.thumb-img')).not.toBeNull();
    expect(mlCard?.querySelector('.thumb-placeholder')).toBeNull();
    expect(tnCard?.querySelector('img.thumb-img')).toBeNull();
    expect(tnCard?.querySelector('.thumb-placeholder')).not.toBeNull();
  });

  it('debería abrir el zoom de la foto desde ML (en grande) y poder pasar a la de TN', () => {
    setInputs({
      pair: {
        ml: makeMlRow({ thumbnail: 'https://http2.mlstatic.com/D_123-I.jpg' }),
        tn: makeTnRow({ thumbnail: 'https://tn.example.com/foto.jpg' }),
      },
    });
    const el: HTMLElement = fixture.nativeElement;
    expect(document.querySelector('zc-photo-lightbox')).toBeNull();

    (el.querySelector('.ml-card .thumb-wrap') as HTMLElement).click();
    fixture.detectChanges();

    const img = document.querySelector('zc-photo-lightbox .lb-stage img') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('https://http2.mlstatic.com/D_123-O.jpg');
    expect(document.querySelector('zc-photo-lightbox .lb-count')?.textContent).toContain('1 / 2');
  });

  it('debería abrir el zoom en la foto de TN al clickear la miniatura de TN y cerrarlo', () => {
    setInputs({
      pair: {
        ml: makeMlRow({ thumbnail: 'https://http2.mlstatic.com/D_123-I.jpg' }),
        tn: makeTnRow({ thumbnail: 'https://tn.example.com/foto.jpg' }),
      },
    });
    const el: HTMLElement = fixture.nativeElement;
    (el.querySelector('.tn-card .thumb-wrap') as HTMLElement).click();
    fixture.detectChanges();

    const img = document.querySelector('zc-photo-lightbox .lb-stage img') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('https://tn.example.com/foto.jpg');

    (document.querySelector('zc-photo-lightbox .lb-icon') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(document.querySelector('zc-photo-lightbox')).toBeNull();
  });

  it('no debería ofrecer zoom en un canal sin foto', () => {
    setInputs({ pair: { ml: makeMlRow({ thumbnail: null }), tn: makeTnRow({ thumbnail: null }) } });
    expect(fixture.nativeElement.querySelector('.thumb-wrap')).toBeNull();
  });

  it('debería mostrar el nombre del producto de cada canal usando mlLabel/tnLabel', () => {
    setInputs({
      pair: {
        ml: makeMlRow({ variationId: 'V1', variationName: 'Negro' }),
        tn: makeTnRow({ variantName: 'A4' }),
      },
    });

    const el: HTMLElement = fixture.nativeElement;
    const labels = el.querySelectorAll('.product-label');
    expect(labels[0].textContent).toContain('Cuaderno Rivadavia Tapa Dura (Negro)');
    expect(labels[1].textContent).toContain('Cuaderno Rivadavia Tapa Dura (A4)');
  });

  it('no debería mostrar el mensaje de error de sincronización cuando syncError es null', () => {
    setInputs({ syncError: null });

    expect(fixture.nativeElement.querySelector('.pair-sync-error')).toBeNull();
  });

  it('debería mostrar el mensaje de error de sincronización cuando syncError tiene un valor', () => {
    setInputs({ syncError: 'ML rechazó el precio distinto por variación' });

    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.pair-sync-error')?.textContent).toContain('ML rechazó el precio distinto por variación');
  });

  it('debería emitir syncStock al hacer click en "Sincronizar"', () => {
    setInputs({ isPending: false });

    let emitted = false;
    component.syncStock.subscribe(() => (emitted = true));

    (fixture.nativeElement.querySelector('.btn-sync') as HTMLButtonElement).click();

    expect(emitted).toBeTrue();
  });

  it('debería emitir updatePrices al hacer click en "Actualizar precios"', () => {
    setInputs({ isPending: false });

    let emitted = false;
    component.updatePrices.subscribe(() => (emitted = true));

    (fixture.nativeElement.querySelector('.btn-prices') as HTMLButtonElement).click();

    expect(emitted).toBeTrue();
  });

  it('debería deshabilitar los botones de acción y cambiar sus textos cuando isPending es true', () => {
    setInputs({ isPending: true });

    const el: HTMLElement = fixture.nativeElement;
    const syncBtn = el.querySelector('.btn-sync') as HTMLButtonElement;
    const pricesBtn = el.querySelector('.btn-prices') as HTMLButtonElement;

    expect(syncBtn.disabled).toBeTrue();
    expect(syncBtn.textContent).toContain('…');
    expect(pricesBtn.disabled).toBeTrue();
    expect(pricesBtn.textContent).toContain('Actualizando…');
  });

  it('debería habilitar los botones de acción con sus textos normales cuando isPending es false', () => {
    setInputs({ isPending: false });

    const el: HTMLElement = fixture.nativeElement;
    const syncBtn = el.querySelector('.btn-sync') as HTMLButtonElement;
    const pricesBtn = el.querySelector('.btn-prices') as HTMLButtonElement;

    expect(syncBtn.disabled).toBeFalse();
    expect(syncBtn.textContent).toContain('Sincronizar');
    expect(pricesBtn.disabled).toBeFalse();
    expect(pricesBtn.textContent).toContain('Actualizar precios');
  });

  it('debería actualizar prices().priceML al editar el campo de precio de ML (ngModel + appCurrencyInput)', () => {
    const prices: PairPrices = { priceML: 1000, priceTN: 2000, syncStock: 5 };
    setInputs({ prices });

    const input = fixture.nativeElement.querySelector('input[aria-label="Precio Mercado Libre"]') as HTMLInputElement;
    input.dispatchEvent(new Event('focus'));
    input.value = '1500,50';
    input.dispatchEvent(new Event('blur'));
    fixture.detectChanges();

    expect(prices.priceML).toBe(1500.5);
  });

  it('debería actualizar prices().syncStock al editar el campo de stock a sincronizar', () => {
    const prices: PairPrices = { priceML: 1000, priceTN: 2000, syncStock: 5 };
    setInputs({ prices });

    const input = fixture.nativeElement.querySelector('input[aria-label="Nuevo stock para sincronizar"]') as HTMLInputElement;
    input.value = '25';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    expect(prices.syncStock).toBe(25);
  });

  it('muestra el proveedor en un chip y emite editSupplier al tocarlo (sin colapsar la tarjeta)', () => {
    setInputs();
    fixture.componentRef.setInput('supplierLabel', 'Punto Cero · Agendas');
    fixture.detectChanges();
    const edit = jasmine.createSpy('edit');
    const collapse = jasmine.createSpy('collapse');
    component.editSupplier.subscribe(edit);
    component.toggleCollapse.subscribe(collapse);

    const chip = fixture.nativeElement.querySelector('.supplier-chip') as HTMLButtonElement;
    expect(chip.textContent?.trim()).toBe('Punto Cero · Agendas');
    chip.click();
    expect(edit).toHaveBeenCalled();
    expect(collapse).not.toHaveBeenCalled();
  });

  it('sin proveedor el chip dice "sin proveedor"', () => {
    setInputs();
    const chip = fixture.nativeElement.querySelector('.supplier-chip') as HTMLElement;
    expect(chip.classList).toContain('empty');
    expect(chip.textContent?.trim()).toBe('sin proveedor');
  });
});
