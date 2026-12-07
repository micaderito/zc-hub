import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { lastValueFrom } from 'rxjs';
import { ApiService } from './api.service';

export const DISPATCH_QUERY_KEY = ['dispatch', 'list'] as const;
export const DISPATCH_NOTES_QUERY_KEY = ['dispatch', 'notes'] as const;

export type DispatchChannel = 'ml' | 'tn';
export type DispatchBucket = 'cancelled' | 'overdue' | 'today' | 'upcoming' | 'dispatched';
export type DispatchTone = 'ok' | 'warn' | 'err' | 'neutral';

export interface DispatchItem {
  sku: string | null;
  /** Venta de una publi Full en preparación (SKU `-FULL`): sale de su reserva. */
  full?: boolean;
  title: string;
  variation: string | null;
  qty: number;
  thumb: string | null;
  /** Fotos grandes, para el zoom. */
  pictures: string[];
}

/** Nota de la venta tal como está en ML/TN. `buyer`: la que deja el comprador al pagar (solo TN). */
export interface DispatchNote {
  text: string;
  author: 'seller' | 'buyer';
}

export interface DispatchPackage {
  channel: DispatchChannel;
  /** ML: pack_id ?? order_id (el nro de venta que se ve en ML). TN: id interno de la orden. */
  saleId: string;
  orderIds?: string[];
  /** TN: nro de orden visible. */
  orderNumber?: string | null;
  /** ML: apodo. TN: quien recibe. */
  buyer: string | null;
  /** ML: nombre y apellido. TN: quien pagó, si no es quien recibe. Para buscar. */
  buyerName?: string | null;
  city: string | null;
  createdAt: string | null;
  logisticType: string | null;
  shipStatus: string | null;
  substatus: string | null;
  shippingMethod: string | null;
  deadline: string | null;
  /** true si `deadline` trae hora exacta (SLA de ML); false si es solo el día. */
  deadlineHasTime: boolean;
  deadlineDay: string | null;
  slaStatus: string | null;
  bufferedUntil: string | null;
  bufferedDay: string | null;
  cancelled: boolean;
  cancelledAt?: string | null;
  /** ML: cuándo se entregó en el punto (bucket 'dispatched'); null si ML no lo informa. */
  dispatchedAt?: string | null;
  bucket: DispatchBucket;
  state: { label: string; tone: DispatchTone };
  preparedAt: string | null;
  preparedBy: string | null;
  notes?: DispatchNote[];
  items: DispatchItem[];
}

export interface DispatchList {
  generatedAt: string;
  /** `YYYY-MM-DD` de hoy en Argentina, según el backend. */
  today: string;
  packages: DispatchPackage[];
  errors: { ml?: string; tn?: string };
  /** Solo del front: cuándo se pidió esta lista (`Date.now()`), para no pisar tildes guardados después. */
  requestedAt?: number;
}

/** Notas de las ventas de ML por `saleId`, aparte de la lista (llegan después). */
export interface DispatchNotes {
  generatedAt: string;
  notes: Record<string, DispatchNote[]>;
  /** Cuántas ventas no se pudieron leer (429): sus notas pueden faltar. */
  failed: number;
}

@Injectable({ providedIn: 'root' })
export class DispatchService {
  private readonly http = inject(HttpClient);
  private readonly api = inject(ApiService);

  getList(refresh = false): Promise<DispatchList> {
    const qs = refresh ? '?refresh=1' : '';
    return lastValueFrom(this.http.get<DispatchList>(`${this.api.baseUrl}/dispatch${qs}`));
  }

  getNotes(): Promise<DispatchNotes> {
    return lastValueFrom(this.http.get<DispatchNotes>(`${this.api.baseUrl}/dispatch/notes`));
  }

  setPrepared(pkg: Pick<DispatchPackage, 'channel' | 'saleId'>, prepared: boolean): Promise<unknown> {
    const url = `${this.api.baseUrl}/dispatch/${pkg.channel}/${encodeURIComponent(pkg.saleId)}/prepared`;
    return lastValueFrom(prepared ? this.http.put(url, {}) : this.http.delete(url));
  }

  markCancelSeen(pkg: Pick<DispatchPackage, 'channel' | 'saleId'>): Promise<unknown> {
    return lastValueFrom(
      this.http.put(`${this.api.baseUrl}/dispatch/${pkg.channel}/${encodeURIComponent(pkg.saleId)}/cancel-seen`, {})
    );
  }
}
