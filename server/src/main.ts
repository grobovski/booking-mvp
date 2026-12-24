import 'reflect-metadata';
import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import compression from 'compression';
import { existsSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { AdminController, AuthController, HealthController, MeController, MockController, PublicController, SERVICES } from './api';
import { AppError } from './core/errors';
import { openDb } from './db';
import { buildServices } from './services';

const PORT = Number(process.env.PORT ?? 3000);
const DB_FILE = process.env.DB_FILE ?? join(__dirname, '..', 'data', 'app.db');
const WEB_DIR = join(__dirname, '..', '..', 'web', 'dist');

@Catch()
class ErrorFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse();
    if (error instanceof AppError) return res.status(error.status).json({ message: error.message, code: error.code });
    if (error instanceof HttpException) return res.status(error.getStatus()).json({ message: error.message, code: 'http' });
    console.error(error);
    return res.status(500).json({ message: 'Внутренняя ошибка', code: 'internal' });
  }
}

mkdirSync(dirname(DB_FILE), { recursive: true });
const services = buildServices(openDb(DB_FILE), { // Встроенная имитация внешней системы нужна для показа; в рабочей установке её отключают: MOCK_WEBHOOK=off.
  defaultWebhookUrl: () => (process.env.MOCK_WEBHOOK === 'off' ? '' : `http://127.0.0.1:${PORT}/api/mock/webhook`),
});

@Module({
  controllers: [HealthController, AuthController, MeController, AdminController, PublicController, MockController],
  providers: [{ provide: SERVICES, useValue: services }],
})
class AppModule {}

async function main() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: ['error', 'warn'] });
  // За обратным прокси адрес клиента приходит в заголовке; без этого ограничение частоты считало бы всех одним адресом.
  if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);
  app.use(compression());
  app.useGlobalFilters(new ErrorFilter());
  if (existsSync(WEB_DIR)) {
    app.useStaticAssets(join(WEB_DIR, 'assets'), { prefix: '/assets', immutable: true, maxAge: '365d' });
    // Одностраничное приложение: любой адрес, кроме API, отдаёт index.html.
    app.use((req: any, res: any, next: any) => (req.method === 'GET' && !req.path.startsWith('/api') ? res.set('Cache-Control', 'no-cache').sendFile(join(WEB_DIR, 'index.html')) : next()));
  }
  await app.listen(PORT);
  // Повторные попытки доставки webhook.
  setInterval(() => void services.webhooks.flush().catch((e) => console.error(e)), 5_000).unref();
  console.log(`Онлайн-запись: http://localhost:${PORT}`);
}

void main();
