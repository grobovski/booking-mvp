/** Ошибка, которую можно показать пользователю как есть. */
export class AppError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 401 | 403 | 404 | 409 | 429 = 400,
    readonly code = 'bad_request',
  ) {
    super(message);
  }
}
