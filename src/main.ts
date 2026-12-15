import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { AllExceptionsFilter } from './core/filters/all-exceptions.filter';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY !== 'false') {
    const rawTrust = process.env.TRUST_PROXY;
    const trustValue = rawTrust ? (Number.isFinite(Number(rawTrust)) ? Number(rawTrust) : rawTrust) : 1;
    app.set('trust proxy', trustValue);
  }
  // Allow larger JSON payloads (e.g. Crew Studio workflow runs with timeline trees / outputs)
  app.useBodyParser('json', { limit: '10mb' });
  app.use(cookieParser());
  const normalizeOrigin = (val: string) => val.trim().replace(/\/+$/, '');
  const configuredOrigins = [
    ...(process.env.CORS_ORIGINS || '').split(','),
    process.env.CLIENT_URL || '',
    process.env.FRONTEND_URL || '',
    'https://awas-client-app.vercel.app',
  ]
    .map(normalizeOrigin)
    .filter(Boolean);
  const configuredCrmOrigins = (process.env.CRM_ORIGINS || '')
    .split(',')
    .map(normalizeOrigin)
    .filter(Boolean);

  app.enableCors({
    origin: (origin, callback) => {
      // Allow non-browser / server-to-server requests with no Origin header
      if (!origin) return callback(null, true);
      const cleanOrigin = normalizeOrigin(origin);
      if (
        configuredCrmOrigins.includes(cleanOrigin) ||
        configuredOrigins.includes(cleanOrigin) ||
        /^https:\/\/awas-client-app(?:-[a-z0-9-]+)?\.vercel\.app$/i.test(cleanOrigin) ||
        /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(cleanOrigin) ||
        /^tauri:\/\/localhost$/i.test(cleanOrigin)
      ) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'],
    optionsSuccessStatus: 204,
  });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.useGlobalFilters(new AllExceptionsFilter());
  const server = await app.listen(process.env.PORT ?? 3000);
  // Allow unlimited duration for long-running multi-step workflow streams & local model loading
  server.requestTimeout = 0;
  server.setTimeout(0);
  server.headersTimeout = 3_600_000;
  server.keepAliveTimeout = 3_600_000;
}
bootstrap();
