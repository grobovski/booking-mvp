export type Role = 'admin' | 'client';

/** У администратора и клиента отдельные входы: оба могут быть открыты в одном браузере и не мешают друг другу. */
const key = (role: Role) => `booking.token.${role}`;
const memory: Partial<Record<Role, string>> = {};

export const token = {
  get: (role: Role): string | null => {
    try {
      return localStorage.getItem(key(role));
    } catch {
      return memory[role] ?? null;
    }
  },
  set: (role: Role, value: string | null) => {
    if (value) memory[role] = value;
    else delete memory[role];
    try {
      if (value) localStorage.setItem(key(role), value);
      else localStorage.removeItem(key(role));
    } catch {
      /* хранилище недоступно — работаем до перезагрузки страницы */
    }
  },
};

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
  }
}

/** Кабинет, от имени которого идёт запрос. По умолчанию определяется адресом. */
const roleOf = (path: string): Role => (path.startsWith('/admin') || path.startsWith('/mock') ? 'admin' : 'client');

export async function api<T = any>(method: string, path: string, body?: unknown, role: Role = roleOf(path)): Promise<T> {
  const t = token.get(role);
  const res = await fetch(`/api${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(t ? { Authorization: `Bearer ${t}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) token.set(role, null);
    throw new ApiError(data.message ?? 'Не удалось выполнить запрос', res.status, data.code ?? 'error');
  }
  return data as T;
}

export interface User { id: number; role: Role; phone: string; firstName: string; lastName: string }
export interface Slot { time: string; capacity: number; taken: number; free: number }
export interface Day { date: string; weekday: number; closed: boolean; slots: Slot[] }
export interface Rule { weekday: number; startTime: string; endTime: string; breakStart?: string | null; breakEnd?: string | null }
export interface Resource {
  id: number; name: string; slug: string; format: 'individual' | 'group'; capacity: number; slotMinutes: number;
  horizonDays: number; minLeadMinutes: number; cancelDeadlineMinutes: number; rules: Rule[]; closedDates: string[]; isActive: boolean; timezone: string; showSpots: boolean;
}
export interface Overview { organization: { id: number; name: string; timezone: string; webhookUrl: string; webhookSecret: string }; resources: Resource[]; mockWebhook: boolean }
export interface Calendar { name: string; organizationName: string; slug: string; format: 'individual' | 'group'; capacity: number | null; showSpots: boolean; slotMinutes: number; timezone: string; days: Day[] }
export interface MyBooking { id: number; date: string; time: string; status: 'active' | 'cancelled'; cancelledBy: string | null; resourceName: string; organizationName: string; slug: string; timezone: string; durationMinutes: number; canCancel: boolean; isPast: boolean; unseenCancellation: boolean; createdBy: 'client' | 'admin' }
export interface Venue { slug: string; name: string; organizationName: string; format: 'individual' | 'group'; capacity: number | null; timezone: string; freeSlots: number; next: { date: string; time: string } | null; mine: boolean }
export interface AdminBooking { id: number; date: string; time: string; status: 'active' | 'cancelled'; cancelledBy: string | null; createdBy: 'client' | 'admin'; firstName: string; lastName: string; phone: string; isPast: boolean }
export interface Delivery { id: number; event: string; url: string; status: 'pending' | 'delivered' | 'failed'; attempts: number; responseCode: number | null; lastError: string | null; createdAt: string; deliveredAt: string | null; payload: string }
export interface InboxItem { id: number; receivedAt: string; deliveryId: string | null; event: string | null; signatureOk: boolean; payload: string }

export const WEEKDAYS = ['', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье'];
export const WEEKDAYS_SHORT = ['', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'];
const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
export const formatDate = (date: string) => `${Number(date.slice(8))} ${MONTHS[Number(date.slice(5, 7)) - 1]}`;
export const weekdayOf = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay() || 7;
export const endTime = (time: string, minutes: number) => {
  const t = Number(time.slice(0, 2)) * 60 + Number(time.slice(3)) + minutes;
  return `${String(Math.floor(t / 60) % 24).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
};
export const formatStamp = (iso: string) => new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const MONTHS_NOM = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
const MONTHS_SHORT = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
export const monthName = (date: string) => `${MONTHS_NOM[Number(date.slice(5, 7)) - 1]} ${date.slice(0, 4)}`;
export const monthShort = (date: string) => MONTHS_SHORT[Number(date.slice(5, 7)) - 1];
export const dayNumber = (date: string) => Number(date.slice(8));
export const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
export const initials = (a: string, b = '') => `${a.trim()[0] ?? ''}${b.trim()[0] ?? ''}`.toUpperCase();
