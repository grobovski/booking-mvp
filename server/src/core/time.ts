/** Дата и время в часовом поясе бизнеса. Все слоты хранятся в местном времени бизнеса. */
export interface LocalMoment {
  date: string; // YYYY-MM-DD
  time: string; // HH:MM
}

export function nowIn(timezone: string, at: Date = new Date()): LocalMoment {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}

export function isTimezone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Смещение пояса от UTC в минутах в заданный момент. */
function offsetMinutes(timezone: string, at: Date): number {
  const local = nowIn(timezone, at);
  return Math.round((Date.parse(`${local.date}T${local.time}:00Z`) - Math.floor(at.getTime() / 60_000) * 60_000) / 60_000);
}

/** Абсолютный момент начала слота: местные дата и время в поясе помещения → миллисекунды UTC. */
export function slotInstant(date: string, time: string, timezone: string): number {
  const wall = Date.parse(`${date}T${time}:00Z`);
  // Два приближения: второе учитывает смещение в сам момент слота (переход на летнее время).
  const first = wall - offsetMinutes(timezone, new Date(wall)) * 60_000;
  return wall - offsetMinutes(timezone, new Date(first)) * 60_000;
}

export const toMinutes = (time: string): number => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
export const fromMinutes = (minutes: number): string => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

const asUtc = (date: string) => new Date(`${date}T12:00:00Z`);

export function addDays(date: string, days: number): string {
  const d = asUtc(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** День недели: 1 — понедельник, 7 — воскресенье. */
export const weekdayOf = (date: string): number => asUtc(date).getUTCDay() || 7;

/** Сколько минут от момента «сейчас» до начала слота; отрицательное значение — слот уже начался. */
export function minutesUntil(now: LocalMoment, date: string, time: string): number {
  const days = Math.round((asUtc(date).getTime() - asUtc(now.date).getTime()) / 86_400_000);
  return days * 1440 + toMinutes(time) - toMinutes(now.time);
}

export const isDate = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(asUtc(value).getTime()) && asUtc(value).toISOString().slice(0, 10) === value;
export const isTime = (value: unknown): value is string => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
