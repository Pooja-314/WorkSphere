import type { CookieOptions, NextFunction, Request, Response } from 'express';
import type { AppEnv } from '../../config/env.js';
import { UnauthorizedError } from '../../lib/errors.js';
import type { AuthService, RequestMeta } from './auth.service.js';
import type { LoginBody, RegisterBody, UpdateProfileBody } from './auth.schemas.js';

export const REFRESH_COOKIE_NAME = 'ws_refresh_token';
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly env: AppEnv,
  ) {}

  private buildRequestMeta(req: Request): RequestMeta {
    return {
      requestId: req.requestId || 'unknown',
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    };
  }

  private refreshCookieOptions(): CookieOptions {
    return {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.env.COOKIE_SECURE,
      path: REFRESH_COOKIE_PATH,
      maxAge: this.env.JWT_REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000,
    };
  }

  private clearRefreshCookie(res: Response): void {
    res.clearCookie(REFRESH_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.env.COOKIE_SECURE,
      path: REFRESH_COOKIE_PATH,
    });
  }

  public readonly register = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const body = req.body as RegisterBody;
      const result = await this.authService.register(body, this.buildRequestMeta(req));

      res.cookie(REFRESH_COOKIE_NAME, result.rawRefreshToken, this.refreshCookieOptions());
      res.status(201).json({
        user: result.user,
        accessToken: result.accessToken,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly login = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const body = req.body as LoginBody;
      const result = await this.authService.login(body, this.buildRequestMeta(req));

      res.cookie(REFRESH_COOKIE_NAME, result.rawRefreshToken, this.refreshCookieOptions());
      res.status(200).json({
        user: result.user,
        accessToken: result.accessToken,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly refresh = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const rawRefreshToken =
        typeof req.cookies?.[REFRESH_COOKIE_NAME] === 'string'
          ? (req.cookies[REFRESH_COOKIE_NAME] as string)
          : undefined;

      if (!rawRefreshToken) {
        this.clearRefreshCookie(res);
        throw new UnauthorizedError('Missing refresh token cookie', 'MISSING_REFRESH_TOKEN');
      }

      const result = await this.authService.refresh(rawRefreshToken, this.buildRequestMeta(req));
      res.cookie(REFRESH_COOKIE_NAME, result.rawRefreshToken, this.refreshCookieOptions());
      res.status(200).json({
        user: result.user,
        accessToken: result.accessToken,
        requestId: req.requestId,
      });
    } catch (error) {
      this.clearRefreshCookie(res);
      next(error);
    }
  };

  public readonly logout = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const rawRefreshToken =
        typeof req.cookies?.[REFRESH_COOKIE_NAME] === 'string'
          ? (req.cookies[REFRESH_COOKIE_NAME] as string)
          : undefined;

      await this.authService.logout(rawRefreshToken, this.buildRequestMeta(req));
      this.clearRefreshCookie(res);
      res.status(200).json({
        message: 'Logged out successfully',
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly logoutAll = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.user) {
        throw new UnauthorizedError('Authentication required', 'UNAUTHORIZED');
      }
      const { revokedCount } = await this.authService.logoutAll(
        req.user.id,
        this.buildRequestMeta(req),
      );
      this.clearRefreshCookie(res);
      res.status(200).json({
        message: 'All sessions revoked',
        revokedCount,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly me = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.user) {
        throw new UnauthorizedError('Authentication required', 'UNAUTHORIZED');
      }
      const user = await this.authService.getCurrentUser(req.user.id);
      res.status(200).json({
        user,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly updateMe = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.user) {
        throw new UnauthorizedError('Authentication required', 'UNAUTHORIZED');
      }
      const user = await this.authService.updateProfile(
        req.user.id,
        req.body as UpdateProfileBody,
        this.buildRequestMeta(req),
      );
      res.status(200).json({ user, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };
}
