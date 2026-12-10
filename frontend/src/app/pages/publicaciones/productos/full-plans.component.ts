import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { FullSentPreviewItem, HubFullPlan, HubProductsService } from '../../../core/services/hub-products.service';
import { CanWriteDirective } from '../../../shared/directives/can-write.directive';

/**
 * Envíos a Full por opción de venta (ficha de User Products): el mismo producto de ML con dos opciones
 * de venta que comparten SKU y stock. Muestra lo que se piensa mandar y el estado de cada envío.
 * - **Mandé unidades a Full**: dos pasos. Primero cuántas se llevaron; después los números de hoy en
 *   ML y en Tienda Nube y en cuánto quedan. Recién con "Confirmar" se escribe (nunca solo).
 * - Cuando ML tiene la mercadería (`active`) o la recibió sin que se registrara el envío, avisa para
 *   revisar el stock propio: no sabemos si ML además lo descuenta solo.
 * Ver backend/src/services/mlFullPlans.js.
 */
@Component({
  selector: 'zc-full-plans',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CanWriteDirective],
  templateUrl: './full-plans.component.html',
  styleUrl: './full-reserves.component.scss',
})
export class FullPlansComponent {
  private readonly hub = inject(HubProductsService);

  readonly productKey = input.required<string>();
  readonly plans = input.required<HubFullPlan[]>();
  /** Dentro de una hoja/diálogo (Productos): sin la tarjeta ni el título, que ya los pone la hoja. */
  readonly embedded = input(false);
  /** Se escribió algo: el padre relee el detalle. */
  readonly changed = output<string>();

  readonly error = signal<string | null>(null);
  readonly busy = signal(false);
  readonly planned = computed(() => this.plans().filter((p) => p.status === 'planned'));

  // ── "Mandé unidades a Full" ──
  readonly sentOpen = signal(false);
  readonly sentUnits = signal<Partial<Record<number, number>>>({});
  readonly preview = signal<FullSentPreviewItem[] | null>(null);

  label(p: HubFullPlan): string {
    return p.name || p.sku;
  }

  statusLabel(p: HubFullPlan): string {
    if (p.status === 'planned') return p.needsConfirm ? 'ML ya recibió mercadería' : 'A mandar';
    if (p.status === 'sent') return 'Enviado · esperando que ML lo reciba';
    if (p.status === 'active') return 'Full activo';
    return 'Cancelado';
  }

  /**
   * El precio Full que se eligió en el asistente y en qué quedó: se pone en la opción Full recién
   * cuando ML recibe la mercadería (antes la original vende con envío propio). `null` sin precio.
   */
  priceNote(p: HubFullPlan): string | null {
    if (!(Number(p.fullPrice) > 0) || p.status === 'cancelled') return null;
    const price = this.money(p.fullPrice!);
    if (p.priceAppliedAt) return `Precio Full ${price}: aplicado cuando Mercado Libre recibió la mercadería.`;
    const same = Number(p.fullItemPrice) > 0 && Math.round(Number(p.fullItemPrice)) === Math.round(Number(p.fullPrice));
    const today = Number(p.fullItemPrice) > 0 ? ` (hoy ${this.money(p.fullItemPrice!)}${same ? ', ya está así' : ''})` : '';
    return `Precio Full elegido ${price}${today}: se pone cuando Mercado Libre reciba la mercadería.`;
  }

  private money(n: number): string {
    return '$' + Math.round(n).toLocaleString('es-AR');
  }

  async setUnits(p: HubFullPlan, raw: string | number): Promise<void> {
    const units = Math.max(0, Math.floor(Number(raw) || 0));
    if (units === p.units) return;
    await this.run(() => this.hub.updateFullPlanUnits(this.productKey(), p.id, units), `${this.label(p)}: a mandar ${units}.`);
  }

  async cancel(p: HubFullPlan): Promise<void> {
    // Con el envío ya mandado la opción con envío propio se queda (sigue vendiendo lo que no se mandó).
    const planned = p.status === 'planned';
    const what = planned
      ? 'Se finaliza en Mercado Libre la opción de venta que se agregó para Full y la publicación queda como antes.'
      : 'Las unidades ya figuran como enviadas: la opción de venta se queda en Mercado Libre.';
    if (!confirm(`¿Cancelar el envío a Full de ${this.label(p)}? ${what} No se toca el stock.`)) return;
    await this.run(
      () => this.hub.cancelFullPlan(this.productKey(), p.id),
      planned ? 'Envío a Full cancelado y opción de venta finalizada en Mercado Libre.' : 'Envío a Full cancelado.',
    );
  }

  async ack(p: HubFullPlan): Promise<void> {
    await this.run(() => this.hub.ackFullPlan(this.productKey(), p.id), 'Listo.');
  }

  openSent(): void {
    const units: Partial<Record<number, number>> = {};
    for (const p of this.planned()) units[p.id] = p.units;
    this.sentUnits.set(units);
    this.preview.set(null);
    this.error.set(null);
    this.sentOpen.set(true);
  }

  setSent(p: HubFullPlan, raw: string | number): void {
    const n = Math.max(0, Math.floor(Number(raw) || 0));
    this.sentUnits.update((u) => ({ ...u, [p.id]: n }));
  }

  /** Los que se ponen en 0 no salieron en este retiro: no se mandan y siguen pendientes. */
  private sentBody(): { planId: number; units: number }[] {
    return this.planned().map((p) => ({ planId: p.id, units: this.sentUnits()[p.id] ?? p.units }));
  }

  /** Paso 1 → 2: pide los números de hoy y en cuánto quedan. No escribe nada. */
  async review(): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    try {
      const { items } = await this.hub.previewFullSent(this.productKey(), this.sentBody());
      this.preview.set(items);
    } catch (e) {
      this.error.set(this.message(e, 'No pudimos leer el stock de hoy. Probá de nuevo.'));
    } finally {
      this.busy.set(false);
    }
  }

  async confirmSent(): Promise<void> {
    const items = this.preview();
    if (!items) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      const res = await this.hub.confirmFullSent(
        this.productKey(),
        items.map((it) => ({ planId: it.planId, units: it.units })),
        items.map((it) => ({ planId: it.planId, mlBefore: it.ml.before })),
      );
      const problems = (res?.results ?? []).flatMap((r) => [
        ...(r.ml.queued ? [] : [`${r.sku}: Mercado Libre no tomó el cambio (el envío sigue pendiente, probá de nuevo)`]),
        ...(r.tn && !r.tn.ok ? [`${r.sku}: Tienda Nube no tomó el stock, ponelo a mano en ${r.tn.qty}`] : []),
      ]);
      this.sentOpen.set(false);
      if (problems.length) {
        this.error.set(problems.join(' · '));
        this.changed.emit('Se registró el envío, con avisos (abajo).');
      } else {
        this.changed.emit('Listo: se restó lo que mandaste en Mercado Libre y en Tienda Nube.');
      }
    } catch (e) {
      // 409: el stock cambió mientras se confirmaba (una venta): se vuelve a pedir la vista previa.
      if (e instanceof HttpErrorResponse && e.status === 409) this.preview.set(null);
      this.error.set(this.message(e, 'No se pudo registrar el envío. Probá de nuevo.'));
    } finally {
      this.busy.set(false);
    }
  }

  private async run(fn: () => Promise<unknown>, done: string): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    try {
      await fn();
      this.changed.emit(done);
    } catch (e) {
      this.error.set(this.message(e, 'No se pudo guardar. Probá de nuevo.'));
    } finally {
      this.busy.set(false);
    }
  }

  private message(e: unknown, fallback: string): string {
    return e instanceof HttpErrorResponse && e.error?.error ? String(e.error.error) : fallback;
  }
}
