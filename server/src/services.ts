import { Auth } from './core/auth';
import { Bookings } from './core/bookings';
import { Organizations } from './core/organizations';
import { Sender, Webhooks } from './core/webhooks';
import { Db } from './db';

export interface ServiceOptions {
  /** Куда слать webhook, если администратор не указал свой адрес: локальная имитация внешней системы. */
  defaultWebhookUrl?: () => string;
  sender?: Sender;
  clock?: () => Date;
}

export function buildServices(db: Db, options: ServiceOptions = {}) {
  const clock = options.clock ?? (() => new Date());
  const auth = new Auth(db, clock);
  const organizations = new Organizations(db, clock);
  const webhooks = new Webhooks(db, options.defaultWebhookUrl ?? (() => 'http://127.0.0.1:3000/api/mock/webhook'), options.sender, clock);
  const bookings = new Bookings(db, organizations, webhooks, clock);
  return { db, auth, organizations, webhooks, bookings };
}

export type Services = ReturnType<typeof buildServices>;
