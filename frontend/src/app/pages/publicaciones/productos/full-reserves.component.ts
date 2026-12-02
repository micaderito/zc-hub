import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { HubFullReserve, HubProductsService } from '../../../core/services/hub-products.service';
import { CanWriteDirective } from '../../../shared/directives/can-write.directive';

/**
 * Publi Full en preparación (hasta que ML se lleva la mercadería): la RESERVA de la publi Full
 * (solo la vende ella) al lado del stock compartido de la copia + Tienda Nube.
 * - "Pasar unidades" mueve stock entre las dos sin cambiar el total (la Full es la que más vende y
 *   si llega a 0 ML la pausa).
 * - "Mandé unidades a Full" se usa el día del retiro: la reserva queda en 0 y lo que no se mandó
 *   vuelve a la copia + TN (o lo que se mandó de más sale de ahí).
 * Diseño: docs/plans/2026-12-01-ml-full-design.md.
 */
@Component({
  selector: 'zc-full-reserves',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CanWriteDirective],
  templateUrl: './full-reserves.component.html',
  styleUrl: './full-reserves.component.scss',
})
export class FullReservesComponent {
  private readonly hub = inject(HubProductsService);

  readonly productKey = input.required<string>();
  readonly reserves = input.required<HubFullReserve[]>();
  /** Se escribió algo: el padre relee el detalle (la foto se actualiza al terminar la Cola ML). */
  readonly changed = output<string>();

  /** Cuántas unidades pasar, por SKU (el +/− de cada fila). */
  readonly moveQty = signal<Partial<Record<string, number>>>({});
  readonly busy = signal<string | null>(null);
  readonly error = signal<string | null>(null);

  // ── "Mandé unidades a Full" ──
  readonly sentOpen = signal(false);
  readonly sentUnits = signal<Partial<Record<string, number>>>({});
  readonly sending = signal(false);
  readonly sentRows = computed(() =>
    this.reserves().map((r) => {
      const units = this.sentUnits()[r.sku] ?? r.full.stock;
      const delta = r.full.stock - units;
      const shared = Math.min(r.normal?.stock ?? Infinity, r.tn?.stock ?? Infinity);
      const sharedNow = Number.isFinite(shared) ? shared : 0;
      return { r, units, delta, after: sharedNow + delta, invalid: units < 0 || sharedNow + delta < 0 };
    }),
  );
  readonly sentInvalid = computed(() => this.sentRows().some((x) => x.invalid));

  label(r: HubFullReserve): string {
    return r.name || r.sku;
  }

  shared(r: HubFullReserve): number {
    const v = Math.min(r.normal?.stock ?? Infinity, r.tn?.stock ?? Infinity);
    return Number.isFinite(v) ? v : 0;
  }

  qty(r: HubFullReserve): number {
    return this.moveQty()[r.sku] ?? 1;
  }

  setQty(r: HubFullReserve, raw: string | number): void {
    const n = Math.max(1, Math.floor(Number(raw) || 1));
    this.moveQty.update((m) => ({ ...m, [r.sku]: n }));
  }

  /** dir = +1: de la copia a la Full; −1: de la Full a la copia. */
  async move(r: HubFullReserve, dir: 1 | -1): Promise<void> {
    const q = this.qty(r) * dir;
    this.busy.set(r.sku);
    this.error.set(null);
    try {
      await this.hub.moveFull(this.productKey(), r.sku, q);
      this.changed.emit(dir > 0
        ? `Listo: ${Math.abs(q)} de ${this.label(r)} pasaron a la publi Full.`
        : `Listo: ${Math.abs(q)} de ${this.label(r)} volvieron a la publi normal y Tienda Nube.`);
    } catch (e) {
      this.error.set(this.message(e, 'No se pudo pasar el stock. Probá de nuevo.'));
    } finally {
      this.busy.set(null);
    }
  }

  openSent(): void {
    const units: Partial<Record<string, number>> = {};
    for (const r of this.reserves()) units[r.sku] = r.full.stock;
    this.sentUnits.set(units);
    this.error.set(null);
    this.sentOpen.set(true);
  }

  setSent(r: HubFullReserve, raw: string | number): void {
    const n = Math.max(0, Math.floor(Number(raw) || 0));
    this.sentUnits.update((u) => ({ ...u, [r.sku]: n }));
  }

  async confirmSent(): Promise<void> {
    if (this.sentInvalid()) return;
    this.sending.set(true);
    this.error.set(null);
    try {
      await this.hub.sentFull(this.productKey(), this.sentRows().map((x) => ({ sku: x.r.sku, units: x.units })));
      this.sentOpen.set(false);
      this.changed.emit('Listo: la publi Full queda sin stock propio hasta que Mercado Libre reciba la mercadería y active Full.');
    } catch (e) {
      this.error.set(this.message(e, 'No se pudo registrar el envío. Probá de nuevo.'));
    } finally {
      this.sending.set(false);
    }
  }

  private message(e: unknown, fallback: string): string {
    return e instanceof HttpErrorResponse && e.error?.error ? String(e.error.error) : fallback;
  }
}
