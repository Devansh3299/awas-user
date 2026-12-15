import { BadRequestException, HttpException, HttpStatus } from '@nestjs/common';
import {
  AllExceptionsFilter,
  sanitizePlatformErrorMessage,
} from './all-exceptions.filter';

describe('sanitizePlatformErrorMessage', () => {
  it('replaces internal ORM, engine, and port mentions with generic messages', () => {
    expect(
      sanitizePlatformErrorMessage('PrismaClientKnownRequestError: duplicate key', 500),
    ).toBe('An internal platform error occurred. Please try again.');
    expect(
      sanitizePlatformErrorMessage('MongoServerError: E11000 duplicate key', 400),
    ).toBe('Request could not be processed. Please verify your input and try again.');
    expect(
      sanitizePlatformErrorMessage('Mastra upstream failed at http://localhost:4111/api', 502),
    ).toBe('An internal platform error occurred. Please try again.');
    expect(
      sanitizePlatformErrorMessage('ai-proxy ECONNREFUSED 127.0.0.1:4111', 500),
    ).toBe('An internal platform error occurred. Please try again.');
  });

  it('preserves safe user-facing validation messages', () => {
    expect(
      sanitizePlatformErrorMessage('Agent name must be at least 3 characters.', 400),
    ).toBe('Agent name must be at least 3 characters.');
  });
});

describe('AllExceptionsFilter', () => {
  const createHost = (resOverrides: Record<string, any> = {}) => {
    const json = jest.fn();
    const status = jest.fn(() => ({ json }));
    const res = { headersSent: false, writableEnded: false, status, ...resOverrides };
    const req = { method: 'POST', url: '/agents' };
    const host: any = {
      switchToHttp: () => ({
        getResponse: () => res,
        getRequest: () => req,
      }),
    };
    return { host, res, status, json };
  };

  it('maps known database error codes P2023/P2002/P2025 without leaking internals', () => {
    const filter = new AllExceptionsFilter();

    const r1 = createHost();
    filter.catch({ code: 'P2023', message: 'Prisma malformed ObjectID' }, r1.host);
    expect(r1.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(r1.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Invalid identifier format.' }),
    );

    const r2 = createHost();
    filter.catch({ code: 'P2002', message: 'Unique constraint failed on MongoDB' }, r2.host);
    expect(r2.status).toHaveBeenCalledWith(HttpStatus.CONFLICT);

    const r3 = createHost();
    filter.catch({ code: 'P2025', message: 'Record to delete does not exist' }, r3.host);
    expect(r3.status).toHaveBeenCalledWith(HttpStatus.NOT_FOUND);
  });

  it('sanitizes leaking HttpException messages and preserves clean validation errors', () => {
    const filter = new AllExceptionsFilter();

    const r1 = createHost();
    filter.catch(new BadRequestException('Failed connecting to Mastra (:4111)'), r1.host);
    expect(r1.status).toHaveBeenCalledWith(400);
    expect(r1.json.mock.calls[0][0].message).not.toMatch(/mastra|4111/i);

    const r2 = createHost();
    filter.catch(new HttpException(['Invalid cron expression', 'Prisma leak'], 400), r2.host);
    expect(r2.status).toHaveBeenCalledWith(400);
  });

  it('masks raw unexpected Error instances as generic 500 and skips if headersSent', () => {
    const filter = new AllExceptionsFilter();

    const r1 = createHost();
    filter.catch(new Error('MongooseError: Atlas connection dropped'), r1.host);
    expect(r1.status).toHaveBeenCalledWith(500);
    expect(r1.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'An internal platform error occurred. Please try again.',
      }),
    );

    const r2 = createHost({ headersSent: true });
    filter.catch(new Error('late error'), r2.host);
    expect(r2.status).not.toHaveBeenCalled();
  });
});
