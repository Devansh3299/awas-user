import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // Allow larger JSON payloads (e.g. Crew Studio workflow runs with timeline trees / outputs)
  app.useBodyParser('json', { limit: '10mb' });
  app.use(cookieParser());
  app.enableCors({
    origin: true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'],
  });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  const server = await app.listen(process.env.PORT ?? 3000);
  // Allow long-running local LM Studio model loading & multi-step workflow streams (10 min)
  server.requestTimeout = 600_000;
  server.headersTimeout = 610_000;
  server.keepAliveTimeout = 610_000;
}
bootstrap();
