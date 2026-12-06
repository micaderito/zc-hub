import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, Routes, provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideTanStackQuery, QueryClient } from '@tanstack/angular-query-experimental';
import { LayoutComponent } from './layout.component';
import { SessionService, SessionUser } from '../core/services/session.service';
import { ThemeService } from '../core/services/theme.service';
import { AlertsService } from '../core/services/alerts.service';

describe('LayoutComponent', () => {
  let sessionSpy: {
    user: jasmine.Spy<() => SessionUser | null>;
    isAuthenticated: jasmine.Spy<() => boolean>;
    isAdmin: () => boolean;
    isReadOnly: () => boolean;
    logout: jasmine.Spy;
    changePassword: jasmine.Spy;
  };

  function setup(user: SessionUser | null = { id: 1, username: 'mica', displayName: 'Mica', role: 'admin' }, routes: Routes = []) {
    sessionSpy = {
      user: jasmine.createSpy('user').and.returnValue(user),
      isAuthenticated: jasmine.createSpy('isAuthenticated').and.returnValue(!!user),
      isAdmin: () => (user?.role ?? 'admin') === 'admin',
      isReadOnly: () => (user?.role ?? 'admin') !== 'admin',
      logout: jasmine.createSpy('logout'),
      changePassword: jasmine.createSpy('changePassword').and.resolveTo(undefined),
    };

    TestBed.configureTestingModule({
      imports: [LayoutComponent],
      providers: [
        provideRouter(routes),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideTanStackQuery(new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })),
        { provide: SessionService, useValue: sessionSpy },
      ],
    });
  }

  // El panel arranca angosto entre 761 y 1023px: los tests que asumen escritorio no pueden depender
  // del tamaño de la ventana del navegador de Karma (en Linux headless es 800px).
  const fakeMedia = (matches: boolean) =>
    spyOn(window, 'matchMedia').and.returnValue({
      matches,
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as MediaQueryList);

  it('se crea y arranca con el panel expandido', () => {
    fakeMedia(false);
    setup();
    const fixture = TestBed.createComponent(LayoutComponent);
    expect(fixture.componentInstance.collapsed()).toBeFalse();
  });

  it('en un iPad vertical arranca con el panel angosto (solo íconos)', () => {
    fakeMedia(true);
    setup();
    const fixture = TestBed.createComponent(LayoutComponent);
    expect(fixture.componentInstance.collapsed()).toBeTrue();
  });

  it('celular: 4 pestañas del día a día y el resto en "Más"', () => {
    setup();
    const c = TestBed.createComponent(LayoutComponent).componentInstance;
    expect(c.phoneTabs().map(i => i.path)).toEqual(['/despachos', '/precio-stock', '/pedidos', '/alertas']);
    const morePaths = c.moreSections().flatMap(s => s.items.map(i => i.path));
    expect(morePaths).not.toContain('/despachos');
    expect(morePaths).toContain('/ventas');
    expect(morePaths).toContain('/usuarios');
    expect(c.moreSections().map(s => s.title)).toContain('Configuración');
  });

  it('celular: "Más" no muestra lo solo-admin a un usuario de lectura', () => {
    setup({ id: 2, username: 'ana', displayName: 'Ana', role: 'lectura' });
    const c = TestBed.createComponent(LayoutComponent).componentInstance;
    const morePaths = c.moreSections().flatMap(s => s.items.map(i => i.path));
    expect(morePaths).not.toContain('/usuarios');
    expect(morePaths).not.toContain('/crear');
  });

  it('celular: "Más" abre la hoja y elegir una sección la cierra', () => {
    setup();
    const fixture = TestBed.createComponent(LayoutComponent);
    fixture.detectChanges();
    const moreBtn = [...fixture.nativeElement.querySelectorAll('.tabbar .tab')].pop() as HTMLButtonElement;
    moreBtn.click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.more-sheet')).not.toBeNull();
    (fixture.nativeElement.querySelector('.more-item') as HTMLAnchorElement).click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.more-sheet')).toBeNull();
  });

  it('toggleSidebar() alterna el estado colapsado', () => {
    fakeMedia(false);
    setup();
    const fixture = TestBed.createComponent(LayoutComponent);
    const component = fixture.componentInstance;

    component.toggleSidebar();
    expect(component.collapsed()).toBeTrue();

    component.toggleSidebar();
    expect(component.collapsed()).toBeFalse();
  });

  it('agrupa el menú por tarea y deja lo técnico en Configuración', () => {
    setup();
    const fixture = TestBed.createComponent(LayoutComponent);
    const c = fixture.componentInstance;
    expect(c.sections.map(s => s.title)).toEqual(['Día a día', 'Catálogo', 'Compras', 'Informes']);
    expect(c.sections[0].items.map(i => i.label)).toEqual(['Para preparar', 'Devoluciones', 'Alertas de stock']);
    expect(c.configSection.items.map(i => i.path)).toEqual(['/conexiones', '/conflictos', '/sincronizacion', '/usuarios']);
    expect(c.nav.map(i => i.path)).toEqual([
      '/despachos', '/sincronizacion', '/alertas', '/precio-stock', '/precios', '/crear', '/publicaciones',
      '/pedidos', '/deposito', '/ventas', '/conexiones', '/conflictos', '/sincronizacion', '/usuarios',
    ]);
  });

  describe('rol de lectura', () => {
    const lectura: SessionUser = { id: 2, username: 'vista', displayName: 'Vista', role: 'lectura' };

    it('admin ve todo el menú', () => {
      setup();
      const c = TestBed.createComponent(LayoutComponent).componentInstance;
      const paths = [...c.visibleSections().flatMap(s => s.items), ...c.visibleConfigItems()].map(i => i.path);
      expect(paths).toEqual(c.nav.map(i => i.path));
    });

    it('lectura no ve Crear producto, Actualizar precios ni Usuarios', () => {
      setup(lectura);
      const c = TestBed.createComponent(LayoutComponent).componentInstance;
      const paths = [...c.visibleSections().flatMap(s => s.items), ...c.visibleConfigItems()].map(i => i.path);
      expect(paths).not.toContain('/crear');
      expect(paths).not.toContain('/precios');
      expect(paths).not.toContain('/usuarios');
      expect(paths).toContain('/precio-stock');
      expect(paths).toContain('/despachos');
    });

    it('muestra el chip "Solo lectura" solo para lectura', () => {
      fakeMedia(false);
      setup(lectura);
      const fixture = TestBed.createComponent(LayoutComponent);
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.role-chip')?.textContent).toContain('Solo lectura');
    });

    it('admin no ve el chip', () => {
      setup();
      const fixture = TestBed.createComponent(LayoutComponent);
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.role-chip')).toBeNull();
    });
  });

  describe('ítem activo', () => {
    const Blank = Component({ standalone: true, template: '' })(class {});

    let c: LayoutComponent;
    let router: Router;

    beforeEach(() => {
      localStorage.removeItem('zc-sidebar-config-open');
      setup(undefined, [
        { path: 'despachos', component: Blank },
        { path: 'sincronizacion', component: Blank },
        { path: 'pedidos/:id', component: Blank },
        { path: 'conexiones', component: Blank },
      ]);
      router = TestBed.inject(Router);
      c = TestBed.createComponent(LayoutComponent).componentInstance;
    });

    const at = async (url: string) => {
      await router.navigateByUrl(url);
      return c;
    };

    it('distingue Devoluciones de Historial y cola por la pestaña', async () => {
      expect((await at('/sincronizacion?tab=devoluciones')).activeItem()?.label).toBe('Devoluciones');
      expect((await at('/sincronizacion')).activeItem()?.label).toBe('Historial y cola');
      expect((await at('/sincronizacion?tab=cola')).activeItem()?.label).toBe('Historial y cola');
    });

    it('marca la sección padre en una subruta (/pedidos/12 → Pedidos al proveedor)', async () => {
      expect((await at('/pedidos/12')).activeItem()?.label).toBe('Pedidos al proveedor');
    });

    it('abre Configuración sola cuando la página activa está ahí adentro', async () => {
      expect((await at('/despachos')).configOpen()).toBeFalse();
      expect((await at('/conexiones')).configOpen()).toBeTrue();
    });
  });

  it('el botón de tema alterna entre claro y oscuro', () => {
    setup();
    const fixture = TestBed.createComponent(LayoutComponent);
    const theme = TestBed.inject(ThemeService);
    theme.set('light');
    fixture.detectChanges();

    fixture.nativeElement.querySelector('.theme-toggle').click();
    expect(theme.theme()).toBe('dark');
  });

  describe('userInitials', () => {
    it('usa las iniciales de nombre y apellido cuando hay displayName con dos palabras', () => {
      setup({ id: 1, username: 'mica', displayName: 'Mica Derito', role: 'admin' });
      const fixture = TestBed.createComponent(LayoutComponent);
      expect(fixture.componentInstance.userInitials()).toBe('MD');
    });

    it('usa las dos primeras letras cuando el nombre es una sola palabra', () => {
      setup({ id: 1, username: 'mica', displayName: null, role: 'admin' });
      const fixture = TestBed.createComponent(LayoutComponent);
      expect(fixture.componentInstance.userInitials()).toBe('MI');
    });

    it('devuelve "?" si no hay usuario', () => {
      setup(null);
      const fixture = TestBed.createComponent(LayoutComponent);
      expect(fixture.componentInstance.userInitials()).toBe('?');
    });
  });

  describe('logout', () => {
    it('limpia la sesión y manda a /login', () => {
      setup();
      const fixture = TestBed.createComponent(LayoutComponent);
      const router = TestBed.inject(Router);
      spyOn(router, 'navigate');

      fixture.componentInstance.logout();

      expect(sessionSpy.logout).toHaveBeenCalled();
      expect(router.navigate).toHaveBeenCalledWith(['/login']);
    });
  });

  describe('cambiar contraseña', () => {
    it('openPasswordModal limpia el formulario y lo muestra', () => {
      setup();
      const fixture = TestBed.createComponent(LayoutComponent);
      const component = fixture.componentInstance;

      component.openPasswordModal();

      expect(component.showPasswordModal()).toBeTrue();
      expect(component.passwordError()).toBeNull();
    });

    it('savePassword rechaza una contraseña nueva corta sin llamar al servicio', async () => {
      setup();
      const fixture = TestBed.createComponent(LayoutComponent);
      const component = fixture.componentInstance;
      component.newPassword.set('corta');
      component.newPasswordRepeat.set('corta');

      await component.savePassword();

      expect(component.passwordError()).toContain('al menos 8 caracteres');
      expect(sessionSpy.changePassword).not.toHaveBeenCalled();
    });

    it('savePassword rechaza si las contraseñas nuevas no coinciden', async () => {
      setup();
      const fixture = TestBed.createComponent(LayoutComponent);
      const component = fixture.componentInstance;
      component.newPassword.set('nuevaClave123');
      component.newPasswordRepeat.set('otraClave123');

      await component.savePassword();

      expect(component.passwordError()).toContain('no coinciden');
      expect(sessionSpy.changePassword).not.toHaveBeenCalled();
    });

    it('savePassword OK: llama al servicio y cierra el modal', async () => {
      setup();
      const fixture = TestBed.createComponent(LayoutComponent);
      const component = fixture.componentInstance;
      component.currentPassword.set('actual123');
      component.newPassword.set('nuevaClave123');
      component.newPasswordRepeat.set('nuevaClave123');
      component.showPasswordModal.set(true);

      await component.savePassword();

      expect(sessionSpy.changePassword).toHaveBeenCalledWith('actual123', 'nuevaClave123');
      expect(component.showPasswordModal()).toBeFalse();
    });

    it('savePassword muestra el error del backend si falla', async () => {
      setup();
      sessionSpy.changePassword.and.rejectWith({ error: { error: 'La contraseña actual no es correcta' } });
      const fixture = TestBed.createComponent(LayoutComponent);
      const component = fixture.componentInstance;
      component.newPassword.set('nuevaClave123');
      component.newPasswordRepeat.set('nuevaClave123');

      await component.savePassword();

      expect(component.passwordError()).toBe('La contraseña actual no es correcta');
    });
  });

  it('la campanita suma los problemas de las APIs y el cajón los muestra arriba', async () => {
    fakeMedia(false);
    setup();
    TestBed.overrideProvider(AlertsService, {
      useValue: {
        getNotificationsPromise: () => Promise.resolve({
          notifications: [],
          total: 0,
          unreadCount: 2,
          apiIssues: [{ channel: 'ml', method: 'GET', endpoint: '/items', status: 403, recentHits: 11, firstAt: '2026-12-05T12:53:00Z', lastAt: '2026-12-05T21:02:00Z', sample: '{"blocked_by":"PolicyAgent"}', deprecation: null }],
        }),
        markNotificationsRead: () => Promise.resolve(),
      },
    });
    const fixture = TestBed.createComponent(LayoutComponent);
    const c = fixture.componentInstance;
    for (let i = 0; i < 50 && c.bellCount() !== 3; i++) {
      fixture.detectChanges();
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(c.bellCount()).toBe(3);
    c.toggleDrawer();
    fixture.detectChanges();
    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('Mercado Libre está rechazando');
    expect(text).toContain('GET /items');
    expect(text).toContain('PolicyAgent');
    expect(text).not.toContain('No hay notificaciones todavía');
  });
});
