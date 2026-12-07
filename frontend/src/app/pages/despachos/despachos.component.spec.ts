import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideTanStackQuery, QueryClient } from '@tanstack/angular-query-experimental';
import { DispatchList, DispatchNotes, DispatchPackage, DispatchService } from '../../core/services/dispatch.service';
import { DespachosComponent, countdown, dayLabel } from './despachos.component';
import { PhotoLightboxService } from '../../shared/components/photo-lightbox/photo-lightbox.service';

const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function pkg(over: Partial<DispatchPackage> = {}): DispatchPackage {
  return {
    channel: 'ml',
    saleId: '2000012345',
    orderIds: ['2000012345'],
    buyer: 'COMPRADORA',
    city: 'Córdoba',
    createdAt: '2026-10-08T15:00:00.000Z',
    logisticType: 'drop_off',
    shipStatus: 'ready_to_ship',
    substatus: 'ready_to_print',
    shippingMethod: null,
    deadline: '2026-10-09T16:00:00.000Z',
    deadlineHasTime: true,
    deadlineDay: '2026-10-09',
    slaStatus: 'on_time',
    bufferedUntil: null,
    bufferedDay: null,
    cancelled: false,
    bucket: 'today',
    state: { label: 'Imprimir etiqueta', tone: 'warn' },
    preparedAt: null,
    preparedBy: null,
    items: [{ sku: 'AGE27', title: 'Agenda 2027 semanal', variation: 'Verde agua', qty: 2, thumb: 'https://x/a-I.jpg', pictures: ['https://x/a-O.jpg', 'https://x/b-O.jpg'] }],
    ...over,
  };
}

function list(packages: DispatchPackage[]): DispatchList {
  return { generatedAt: new Date().toISOString(), today: '2026-10-09', packages, errors: {} };
}

class DispatchMock {
  data = list([]);
  getList = jasmine.createSpy('getList').and.callFake(() => Promise.resolve(this.data));
  notes: DispatchNotes = { generatedAt: '', notes: {}, failed: 0 };
  getNotes = jasmine.createSpy('getNotes').and.callFake(() => Promise.resolve(this.notes));
  setPrepared = jasmine.createSpy('setPrepared').and.resolveTo({ ok: true });
  markCancelSeen = jasmine.createSpy('markCancelSeen').and.resolveTo({ ok: true });
}

describe('DespachosComponent', () => {
  let fixture: ComponentFixture<DespachosComponent>;
  let component: DespachosComponent;
  let svc: DispatchMock;

  async function load(packages: DispatchPackage[]) {
    svc.data = list(packages);
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();
  }

  /** El navegador de Karma es más angosto que 760px: sin esto, todo se vería como en el celular. */
  let phone = false;

  beforeEach(async () => {
    phone = false;
    spyOn(window, 'matchMedia').and.callFake(() => ({ matches: phone, addEventListener: () => undefined, removeEventListener: () => undefined }) as unknown as MediaQueryList);
    svc = new DispatchMock();
    await TestBed.configureTestingModule({
      imports: [DespachosComponent],
      providers: [
        provideTanStackQuery(new QueryClient({ defaultOptions: { queries: { gcTime: 0, retry: false } } })),
        { provide: DispatchService, useValue: svc },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(DespachosComponent);
    component = fixture.componentInstance;
  });

  function asPhone() {
    phone = true;
    fixture.destroy();
    fixture = TestBed.createComponent(DespachosComponent);
    component = fixture.componentInstance;
  }

  afterEach(() => TestBed.inject(PhotoLightboxService).close());

  it('Actualizar: barra de progreso, botón "Actualizando…" y aviso hasta que llega la lista', async () => {
    await load([pkg()]);
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.ds-progress')).toBeNull();
    let resolve!: (v: DispatchList) => void;
    svc.getList.and.returnValue(new Promise<DispatchList>((r) => (resolve = r)));
    const done = component.refresh();
    fixture.detectChanges();
    const btn = el.querySelector('.ds-head button') as HTMLButtonElement;
    expect(el.querySelector('.ds-progress')).not.toBeNull();
    expect(btn.textContent).toContain('Actualizando…');
    expect(btn.disabled).toBeTrue();
    expect(el.querySelector('.ds-updating')).not.toBeNull();
    expect(el.textContent).toContain('Venta #2000012345'); // la lista anterior sigue a la vista
    resolve(list([pkg()]));
    await done;
    fixture.detectChanges();
    expect(el.querySelector('.ds-progress')).toBeNull();
    expect(btn.textContent).toContain('Actualizar');
    expect(el.querySelector('.ds-updating')).toBeNull();
  });

  it('primera carga: tarjetas fantasma mientras no hay datos', () => {
    svc.getList.and.returnValue(new Promise<DispatchList>(() => {}));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('.sk-card').length).toBe(3);
  });

  it('la lista se ve antes que las notas de ML; cuando llegan se suman a su venta', async () => {
    let resolveNotes!: (v: DispatchNotes) => void;
    svc.getNotes.and.returnValue(new Promise<DispatchNotes>((r) => (resolveNotes = r)));
    await load([pkg({ saleId: '900' }), pkg({ saleId: '901' })]);
    const el: HTMLElement = fixture.nativeElement;
    expect(el.textContent).toContain('Venta #900');
    expect(el.textContent).toContain('Cargando notas de ML…');
    expect(el.querySelector('.pk-notes')).toBeNull();
    resolveNotes({ generatedAt: '', notes: { 900: [{ text: 'Va con moño', author: 'seller' }] }, failed: 0 });
    await settle();
    fixture.detectChanges();
    expect(el.textContent).not.toContain('Cargando notas de ML…');
    expect(el.querySelectorAll('.pk-notes').length).toBe(1);
    expect(el.querySelector('.pk-notes')!.textContent).toContain('Va con moño');
  });

  it('cada venta muestra a qué hora se hizo la compra (hora argentina)', async () => {
    await load([
      pkg({ saleId: 'h', createdAt: '2026-10-09T17:32:00.000Z' }), // hoy 14:32 AR
      pkg({ saleId: 'y', createdAt: '2026-10-08T12:05:00.000Z' }), // ayer 09:05 AR
      pkg({ saleId: 'o', createdAt: '2026-10-06T21:40:00.000Z' }), // lunes 06/10 18:40 AR
      pkg({ saleId: 'n', createdAt: null }),
    ]);
    const label = (id: string) => component.purchasedLabel(pkg({ saleId: id, createdAt: { h: '2026-10-09T17:32:00.000Z', y: '2026-10-08T12:05:00.000Z', o: '2026-10-06T21:40:00.000Z' }[id] ?? null }));
    expect(label('h')).toBe('hoy 14:32');
    expect(label('y')).toBe('ayer 09:05');
    expect(label('o')).toBe(`${dayLabel('2026-10-06')} 18:40`); // martes 6/10
    expect(label('n')).toBeNull();
    const whens = fixture.nativeElement.querySelectorAll('.pk-when');
    expect(whens.length).toBe(3);
    expect(fixture.nativeElement.textContent).toContain('Compra hoy 14:32');
  });

  it('si alguna nota no se pudo leer, avisa', async () => {
    svc.notes = { generatedAt: '', notes: {}, failed: 2 };
    await load([pkg()]);
    await settle();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Algunas notas de Mercado Libre no se pudieron leer');
  });

  it('Hoy: atrasados primero, después ML por horario de corte y TN al final', async () => {
    await load([
      pkg({ saleId: 'a' }),
      pkg({ saleId: 'b', bucket: 'overdue', deadline: '2026-10-08T16:00:00.000Z', deadlineDay: '2026-10-08' }),
      pkg({ saleId: 'c', channel: 'tn', orderNumber: '1543', bucket: 'today', deadline: null, deadlineHasTime: false, deadlineDay: null }),
      pkg({ saleId: 'd', bucket: 'upcoming', deadline: '2026-10-10T16:00:00.000Z', deadlineDay: '2026-10-10' }),
    ]);
    const sections = component.sections();
    expect(sections.map((s) => s.key)).toEqual(['overdue', 'ml-13:00', 'tn']);
    expect(sections[1].title).toBe('Despachar antes de las 13:00');
    expect(component.counts().today).toBe(3);
    expect(component.counts().upcoming).toBe(1);
    const text = fixture.nativeElement.textContent;
    expect(text).toContain('Venta #a');
    expect(text).toContain('Orden #1543');
    expect(text).not.toContain('Venta #d');
    expect(text).toContain('Venció ayer 13:00 · sin despachar');
    // Llevar al correo/punto es lo de siempre: no ocupa un chip.
    expect(text).not.toContain('Llevar al');
  });

  it('despachados hoy: sección propia plegada al final, fuera de atrasados y contadores', async () => {
    await load([
      pkg({ saleId: 'a', bucket: 'overdue', deadline: '2026-10-08T16:00:00.000Z', deadlineDay: '2026-10-08' }),
      pkg({
        saleId: 'z', bucket: 'dispatched', substatus: 'dropped_off', deadline: null, deadlineDay: null, deadlineHasTime: false,
        dispatchedAt: '2026-10-09T20:01:00.000Z', state: { label: 'Despachado 17:01', tone: 'ok' },
      }),
    ]);
    expect(component.sections().map((s) => s.key)).toEqual(['overdue', 'dispatched']);
    expect(component.counts().overdue).toBe(1);
    expect(component.counts().today).toBe(1);
    expect(component.counts().dispatched).toBe(1);
    let text = fixture.nativeElement.textContent;
    expect(text).toContain('Ya despachados (1)');
    expect(text).not.toContain('Venta #z');

    (fixture.nativeElement.querySelector('.sec-toggle') as HTMLButtonElement).click();
    fixture.detectChanges();
    text = fixture.nativeElement.textContent;
    expect(text).toContain('Venta #z');
    expect(text).toContain('Despachado 17:01');
    const row = fixture.nativeElement.querySelector('.pk.dispatched');
    expect(row.querySelector('.pk-check')).toBeNull();
    expect(row.textContent).not.toContain('Venció');
  });

  it('si solo hay despachados, avisa que no queda nada pendiente', async () => {
    await load([pkg({ saleId: 'z', bucket: 'dispatched', deadline: null, deadlineDay: null, state: { label: 'Despachado', tone: 'ok' } })]);
    expect(fixture.nativeElement.textContent).toContain('No hay nada pendiente de despachar');
    expect(fixture.nativeElement.textContent).toContain('Ya despachados (1)');
  });

  it('Próximos días agrupa por día, con los envíos en espera', async () => {
    await load([
      pkg({ saleId: 'd', bucket: 'upcoming', substatus: 'buffered', bufferedUntil: '2026-10-12T03:00:00.000Z', bufferedDay: '2026-10-12', state: { label: 'En espera hasta el 12/10', tone: 'neutral' } }),
    ]);
    component.tab.set('upcoming');
    fixture.detectChanges();
    const s = component.sections();
    expect(s.length).toBe(1);
    expect(s[0].title).toContain('12/10');
    expect(s[0].hint).toBe('La etiqueta se habilita ese día');
  });

  it('filtra por canal', async () => {
    await load([pkg({ saleId: 'a' }), pkg({ saleId: 'c', channel: 'tn', deadline: null, deadlineDay: null })]);
    component.channel.set('tn');
    expect(component.sections().flatMap((s) => s.packages).map((p) => p.saleId)).toEqual(['c']);
  });

  it('cancelados arriba; "Entendido" lo saca y lo guarda', async () => {
    await load([pkg({ saleId: 'x', cancelled: true, bucket: 'cancelled', preparedAt: '2026-10-09T12:00:00Z', state: { label: 'Cancelado', tone: 'err' } })]);
    expect(fixture.nativeElement.textContent).toContain('Cancelado, no despachar');
    expect(fixture.nativeElement.textContent).toContain('desarmalo');
    await component.dismissCancelled(component.cancelled()[0]);
    fixture.detectChanges();
    expect(svc.markCancelSeen).toHaveBeenCalledWith(jasmine.objectContaining({ saleId: 'x' }));
    expect(component.cancelled().length).toBe(0);
  });

  it('tildar preparado llama al servicio y "ocultar preparados" lo esconde', async () => {
    await load([pkg({ saleId: 'a' })]);
    const p = component.sections()[0].packages[0];
    svc.data = list([pkg({ saleId: 'a', preparedAt: '2026-10-09T13:00:00Z' })]);
    await component.togglePrepared(p);
    expect(svc.setPrepared).toHaveBeenCalledWith(jasmine.objectContaining({ saleId: 'a' }), true);
    expect(component.counts().prepared).toBe(1);
    component.hidePrepared.set(true);
    expect(component.sections().length).toBe(0);
  });

  it('un tilde hecho mientras se recarga la lista de fondo no se pierde cuando llega la lista vieja', async () => {
    await load([pkg({ saleId: 'a' })]);
    // Recarga de fondo (desbloquear el celu): sale antes del tilde, así que trae "sin preparar".
    let resolveStale!: (v: DispatchList) => void;
    svc.getList.and.returnValue(new Promise<DispatchList>((r) => (resolveStale = r)));
    const refetch = component.query.refetch();
    await settle();

    await component.togglePrepared(component.sections()[0].packages[0]);
    expect(component.counts().prepared).toBe(1);

    resolveStale(list([pkg({ saleId: 'a', preparedAt: null })]));
    await refetch;
    await settle();
    fixture.detectChanges();
    expect(component.counts().prepared).withContext('la lista pedida antes del tilde no lo pisa').toBe(1);

    // La próxima lista ya trae el tilde guardado; y si alguien lo saca desde otro lado, se ve.
    svc.getList.and.callFake(() => Promise.resolve(list([pkg({ saleId: 'a', preparedAt: null })])));
    await new Promise((r) => setTimeout(r, 5));
    await component.query.refetch();
    await settle();
    fixture.detectChanges();
    expect(component.counts().prepared).withContext('una lista pedida después del tilde manda').toBe(0);
  });

  describe('buscador', () => {
    const many = () => [
      pkg({ saleId: '2000099', orderIds: ['4000011', '4000012'], buyer: 'JUANP', buyerName: 'Juan Pérez' }),
      pkg({ saleId: 'b', items: [{ ...pkg().items[0], sku: 'CUAD-A4', title: 'Cuaderno Éxito A4' }] }),
      pkg({ saleId: 'u', bucket: 'upcoming', bufferedDay: '2026-10-12', items: [{ ...pkg().items[0], sku: 'CUAD-A5', title: 'Cuaderno Éxito A5' }] }),
      pkg({ saleId: '777', channel: 'tn', orderNumber: '1234', buyer: 'María', deadline: null, deadlineDay: null }),
      pkg({
        saleId: 'z', bucket: 'dispatched', deadline: null, deadlineDay: null, state: { label: 'Despachado', tone: 'ok' },
        items: [{ ...pkg().items[0], sku: 'CUAD-B', title: 'Cuaderno rayado' }],
      }),
    ];
    const ids = () => component.sections().flatMap((s) => s.packages).map((p) => p.saleId);

    async function type(q: string) {
      component.searchInput.set(q);
      fixture.detectChanges();
      await settle(260);
      fixture.detectChanges();
    }

    it('espera a que se deje de tipear y no le pide nada al backend', async () => {
      await load(many());
      const calls = svc.getList.calls.count();
      component.searchInput.set('cuaderno');
      fixture.detectChanges();
      expect(component.search()).toBe('');
      await settle(260);
      expect(component.search()).toBe('cuaderno');
      expect(svc.getList.calls.count()).toBe(calls);
    });

    it('busca por título sin acentos ni mayúsculas, en todas las fechas y con los despachados desplegados', async () => {
      await load(many());
      await type('EXITO');
      expect(component.activeTab()).toBe('all');
      expect(ids()).toEqual(['b', 'u']);
      await type('cuaderno');
      expect(ids()).toEqual(['b', 'u', 'z']);
      expect(fixture.nativeElement.textContent).toContain('Venta #z');
      expect(fixture.nativeElement.textContent).toContain('3 paquetes para «cuaderno»');
    });

    it('por SKU, nro de venta (pack u orden), nro de orden de TN y comprador (apodo o nombre)', async () => {
      await load(many());
      await type('cuad-a5');
      expect(ids()).toEqual(['u']);
      await type('Venta #2000099');
      expect(ids()).toEqual(['2000099']);
      await type('4000012');
      expect(ids()).toEqual(['2000099']);
      await type('#1234');
      expect(ids()).toEqual(['777']);
      await type('perez juan');
      expect(ids()).toEqual(['2000099']);
      await type('maria');
      expect(ids()).toEqual(['777']);
      // Un número corto no matchea en el medio de otro (los ML de prueba tienen 2000012345).
      await type('1234');
      expect(ids()).toEqual(['777']);
      await type('sku cuad-b');
      expect(ids()).toEqual(['z']);
    });

    it('los números y las pestañas cuentan lo encontrado; elegir una pestaña borra la búsqueda', async () => {
      await load(many());
      await type('exito');
      expect(component.counts().today).toBe(1);
      expect(component.counts().upcoming).toBe(1);
      expect(fixture.nativeElement.querySelector('.ds-kpis').textContent).toContain('Próximos días');
      (fixture.nativeElement.querySelectorAll('.tabs button')[0] as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(component.searchInput()).toBe('');
      expect(component.activeTab()).toBe('today');
      expect(component.counts().today).toBe(3);
    });

    it('sin resultados lo dice (no "no hay nada pendiente") y Limpiar vuelve a la lista', async () => {
      await load(many());
      await type('zzz');
      const text = fixture.nativeElement.textContent;
      expect(text).toContain('Ningún paquete coincide con «zzz»');
      expect(text).not.toContain('No hay nada pendiente');
      (fixture.nativeElement.querySelector('.ds-search-result .link') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(component.searching()).toBe(false);
      expect(ids()).toEqual(['2000099', 'b', '777', 'z']);
    });

    it('muestra el nombre del comprador junto al apodo', async () => {
      await load(many());
      expect(fixture.nativeElement.textContent).toContain('Juan Pérez (JUANP)');
    });
  });

  describe('en el celular', () => {
    beforeEach(() => asPhone());

    it('el buscador también está en el celu y filtra la lista compacta', async () => {
      await load([pkg({ saleId: 'a' }), pkg({ saleId: 'b', items: [{ ...pkg().items[0], sku: 'X9', title: 'Repuesto' }] })]);
      const input = fixture.nativeElement.querySelector('zc-search-bar input') as HTMLInputElement;
      input.value = 'x9';
      input.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      await settle(260);
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelectorAll('.dp-row').length).toBe(1);
      expect(fixture.nativeElement.textContent).toContain('1 paquete para «x9»');
    });

    it('muestra la lista compacta en vez de las tarjetas y el encabezado de escritorio', async () => {
      await load([pkg({ saleId: 'a' }), pkg({ saleId: 'b', items: [pkg().items[0], { ...pkg().items[0], sku: 'X', title: 'Repuesto' }] })]);
      const el: HTMLElement = fixture.nativeElement;
      expect(el.querySelector('zc-despachos-phone')).not.toBeNull();
      expect(el.querySelector('article.pk')).toBeNull();
      expect(el.querySelector('.ds-kpis')).toBeNull();
      expect(el.querySelectorAll('.dp-row').length).toBe(2);
      expect(el.querySelector('.ds-phone-head .ds-icon-btn')).not.toBeNull();
    });

    it('el tilde de la fila usa el mismo toggle del hub', async () => {
      await load([pkg({ saleId: 'a' })]);
      spyOn(component, 'togglePrepared').and.resolveTo();
      (fixture.nativeElement.querySelector('.dp-tick') as HTMLButtonElement).click();
      expect(component.togglePrepared).toHaveBeenCalledWith(jasmine.objectContaining({ saleId: 'a' }));
    });

    it('Próximos días desde el número de arriba cambia la pestaña', async () => {
      await load([pkg({ saleId: 'a' }), pkg({ saleId: 'd', bucket: 'upcoming', bufferedDay: '2026-10-12' })]);
      const tiles = fixture.nativeElement.querySelectorAll('.dp-tile') as NodeListOf<HTMLButtonElement>;
      tiles[2].click();
      fixture.detectChanges();
      expect(component.tab()).toBe('upcoming');
      expect(fixture.nativeElement.textContent).toContain('12/10');
    });

    it('"Entendido" en un cancelado lo guarda', async () => {
      await load([pkg({ saleId: 'x', cancelled: true, bucket: 'cancelled', state: { label: 'Cancelado', tone: 'err' } })]);
      (fixture.nativeElement.querySelector('.dp-cancel button') as HTMLButtonElement).click();
      await settle();
      expect(svc.markCancelSeen).toHaveBeenCalledWith(jasmine.objectContaining({ saleId: 'x' }));
    });
  });

  it('un preparado queda en su lugar y la card se marca como preparada', async () => {
    await load([pkg({ saleId: 'a', preparedAt: '2026-10-09T13:00:00Z' }), pkg({ saleId: 'b' })]);
    expect(component.sections()[0].packages.map((p) => p.saleId)).toEqual(['a', 'b']);
    const cards = fixture.nativeElement.querySelectorAll('article.pk');
    expect(cards[0].classList).toContain('prepared');
    expect(cards[1].classList).not.toContain('prepared');
  });

  it('click en la foto abre el lightbox con todas las fotos del producto', async () => {
    await load([pkg()]);
    (fixture.nativeElement.querySelector('.thumb-wrap') as HTMLElement).click();
    fixture.detectChanges();
    const lb = document.querySelector('zc-photo-lightbox') as HTMLElement;
    expect(lb).toBeTruthy();
    expect(lb.querySelectorAll('.lb-mini').length).toBe(2);
    expect(lb.textContent).toContain('Agenda 2027 semanal');
  });

  it('en el lightbox las flechas (botón y teclado) pasan de foto', async () => {
    await load([pkg()]);
    (fixture.nativeElement.querySelector('.thumb-wrap') as HTMLElement).click();
    fixture.detectChanges();
    const img = () => (document.querySelector('.lb-stage img') as HTMLImageElement).getAttribute('src');
    expect(img()).toBe('https://x/a-O.jpg');
    (document.querySelector('.lb-nav.next') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(img()).toBe('https://x/b-O.jpg');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    fixture.detectChanges();
    expect(img()).toBe('https://x/a-O.jpg');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
    fixture.detectChanges();
    expect(img()).toBe('https://x/b-O.jpg');
  });

  it('el lightbox no repite fotos y muestra en cuál estás', async () => {
    await load([pkg({ items: [{ sku: 'X', title: 'Repuesto', variation: null, qty: 1, thumb: null, pictures: ['https://x/a-O.jpg', 'https://x/a-O.jpg', 'https://x/b-O.jpg'] }] })]);
    (fixture.nativeElement.querySelector('.thumb-wrap') as HTMLElement).click();
    fixture.detectChanges();
    const lb = document.querySelector('zc-photo-lightbox') as HTMLElement;
    expect(lb.querySelectorAll('.lb-mini').length).toBe(2);
    expect(lb.querySelector('.lb-count')!.textContent!.trim()).toBe('1 / 2');
    (lb.querySelector('.lb-nav.next') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(lb.querySelector('.lb-stage img')!.getAttribute('src')).toBe('https://x/b-O.jpg');
    expect(lb.querySelector('.lb-count')!.textContent!.trim()).toBe('2 / 2');
  });

  it('muestra las notas de la venta (de la vendedora y del comprador)', async () => {
    await load([
      pkg({ saleId: '1', notes: [{ text: 'Va con moño', author: 'seller' }, { text: 'Tocar timbre 2B', author: 'buyer' }] }),
      pkg({ saleId: '2' }),
    ]);
    const notes = fixture.nativeElement.querySelectorAll('.pk-notes li');
    expect(notes.length).toBe(2);
    expect(notes[0].textContent).toContain('Nota: Va con moño');
    expect(notes[1].textContent).toContain('Comprador: Tocar timbre 2B');
    expect(fixture.nativeElement.querySelectorAll('.pk-notes').length).toBe(1);
  });

  it('avisa si un canal no se pudo leer', async () => {
    svc.data = { ...list([]), errors: { ml: 'La API no contestó' } };
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('No se pudo leer Mercado Libre');
  });

  it('countdown', () => {
    const now = new Date('2026-10-09T13:20:00.000Z').getTime();
    expect(countdown('2026-10-09T16:00:00.000Z', now)).toBe('faltan 2 h 40 min');
    expect(countdown('2026-10-09T13:45:00.000Z', now)).toBe('faltan 25 min');
    expect(countdown('2026-10-09T13:00:00.000Z', now)).toBeNull();
  });
});
