import { ChangeDetectionStrategy, Component, computed, inject, input, OnInit, output, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { HubFullReserve, HubProductsService } from '../../../core/services/hub-products.service';

export type FullSplitMode = 'split' | 'manual';

interface Draft {
  full: number;
  shared: number;
}

/**
 * "Repartir stock" con la publi Full (después de "Pasar a Full"): por variante, cuánto vende la
 * publi Full (su reserva) y cuánto la publi normal + Tienda Nube.
 * - **Repartir**: el total no cambia; lo que se saca de la Full va a la normal y TN, y al revés.
 * - **A mano**: los dos números libres (cuando el stock real cambió: se contó de nuevo, se rompió algo).
 * Se manda en valores absolutos a `POST /hub-products/:key/full/split`. Se usa desde Publicaciones
 * (tarjeta de la reserva) y desde Productos (chip "Full" de cada par).
 */
@Component({
  selector: 'zc-full-split-dialog',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './full-split-dialog.component.html',
  styleUrl: './full-split-dialog.component.scss',
})
export class FullSplitDialogComponent implements OnInit {
  private readonly hub = inject(HubProductsService);

  readonly productKey = input.required<string>();
  readonly reserves = input.required<HubFullReserve[]>();
  readonly productName = input<string | null>(null);
  /** Se guardó: el texto es el aviso para mostrar arriba. */
  readonly done = output<string>();
  /** Lo que se guardó, por variante (valores absolutos): para mostrarlo mientras ML lo aplica. */
  readonly applied = output<{ sku: string; full: number; shared: number }[]>();
  readonly closed = output<void>();

  readonly mode = signal<FullSplitMode>('split');
  readonly drafts = signal<Partial<Record<string, Draft>>>({});
  readonly saving = signal(false);
  readonly error = signal<string | null>(null);

  readonly rows = computed(() =>
    this.reserves().map((r) => {
      const sharedNow = this.shared(r);
      const total = r.full.stock + sharedNow;
      const d = this.drafts()[r.sku] ?? { full: r.full.stock, shared: sharedNow };
      const changed = d.full !== r.full.stock || d.shared !== sharedNow || this.desync(r);
      const invalid = d.full < 0 || d.shared < 0 || (this.mode() === 'split' && d.full > total);
      return { r, sharedNow, total, full: d.full, shared: d.shared, changed, invalid };
    }),
  );
  readonly anyChanged = computed(() => this.rows().some((x) => x.changed));
  readonly invalid = computed(() => this.rows().some((x) => x.invalid));
  readonly anyMarked = computed(() => this.reserves().some((r) => r.mlMarked));

  ngOnInit(): void {
    this.reset();
  }

  label(r: HubFullReserve): string {
    return r.name || r.sku;
  }

  /** Stock de la publi normal + TN (si están desparejas, el menor: es lo que se puede vender seguro). */
  shared(r: HubFullReserve): number {
    const v = Math.min(r.normal?.stock ?? Infinity, r.tn?.stock ?? Infinity);
    return Number.isFinite(v) ? v : 0;
  }

  /** La publi normal y TN no tienen el mismo número: guardar las deja iguales. */
  desync(r: HubFullReserve): boolean {
    return !!r.normal && !!r.tn && r.normal.stock !== r.tn.stock;
  }

  setMode(m: FullSplitMode): void {
    this.mode.set(m);
    // Al volver a "Repartir" el total vuelve a ser el de hoy: se arranca de lo que hay.
    if (m === 'split') this.reset();
  }

  /** En "Repartir": la reserva de la Full; la normal + TN es el resto del total. */
  setFull(r: HubFullReserve, raw: string | number): void {
    const n = Math.max(0, Math.floor(Number(raw) || 0));
    const total = r.full.stock + this.shared(r);
    this.drafts.update((d) => {
      const cur = d[r.sku] ?? { full: r.full.stock, shared: this.shared(r) };
      if (this.mode() === 'split') {
        const full = Math.min(n, total);
        return { ...d, [r.sku]: { full, shared: total - full } };
      }
      return { ...d, [r.sku]: { ...cur, full: n } };
    });
  }

  /** En "Repartir" mueve el total al revés; "A mano" solo cambia la normal + TN. */
  setShared(r: HubFullReserve, raw: string | number): void {
    const n = Math.max(0, Math.floor(Number(raw) || 0));
    const total = r.full.stock + this.shared(r);
    this.drafts.update((d) => {
      const cur = d[r.sku] ?? { full: r.full.stock, shared: this.shared(r) };
      if (this.mode() === 'split') {
        const shared = Math.min(n, total);
        return { ...d, [r.sku]: { full: total - shared, shared } };
      }
      return { ...d, [r.sku]: { ...cur, shared: n } };
    });
  }

  step(r: HubFullReserve, which: 'full' | 'shared', delta: number): void {
    const x = this.rows().find((y) => y.r.sku === r.sku);
    if (!x) return;
    if (which === 'full') this.setFull(r, x.full + delta);
    else this.setShared(r, x.shared + delta);
  }

  async save(): Promise<void> {
    if (this.invalid() || !this.anyChanged() || this.saving()) return;
    this.saving.set(true);
    this.error.set(null);
    try {
      const variants = this.rows().filter((x) => x.changed).map((x) => ({ sku: x.r.sku, full: x.full, shared: x.shared }));
      await this.hub.splitFull(this.productKey(), variants);
      this.applied.emit(variants);
      const one = variants.length === 1 ? this.rows().find((x) => x.r.sku === variants[0].sku) : null;
      this.done.emit(one
        ? `Listo: ${this.label(one.r)} queda con ${one.full} en la publi Full y ${one.shared} en la normal y Tienda Nube.`
        : `Listo: se guardó el reparto de ${variants.length} variantes.`);
    } catch (e) {
      this.error.set(e instanceof HttpErrorResponse && e.error?.error ? String(e.error.error) : 'No se pudo guardar. Probá de nuevo.');
    } finally {
      this.saving.set(false);
    }
  }

  private reset(): void {
    const d: Partial<Record<string, Draft>> = {};
    for (const r of this.reserves()) d[r.sku] = { full: r.full.stock, shared: this.shared(r) };
    this.drafts.set(d);
  }
}
