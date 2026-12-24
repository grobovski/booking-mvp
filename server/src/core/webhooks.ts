import { createHmac } from 'crypto';
import { Db } from '../db';
import { AppError } from './errors';

export type WebhookEvent = 'booking.created' | 'booking.cancelled';

export interface Delivery {
  id: number;
  event: string;
  url: string;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  responseCode: number | null;
  lastError: string | null;
  nextAttemptAt: string;
  createdAt: string;
  deliveredAt: string | null;
  payload: string;
}

export type Sender = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ status: number }>;

/** Паузы между попытками. После последней доставка помечается как неудачная и ждёт ручного повтора. */
export const RETRY_DELAYS_MS = [10_000, 60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000];
const TIMEOUT_MS = 5_000;

export const sign = (secret: string, body: string): string => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

/**
 * Очередь исходящих webhook. Запись в очередь делается в той же транзакции, что и бронь:
 * бронь без уведомления или уведомление без брони появиться не могут.
 * Отправка идёт отдельно и не задерживает ответ клиенту.
 */
export class Webhooks {
  constructor(
    private readonly db: Db,
    private readonly defaultUrl: () => string,
    private readonly sender: Sender = (url, init) => fetch(url, init),
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Вызывается внутри транзакции бронирования. */
  enqueue(event: WebhookEvent, bookingId: number): void {
    const b = this.db
      .prepare(
        `select b.id, b.slot_date as date, b.slot_time as time, b.status, b.created_at as createdAt, b.cancelled_at as cancelledAt, b.cancelled_by as cancelledBy,
                b.created_by as createdBy, r.id as resourceId, r.name as resourceName, r.slug, r.format, r.capacity, r.slot_minutes as slotMinutes, r.timezone,
                o.id as organizationId, o.name as organizationName, o.webhook_url as webhookUrl,
                u.id as clientId, u.first_name as firstName, u.last_name as lastName, u.phone
         from booking b join resource r on r.id = b.resource_id join organization o on o.id = r.organization_id join user u on u.id = b.client_id
         where b.id = ?`,
      )
      .get(bookingId) as Record<string, any>;
    const url = b.webhookUrl || this.defaultUrl();
    // Адрес не задан, а встроенная имитация отключена — отправлять некуда.
    if (!url) return;
    const now = this.clock().toISOString();
    const payload = JSON.stringify({
      event,
      sentAt: now,
      booking: { id: b.id, date: b.date, time: b.time, durationMinutes: b.slotMinutes, status: b.status, createdAt: b.createdAt, createdBy: b.createdBy, cancelledAt: b.cancelledAt, cancelledBy: b.cancelledBy },
      organization: { id: b.organizationId, name: b.organizationName },
      resource: { id: b.resourceId, name: b.resourceName, slug: b.slug, format: b.format, capacity: b.capacity, timezone: b.timezone },
      client: { id: b.clientId, firstName: b.firstName, lastName: b.lastName, phone: b.phone },
    });
    this.db
      .prepare(`insert into webhook_delivery (organization_id, booking_id, event, url, payload, next_attempt_at, created_at) values (?, ?, ?, ?, ?, ?, ?)`)
      .run(b.organizationId, bookingId, event, url, payload, now, now);
  }

  private flushing: Promise<number> | null = null;

  /**
   * Отправляет всё, чему пришло время. Возвращает число обработанных доставок.
   * Одновременно идёт только один проход: иначе запрос после записи и фоновая проверка
   * взяли бы одну и ту же доставку и отправили её дважды.
   */
  flush(): Promise<number> {
    this.flushing ??= this.flushOnce().finally(() => (this.flushing = null));
    return this.flushing;
  }

  private async flushOnce(): Promise<number> {
    const due = this.db
      .prepare(
        `select d.id, d.url, d.event, d.payload, d.attempts, o.webhook_secret as secret
         from webhook_delivery d join organization o on o.id = d.organization_id
         where d.status = 'pending' and d.next_attempt_at <= ? order by d.id limit 20`,
      )
      .all(this.clock().toISOString()) as { id: number; url: string; event: string; payload: string; attempts: number; secret: string }[];

    for (const d of due) {
      let status = 0;
      let error: string | null = null;
      try {
        const response = await this.sender(d.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Webhook-Event': d.event,
            // Один и тот же идентификатор при повторах: получатель отбрасывает дубль.
            'X-Webhook-Id': String(d.id),
            'X-Webhook-Signature': sign(d.secret, d.payload),
          },
          body: d.payload,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        status = response.status;
        if (status < 200 || status >= 300) error = `Ответ ${status}`;
      } catch (e) {
        error = (e as Error).message || 'Нет ответа';
      }

      const attempts = d.attempts + 1;
      const now = this.clock();
      if (!error) {
        this.db
          .prepare(`update webhook_delivery set status = 'delivered', attempts = ?, response_code = ?, last_error = null, delivered_at = ? where id = ?`)
          .run(attempts, status, now.toISOString(), d.id);
      } else {
        const delay = RETRY_DELAYS_MS[attempts - 1];
        this.db
          .prepare(`update webhook_delivery set status = ?, attempts = ?, response_code = ?, last_error = ?, next_attempt_at = ? where id = ?`)
          .run(delay == null ? 'failed' : 'pending', attempts, status || null, error, new Date(now.getTime() + (delay ?? 0)).toISOString(), d.id);
      }
    }
    return due.length;
  }

  /** Ручной повтор из кабинета администратора. */
  retry(organizationId: number, deliveryId: number): void {
    // Повтор идёт на текущий адрес: обычно его чинят именно перед повтором.
    const current = (this.db.prepare(`select webhook_url as url from organization where id = ?`).get(organizationId) as { url: string } | undefined)?.url || this.defaultUrl();
    const changed = this.db
      .prepare(`update webhook_delivery set status = 'pending', next_attempt_at = ?, url = ? where id = ? and organization_id = ? and status <> 'delivered'`)
      .run(this.clock().toISOString(), current, deliveryId, organizationId).changes;
    if (!changed) throw new AppError('Отправка не найдена или уже доставлена', 404, 'not_found');
  }

  list(organizationId: number): Delivery[] {
    return this.db
      .prepare(
        `select id, event, url, status, attempts, response_code as responseCode, last_error as lastError,
                next_attempt_at as nextAttemptAt, created_at as createdAt, delivered_at as deliveredAt, payload
         from webhook_delivery where organization_id = ? order by id desc limit 50`,
      )
      .all(organizationId) as Delivery[];
  }
}
