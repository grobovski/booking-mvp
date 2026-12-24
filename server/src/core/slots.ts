import { addDays, fromMinutes, LocalMoment, minutesUntil, toMinutes, weekdayOf } from './time';

export interface Rule {
  weekday: number; // 1 — понедельник, 7 — воскресенье
  startTime: string;
  endTime: string;
  /** Перерыв: слоты, пересекающиеся с ним, не предлагаются. */
  breakStart?: string | null;
  breakEnd?: string | null;
}

export interface SlotSettings {
  rules: Rule[];
  closedDates: string[];
  capacity: number;
  slotMinutes: number;
  horizonDays: number;
  minLeadMinutes: number;
}

export interface Slot {
  time: string;
  capacity: number;
  taken: number;
  free: number;
}

export interface Day {
  date: string;
  weekday: number;
  closed: boolean;
  slots: Slot[];
}

/** Времена начала слотов в рабочем интервале: последний слот должен закончиться до конца интервала. */
export function slotTimes(rule: Rule, slotMinutes: number): string[] {
  const times: string[] = [];
  const pause = rule.breakStart && rule.breakEnd ? [toMinutes(rule.breakStart), toMinutes(rule.breakEnd)] : null;
  for (let t = toMinutes(rule.startTime); t + slotMinutes <= toMinutes(rule.endTime); t += slotMinutes) {
    if (pause && t < pause[1] && t + slotMinutes > pause[0]) continue;
    times.push(fromMinutes(t));
  }
  return times;
}

/** Причина, по которой на слот нельзя записаться, или null, если слот существует и открыт. */
export function slotProblem(settings: SlotSettings, now: LocalMoment, date: string, time: string): string | null {
  const rule = settings.rules.find((r) => r.weekday === weekdayOf(date));
  if (!rule || !slotTimes(rule, settings.slotMinutes).includes(time)) return 'В расписании нет такого времени';
  if (settings.closedDates.includes(date)) return 'В этот день запись закрыта';
  const until = minutesUntil(now, date, time);
  if (until <= 0) return 'Это время уже прошло';
  if (until < settings.minLeadMinutes) return 'Запись на это время уже закрыта';
  if (date > addDays(now.date, settings.horizonDays - 1)) return 'Запись на эту дату ещё не открыта';
  return null;
}

/**
 * Расписание на горизонт записи. Слоты не хранятся в базе: они вычисляются из правил,
 * а занятость берётся из записей. Поэтому смена расписания не требует пересоздания слотов.
 */
export function buildDays(settings: SlotSettings, now: LocalMoment, taken: Map<string, number>): Day[] {
  const days: Day[] = [];
  for (let i = 0; i < settings.horizonDays; i++) {
    const date = addDays(now.date, i);
    const weekday = weekdayOf(date);
    const rule = settings.rules.find((r) => r.weekday === weekday);
    const closed = settings.closedDates.includes(date);
    const slots: Slot[] = [];
    if (rule && !closed) {
      for (const time of slotTimes(rule, settings.slotMinutes)) {
        if (slotProblem(settings, now, date, time)) continue;
        const count = taken.get(`${date} ${time}`) ?? 0;
        slots.push({ time, capacity: settings.capacity, taken: count, free: Math.max(0, settings.capacity - count) });
      }
    }
    days.push({ date, weekday, closed, slots });
  }
  return days;
}
