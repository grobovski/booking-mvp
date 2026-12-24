import { Db } from '../db';
import { AppError } from './errors';
import { Organizations, Resource } from './organizations';
import { buildDays, Day, slotProblem } from './slots';
import { isDate, isTime, minutesUntil, nowIn, slotInstant } from './time';
import { Webhooks } from './webhooks';

export interface BookingView {
  id: number;
  date: string;
  time: string;
  status: 'active' | 'cancelled';
  cancelledBy: 'client' | 'admin' | null;
  createdBy: 'client' | 'admin';
  createdAt: string;
  resourceName: string;
  organizationName: string;
  slug: string;
  timezone: string;
  durationMinutes: number;
  /** Можно ли отменить сейчас: запись активна, время не прошло, срок отмены не истёк. */
  canCancel: boolean;
  isPast: boolean;
  /** Запись отменил администратор, и клиент этого ещё не видел. */
  unseenCancellation: boolean;
}

export interface AdminBookingView {
  id: number;
  date: string;
  time: string;
  status: 'active' | 'cancelled';
  cancelledBy: 'client' | 'admin' | null;
  createdBy: 'client' | 'admin';
  firstName: string;
  lastName: string;
  phone: string;
  isPast: boolean;
}

/** Сколько предстоящих записей может держать один клиент: защита от того, что расписание забьют с одного номера. */
export const MAX_UPCOMING_PER_CLIENT = 20;

export class Bookings {
  constructor(
    private readonly db: Db,
    private readonly organizations: Organizations,
    private readonly webhooks: Webhooks,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Расписание помещения на горизонт записи с числом свободных мест. */
  days(resource: Resource): Day[] {
    const rows = this.db
      .prepare(`select slot_date as date, slot_time as time, count(*) as n from booking where resource_id = ? and status = 'active' group by slot_date, slot_time`)
      .all(resource.id) as { date: string; time: string; n: number }[];
    return buildDays(resource, nowIn(resource.timezone, this.clock()), new Map(rows.map((r) => [`${r.date} ${r.time}`, r.n])));
  }

  /** То же расписание для клиента: если помещение скрывает остаток мест, видно только «свободно» или «занято». */
  publicDays(resource: Resource): Day[] {
    const days = this.days(resource);
    if (resource.showSpots) return days;
    return days.map((d) => ({ ...d, slots: d.slots.map((s) => ({ time: s.time, capacity: 1, taken: s.free > 0 ? 0 : 1, free: s.free > 0 ? 1 : 0 })) }));
  }

  /** Запись клиента им самим. */
  book(resource: Resource, clientId: number, date: unknown, time: unknown): number {
    return this.create(resource, clientId, date, time, 'client');
  }

  /**
   * Запись клиента администратором (звонок, личный визит). Порог «запись закрывается за N минут»
   * и горизонт на администратора не действуют; расписание, закрытые даты и лимит мест — действуют.
   */
  bookByAdmin(resource: Resource, clientId: number, date: unknown, time: unknown): number {
    return this.create(resource, clientId, date, time, 'admin');
  }

  /**
   * Проверка свободных мест и вставка идут одной транзакцией, которая сразу берёт блокировку
   * на запись: второй запрос на то же место дождётся первого и увидит уже занятое место.
   */
  private create(resource: Resource, clientId: number, date: unknown, time: unknown, by: 'client' | 'admin'): number {
    if (!isDate(date) || !isTime(time)) throw new AppError('Выберите дату и время');

    return this.db
      .transaction(() => {
        // Настройки перечитываются внутри транзакции: администратор мог изменить их секунду назад.
        const fresh = this.organizations.resource(resource.id)!;
        if (!fresh.isActive) throw new AppError('Запись сюда ещё не открыта', 409, 'slot_unavailable');
        const rules = by === 'admin' ? { ...fresh, minLeadMinutes: 0, horizonDays: 366 } : fresh;
        const problem = slotProblem(rules, nowIn(fresh.timezone, this.clock()), date, time);
        if (problem) throw new AppError(problem, 409, 'slot_unavailable');

        const mine = this.db
          .prepare(`select 1 from booking where resource_id = ? and slot_date = ? and slot_time = ? and client_id = ? and status = 'active'`)
          .get(fresh.id, date, time, clientId);
        if (mine) throw new AppError(by === 'admin' ? 'Этот клиент уже записан на это время' : 'Вы уже записаны на это время', 409, 'already_booked');

        if (by === 'client') this.checkClientLimits(clientId, slotInstant(date, time, fresh.timezone), fresh.slotMinutes);

        const { n } = this.db
          .prepare(`select count(*) as n from booking where resource_id = ? and slot_date = ? and slot_time = ? and status = 'active'`)
          .get(fresh.id, date, time) as { n: number };
        if (n >= fresh.capacity) throw new AppError('На это время мест больше нет', 409, 'slot_full');

        const bookingId = Number(
          this.db
            .prepare(`insert into booking (resource_id, client_id, slot_date, slot_time, created_at, created_by) values (?, ?, ?, ?, ?, ?)`)
            .run(fresh.id, clientId, date, time, this.clock().toISOString(), by).lastInsertRowid,
        );
        this.webhooks.enqueue('booking.created', bookingId);
        return bookingId;
      })
      .immediate();
  }

  /** Клиент не может быть в двух местах одновременно и не может набрать записей без счёта. */
  private checkClientLimits(clientId: number, startsAt: number, slotMinutes: number): void {
    const upcoming = (
      this.db
        .prepare(
          `select b.slot_date as date, b.slot_time as time, r.timezone, r.slot_minutes as minutes, r.name
           from booking b join resource r on r.id = b.resource_id where b.client_id = ? and b.status = 'active'`,
        )
        .all(clientId) as { date: string; time: string; timezone: string; minutes: number; name: string }[]
    )
      .map((b) => ({ ...b, at: slotInstant(b.date, b.time, b.timezone) }))
      .filter((b) => b.at + b.minutes * 60_000 > this.clock().getTime());

    const clash = upcoming.find((b) => startsAt < b.at + b.minutes * 60_000 && b.at < startsAt + slotMinutes * 60_000);
    if (clash) throw new AppError(`На это время у вас уже есть запись: ${clash.name}`, 409, 'time_conflict');
    if (upcoming.length >= MAX_UPCOMING_PER_CLIENT) throw new AppError(`Одновременно можно иметь не больше ${MAX_UPCOMING_PER_CLIENT} предстоящих записей`, 409, 'too_many');
  }

  /** Отмена клиентом своей записи или администратором любой записи своего помещения. */
  cancel(bookingId: number, userId: number): void {
    this.db
      .transaction(() => {
        const b = this.db
          .prepare(
            `select b.id, b.client_id as clientId, b.status, b.slot_date as date, b.slot_time as time,
                    r.cancel_deadline_minutes as deadline, r.timezone, o.owner_id as ownerId
             from booking b join resource r on r.id = b.resource_id join organization o on o.id = r.organization_id where b.id = ?`,
          )
          .get(bookingId) as { id: number; clientId: number; status: string; date: string; time: string; deadline: number; ownerId: number; timezone: string } | undefined;
        const isAdmin = b?.ownerId === userId;
        if (!b || (b.clientId !== userId && !isAdmin)) throw new AppError('Запись не найдена', 404, 'not_found');
        if (b.status !== 'active') throw new AppError('Запись уже отменена', 409, 'already_cancelled');

        const until = minutesUntil(nowIn(b.timezone, this.clock()), b.date, b.time);
        if (until <= 0) throw new AppError('Прошедшую запись отменить нельзя', 409, 'past');
        // Срок отмены действует на клиента; администратор может отменить занятие в любой момент до начала.
        if (!isAdmin && until < b.deadline) throw new AppError('Срок отмены истёк, свяжитесь с администратором', 409, 'too_late');

        this.db
          .prepare(`update booking set status = 'cancelled', cancelled_at = ?, cancelled_by = ? where id = ?`)
          .run(this.clock().toISOString(), isAdmin ? 'admin' : 'client', bookingId);
        this.webhooks.enqueue('booking.cancelled', bookingId);
      })
      .immediate();
  }

  /** Все записи клиента, включая записи к разным администраторам. */
  forClient(clientId: number): BookingView[] {
    const rows = this.db
      .prepare(
        `select b.id, b.slot_date as date, b.slot_time as time, b.status, b.cancelled_by as cancelledBy, b.created_by as createdBy, b.created_at as createdAt,
                b.cancel_seen_at as seenAt, r.name as resourceName, o.name as organizationName, r.slug, r.slot_minutes as durationMinutes,
                r.cancel_deadline_minutes as deadline, r.timezone
         from booking b join resource r on r.id = b.resource_id join organization o on o.id = r.organization_id
         where b.client_id = ? order by b.slot_date desc, b.slot_time desc, b.id desc`,
      )
      .all(clientId) as (Omit<BookingView, 'canCancel' | 'isPast' | 'unseenCancellation'> & { deadline: number; seenAt: string | null })[];
    return rows.map(({ deadline, seenAt, ...b }) => {
      const until = minutesUntil(nowIn(b.timezone, this.clock()), b.date, b.time);
      return { ...b, isPast: until <= 0, canCancel: b.status === 'active' && until > 0 && until >= deadline, unseenCancellation: b.cancelledBy === 'admin' && !seenAt };
    });
  }

  /**
   * Каталог: все площадки, открытые для записи, с ближайшим свободным временем.
   * Для вошедшего клиента сначала идут площадки, где у него уже были записи.
   */
  catalog(clientId?: number): { slug: string; name: string; organizationName: string; format: string; capacity: number | null; timezone: string; freeSlots: number; next: { date: string; time: string } | null; mine: boolean }[] {
    const rows = this.db
      .prepare(
        `select r.id, o.name as organizationName, exists(select 1 from booking b where b.resource_id = r.id and b.client_id = ?) as mine
         from resource r join organization o on o.id = r.organization_id where r.is_active = 1 order by mine desc, r.name, r.id limit 200`,
      )
      .all(clientId ?? 0) as { id: number; organizationName: string; mine: number }[];
    return rows.map((row) => {
      const resource = this.organizations.resource(row.id)!;
      const days = this.days(resource);
      const day = days.find((d) => d.slots.some((x) => x.free > 0));
      return {
        slug: resource.slug,
        name: resource.name,
        organizationName: row.organizationName,
        format: resource.format,
        capacity: resource.showSpots ? resource.capacity : null,
        timezone: resource.timezone,
        freeSlots: days.reduce((n, d) => n + d.slots.filter((x) => x.free > 0).length, 0),
        next: day ? { date: day.date, time: day.slots.find((x) => x.free > 0)!.time } : null,
        mine: !!row.mine,
      };
    });
  }

  /** Сколько отмен администратором клиент ещё не видел: по этому числу интерфейс показывает уведомление. */
  unseenCancellations(clientId: number): number {
    return (this.db.prepare(`select count(*) as n from booking where client_id = ? and cancelled_by = 'admin' and cancel_seen_at is null`).get(clientId) as { n: number }).n;
  }

  markCancellationsSeen(clientId: number): void {
    this.db.prepare(`update booking set cancel_seen_at = ? where client_id = ? and cancelled_by = 'admin' and cancel_seen_at is null`).run(this.clock().toISOString(), clientId);
  }

  forResource(resource: Resource): AdminBookingView[] {
    const now = nowIn(resource.timezone, this.clock());
    const rows = this.db
      .prepare(
        `select b.id, b.slot_date as date, b.slot_time as time, b.status, b.cancelled_by as cancelledBy, b.created_by as createdBy,
                u.first_name as firstName, u.last_name as lastName, u.phone
         from booking b join user u on u.id = b.client_id
         where b.resource_id = ? order by b.slot_date, b.slot_time, b.id`,
      )
      .all(resource.id) as Omit<AdminBookingView, 'isPast'>[];
    return rows.map((b) => ({ ...b, isPast: minutesUntil(now, b.date, b.time) <= 0 }));
  }
}
