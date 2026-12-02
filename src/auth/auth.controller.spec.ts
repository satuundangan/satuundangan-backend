import { Test, TestingModule } from '@nestjs/testing';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { UserService } from '../user/user.service';
import { TurnstileService } from '../common/turnstile/turnstile.service';
import { getRepositoryToken } from '@nestjs/typeorm';
import { User } from '../user/user.entity';
import { AdminSecurityService } from './admin-security.service';
import { Response } from 'express';

jest.mock('otplib', () => ({
  generateSecret: jest.fn(() => 'MOCKSECRET'),
  generateURI: jest.fn(() => 'otpauth://totp/mock'),
  verifySync: jest.fn(() => ({ valid: true })),
}));

describe('AuthController', () => {
  let controller: AuthController;

  const mockAuthService = {};
  const mockJwtService = { sign: jest.fn(() => 'jwt') };
  const mockConfigService = { get: jest.fn() };
  const mockUserService = {};
  const mockTurnstileService = { validateTurnstileToken: jest.fn() };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: mockAuthService },
        { provide: JwtService, useValue: mockJwtService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: UserService, useValue: mockUserService },
        { provide: TurnstileService, useValue: mockTurnstileService },
        { provide: getRepositoryToken(User), useValue: {} },
        { provide: AdminSecurityService, useValue: {} },
      ],
    }).compile();

    controller = module.get<AuthController>(AuthController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('googleAuthRedirect', () => {
    const user = { id: 7, email: 'budi@example.com' } as User;
    const redirectFor = async (authInfo?: { isNewUser?: boolean }) => {
      mockConfigService.get.mockReturnValue('https://satuundangan.id');
      const redirect = jest.fn<void, [string]>();
      await controller.googleAuthRedirect({ user, authInfo }, {
        redirect,
      } as unknown as Response);
      return redirect.mock.calls[0][0];
    };

    it('flags a first-time Google account with new=1', async () => {
      expect(await redirectFor({ isNewUser: true })).toBe(
        'https://satuundangan.id/auth/callback?token=jwt&new=1',
      );
    });

    it('omits the flag for a returning Google account', async () => {
      expect(await redirectFor({ isNewUser: false })).toBe(
        'https://satuundangan.id/auth/callback?token=jwt',
      );
      expect(await redirectFor(undefined)).not.toContain('new=1');
    });
  });
});
