import { randomBytes } from 'crypto';
import { Db } from '../db';
import { AppError } from './errors';
import { Rule, SlotSettings, slotTimes } from './slots';
import { isDate, isTime, isTimezone, toMinutes } from './time';

export interface Resource extends SlotSettings {
  id: number;
  organizationId: number;
  name: string;
  slug: string;
  format: 'individual' | 'group';
  cancelDeadlineMinutes: number;
  timezone: string;
  showSpots: boolean;
  /** Опубликовано: расписание сохранено администратором, ссылка работает. */
  isActive: boolean;
}

export interface Organization {
  id: number;
  ownerId: number;
  name: string;
  timezone: string;
  webhookUrl: string;
  webhookSecret: string;
}

export interface ScheduleInput {
  name?: unknown;
  organizationName?: unknown;
  showSpots?: unknown;
  timezone?: unknown;
  format?: unknown;
  capacity?: unknown;
  horizonDays?: unknown;
  minLeadMinutes?: unknown;
  cancelDeadlineMinutes?: unknown;
  rules?: unknown;
  closedDates?: unknown;
  webhookUrl?: unknown;
}

const DEFAULT_RULES: Rule[] = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startTime: '10:00', endTime: '19:00' }));
const SLUG_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

const intIn = (value: unknown, min: number, max: number, label: string): number => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new AppError(`${label}: целое число от ${min} до ${max}`);
  return n;
};

export class Organizations {
  constructor(
    private readonly db: Db,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /**
   * Организация с одним помещением и заготовкой расписания: будни с 10 до 19.
   * Заготовка не опубликована: ссылка для клиентов начинает работать после первого сохранения расписания.
   */
  create(ownerId: number, nameInput: unknown, fallbackName: string, timezoneInput?: unknown): Organization {
    if (this.byOwner(ownerId)) throw new AppError('У вас уже есть расписание', 409, 'exists');
    const name = String(nameInput ?? '').trim() || fallbackName;
    // Пояс берётся из браузера администратора при регистрации; неизвестное значение заменяется московским.
    const timezone = typeof timezoneInput === 'string' && isTimezone(timezoneInput) ? timezoneInput : 'Europe/Moscow';
    return this.db.transaction(() => {
      const orgId = Number(
        this.db
          .prepare(`insert into organization (owner_id, name, timezone, webhook_secret, created_at) values (?, ?, ?, ?, ?)`)
          .run(ownerId, name, timezone, randomBytes(24).toString('hex'), this.clock().toISOString()).lastInsertRowid,
      );
      const resourceId = Number(this.db.prepare(`insert into resource (organization_id, name, slug, timezone) values (?, ?, ?, ?)`).run(orgId, name, this.newSlug(), timezone).lastInsertRowid);
      const rule = this.db.prepare(`insert into schedule_rule (resource_id, weekday, start_time, end_time, break_start, break_end) values (?, ?, ?, ?, ?, ?)`);
      for (const r of DEFAULT_RULES) rule.run(resourceId, r.weekday, r.startTime, r.endTime, null, null);
      return this.byOwner(ownerId)!;
    })();
  }

  /** Ещё одно помещение у той же организации: своё расписание и своя ссылка. */
  addResource(organization: Organization, nameInput: unknown): Resource {
    const name = String(nameInput ?? '').trim();
    if (!name) throw new AppError('Укажите название помещения');
    return this.db.transaction(() => {
      // Новое помещение наследует пояс организации; его можно сменить в настройках помещения.
      const id = Number(this.db.prepare(`insert into resource (organization_id, name, slug, timezone) values (?, ?, ?, ?)`).run(organization.id, name, this.newSlug(), organization.timezone).lastInsertRowid);
      const rule = this.db.prepare(`insert into schedule_rule (resource_id, weekday, start_time, end_time, break_start, break_end) values (?, ?, ?, ?, ?, ?)`);
      for (const r of DEFAULT_RULES) rule.run(id, r.weekday, r.startTime, r.endTime, null, null);
      return this.resource(id)!;
    })();
  }

  byOwner(ownerId: number): Organization | null {
    return (this.db.prepare(`${ORG_SELECT} where owner_id = ?`).get(ownerId) as Organization | undefined) ?? null;
  }

  byId(id: number): Organization {
    return this.db.prepare(`${ORG_SELECT} where id = ?`).get(id) as Organization;
  }

  /** Помещения организации. В прототипе оно одно, но интерфейс рассчитан на список. */
  resources(organizationId: number): Resource[] {
    return (this.db.prepare(`select id from resource where organization_id = ? order by id`).all(organizationId) as { id: number }[]).map((r) => this.resource(r.id)!);
  }

  resourceBySlug(slug: string): Resource | null {
    const row = this.db.prepare(`select id from resource where slug = ? and is_active = 1`).get(slug) as { id: number } | undefined;
    return row ? this.resource(row.id) : null;
  }

  resource(id: number): Resource | null {
    const row = this.db
      .prepare(
        `select id, organization_id as organizationId, name, slug, format, capacity, slot_minutes as slotMinutes,
                horizon_days as horizonDays, min_lead_minutes as minLeadMinutes, cancel_deadline_minutes as cancelDeadlineMinutes, timezone, show_spots as showSpots, is_active as isActive
         from resource where id = ?`,
      )
      .get(id) as Omit<Resource, 'rules' | 'closedDates'> | undefined;
    if (!row) return null;
    row.isActive = !!row.isActive;
    row.showSpots = !!row.showSpots;
    const rules = this.db
      .prepare(`select weekday, start_time as startTime, end_time as endTime, break_start as breakStart, break_end as breakEnd from schedule_rule where resource_id = ? order by weekday`)
      .all(id) as Rule[];
    const closedDates = (this.db.prepare(`select date from closed_date where resource_id = ? order by date`).all(id) as { date: string }[]).map((d) => d.date);
    return { ...row, rules, closedDates };
  }

  /** Настройка расписания одним запросом: формат, места, рабочие дни, закрытые даты, webhook. */
  update(organization: Organization, resourceId: number, input: ScheduleInput): void {
    const resource = this.resource(resourceId);
    if (!resource || resource.organizationId !== organization.id) throw new AppError('Расписание не найдено', 404, 'not_found');

    const name = String(input.name ?? resource.name).trim();
    if (!name) throw new AppError('Укажите название');
    const organizationName = String(input.organizationName ?? organization.name).trim();
    if (!organizationName) throw new AppError('Укажите название организации');
    const timezone = String(input.timezone ?? resource.timezone);
    const showSpots = input.showSpots === undefined ? resource.showSpots : !!input.showSpots;
    if (!isTimezone(timezone)) throw new AppError('Неизвестный часовой пояс');
    const format = input.format ?? resource.format;
    if (format !== 'individual' && format !== 'group') throw new AppError('Формат записи: индивидуальный или групповой');
    const capacity = format === 'individual' ? 1 : intIn(input.capacity ?? resource.capacity, 2, 500, 'Количество участников');
    const horizonDays = intIn(input.horizonDays ?? resource.horizonDays, 1, 90, 'Запись открыта на дней вперёд');
    const minLeadMinutes = intIn(input.minLeadMinutes ?? resource.minLeadMinutes, 0, 7 * 1440, 'Запись закрывается за минут до начала');
    const cancelDeadlineMinutes = intIn(input.cancelDeadlineMinutes ?? resource.cancelDeadlineMinutes, 0, 7 * 1440, 'Отмена возможна за минут до начала');
    const rules = input.rules === undefined ? resource.rules : parseRules(input.rules, resource.slotMinutes);
    const closedDates = input.closedDates === undefined ? resource.closedDates : parseDates(input.closedDates);
    const webhookUrl = input.webhookUrl === undefined ? organization.webhookUrl : checkWebhookUrl(input.webhookUrl);

    this.db.transaction(() => {
      this.db.prepare(`update organization set name = ?, webhook_url = ? where id = ?`).run(organizationName, webhookUrl, organization.id);
      this.db
        .prepare(`update resource set name = ?, format = ?, capacity = ?, horizon_days = ?, min_lead_minutes = ?, cancel_deadline_minutes = ?, timezone = ?, show_spots = ?, is_active = 1 where id = ?`)
        .run(name, format, capacity, horizonDays, minLeadMinutes, cancelDeadlineMinutes, timezone, showSpots ? 1 : 0, resourceId);
      this.db.prepare(`delete from schedule_rule where resource_id = ?`).run(resourceId);
      const rule = this.db.prepare(`insert into schedule_rule (resource_id, weekday, start_time, end_time, break_start, break_end) values (?, ?, ?, ?, ?, ?)`);
      for (const r of rules) rule.run(resourceId, r.weekday, r.startTime, r.endTime, r.breakStart ?? null, r.breakEnd ?? null);
      this.db.prepare(`delete from closed_date where resource_id = ?`).run(resourceId);
      const closed = this.db.prepare(`insert into closed_date (resource_id, date) values (?, ?)`);
      for (const d of closedDates) closed.run(resourceId, d);
    })();
  }

  /** Адрес внешней системы для webhook. Не трогает расписание и не публикует помещения. */
  setWebhookUrl(organization: Organization, input: unknown): void {
    const url = checkWebhookUrl(input);
    this.db.prepare(`update organization set webhook_url = ? where id = ?`).run(url, organization.id);
  }

  private newSlug(): string {
    for (;;) {
      const bytes = randomBytes(8);
      const slug = Array.from(bytes, (b) => SLUG_ALPHABET[b % SLUG_ALPHABET.length]).join('');
      if (!this.db.prepare(`select 1 from resource where slug = ?`).get(slug)) return slug;
    }
  }
}

const ORG_SELECT = `select id, owner_id as ownerId, name, timezone, webhook_url as webhookUrl, webhook_secret as webhookSecret from organization`;

/**
 * Адрес внешней системы. Адреса самого сервера и внутренней сети запрещены:
 * иначе администратор мог бы заставить сервис обращаться к закрытым ресурсам.
 * Для локальной отладки запрет снимается переменной WEBHOOK_ALLOW_PRIVATE=1.
 */
export function checkWebhookUrl(input: unknown): string {
  const url = String(input ?? '').trim();
  if (!url) return '';
  let host: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error();
    host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    throw new AppError('Адрес webhook должен начинаться с http:// или https://');
  }
  const isPrivate =
    host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') ||
    /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) || host === '::1' || /^f[cd]/.test(host) || host.startsWith('fe80');
  if (isPrivate && process.env.WEBHOOK_ALLOW_PRIVATE !== '1') throw new AppError('Адрес webhook не может указывать на сам сервер или внутреннюю сеть');
  return url;
}

function parseRules(input: unknown, slotMinutes: number): Rule[] {
  if (!Array.isArray(input)) throw new AppError('Расписание: список рабочих дней');
  const seen = new Set<number>();
  return input.map((r) => {
    const weekday = Number(r?.weekday);
    if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7 || seen.has(weekday)) throw new AppError('Расписание: день недели указан неверно или дважды');
    seen.add(weekday);
    if (!isTime(r?.startTime) || !isTime(r?.endTime)) throw new AppError('Расписание: время в формате ЧЧ:ММ');
    if (toMinutes(r.endTime) - toMinutes(r.startTime) < slotMinutes) throw new AppError('Расписание: в рабочий день должен помещаться хотя бы один час записи');
    const rule: Rule = { weekday, startTime: r.startTime, endTime: r.endTime, breakStart: null, breakEnd: null };
    if (r?.breakStart || r?.breakEnd) {
      if (!isTime(r.breakStart) || !isTime(r.breakEnd)) throw new AppError('Перерыв: время в формате ЧЧ:ММ');
      if (r.breakStart >= r.breakEnd || r.breakStart < r.startTime || r.breakEnd > r.endTime) throw new AppError('Перерыв должен быть внутри рабочего времени');
      rule.breakStart = r.breakStart;
      rule.breakEnd = r.breakEnd;
      if (slotTimes(rule, slotMinutes).length === 0) throw new AppError('Расписание: перерыв не оставляет времени для записи');
    }
    return rule;
  });
}

function parseDates(input: unknown): string[] {
  if (!Array.isArray(input) || !input.every(isDate)) throw new AppError('Закрытые даты: формат ГГГГ-ММ-ДД');
  return [...new Set(input as string[])].sort();
}
