import { AppError } from './errors';

/**
 * Приводит номер к единому виду: «+» и цифры.
 * 8 (999) 123-45-67, +7 999 123 45 67 и 9991234567 — один и тот же клиент.
 */
export function normalizePhone(input: unknown): string {
  const raw = String(input ?? '').trim();
  let digits = raw.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('8')) digits = `7${digits.slice(1)}`;
  if (digits.length === 10 && !raw.startsWith('+')) digits = `7${digits}`;
  if (digits.length < 10 || digits.length > 15) throw new AppError('Укажите номер телефона полностью, с кодом страны');
  return `+${digits}`;
}
