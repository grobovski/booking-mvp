import { AppError } from '../src/core/errors';
import { normalizePhone } from '../src/core/phone';
import { slotTimes } from '../src/core/slots';
import { RETRY_DELAYS_MS, sign } from '../src/core/webhooks';
import { checkWebhookUrl } from '../src/core/organizations';
import { slotInstant } from '../src/core/time';
import { openDb } from '../src/db';
import { buildServices } from '../src/services';

// Среда, 23 декабря 2026, 12:00 по Москве.
const START = new Date('2026-12-23T09:00:00Z');

function setup() {
  let now = START;
  const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
  let respond = 200;
  const s = buildServices(openDb(':memory:'), {
    clock: () => now,
    sender: async (url, init) => {
      sent.push({ url, headers: init.headers, body: init.body });
      if (respond === 0) throw new Error('connect ECONNREFUSED');
      return { status: respond };
    },
  });
  const enter = (role: 'admin' | 'client', phone: string, firstName = 'Имя', lastName = 'Фамилия') => {
    s.auth.requestCode(phone, role);
    return s.auth.verify({ phone, role, code: '0000', firstName, lastName }).user;
  };
  const login = (phone: string, firstName?: string, lastName?: string) => enter('client', phone, firstName, lastName);
  const loginAdmin = (phone: string, firstName?: string, lastName?: string) => enter('admin', phone, firstName, lastName);
  const admin = loginAdmin('+7 900 000-00-01', 'Анна', 'Админ');
  const org = s.organizations.create(admin.id, 'Студия', 'x');
  const res = () => s.organizations.resources(org.id)[0];
  const draft = res();
  // Сохранение расписания публикует помещение: с этого момента ссылка работает.
  s.organizations.update(org, draft.id, {});
  return { s, login, loginAdmin, admin, draft, org: () => s.organizations.byId(org.id), res, sent, tick: (ms: number) => (now = new Date(now.getTime() + ms)), setResponse: (n: number) => (respond = n), setNow: (d: Date) => (now = d) };
}

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as AppError).code;
  }
  return 'ok';
};

describe('телефон и вход', () => {
  test('разные написания одного номера дают один номер', () => {
    for (const p of ['8 (999) 123-45-67', '+7 999 123 45 67', '9991234567', '79991234567']) expect(normalizePhone(p)).toBe('+79991234567');
    expect(() => normalizePhone('123')).toThrow();
  });

  test('в тестовом режиме подходит любой код из четырёх цифр, но формат кода и номера проверяется', () => {
    const { s } = setup();
    for (const [i, c] of ['0000', '1234', '9876'].entries()) {
      s.auth.requestCode(`+7999000010${i}`, 'client');
      expect(code(() => s.auth.verify({ phone: `+7999000010${i}`, role: 'client', code: c, firstName: 'А', lastName: 'Б' }))).toBe('ok');
    }
    s.auth.requestCode('+79990000002', 'client');
    for (const bad of ['', '12', '12345', 'abcd']) expect(code(() => s.auth.verify({ phone: '+79990000002', role: 'client', code: bad, firstName: 'А', lastName: 'Б' }))).toBe('code_format');
    expect(code(() => s.auth.requestCode('12345', 'client'))).toBe('bad_request');
    // без запроса кода войти нельзя
    expect(code(() => s.auth.verify({ phone: '+79990000009', role: 'client', code: '0000', firstName: 'А', lastName: 'Б' }))).toBe('code_expired');
  });

  test('новому пользователю нужны имя и фамилия; повторный вход их не требует и не меняет', () => {
    const { s } = setup();
    s.auth.requestCode('89990000003', 'client');
    expect(code(() => s.auth.verify({ phone: '89990000003', role: 'client', code: '0000' }))).toBe('profile_required');
    const first = s.auth.verify({ phone: '89990000003', role: 'client', code: '0000', firstName: 'Иван', lastName: 'Петров' });
    s.auth.requestCode('+7 999 000 00 03', 'client');
    const again = s.auth.verify({ phone: '+7 999 000 00 03', role: 'client', code: '0000', firstName: 'Другой', lastName: 'Человек' });
    expect(again.user).toEqual(first.user);
    expect(s.auth.byToken(again.token)?.firstName).toBe('Иван');
    s.auth.logout(again.token);
    expect(s.auth.byToken(again.token)).toBeNull();
  });

  test('администратор и клиент — разные учётные записи, даже с одним номером', () => {
    const { s, login, loginAdmin } = setup();
    const asAdmin = loginAdmin('+79990000005', 'Ольга', 'Хозяйка');
    const asClient = login('8 999 000-00-05', 'Оля', 'Гостья');
    expect(asAdmin.id).not.toBe(asClient.id);
    expect([asAdmin.role, asClient.role]).toEqual(['admin', 'client']);
    expect(asClient.firstName).toBe('Оля');
    // код, запрошенный для одного кабинета, не открывает другой
    s.auth.requestCode('+79990000006', 'client');
    expect(code(() => s.auth.verify({ phone: '+79990000006', role: 'admin', code: '0000', firstName: 'А', lastName: 'Б' }))).toBe('code_expired');
    expect(code(() => s.auth.requestCode('+79990000006', 'owner'))).toBe('bad_request');
  });

  test('устаревший код не принимается', () => {
    const { s, tick } = setup();
    s.auth.requestCode('+79990000004', 'client');
    tick(6 * 60_000);
    expect(code(() => s.auth.verify({ phone: '+79990000004', role: 'client', code: '0000', firstName: 'А', lastName: 'Б' }))).toBe('code_expired');
  });
});

describe('расписание', () => {
  test('слоты по 60 минут помещаются в рабочий интервал целиком', () => {
    expect(slotTimes({ weekday: 1, startTime: '10:00', endTime: '13:30' }, 60)).toEqual(['10:00', '11:00', '12:00']);
  });

  test('ссылка начинает работать только после сохранения расписания', () => {
    const { s, res, draft, login, org } = setup();
    expect(draft.isActive).toBe(false);
    expect(res().isActive).toBe(true);
    const hall = s.organizations.addResource(org(), 'Новый зал');
    expect(s.organizations.resourceBySlug(hall.slug)).toBeNull();
    expect(code(() => s.bookings.book(hall, login('+79000000070').id, '2026-12-24', '10:00'))).toBe('slot_unavailable');
    s.organizations.update(org(), hall.id, {});
    expect(s.organizations.resourceBySlug(hall.slug)?.id).toBe(hall.id);
  });

  test('название организации меняется отдельно от названия помещения; адрес webhook — без публикации', () => {
    const { s, res, org } = setup();
    s.organizations.update(org(), res().id, { name: 'Большой зал', organizationName: 'Школа танцев' });
    expect([org().name, res().name]).toEqual(['Школа танцев', 'Большой зал']);
    const hall = s.organizations.addResource(org(), 'Черновик');
    s.organizations.setWebhookUrl(org(), 'https://example.test/x');
    expect(org().webhookUrl).toBe('https://example.test/x');
    expect(s.organizations.resource(hall.id)!.isActive).toBe(false);
    expect(() => s.organizations.setWebhookUrl(org(), 'ftp://x')).toThrow();
  });

  test('после регистрации есть расписание по умолчанию и уникальная ссылка', () => {
    const { s, res, loginAdmin } = setup();
    expect(res().rules).toHaveLength(5);
    expect(res().slug).toMatch(/^[a-z0-9]{8}$/);
    const other = loginAdmin('+79000000099');
    s.organizations.create(other.id, '', 'Борис Второй');
    const second = s.organizations.resources(s.organizations.byOwner(other.id)!.id)[0];
    expect(second.slug).not.toBe(res().slug);
    expect(second.name).toBe('Борис Второй');
  });

  test('прошедшее время сегодня скрыто, выходные и закрытые даты пусты, горизонт соблюдается', () => {
    const { s, res, org } = setup();
    s.organizations.update(org(), res().id, { horizonDays: 7, closedDates: ['2026-12-24'] });
    const days = s.bookings.days(res());
    expect(days).toHaveLength(7);
    expect(days[0].date).toBe('2026-12-23');
    expect(days[0].slots.map((x) => x.time)).toEqual(['13:00', '14:00', '15:00', '16:00', '17:00', '18:00']);
    expect(days[1]).toMatchObject({ date: '2026-12-24', closed: true, slots: [] });
    expect(days[3]).toMatchObject({ weekday: 6, slots: [] });
  });

  test('часовой пояс бизнеса определяет «сегодня»', () => {
    const { s, res, org, setNow } = setup();
    setNow(new Date('2026-12-23T20:30:00Z')); // в Москве 23:30 среды, в Бангкоке 03:30 четверга
    expect(s.bookings.days(res())[0].date).toBe('2026-12-23');
    s.organizations.update(org(), res().id, { timezone: 'Asia/Bangkok' });
    expect(s.bookings.days(res())[0].date).toBe('2026-12-24');
  });

  test('пояс организации берётся из браузера при регистрации, неизвестный заменяется московским', () => {
    const { s, loginAdmin } = setup();
    expect(s.organizations.create(loginAdmin('+79000000090').id, 'A', 'x', 'Asia/Bangkok').timezone).toBe('Asia/Bangkok');
    expect(s.organizations.create(loginAdmin('+79000000091').id, 'B', 'x', 'Nowhere/City').timezone).toBe('Europe/Moscow');
  });

  test('неверные настройки отклоняются', () => {
    const { s, res, org } = setup();
    const upd = (input: object) => () => s.organizations.update(org(), res().id, input);
    expect(upd({ format: 'group', capacity: 1 })).toThrow();
    expect(upd({ rules: [{ weekday: 1, startTime: '10:00', endTime: '10:30' }] })).toThrow();
    expect(upd({ rules: [{ weekday: 1, startTime: '10:00', endTime: '12:00' }, { weekday: 1, startTime: '13:00', endTime: '15:00' }] })).toThrow();
    expect(upd({ timezone: 'Mars/Olympus' })).toThrow();
    expect(upd({ webhookUrl: 'ftp://x' })).toThrow();
    expect(upd({ closedDates: ['2026-02-30'] })).toThrow();
  });

  test('чужое помещение настроить нельзя', () => {
    const { s, res, loginAdmin } = setup();
    const other = loginAdmin('+79000000098');
    const otherOrg = s.organizations.create(other.id, 'Чужой', 'x');
    expect(code(() => s.organizations.update(otherOrg, res().id, { horizonDays: 3 }))).toBe('not_found');
  });
});

describe('запись', () => {
  test('индивидуальный формат: второй клиент на то же время не проходит', () => {
    const { s, res, login } = setup();
    const a = login('+79000000010');
    const b = login('+79000000011');
    s.bookings.book(res(), a.id, '2026-12-24', '10:00');
    expect(code(() => s.bookings.book(res(), b.id, '2026-12-24', '10:00'))).toBe('slot_full');
    expect(s.bookings.days(res())[1].slots[0]).toMatchObject({ time: '10:00', taken: 1, free: 0 });
  });

  test('групповой формат: лимит участников не превышается', () => {
    const { s, res, org, login } = setup();
    s.organizations.update(org(), res().id, { format: 'group', capacity: 3 });
    const results = Array.from({ length: 6 }, (_, i) => code(() => s.bookings.book(res(), login(`+7900000002${i}`).id, '2026-12-24', '11:00')));
    expect(results).toEqual(['ok', 'ok', 'ok', 'slot_full', 'slot_full', 'slot_full']);
    expect(s.bookings.days(res())[1].slots[1]).toMatchObject({ time: '11:00', capacity: 3, taken: 3, free: 0 });
  });

  test('один клиент не занимает два места в одном слоте', () => {
    const { s, res, org, login } = setup();
    s.organizations.update(org(), res().id, { format: 'group', capacity: 5 });
    const a = login('+79000000030');
    s.bookings.book(res(), a.id, '2026-12-24', '11:00');
    expect(code(() => s.bookings.book(res(), a.id, '2026-12-24', '11:00'))).toBe('already_booked');
  });

  test('нельзя записаться на прошедшее время, вне расписания, в закрытый день и за горизонт', () => {
    const { s, res, org, login } = setup();
    s.organizations.update(org(), res().id, { closedDates: ['2026-12-25'], horizonDays: 7 });
    const a = login('+79000000031');
    const book = (date: string, time: string) => code(() => s.bookings.book(res(), a.id, date, time));
    expect(book('2026-12-23', '11:00')).toBe('slot_unavailable'); // уже прошло
    expect(book('2026-12-24', '10:30')).toBe('slot_unavailable'); // нет такого слота
    expect(book('2026-12-24', '19:00')).toBe('slot_unavailable'); // после конца дня
    expect(book('2026-12-26', '10:00')).toBe('slot_unavailable'); // суббота
    expect(book('2026-12-25', '10:00')).toBe('slot_unavailable'); // закрытая дата
    expect(book('2026-12-30', '10:00')).toBe('slot_unavailable'); // за горизонтом
    expect(book('2026-12-29', '10:00')).toBe('ok');
  });

  test('запись закрывается за заданное время до начала', () => {
    const { s, res, org, login } = setup();
    s.organizations.update(org(), res().id, { minLeadMinutes: 120 });
    const a = login('+79000000032');
    expect(code(() => s.bookings.book(res(), a.id, '2026-12-23', '13:00'))).toBe('slot_unavailable');
    expect(code(() => s.bookings.book(res(), a.id, '2026-12-23', '14:00'))).toBe('ok');
  });
});

describe('кабинет клиента и отмена', () => {
  test('клиент видит записи к разным администраторам', () => {
    const { s, res, login, loginAdmin } = setup();
    const other = loginAdmin('+79000000097');
    const org2 = s.organizations.create(other.id, 'Йога', 'x');
    s.organizations.update(org2, s.organizations.resources(org2.id)[0].id, {});
    const res2 = s.organizations.resources(org2.id)[0];
    const a = login('+79000000040');
    s.bookings.book(res(), a.id, '2026-12-24', '10:00');
    s.bookings.book(res2, a.id, '2026-12-24', '12:00');
    expect(s.bookings.forClient(a.id).map((b) => b.organizationName).sort()).toEqual(['Йога', 'Студия']);
  });

  test('каталог показывает все открытые площадки, черновики скрыты, свои площадки клиента идут первыми', () => {
    const { s, res, login, loginAdmin } = setup();
    const other = loginAdmin('+79000000072');
    const org2 = s.organizations.create(other.id, 'Йога', 'x');
    const draft = s.organizations.resources(org2.id)[0];
    expect(s.bookings.catalog().map((v) => v.name)).toEqual(['Студия']);
    s.organizations.update(org2, draft.id, {});
    const res2 = s.organizations.resources(org2.id)[0];
    const all = s.bookings.catalog();
    expect(all.map((v) => v.organizationName)).toEqual(['Йога', 'Студия']);
    expect(all[0].next).not.toBeNull();
    expect(all[0].freeSlots).toBeGreaterThan(0);
    const a = login('+79000000071');
    s.bookings.book(res(), a.id, '2026-12-24', '12:00');
    expect(s.bookings.catalog(a.id).map((v) => [v.organizationName, v.mine])).toEqual([['Студия', true], ['Йога', false]]);
    expect(res2.slug).toBe(all[0].slug);
  });

  test('после отмены место снова доступно, а клиент может записаться заново', () => {
    const { s, res, login } = setup();
    const a = login('+79000000041');
    const b = login('+79000000042');
    const id = s.bookings.book(res(), a.id, '2026-12-24', '10:00');
    s.bookings.cancel(id, a.id);
    expect(s.bookings.days(res())[1].slots[0].free).toBe(1);
    expect(code(() => s.bookings.book(res(), b.id, '2026-12-24', '10:00'))).toBe('ok');
    expect(s.bookings.forClient(a.id)[0]).toMatchObject({ status: 'cancelled', cancelledBy: 'client', canCancel: false });
    expect(code(() => s.bookings.cancel(id, a.id))).toBe('already_cancelled');
  });

  test('чужую запись отменить нельзя; администратор может отменить запись в своём помещении, но не в чужом', () => {
    const { s, res, login, loginAdmin, admin } = setup();
    const a = login('+79000000043');
    const b = login('+79000000044');
    const other = loginAdmin('+79000000096');
    s.organizations.create(other.id, 'Чужой', 'x');
    const id = s.bookings.book(res(), a.id, '2026-12-24', '10:00');
    expect(code(() => s.bookings.cancel(id, b.id))).toBe('not_found');
    expect(code(() => s.bookings.cancel(id, other.id))).toBe('not_found');
    s.bookings.cancel(id, admin.id);
    expect(s.bookings.forClient(a.id)[0].cancelledBy).toBe('admin');
  });

  test('срок отмены действует на клиента, но не на администратора; прошедшую запись отменить нельзя', () => {
    const { s, res, org, login, admin, tick } = setup();
    s.organizations.update(org(), res().id, { cancelDeadlineMinutes: 180 });
    const a = login('+79000000045');
    const soon = s.bookings.book(res(), a.id, '2026-12-23', '14:00');
    const later = s.bookings.book(res(), a.id, '2026-12-24', '14:00');
    expect(s.bookings.forClient(a.id).map((b) => b.canCancel)).toEqual([true, false]);
    expect(code(() => s.bookings.cancel(soon, a.id))).toBe('too_late');
    expect(code(() => s.bookings.cancel(later, a.id))).toBe('ok');
    tick(3 * 3_600_000);
    expect(code(() => s.bookings.cancel(soon, admin.id))).toBe('past');
  });

  test('изменение расписания не удаляет существующие записи', () => {
    const { s, res, org, login } = setup();
    const a = login('+79000000046');
    s.bookings.book(res(), a.id, '2026-12-24', '10:00');
    s.organizations.update(org(), res().id, { rules: [{ weekday: 1, startTime: '12:00', endTime: '15:00' }] });
    expect(s.bookings.forClient(a.id)[0]).toMatchObject({ status: 'active', date: '2026-12-24', time: '10:00' });
    expect(s.bookings.forResource(res())).toHaveLength(1);
  });
});

describe('несколько помещений', () => {
  test('у помещений одной организации разные ссылки, расписания и занятость', () => {
    const { s, res, org, login } = setup();
    const hall = s.organizations.addResource(org(), 'Малый зал');
    s.organizations.update(org(), hall.id, { format: 'group', capacity: 10 });
    const a = login('+79000000050');
    s.bookings.book(res(), a.id, '2026-12-24', '10:00');
    expect(s.bookings.days(s.organizations.resource(hall.id)!)[1].slots[0]).toMatchObject({ taken: 0, free: 10 });
    expect(res().format).toBe('individual');
    expect(hall.slug).not.toBe(res().slug);
  });
});

describe('webhook', () => {
  test('при записи и отмене уходит подписанное уведомление с данными брони', async () => {
    const { s, res, org, login, sent } = setup();
    const a = login('8 900 000 00 60', 'Мария', 'Клиент');
    const id = s.bookings.book(res(), a.id, '2026-12-24', '10:00');
    await s.webhooks.flush();
    expect(sent).toHaveLength(1);
    const body = JSON.parse(sent[0].body);
    expect(body).toMatchObject({ event: 'booking.created', booking: { id, date: '2026-12-24', time: '10:00', durationMinutes: 60, status: 'active' }, client: { firstName: 'Мария', phone: '+79000000060' }, organization: { name: 'Студия' } });
    expect(sent[0].headers['X-Webhook-Signature']).toBe(sign(org().webhookSecret, sent[0].body));
    s.bookings.cancel(id, a.id);
    await s.webhooks.flush();
    expect(JSON.parse(sent[1].body)).toMatchObject({ event: 'booking.cancelled', booking: { status: 'cancelled', cancelledBy: 'client' } });
    expect(s.webhooks.list(org().id).map((d) => d.status)).toEqual(['delivered', 'delivered']);
  });

  test('отказ в записи не создаёт уведомления', async () => {
    const { s, res, login, sent } = setup();
    s.bookings.book(res(), login('+79000000061').id, '2026-12-24', '10:00');
    expect(code(() => s.bookings.book(res(), login('+79000000062').id, '2026-12-24', '10:00'))).toBe('slot_full');
    await s.webhooks.flush();
    expect(sent).toHaveLength(1);
  });

  test('недоступность получателя не мешает записи; доставка повторяется с тем же идентификатором', async () => {
    const { s, res, org, login, sent, tick, setResponse } = setup();
    setResponse(0);
    s.bookings.book(res(), login('+79000000063').id, '2026-12-24', '10:00');
    await s.webhooks.flush();
    expect(s.webhooks.list(org().id)[0]).toMatchObject({ status: 'pending', attempts: 1, lastError: 'connect ECONNREFUSED' });
    await s.webhooks.flush(); // время повтора ещё не пришло
    expect(sent).toHaveLength(1);
    setResponse(500);
    tick(RETRY_DELAYS_MS[0]);
    await s.webhooks.flush();
    expect(s.webhooks.list(org().id)[0]).toMatchObject({ status: 'pending', attempts: 2, responseCode: 500 });
    setResponse(200);
    tick(RETRY_DELAYS_MS[1]);
    await s.webhooks.flush();
    expect(s.webhooks.list(org().id)[0]).toMatchObject({ status: 'delivered', attempts: 3 });
    expect(new Set(sent.map((x) => x.headers['X-Webhook-Id'])).size).toBe(1);
  });

  test('после исчерпания попыток доставка помечается неудачной и её можно повторить вручную', async () => {
    const { s, res, org, login, tick, setResponse } = setup();
    setResponse(503);
    s.bookings.book(res(), login('+79000000064').id, '2026-12-24', '10:00');
    for (let i = 0; i <= RETRY_DELAYS_MS.length; i++) {
      await s.webhooks.flush();
      tick(RETRY_DELAYS_MS[i] ?? 0);
    }
    const failed = s.webhooks.list(org().id)[0];
    expect(failed).toMatchObject({ status: 'failed', attempts: RETRY_DELAYS_MS.length + 1 });
    setResponse(200);
    s.webhooks.retry(org().id, failed.id);
    await s.webhooks.flush();
    expect(s.webhooks.list(org().id)[0].status).toBe('delivered');
  });

  test('одновременные проходы очереди не отправляют одно уведомление дважды', async () => {
    const { s, res, login, sent } = setup();
    s.bookings.book(res(), login('+79000000066').id, '2026-12-24', '10:00');
    await Promise.all([s.webhooks.flush(), s.webhooks.flush(), s.webhooks.flush()]);
    expect(sent).toHaveLength(1);
  });

  test('уведомление уходит на адрес администратора, если он задан', async () => {
    const { s, res, org, login, sent } = setup();
    s.organizations.update(org(), res().id, { webhookUrl: 'https://example.test/hook' });
    s.bookings.book(res(), login('+79000000065').id, '2026-12-24', '10:00');
    await s.webhooks.flush();
    expect(sent[0].url).toBe('https://example.test/hook');
  });
});

describe('доработки после проверки', () => {
  test('перерыв внутри дня убирает задетые слоты; неверный перерыв отклоняется', () => {
    const { s, res, org } = setup();
    expect(slotTimes({ weekday: 1, startTime: '10:00', endTime: '16:00', breakStart: '13:00', breakEnd: '14:00' }, 60)).toEqual(['10:00', '11:00', '12:00', '14:00', '15:00']);
    expect(slotTimes({ weekday: 1, startTime: '10:00', endTime: '16:00', breakStart: '12:30', breakEnd: '13:30' }, 60)).toEqual(['10:00', '11:00', '14:00', '15:00']);
    const day = (extra: object) => ({ rules: [{ weekday: 4, startTime: '10:00', endTime: '15:00', ...extra }] });
    s.organizations.update(org(), res().id, day({ breakStart: '12:00', breakEnd: '13:00' }));
    expect(s.bookings.days(res())[1].slots.map((x) => x.time)).toEqual(['10:00', '11:00', '13:00', '14:00']);
    expect(res().rules[0]).toMatchObject({ breakStart: '12:00', breakEnd: '13:00' });
    expect(() => s.organizations.update(org(), res().id, day({ breakStart: '09:00', breakEnd: '11:00' }))).toThrow();
    expect(() => s.organizations.update(org(), res().id, day({ breakStart: '13:00', breakEnd: '12:00' }))).toThrow();
    expect(() => s.organizations.update(org(), res().id, day({ breakStart: '10:00', breakEnd: '15:00' }))).toThrow();
    expect(code(() => s.bookings.book(res(), s.auth.ensureClient('+79000000080', 'А', 'Б').id, '2026-12-24', '12:00'))).toBe('slot_unavailable');
  });

  test('часовой пояс задаётся на помещение: у одной организации помещения в разных поясах', () => {
    const { s, res, org, setNow } = setup();
    const hall = s.organizations.addResource(org(), 'Зал в Бангкоке');
    s.organizations.update(org(), hall.id, { timezone: 'Asia/Bangkok' });
    setNow(new Date('2026-12-23T20:30:00Z'));
    expect(s.bookings.days(res())[0].date).toBe('2026-12-23');
    expect(s.bookings.days(s.organizations.resource(hall.id)!)[0].date).toBe('2026-12-24');
    expect(res().timezone).toBe('Europe/Moscow');
    expect(slotInstant('2026-12-24', '10:00', 'Europe/Moscow')).toBe(Date.parse('2026-12-24T07:00:00Z'));
    expect(slotInstant('2026-07-01', '10:00', 'Europe/Berlin')).toBe(Date.parse('2026-07-01T08:00:00Z'));
  });

  test('клиент не может записаться на одно и то же время в двух местах, даже в разных поясах', () => {
    const { s, res, org, login } = setup();
    const moscow = res();
    const bangkok = s.organizations.addResource(org(), 'Бангкок');
    s.organizations.update(org(), bangkok.id, { timezone: 'Asia/Bangkok', rules: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, startTime: '08:00', endTime: '22:00' })) });
    const a = login('+79000000081');
    s.bookings.book(moscow, a.id, '2026-12-24', '10:00'); // 07:00 UTC = 14:00 в Бангкоке
    const there = s.organizations.resource(bangkok.id)!;
    expect(code(() => s.bookings.book(there, a.id, '2026-12-24', '14:00'))).toBe('time_conflict');
    expect(code(() => s.bookings.book(there, a.id, '2026-12-24', '15:00'))).toBe('ok');
    expect(code(() => s.bookings.book(there, login('+79000000082').id, '2026-12-24', '14:00'))).toBe('ok');
  });

  test('число предстоящих записей одного клиента ограничено', () => {
    const { s, res, org, login } = setup();
    s.organizations.update(org(), res().id, { horizonDays: 30, rules: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, startTime: '08:00', endTime: '20:00' })) });
    const a = login('+79000000083');
    const results: string[] = [];
    for (let h = 8; h < 20; h++) for (const d of ['2026-12-24', '2026-12-25']) results.push(code(() => s.bookings.book(res(), a.id, d, `${String(h).padStart(2, '0')}:00`)));
    expect(results.filter((r) => r === 'ok')).toHaveLength(20);
    expect(results.filter((r) => r === 'too_many')).toHaveLength(4);
  });

  test('администратор записывает клиента сам: пороги записи его не ограничивают, лимит мест — ограничивает', () => {
    const { s, res, org, login } = setup();
    s.organizations.update(org(), res().id, { minLeadMinutes: 24 * 60, horizonDays: 3 });
    const caller = s.auth.ensureClient('8 900 000 00 84', 'Ирина', 'Звонившая');
    expect(code(() => s.bookings.book(res(), caller.id, '2026-12-23', '15:00'))).toBe('slot_unavailable');
    const id = s.bookings.bookByAdmin(res(), caller.id, '2026-12-23', '15:00');
    expect(code(() => s.bookings.bookByAdmin(res(), caller.id, '2026-12-30', '15:00'))).toBe('ok'); // за горизонтом клиента
    expect(s.bookings.forResource(res())[0]).toMatchObject({ id, createdBy: 'admin', firstName: 'Ирина', phone: '+79000000084' });
    expect(code(() => s.bookings.bookByAdmin(res(), login('+79000000085').id, '2026-12-23', '15:00'))).toBe('slot_full');
    expect(code(() => s.bookings.bookByAdmin(res(), caller.id, '2026-12-23', '15:00'))).toBe('already_booked');
    expect(code(() => s.bookings.bookByAdmin(res(), caller.id, '2026-12-23', '11:00'))).toBe('slot_unavailable'); // прошло
    expect(code(() => s.bookings.bookByAdmin(res(), caller.id, '2026-12-26', '11:00'))).toBe('slot_unavailable'); // выходной
    // клиент потом входит сам и видит запись; имя, заданное администратором, остаётся
    expect(s.auth.ensureClient('+79000000084', 'Другая', 'Фамилия').id).toBe(caller.id);
    expect(s.bookings.forClient(caller.id).find((b) => b.id === id)).toMatchObject({ createdBy: 'admin', status: 'active' });
    expect(code(() => s.auth.ensureClient('+79000000086', '', ''))).toBe('profile_required');
  });

  test('клиент видит уведомление об отмене администратором, пока не откроет кабинет', () => {
    const { s, res, login, admin } = setup();
    const a = login('+79000000087');
    const first = s.bookings.book(res(), a.id, '2026-12-24', '10:00');
    const second = s.bookings.book(res(), a.id, '2026-12-24', '11:00');
    s.bookings.cancel(first, admin.id);
    s.bookings.cancel(second, a.id);
    expect(s.bookings.unseenCancellations(a.id)).toBe(1);
    expect(s.bookings.forClient(a.id).map((b) => b.unseenCancellation)).toEqual([false, true]);
    s.bookings.markCancellationsSeen(a.id);
    expect(s.bookings.unseenCancellations(a.id)).toBe(0);
  });

  test('помещение может скрыть от клиентов остаток мест', () => {
    const { s, res, org, login } = setup();
    s.organizations.update(org(), res().id, { format: 'group', capacity: 3, showSpots: false });
    s.bookings.book(res(), login('+79000000088').id, '2026-12-24', '10:00');
    expect(s.bookings.publicDays(res())[1].slots[0]).toEqual({ time: '10:00', capacity: 1, taken: 0, free: 1 });
    expect(s.bookings.days(res())[1].slots[0]).toMatchObject({ capacity: 3, taken: 1, free: 2 });
    for (const p of ['+79000000089', '+79000000079']) s.bookings.book(res(), login(p).id, '2026-12-24', '10:00');
    expect(s.bookings.publicDays(res())[1].slots[0]).toMatchObject({ free: 0 });
  });

  test('адрес webhook не может указывать на сам сервер или внутреннюю сеть', () => {
    for (const bad of ['http://localhost/x', 'http://127.0.0.1:3000/api', 'http://10.0.0.5/', 'http://192.168.1.1/', 'http://172.20.0.1/', 'http://169.254.169.254/latest', 'http://[::1]/', 'http://db.internal/', 'ftp://example.com', 'не адрес'])
      expect(() => checkWebhookUrl(bad)).toThrow();
    expect(checkWebhookUrl(' https://hooks.example.com/booking ')).toBe('https://hooks.example.com/booking');
    expect(checkWebhookUrl('http://172.32.0.1/')).toBe('http://172.32.0.1/');
    expect(checkWebhookUrl('')).toBe('');
  });

  test('без адреса и без встроенной имитации уведомления не ставятся в очередь', () => {
    const s = buildServices(openDb(':memory:'), { clock: () => START, defaultWebhookUrl: () => '' });
    s.auth.requestCode('+79000000001', 'admin');
    const admin = s.auth.verify({ phone: '+79000000001', role: 'admin', code: '0000', firstName: 'А', lastName: 'Б' }).user;
    const org = s.organizations.create(admin.id, 'X', 'x');
    const room = s.organizations.resources(org.id)[0];
    s.organizations.update(org, room.id, {});
    s.bookings.bookByAdmin(s.organizations.resource(room.id)!, s.auth.ensureClient('+79000000002', 'В', 'Г').id, '2026-12-24', '10:00');
    expect(s.webhooks.list(org.id)).toHaveLength(0);
  });

  test('согласие на обработку данных фиксируется при первом входе', () => {
    const { s, login } = setup();
    const a = login('+79000000078');
    const row = s.db.prepare('select consent_at as consentAt from user where id = ?').get(a.id) as { consentAt: string };
    expect(row.consentAt).toBe(START.toISOString());
    const byAdmin = s.auth.ensureClient('+79000000077', 'А', 'Б');
    expect((s.db.prepare('select consent_at as c from user where id = ?').get(byAdmin.id) as { c: string | null }).c).toBeNull();
  });
});

