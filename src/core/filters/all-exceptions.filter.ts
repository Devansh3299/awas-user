import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';

const INTERNAL_LEAK_PATTERN =
  /(prisma|mongodb|mongoserver|mongoose|mastra|nestjs|econnrefused|enotfound|etimedout|econnreset|localhost:4111|127\.0\.0\.1:4111|localhost:3000|127\.0\.0\.1:3000|:4111\b|:3000\b|ai-proxy|\b(mongo|atlas|express)\b)/i;

export function sanitizePlatformErrorMessage(raw: unknown, status = 500): string {
  const fallback =
    status >= 500
      ? 'An internal platform error occurred. Please try again.'
      : 'Request could not be processed. Please verify your input and try again.';

  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (INTERNAL_LEAK_PATTERN.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();

    if (!res || res.headersSent || res.writableEnded) {
      return;
    }

    // Known Prisma error codes -> clean HTTP status without leaking ORM internals
    const errCode = (exception as any)?.code;
    if (errCode === 'P2023') {
      return res.status(HttpStatus.BAD_REQUEST).json({
        statusCode: HttpStatus.BAD_REQUEST,
        error: 'Bad Request',
        message: 'Invalid identifier format.',
      });
    }
    if (errCode === 'P2002') {
      return res.status(HttpStatus.CONFLICT).json({
        statusCode: HttpStatus.CONFLICT,
        error: 'Conflict',
        message: 'A record with these details already exists.',
      });
    }
    if (errCode === 'P2025') {
      return res.status(HttpStatus.NOT_FOUND).json({
        statusCode: HttpStatus.NOT_FOUND,
        error: 'Not Found',
        message: 'The requested resource was not found.',
      });
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const responseBody = exception.getResponse();

      if (typeof responseBody === 'string') {
        return res.status(status).json({
          statusCode: status,
          message: sanitizePlatformErrorMessage(responseBody, status),
        });
      }

      if (responseBody && typeof responseBody === 'object') {
        const payload = { ...(responseBody as Record<string, any>) };
        if (Array.isArray(payload.message)) {
          payload.message = payload.message.map((m) => sanitizePlatformErrorMessage(m, status));
        } else if (payload.message !== undefined) {
          payload.message = sanitizePlatformErrorMessage(payload.message, status);
        }
        if (typeof payload.error === 'string' && INTERNAL_LEAK_PATTERN.test(payload.error)) {
          payload.error = status >= 500 ? 'Internal Server Error' : 'Bad Request';
        }
        return res.status(status).json({
          statusCode: status,
          ...payload,
        });
      }

      return res.status(status).json({
        statusCode: status,
        message: sanitizePlatformErrorMessage(exception.message, status),
      });
    }

    const rawErr = exception instanceof Error ? exception.message : String(exception);
    this.logger.error(`Unhandled exception on ${req?.method} ${req?.url}: ${rawErr}`);

    return res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      error: 'Internal Server Error',
      message: 'An internal platform error occurred. Please try again.',
    });
  }
}
