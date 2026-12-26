import { Component, computed, inject, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CurrencyInputDirective } from '../../../../directives/currency-input.directive';
import { MlRow, TnRow, mlLabel, tnLabel } from '../../../../core/services/conflicts.service';
import { SessionService } from '../../../../core/services/session.service';
import { CanWriteDirective } from '../../../../shared/directives/can-write.directive';
import { ProductThumbComponent } from '../../../../shared/components/product-thumb/product-thumb.component';
import { FullPlanInfo } from '../../../../core/services/hub-products.service';

export interface PairPrices {
  priceML: number;
  priceTN: number;
  syncStock: number;
}

@Component({
  selector: 'zc-pair-card',
  standalone: true,
  imports: [CanWriteDirective, FormsModule, CurrencyInputDirective, ProductThumbComponent],
  templateUrl: './pair-card.component.html',
  styleUrl: './pair-card.component.scss',
})
export class PairCardComponent {
  readonly session = inject(SessionService);
  readonly pair = input.required<{ ml: MlRow; tn: TnRow; sku?: string }>();
  /** Nombre del pack al que pertenece el SKU del par, si alguno (ver Productos → Packs). */
  readonly packName = input<string | null>(null);
  /** Unidades guardadas en el depósito Marañón (0 = no se muestra el chip). */
  readonly depositoStock = input(0);
  /** Stock propio de la publi Full del SKU (`null` = no tiene publi Full con reserva). */
  readonly fullStock = input<number | null>(null);
  /** Envío a Full por opción de venta (mismo SKU en ML): texto corto del chip y su explicación. */
  readonly fullPlan = input<FullPlanInfo | null>(null);
  readonly prices = input.required<PairPrices>();
  readonly displayStockML = input.required<number>();
  readonly displayStockTN = input.required<number>();
  readonly isPending = input(false);
  /**
   * Hay un cambio de stock esperando en la cola de ML: todavía no se aplicó, así que los canales
   * difieren por eso y no por un conflicto. Ver `isStockQueued` en el badge.
   */
  readonly isStockQueued = input(false);
  readonly isCollapsed = input(false);
  readonly syncError = input<string | null>(null);
  /** Ya existe una regla de alerta para este SKU (ver Alertas → Reglas): pinta la campanita. */
  readonly hasAlert = input(false);
  /** Proveedor vigente + config ("Punto Cero · General"); `null` = sin proveedor. */
  readonly supplierLabel = input<string | null>(null);
  /** Muestra el tilde para la selección masiva (asignar proveedor a varios). */
  readonly selectable = input(false);
  readonly selected = input(false);

  readonly toggleCollapse = output<void>();
  readonly updatePrices = output<void>();
  readonly syncStock = output<void>();
  readonly showHistory = output<void>();
  readonly editSupplier = output<void>();
  /** Abrir el modal de la alerta de stock (crear, cambiar, silenciar o quitar). */
  readonly editAlert = output<void>();
  /** Abrir "Repartir stock con Full". */
  readonly editFull = output<void>();
  /** Abrir el panel del envío a Full (unidades a mandar, "Mandé unidades"). */
  readonly editFullPlan = output<void>();
  readonly selectToggle = output<void>();

  protected mlLabel = mlLabel;
  protected tnLabel = tnLabel;

  /** Fotos del zoom: la de ML y la de TN. Con las flechas se pasa de un canal al otro. */
  readonly photos = computed(() => [this.pair().ml.thumbnail, this.pair().tn.thumbnail]);

  /** Título del producto (con la variante): el de la publicación de ML. */
  readonly title = computed(() => mlLabel(this.pair().ml));

  /** Nombre de la publicación de TN, solo si no es el mismo que el título (sin mayúsculas ni acentos). */
  readonly tnTitle = computed(() => {
    const tn = tnLabel(this.pair().tn);
    return norm(tn) === norm(this.title()) ? null : tn;
  });

  /** Precio corto para la cabecera plegada ("$ 36.000"). */
  money(v: number | null | undefined): string {
    return v ? '$ ' + Math.round(Number(v)).toLocaleString('es-AR') : '—';
  }

  /** Se tocó algún precio respecto del publicado: recién ahí aparece "Actualizar precios". */
  get pricesDirty(): boolean {
    const p = this.prices();
    return this.priceChanged(p.priceML, this.pair().ml.price) || this.priceChanged(p.priceTN, this.pair().tn.price);
  }

  get dirtyLabel(): string {
    const p = this.prices();
    const ml = this.priceChanged(p.priceML, this.pair().ml.price);
    const tn = this.priceChanged(p.priceTN, this.pair().tn.price);
    return ml && tn ? 'Cambiaste el precio de ML y de TN' : ml ? 'Cambiaste el precio de ML' : 'Cambiaste el precio de TN';
  }

  /** Vuelve los precios a los publicados. */
  discardPrices(): void {
    const p = this.prices();
    p.priceML = this.pair().ml.price ?? 0;
    p.priceTN = this.pair().tn.price ?? 0;
  }

  /** +/− del "Dejar los dos en". */
  stepStock(delta: number): void {
    const p = this.prices();
    p.syncStock = Math.max(0, Math.floor(Number(p.syncStock) || 0) + delta);
  }

  private priceChanged(value: number, published: number | null | undefined): boolean {
    return Number(value) > 0 && Number(value) !== Number(published ?? 0);
  }

  /** El título ya trae la variante (`mlLabel`); abajo va el SKU. */
  get photoSubtitle(): string | null {
    const sku = this.alertSku;
    return sku ? 'SKU ' + sku : null;
  }

  get isStockSynced(): boolean {
    return this.displayStockML() === this.displayStockTN();
  }

  /** SKU efectivo del par, para la campanita de la alerta de stock. */
  get alertSku(): string {
    return this.pair().sku || this.pair().ml.sku || this.pair().tn.sku || '';
  }

  /**
   * Estado del badge de stock. Una escritura en cola gana sobre la comparación de valores: mientras
   * el worker no la aplicó, los canales difieren por eso y llamarlo "Stock distinto" sería avisar
   * de un conflicto que no existe. Si la tarea falla sale de la cola, y ahí el conflicto sí es real.
   */
  get stockBadge(): { label: string; icon: string; variant: 'ok' | 'warn' | 'busy' } {
    if (this.isStockQueued()) return { label: 'Actualizándose…', icon: 'ti-clock', variant: 'busy' };
    return this.isStockSynced
      ? { label: 'Mismo stock', icon: 'ti-check', variant: 'ok' }
      : { label: 'Stock distinto', icon: 'ti-alert-triangle', variant: 'warn' };
  }
}

function norm(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}
