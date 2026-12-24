import Database from 'better-sqlite3';

export type Db = Database.Database;

/**
 * Схема рассчитана на SaaS: организация (арендатор сервиса) владеет помещениями,
 * у каждого помещения своё расписание и своя ссылка для записи.
 * В прототипе у организации одно помещение, оно создаётся при регистрации.
 */
const SCHEMA = `
-- Администратор и клиент — разные учётные записи: один номер телефона может иметь обе, они не связаны.
create table if not exists user (
  id integer primary key,
  role text not null check (role in ('admin', 'client')),
  phone text not null,
  first_name text not null,
  last_name text not null,
  created_at text not null,
  -- Когда человек согласился на обработку персональных данных (при первом входе).
  consent_at text,
  unique (phone, role)
);
create table if not exists auth_code (
  phone text not null,
  role text not null check (role in ('admin', 'client')),
  code text not null,
  expires_at text not null,
  attempts integer not null default 0,
  primary key (phone, role)
);
create table if not exists session (
  token text primary key,
  user_id integer not null references user(id),
  created_at text not null,
  expires_at text not null
);
create table if not exists organization (
  id integer primary key,
  owner_id integer not null unique references user(id),
  name text not null,
  timezone text not null default 'Europe/Moscow',
  webhook_url text not null default '',
  webhook_secret text not null,
  created_at text not null
);
create table if not exists resource (
  id integer primary key,
  organization_id integer not null references organization(id),
  name text not null,
  slug text not null unique,
  format text not null default 'individual' check (format in ('individual', 'group')),
  capacity integer not null default 1 check (capacity >= 1),
  -- Часовой пояс помещения: у одного владельца помещения могут быть в разных городах.
  timezone text not null default 'Europe/Moscow',
  -- Показывать ли клиентам, сколько мест осталось.
  show_spots integer not null default 1,
  slot_minutes integer not null default 60,
  horizon_days integer not null default 14,
  min_lead_minutes integer not null default 0,
  cancel_deadline_minutes integer not null default 0,
  -- Помещение принимает записи только после того, как администратор сохранил расписание.
  is_active integer not null default 0
);
create table if not exists schedule_rule (
  id integer primary key,
  resource_id integer not null references resource(id),
  weekday integer not null check (weekday between 1 and 7),
  start_time text not null,
  end_time text not null,
  -- Перерыв внутри рабочего дня: слоты, которые его задевают, не предлагаются.
  break_start text,
  break_end text,
  unique (resource_id, weekday)
);
create table if not exists closed_date (
  resource_id integer not null references resource(id),
  date text not null,
  primary key (resource_id, date)
);
create table if not exists booking (
  id integer primary key,
  resource_id integer not null references resource(id),
  client_id integer not null references user(id),
  slot_date text not null,
  slot_time text not null,
  status text not null default 'active' check (status in ('active', 'cancelled')),
  created_at text not null,
  cancelled_at text,
  cancelled_by text check (cancelled_by in ('client', 'admin')),
  -- Кто создал запись: клиент сам или администратор (например, по звонку).
  created_by text not null default 'client' check (created_by in ('client', 'admin')),
  -- Когда клиент увидел, что запись отменил администратор.
  cancel_seen_at text
);
-- Один клиент занимает одно место в слоте; отменённые записи ограничение не задевает.
create unique index if not exists booking_active_client on booking (resource_id, slot_date, slot_time, client_id) where status = 'active';
create index if not exists booking_slot on booking (resource_id, slot_date, slot_time, status);
create index if not exists booking_client on booking (client_id, slot_date);
-- Площадки клиента: те, чью ссылку он открывал. В кабинете по ним показываются календари для записи.
create table if not exists client_venue (
  client_id integer not null references user(id),
  resource_id integer not null references resource(id),
  added_at text not null,
  primary key (client_id, resource_id)
);
create table if not exists webhook_delivery (
  id integer primary key,
  organization_id integer not null references organization(id),
  booking_id integer not null references booking(id),
  event text not null,
  url text not null,
  payload text not null,
  status text not null default 'pending' check (status in ('pending', 'delivered', 'failed')),
  attempts integer not null default 0,
  response_code integer,
  last_error text,
  next_attempt_at text not null,
  created_at text not null,
  delivered_at text
);
create index if not exists webhook_pending on webhook_delivery (status, next_attempt_at);
-- Локальная имитация внешней системы: сюда складывается всё, что она «получила».
create table if not exists webhook_inbox (
  id integer primary key,
  received_at text not null,
  delivery_id text,
  event text,
  signature_ok integer not null,
  payload text not null
);
`;

export function openDb(file: string): Db {
  const db = new Database(file);
  db.pragma('foreign_keys = ON');
  if (file !== ':memory:') db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.exec(SCHEMA);
  return db;
}
