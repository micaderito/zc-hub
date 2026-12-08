import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { FullPlan, FullPlanPublication, FullPlanVariant, FullQuote, HubProductsService } from '../../../core/services/hub-products.service';
import { FullSize } from '../../../core/services/pricing.service';
import { CatalogService, PublishUnit } from '../../../core/services/catalog.service';

type Step = 'choose' | 'price' | 'review' | 'progress';

/** Lo que la usuaria eligió para una variante. */
interface Choice { full: boolean; reserve: number }

const keyOf = (v: FullPlanVariant) => `${v.itemId}:${v.variationId ?? ''}`;

/**
 * "Pasar a Full" (Publicaciones → producto). Prepara una publicación de ML para mandarla a Full:
 * crea una copia con el SKU de siempre (sigue sincronizada con TN), renombra la original a
 * `<SKU>-FULL` y reparte el stock hasta el retiro (la reserva solo la vende la original).
 * Corre en el servidor (publish worker): cerrar el diálogo no lo corta.
 * Diseño: docs/plans/2026-12-01-ml-full-design.md · prototipo: docs/prototype/ml-full.html.
 */
@Component({
  selector: 'zc-full-setup-dialog',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './full-setup-dialog.component.html',
  styleUrl: './full-setup-dialog.component.scss',
})
export class FullSetupDialogComponent implements OnInit, OnDestroy {
  private readonly hub = inject(HubProductsService);
  private readonly catalog = inject(CatalogService);

  readonly productKey = input.required<string>();
  readonly productName = input<string>('');
  /** Terminó el job (bien o con errores): el padre relee lista y detalle. */
  readonly finished = output<void>();
  readonly closed = output<void>();

  readonly step = signal<Step>('choose');
  readonly plan = signal<FullPlan | null>(null);
  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly pubId = signal<string | null>(null);
  readonly choices = signal<Record<string, Choice>>({});
  readonly saving = signal(false);
  readonly units = signal<PublishUnit[]>([]);
  readonly jobStatus = signal<string | null>(null);

  // ── Paso "Precio Full" ──
  /** Unidades que se piensan mandar a Full, por variante (estiman los días en depósito). */
  readonly sendUnits = signal<Partial<Record<string, number>>>({});
  /** Tamaño de Full por variante (define el costo de almacenamiento). */
  readonly sizes = signal<Partial<Record<string, FullSize>>>({});
  /** La mercadería la lleva ella al depósito: sin costo de colecta. */
  readonly selfDelivery = signal(false);
  readonly quotes = signal<FullQuote[]>([]);
  readonly quoting = signal(false);
  /** Cambiar el precio de la publi Full al pasarla (si no, queda el de hoy). */
  readonly applyPrice = signal(true);
  /** Precio a poner por ítem de ML (en una clásica, uno para todas las variaciones). */
  readonly prices = signal<Partial<Record<string, number>>>({});
  readonly fullSizes: { key: FullSize; label: string }[] = [
    { key: 'small', label: 'Pequeño (hasta 15×20×20 cm)' },
    { key: 'medium', label: 'Mediano (hasta 28×36×51 cm)' },
    { key: 'large', label: 'Grande' },
    { key: 'xl', label: 'Extragrande' },
  ];
  /** Ítems de ML con su precio sugerido (el mayor de sus variantes: el precio es del ítem). */
  readonly priceItems = computed(() => {
    const byItem = new Map<string, { itemId: string; suggested: number; current: number; names: string[] }>();
    for (const q of this.quotes()) {
      const cur = byItem.get(q.itemId) ?? { itemId: q.itemId, suggested: 0, current: q.current.price, names: [] };
      cur.suggested = Math.max(cur.suggested, q.suggested);
      cur.names.push(this.quoteLabel(q));
      byItem.set(q.itemId, cur);
    }
    return [...byItem.values()];
  });
  private quoteTimer: ReturnType<typeof setTimeout> | undefined;

  readonly pub = computed<FullPlanPublication | null>(() => this.plan()?.publications.find((p) => p.id === this.pubId()) ?? null);
  /** Una clásica o un ítem simple pasa entero a la logística Full; una ficha UP, ítem por ítem. */
  readonly wholeItem = computed(() => this.pub()?.format !== 'up');
  /**
   * Ficha de User Products: no se copia ni se renombra. Se le agrega una opción de venta al mismo
   * producto (comparten SKU y stock) y se anota cuántas unidades se mandan; el stock se descuenta
   * cuando la usuaria confirma el envío (CLAUDE.md, "Envíos Full").
   */
  readonly optionMode = computed(() => this.pub()?.format === 'up');
  readonly rows = computed(() => {
    const p = this.pub();
    if (!p) return [];
    const c = this.choices();
    return p.variants.map((v) => {
      const ch = c[keyOf(v)] ?? { full: false, reserve: 0 };
      const reserve = ch.full ? ch.reserve : 0;
      return { v, key: keyOf(v), full: ch.full, reserve, copy: v.stock - reserve };
    });
  });
  readonly chosen = computed(() => this.rows().filter((r) => r.full));
  readonly invalid = computed(() => this.chosen().some((r) => r.reserve < 0 || (!this.optionMode() && r.reserve > r.v.stock) || !Number.isInteger(r.reserve)));
  /** Opción de venta: alguna variante manda más de lo que tiene cargado hoy (se avisa, no se bloquea). */
  readonly overStock = computed(() => this.optionMode() && this.chosen().some((r) => r.reserve > r.v.stock));
  readonly canContinue = computed(() => this.chosen().length > 0 && !this.invalid());
  readonly jobDone = computed(() => ['done', 'error', 'cancelled'].includes(this.jobStatus() ?? ''));
  readonly unitsOk = computed(() => this.units().filter((u) => u.status === 'ok').length);

  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private destroyed = false;

  async ngOnInit(): Promise<void> {
    try {
      const plan = await this.hub.fullPlan(this.productKey());
      this.plan.set(plan);
      const id = plan.defaultId ?? plan.publications[0]?.id ?? null;
      if (id) this.selectPublication(id);
    } catch (e) {
      this.error.set(this.message(e, 'No pudimos traer las publicaciones de este producto.'));
    } finally {
      this.loading.set(false);
    }
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    clearTimeout(this.pollTimer);
    clearTimeout(this.quoteTimer);
  }

  selectPublication(id: string): void {
    this.pubId.set(id);
    const p = this.plan()?.publications.find((x) => x.id === id);
    const next: Record<string, Choice> = {};
    // Con una sola variante va sí o sí; con varias arranca todo tildado menos lo que no se puede.
    for (const v of p?.variants ?? []) next[keyOf(v)] = { full: !v.blocked, reserve: v.suggestedReserve };
    this.choices.set(next);
  }

  toggle(key: string): void {
    const c = this.choices();
    const cur = c[key];
    if (!cur) return;
    this.choices.set({ ...c, [key]: { ...cur, full: !cur.full } });
  }

  /** En el modo opción de venta las unidades no tienen tope: el stock se puede cargar después. */
  maxFor(stock: number): number {
    return this.optionMode() ? Number.MAX_SAFE_INTEGER : stock;
  }

  setReserve(key: string, raw: string | number, max: number): void {
    const n = Math.floor(Number(raw));
    const c = this.choices();
    const cur = c[key];
    if (!cur) return;
    const reserve = Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : 0;
    this.choices.set({ ...c, [key]: { ...cur, reserve } });
  }

  /** Pasa al paso de precio: arranca con las unidades = la reserva elegida. */
  goToPrice(): void {
    const units: Partial<Record<string, number>> = { ...this.sendUnits() };
    for (const r of this.chosen()) if (units[r.key] == null) units[r.key] = Math.max(1, r.reserve);
    this.sendUnits.set(units);
    this.step.set('price');
    void this.loadQuotes();
  }

  setUnits(key: string, raw: string | number): void {
    const n = Math.max(0, Math.floor(Number(raw) || 0));
    this.sendUnits.update((u) => ({ ...u, [key]: n }));
    this.scheduleQuotes();
  }

  setSize(key: string, size: FullSize): void {
    this.sizes.update((z) => ({ ...z, [key]: size }));
    this.scheduleQuotes();
  }

  toggleSelfDelivery(): void {
    this.selfDelivery.update((v) => !v);
    this.scheduleQuotes();
  }

  setPrice(itemId: string, raw: string | number): void {
    const n = Math.round(Number(raw) || 0);
    this.prices.update((p) => ({ ...p, [itemId]: n }));
  }

  quoteFor(key: string): FullQuote | undefined {
    return this.quotes().find((q) => `${q.itemId}:${q.variationId ?? ''}` === key);
  }

  quoteLabel(q: FullQuote): string {
    const r = this.chosen().find((x) => x.key === `${q.itemId}:${q.variationId ?? ''}`);
    return r ? this.variantLabel(r.v) : q.sku;
  }

  money(n: number | null | undefined): string {
    return n == null ? '—' : '$' + Math.round(n).toLocaleString('es-AR');
  }

  private scheduleQuotes(): void {
    clearTimeout(this.quoteTimer);
    this.quoteTimer = setTimeout(() => void this.loadQuotes(), 400);
  }

  private async loadQuotes(): Promise<void> {
    const chosen = this.chosen();
    if (!chosen.length) return;
    this.quoting.set(true);
    this.error.set(null);
    try {
      const units = this.sendUnits();
      const sizes = this.sizes();
      const { full, quotes } = await this.hub.fullQuote(this.productKey(), {
        variants: chosen.map((r) => ({
          itemId: r.v.itemId,
          variationId: r.v.variationId,
          units: units[r.key] ?? r.reserve,
          size: sizes[r.key],
          selfDelivery: this.selfDelivery(),
        })),
      });
      // El tamaño arranca en el default de Ajustes.
      const z = { ...sizes };
      for (const r of chosen) if (!z[r.key]) z[r.key] = full.defaultSize;
      this.sizes.set(z);
      this.quotes.set(quotes);
      // El precio de cada ítem arranca en el sugerido; uno que ya tocó la usuaria se respeta.
      const p = { ...this.prices() };
      for (const it of this.priceItems()) if (!p[it.itemId]) p[it.itemId] = it.suggested;
      this.prices.set(p);
    } catch (e) {
      this.error.set(this.message(e, 'No pudimos calcular el precio. Podés seguir sin cambiarlo.'));
    } finally {
      this.quoting.set(false);
    }
  }

  async start(): Promise<void> {
    const p = this.pub();
    if (!p || !this.canContinue()) return;
    this.saving.set(true);
    this.error.set(null);
    try {
      const { jobId } = await this.hub.startFull(this.productKey(), {
        publicationId: p.id,
        variants: this.rows().map((r) => ({ itemId: r.v.itemId, variationId: r.v.variationId, full: r.full, reserve: r.reserve, ...(this.optionMode() ? { units: r.reserve } : {}) })),
        prices: this.applyPrice()
          ? this.priceItems().map((it) => ({ itemId: it.itemId, price: this.prices()[it.itemId] ?? it.suggested })).filter((x) => x.price > 0)
          : [],
      });
      this.step.set('progress');
      this.jobStatus.set('pending');
      void this.poll(jobId);
    } catch (e) {
      this.error.set(this.message(e, 'No se pudo empezar. Probá de nuevo.'));
    } finally {
      this.saving.set(false);
    }
  }

  private async poll(jobId: string): Promise<void> {
    if (this.destroyed) return;
    try {
      const { job, units } = await this.catalog.getPublishJob(jobId);
      this.units.set([...units].sort((a, b) => a.seq - b.seq));
      this.jobStatus.set(job.status);
      if (this.jobDone()) {
        this.finished.emit();
        return;
      }
    } catch {
      // Un fallo de red puntual no corta: el job sigue en el servidor.
    }
    this.pollTimer = setTimeout(() => void this.poll(jobId), 1500);
  }

  unitLabel(u: PublishUnit): string {
    const i = u.unitKey.indexOf(':');
    const step = u.unitKey.slice(0, i);
    const sku = u.unitKey.slice(i + 1);
    if (step === 'option') return `Agregar la opción de venta con envío propio (${sku})`;
    if (step === 'plan') return `Anotar lo que mandás a Full (${sku})`;
    if (step === 'copy') return `Crear la publicación normal (${sku})`;
    if (step === 'rename') return `Renombrar la original a ${sku}-FULL`;
    if (step === 'stock') return `Repartir el stock de ${sku}`;
    if (step === 'price') return `Precio de la publi Full (${sku})`;
    return u.unitKey;
  }

  variantLabel(v: FullPlanVariant): string {
    return v.name || v.sku || 'Sin variantes';
  }

  private message(e: unknown, fallback: string): string {
    return e instanceof HttpErrorResponse && e.error?.error ? String(e.error.error) : fallback;
  }
}
