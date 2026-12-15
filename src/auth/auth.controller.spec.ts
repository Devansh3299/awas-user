import { Test, TestingModule } from '@nestjs/testing';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

describe('AuthController', () => {
  let controller: AuthController;
  let authService: {
    signup: jest.Mock;
    validateUser: jest.Mock;
    login: jest.Mock;
    refreshAccessToken: jest.Mock;
    logout: jest.Mock;
    logoutByRefreshToken: jest.Mock;
  };

  beforeEach(async () => {
    authService = {
      signup: jest.fn(),
      validateUser: jest.fn(),
      login: jest.fn(),
      refreshAccessToken: jest.fn(),
      logout: jest.fn().mockResolvedValue(undefined),
      logoutByRefreshToken: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [{ provide: AuthService, useValue: authService }],
    }).compile();

    controller = module.get<AuthController>(AuthController);
  });

  describe('logout', () => {
    it('revokes refresh token via JWT user id and clears cookie with matching attributes', async () => {
      const clearCookie = jest.fn();
      const result = await controller.logout(
        { user: { id: 'user-123' }, cookies: {} },
        { clearCookie },
      );

      expect(authService.logout).toHaveBeenCalledWith('user-123');
      expect(authService.logoutByRefreshToken).not.toHaveBeenCalled();
      expect(clearCookie).toHaveBeenCalledWith(
        'refresh_token',
        expect.objectContaining({
          httpOnly: true,
          path: '/',
          sameSite: expect.any(String),
          secure: expect.any(Boolean),
        }),
      );
      expect(result).toEqual({ ok: true });
    });

    it('falls back to revoking by refresh_token cookie when JWT is expired or absent', async () => {
      const clearCookie = jest.fn();
      const result = await controller.logout(
        { user: null, cookies: { refresh_token: 'user-456:rawhextoken' } },
        { clearCookie },
      );

      expect(authService.logout).not.toHaveBeenCalled();
      expect(authService.logoutByRefreshToken).toHaveBeenCalledWith(
        'user-456',
        'rawhextoken',
      );
      expect(clearCookie).toHaveBeenCalledWith(
        'refresh_token',
        expect.objectContaining({ httpOnly: true, path: '/' }),
      );
      expect(result).toEqual({ ok: true });
    });

    it('clears cookie cleanly even when neither JWT nor cookie is present', async () => {
      const clearCookie = jest.fn();
      const result = await controller.logout(
        { user: null, cookies: {} },
        { clearCookie },
      );

      expect(authService.logout).not.toHaveBeenCalled();
      expect(authService.logoutByRefreshToken).not.toHaveBeenCalled();
      expect(clearCookie).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ ok: true });
    });
  });

  describe('signup', () => {
    it('always enforces standard user role and forwards name along with email and password', async () => {
      authService.signup.mockResolvedValue({
        id: 'u1',
        email: 'alex@example.com',
        name: 'Alex Morgan',
        role: 'user',
      });

      const res = await controller.signup({
        email: 'alex@example.com',
        password: 'password123',
        name: 'Alex Morgan',
      });

      expect(authService.signup).toHaveBeenCalledWith(
        'alex@example.com',
        'password123',
        'user',
        'Alex Morgan',
      );
      expect(res.name).toBe('Alex Morgan');
    });
  });
});
