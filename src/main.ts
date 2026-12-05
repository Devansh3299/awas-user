import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { getMastraBaseUrl } from './config/mastra.config';
import { installEngineAuthFetch, requireInternalSecret } from './config/internal-auth';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.enableShutdownHooks();
  // Allow larger JSON payloads (e.g. Crew Studio workflow runs with timeline trees / outputs)
  app.useBodyParser('json', { limit: '10mb' });
  app.use(cookieParser());
  // When a shared internal secret is configured, only callers that present it are served,
  // and it is attached to every request this service makes to the engine.
  const internalSecret = process.env.AWAS_INTERNAL_SECRET;
  if (internalSecret) {
    app.use(requireInternalSecret(internalSecret));
    installEngineAuthFetch(internalSecret, getMastraBaseUrl());
  }
  app.enableCors({
    origin: true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'],
  });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  const port = process.env.PORT ?? 3000;
  const host = process.env.AWAS_BIND_HOST;
  await (host ? app.listen(port, host) : app.listen(port));
}
bootstrap().catch((err) => {
  console.error(err);
  process.exit(1);
});
