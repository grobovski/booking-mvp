import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, Ip, Param, Post, Put } from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import { Role, User } from './core/auth';
import { AppError } from './core/errors';
import { Organization, Resource } from './core/organizations';
import { sign } from './core/webhooks';
import { Services } from './services';

export const SERVICES = 'SERVICES';

/**
 * Ограничение частоты запросов входа: не больше LIMIT за окно на один ключ (номер или адрес).
 * Счётчики в памяти процесса — этого достаточно для одного экземпляра сервиса.
 */
class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly limit: number, private readonly windowMs: number) {}

  check(key: string): void {
    const now = Date.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.limit) throw new AppError('Слишком много попыток. Подождите минуту и попробуйте снова', 429, 'rate_limited');
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.every((t) => now - t >= this.windowMs)) this.hits.delete(k);
  }
}
const perPhone = new RateLimiter(5, 60_000);
const perAddress = new RateLimiter(Number(process.env.AUTH_RATE_PER_MINUTE ?? 60), 60_000);
const mockEnabled = () => process.env.MOCK_WEBHOOK !== 'off';
const bearer = (header?: string) => (header?.startsWith('Bearer ') ? header.slice(7) : undefined);

abstract class Base {
  constructor(@Inject(SERVICES) protected readonly s: Services) {}

  /** Пользователь с нужной ролью: кабинеты администратора и клиента не пересекаются. */
  protected user(authorization: string | undefined, role: Role): User {
    const user = this.s.auth.byToken(bearer(authorization));
    if (!user) throw new AppError('Войдите по номеру телефона', 401, 'unauthorized');
    if (user.role !== role) throw new AppError(role === 'admin' ? 'Этот раздел доступен только администратору' : 'Записываться и видеть записи может только клиент', 403, 'wrong_role');
    return user;
  }

  /** Администратор видит и меняет только свою организацию и её помещения. */
  protected admin(authorization?: string): { user: User; organization: Organization } {
    const user = this.user(authorization, 'admin');
    const organization = this.s.organizations.byOwner(user.id);
    if (!organization) throw new AppError('У вас ещё нет расписания', 403, 'no_organization');
    return { user, organization };
  }

  protected ownResource(organization: Organization, id: string): Resource {
    const resource = this.s.organizations.resource(Number(id));
    if (!resource || resource.organizationId !== organization.id) throw new AppError('Помещение не найдено', 404, 'not_found');
    return resource;
  }
}

@Controller('api/auth')
export class AuthController extends Base {
  @Post('request-code')
  @HttpCode(200)
  requestCode(@Body() body: { phone?: unknown; role?: unknown }, @Ip() ip: string) {
    perAddress.check(`ip:${ip}`);
    const result = this.s.auth.requestCode(body?.phone, body?.role);
    perPhone.check(`code:${result.phone}:${body?.role}`);
    return result;
  }

  @Post('verify')
  @HttpCode(200)
  verify(@Body() body: { phone?: unknown; role?: unknown; code?: unknown; firstName?: unknown; lastName?: unknown }, @Ip() ip: string) {
    perAddress.check(`ip:${ip}`);
    return this.s.auth.verify({ phone: body?.phone, role: body?.role, code: body?.code, firstName: body?.firstName, lastName: body?.lastName });
  }

  @Post('logout')
  @HttpCode(200)
  logout(@Headers('authorization') authorization?: string) {
    this.s.auth.logout(bearer(authorization));
    return { ok: true };
  }
}

@Controller('api/me')
export class MeController extends Base {
  @Get()
  me(@Headers('authorization') authorization?: string) {
    const user = this.s.auth.byToken(bearer(authorization));
    if (!user) throw new AppError('Войдите по номеру телефона', 401, 'unauthorized');
    return {
      user,
      hasOrganization: user.role === 'admin' && !!this.s.organizations.byOwner(user.id),
      unseenCancellations: user.role === 'client' ? this.s.bookings.unseenCancellations(user.id) : 0,
    };
  }

  @Get('bookings')
  bookings(@Headers('authorization') authorization?: string) {
    return this.s.bookings.forClient(this.user(authorization, 'client').id);
  }

  /** Площадки, на которые клиент может записаться из кабинета. */
  @Get('venues')
  venues(@Headers('authorization') authorization?: string) {
    return this.s.bookings.venuesFor(this.user(authorization, 'client').id);
  }

  /** Клиент открыл кабинет и увидел отмены, сделанные администратором. */
  @Post('bookings/seen')
  @HttpCode(200)
  seen(@Headers('authorization') authorization?: string) {
    this.s.bookings.markCancellationsSeen(this.user(authorization, 'client').id);
    return { ok: true };
  }

  @Delete('bookings/:id')
  cancel(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    this.s.bookings.cancel(Number(id), this.user(authorization, 'client').id);
    void this.s.webhooks.flush();
    return { ok: true };
  }
}

@Controller('api/admin')
export class AdminController extends Base {
  /** Завершение регистрации администратора: создаёт организацию и первое помещение с расписанием по умолчанию. */
  @Post('organization')
  create(@Body() body: { name?: unknown; timezone?: unknown }, @Headers('authorization') authorization?: string) {
    const user = this.user(authorization, 'admin');
    this.s.organizations.create(user.id, body?.name, `${user.firstName} ${user.lastName}`, body?.timezone);
    return this.overview(authorization);
  }

  @Get()
  overview(@Headers('authorization') authorization?: string) {
    const { organization } = this.admin(authorization);
    const { webhookSecret, ownerId, ...org } = organization;
    return { organization: { ...org, webhookSecret }, resources: this.s.organizations.resources(organization.id), mockWebhook: mockEnabled() };
  }

  @Post('resources')
  addResource(@Body() body: { name?: unknown }, @Headers('authorization') authorization?: string) {
    const { organization } = this.admin(authorization);
    return this.s.organizations.addResource(organization, body?.name);
  }

  @Put('resources/:id')
  update(@Param('id') id: string, @Body() body: Record<string, unknown>, @Headers('authorization') authorization?: string) {
    const { organization } = this.admin(authorization);
    this.s.organizations.update(organization, Number(id), body ?? {});
    return this.overview(authorization);
  }

  @Get('resources/:id/bookings')
  bookings(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const { organization } = this.admin(authorization);
    const resource = this.ownResource(organization, id);
    return { bookings: this.s.bookings.forResource(resource), days: this.s.bookings.days(resource) };
  }

  /** Администратор записывает клиента сам: по звонку или при личном визите. */
  @Post('resources/:id/bookings')
  book(@Param('id') id: string, @Body() body: { date?: unknown; time?: unknown; phone?: unknown; firstName?: unknown; lastName?: unknown }, @Headers('authorization') authorization?: string) {
    const { organization } = this.admin(authorization);
    const resource = this.ownResource(organization, id);
    const client = this.s.auth.ensureClient(body?.phone, body?.firstName, body?.lastName);
    const bookingId = this.s.bookings.bookByAdmin(resource, client.id, body?.date, body?.time);
    void this.s.webhooks.flush();
    return { id: bookingId, client: { firstName: client.firstName, lastName: client.lastName, phone: client.phone } };
  }

  @Delete('bookings/:id')
  cancel(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const { user } = this.admin(authorization);
    this.s.bookings.cancel(Number(id), user.id);
    void this.s.webhooks.flush();
    return { ok: true };
  }

  @Put('webhook-url')
  setWebhookUrl(@Body() body: { webhookUrl?: unknown }, @Headers('authorization') authorization?: string) {
    const { organization } = this.admin(authorization);
    this.s.organizations.setWebhookUrl(organization, body?.webhookUrl);
    return this.overview(authorization);
  }

  @Get('webhooks')
  webhooks(@Headers('authorization') authorization?: string) {
    const { organization } = this.admin(authorization);
    return this.s.webhooks.list(organization.id);
  }

  @Post('webhooks/:id/retry')
  @HttpCode(200)
  async retry(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const { organization } = this.admin(authorization);
    this.s.webhooks.retry(organization.id, Number(id));
    await this.s.webhooks.flush();
    return this.s.webhooks.list(organization.id);
  }
}

@Controller('api/health')
export class HealthController extends Base {
  @Get()
  health() {
    this.s.db.prepare('select 1').get();
    return { ok: true };
  }
}

@Controller('api/public')
export class PublicController extends Base {
  @Get('resources/:slug')
  calendar(@Param('slug') slug: string, @Headers('authorization') authorization?: string) {
    const resource = this.bySlug(slug);
    // Вошедшему клиенту площадка запоминается и появляется в его кабинете.
    const viewer = this.s.auth.byToken(bearer(authorization));
    if (viewer?.role === 'client') this.s.bookings.rememberVenue(viewer.id, resource.id);
    const organization = this.s.organizations.byId(resource.organizationId);
    return {
      name: resource.name,
      organizationName: organization.name,
      slug: resource.slug,
      format: resource.format,
      capacity: resource.showSpots ? resource.capacity : null,
      slotMinutes: resource.slotMinutes,
      timezone: resource.timezone,
      showSpots: resource.showSpots,
      cancelDeadlineMinutes: resource.cancelDeadlineMinutes,
      days: this.s.bookings.publicDays(resource),
    };
  }

  @Post('resources/:slug/bookings')
  book(@Param('slug') slug: string, @Body() body: { date?: unknown; time?: unknown }, @Headers('authorization') authorization?: string) {
    const user = this.user(authorization, 'client');
    const id = this.s.bookings.book(this.bySlug(slug), user.id, body?.date, body?.time);
    // Отправка webhook не задерживает ответ клиенту.
    void this.s.webhooks.flush();
    return { id };
  }

  private bySlug(slug: string): Resource {
    const resource = this.s.organizations.resourceBySlug(slug);
    if (!resource) throw new AppError('Расписание по этой ссылке не найдено', 404, 'not_found');
    return resource;
  }
}

/** Локальная имитация внешней системы: принимает webhook, проверяет подпись и отбрасывает повторы. */
@Controller('api/mock')
export class MockController extends Base {
  @Post('webhook')
  @HttpCode(200)
  receive(@Body() body: any, @Headers('x-webhook-id') deliveryId?: string, @Headers('x-webhook-event') event?: string, @Headers('x-webhook-signature') signature?: string) {
    if (!mockEnabled()) throw new AppError('Не найдено', 404, 'not_found');
    const raw = JSON.stringify(body);
    const org = this.s.db.prepare(`select webhook_secret as secret from organization where id = ?`).get(Number(body?.organization?.id)) as { secret: string } | undefined;
    const expected = org ? sign(org.secret, raw) : '';
    const ok = !!signature && signature.length === expected.length && timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
    const duplicate = deliveryId ? this.s.db.prepare(`select 1 from webhook_inbox where delivery_id = ?`).get(deliveryId) : null;
    if (!duplicate) {
      this.s.db
        .prepare(`insert into webhook_inbox (received_at, delivery_id, event, signature_ok, payload) values (?, ?, ?, ?, ?)`)
        .run(new Date().toISOString(), deliveryId ?? null, event ?? null, ok ? 1 : 0, raw);
    }
    return { received: true, duplicate: !!duplicate, signatureOk: ok };
  }

  /** Что «получила» внешняя система по организации текущего администратора. */
  @Get('inbox')
  inbox(@Headers('authorization') authorization?: string) {
    const { organization } = this.admin(authorization);
    if (!mockEnabled()) return [];
    return (this.s.db.prepare(`select id, received_at as receivedAt, delivery_id as deliveryId, event, signature_ok as signatureOk, payload from webhook_inbox order by id desc limit 200`).all() as any[])
      .filter((r) => JSON.parse(r.payload)?.organization?.id === organization.id)
      .slice(0, 30)
      .map((r) => ({ ...r, signatureOk: !!r.signatureOk }));
  }
}

