import { randomBytes } from 'crypto';
import { Db } from '../db';
import { AppError } from './errors';
import { normalizePhone } from './phone';

/** Администратор управляет помещениями и расписанием. Клиент видит расписание и записывается. */
export type Role = 'admin' | 'client';

export interface User {
  id: number;
  role: Role;
  phone: string;
  firstName: string;
  lastName: string;
}

/**
 * В прототипе СМС не отправляются, а проверка кода всегда успешна: подходит любой код из четырёх цифр,
 * в том числе тестовый 0000 из задания. Место для настоящей проверки — метод codeMatches.
 */
export const TEST_CODE = '0000';
const CODE_TTL_MS = 5 * 60_000;
const MAX_ATTEMPTS = 5;
const SESSION_TTL_MS = 30 * 24 * 3_600_000;

export function parseRole(input: unknown): Role {
  if (input !== 'admin' && input !== 'client') throw new AppError('Укажите, кто входит: администратор или клиент');
  return input;
}

export class Auth {
  constructor(
    private readonly db: Db,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Запрос кода для входа в кабинет администратора или клиента. */
  requestCode(phoneInput: unknown, roleInput: unknown): { phone: string; registered: boolean } {
    const phone = normalizePhone(phoneInput);
    const role = parseRole(roleInput);
    this.db
      .prepare(`insert into auth_code (phone, role, code, expires_at, attempts) values (?, ?, ?, ?, 0)
                on conflict (phone, role) do update set code = excluded.code, expires_at = excluded.expires_at, attempts = 0`)
      .run(phone, role, TEST_CODE, new Date(this.clock().getTime() + CODE_TTL_MS).toISOString());
    return { phone, registered: !!this.byPhone(phone, role) };
  }

  /**
   * Подтверждение кода. Новая учётная запись создаётся, если переданы имя и фамилия:
   * так регистрация администратора и первая запись клиента проходят в один шаг.
   */
  verify(input: { phone: unknown; role: unknown; code: unknown; firstName?: unknown; lastName?: unknown }): { token: string; user: User } {
    const phone = normalizePhone(input.phone);
    const role = parseRole(input.role);
    const row = this.db.prepare(`select code, expires_at as expiresAt, attempts from auth_code where phone = ? and role = ?`).get(phone, role) as
      | { code: string; expiresAt: string; attempts: number }
      | undefined;
    if (!row || row.expiresAt < this.clock().toISOString()) throw new AppError('Код устарел, запросите новый', 400, 'code_expired');
    if (row.attempts >= MAX_ATTEMPTS) throw new AppError('Слишком много попыток, запросите новый код', 400, 'code_locked');
    const code = String(input.code ?? '').trim();
    if (!/^\d{4}$/.test(code)) throw new AppError('Введите код из 4 цифр', 400, 'code_format');
    if (!this.codeMatches(code, row.code)) {
      this.db.prepare(`update auth_code set attempts = attempts + 1 where phone = ? and role = ?`).run(phone, role);
      throw new AppError('Неверный код', 400, 'code_invalid');
    }

    let user = this.byPhone(phone, role);
    if (!user) {
      const firstName = String(input.firstName ?? '').trim();
      const lastName = String(input.lastName ?? '').trim();
      // Код не гасится: после ввода имени тот же код подтвердит регистрацию.
      if (!firstName || !lastName) throw new AppError('Укажите имя и фамилию', 400, 'profile_required');
      const id = Number(
        this.db
          .prepare(`insert into user (role, phone, first_name, last_name, created_at, consent_at) values (?, ?, ?, ?, ?, ?)`)
          .run(role, phone, firstName, lastName, this.clock().toISOString(), this.clock().toISOString()).lastInsertRowid,
      );
      user = { id, role, phone, firstName, lastName };
    }
    else this.db.prepare(`update user set consent_at = ? where id = ? and consent_at is null`).run(this.clock().toISOString(), user.id); // клиента завёл администратор — согласие даётся при первом входе
    this.db.prepare(`delete from auth_code where phone = ? and role = ?`).run(phone, role);

    const token = randomBytes(32).toString('hex');
    const now = this.clock();
    this.db
      .prepare(`insert into session (token, user_id, created_at, expires_at) values (?, ?, ?, ?)`)
      .run(token, user.id, now.toISOString(), new Date(now.getTime() + SESSION_TTL_MS).toISOString());
    return { token, user };
  }

  /** Тестовый режим: любой код считается верным. В рабочей версии здесь сравнение с отправленным кодом. */
  private codeMatches(_entered: string, _sent: string): boolean {
    return true;
  }

  byToken(token: string | undefined): User | null {
    if (!token) return null;
    return (
      (this.db
        .prepare(
          `select u.id, u.role, u.phone, u.first_name as firstName, u.last_name as lastName
           from session s join user u on u.id = s.user_id where s.token = ? and s.expires_at > ?`,
        )
        .get(token, this.clock().toISOString()) as User | undefined) ?? null
    );
  }

  /**
   * Клиент, которого записывает администратор (например, по звонку). Если клиент с таким номером
   * уже есть, берётся он, и его имя не меняется. Согласие на обработку данных такой клиент даст сам при первом входе.
   */
  ensureClient(phoneInput: unknown, firstNameInput: unknown, lastNameInput: unknown): User {
    const phone = normalizePhone(phoneInput);
    const existing = this.byPhone(phone, 'client');
    if (existing) return existing;
    const firstName = String(firstNameInput ?? '').trim();
    const lastName = String(lastNameInput ?? '').trim();
    if (!firstName || !lastName) throw new AppError('Укажите имя и фамилию клиента', 400, 'profile_required');
    const id = Number(
      this.db.prepare(`insert into user (role, phone, first_name, last_name, created_at) values ('client', ?, ?, ?, ?)`).run(phone, firstName, lastName, this.clock().toISOString()).lastInsertRowid,
    );
    return { id, role: 'client', phone, firstName, lastName };
  }

  logout(token: string | undefined): void {
    if (token) this.db.prepare(`delete from session where token = ?`).run(token);
  }

  private byPhone(phone: string, role: Role): User | null {
    return (
      (this.db.prepare(`select id, role, phone, first_name as firstName, last_name as lastName from user where phone = ? and role = ?`).get(phone, role) as User | undefined) ?? null
    );
  }
}
