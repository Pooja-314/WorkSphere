import crypto from 'node:crypto';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import { ConflictError, ForbiddenError, UnauthorizedError } from '../../lib/errors.js';
import {
  generateRefreshToken,
  hashPassword,
  hashRefreshToken,
  signAccessToken,
  verifyDummyPassword,
  verifyPassword,
} from './auth.crypto.js';
import { AuthRepository, toSafeUserDto } from './auth.repository.js';
import type { LoginBody, RegisterBody, SafeUserDto, UpdateProfileBody } from './auth.schemas.js';

export interface RequestMeta {
  requestId: string;
  ipAddress: string | null;
  userAgent: string | null;
}

export interface AuthSessionResult {
  user: SafeUserDto;
  accessToken: string;
  rawRefreshToken: string;
}

type RefreshTxOutcome =
  | {
      status: 'ROTATED';
      user: SafeUserDto;
      rawRefreshToken: string;
    }
  | { status: 'REUSE_DETECTED' }
  | { status: 'EXPIRED' }
  | { status: 'INACTIVE_USER' }
  | { status: 'NOT_FOUND' };

export class AuthService {
  private readonly repo: AuthRepository;

  constructor(
    private readonly dbPools: DbPools,
    private readonly env: AppEnv,
    repo?: AuthRepository,
  ) {
    this.repo = repo ?? new AuthRepository();
  }

  private computeRefreshExpiresAt(): Date {
    return new Date(Date.now() + this.env.JWT_REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000);
  }

  public async register(input: RegisterBody, meta: RequestMeta): Promise<AuthSessionResult> {
    const userId = crypto.randomUUID();
    const passwordHash = await hashPassword(input.password);
    const rawRefreshToken = generateRefreshToken();
    const refreshTokenHash = hashRefreshToken(rawRefreshToken);
    const refreshTokenId = crypto.randomUUID();
    const tokenFamilyId = crypto.randomUUID();
    const expiresAt = this.computeRefreshExpiresAt();

    let user: SafeUserDto;
    try {
      user = await this.dbPools.appDb.withUserTx(userId, async (client) => {
        const created = await this.repo.createUser(client, {
          id: userId,
          email: input.email,
          passwordHash,
          fullName: input.fullName,
        });

        await this.repo.insertRefreshToken(client, {
          id: refreshTokenId,
          userId,
          tokenFamilyId,
          tokenHash: refreshTokenHash,
          expiresAt,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
        });

        await this.repo.writePlatformAuditLog(client, {
          actorId: userId,
          action: 'USER_REGISTERED',
          resourceType: 'user',
          resourceId: userId,
          metadata: { email: created.email },
          correlationId: meta.requestId,
          ipAddress: meta.ipAddress,
        });

        return toSafeUserDto(created);
      });
    } catch (err) {
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr.code === '23505') {
        throw new ConflictError(
          'An account with this email already exists',
          'EMAIL_ALREADY_EXISTS',
        );
      }
      throw err;
    }

    const { token: accessToken } = signAccessToken(
      { userId: user.id, isPlatformAdmin: false },
      this.env.JWT_ACCESS_SECRET,
      this.env.JWT_ACCESS_TTL,
    );

    return { user, accessToken, rawRefreshToken };
  }

  public async login(input: LoginBody, meta: RequestMeta): Promise<AuthSessionResult> {
    const authUser = await this.dbPools.authDb.findUserByEmail(input.email);
    if (!authUser) {
      await verifyDummyPassword(input.password);
      throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    const passwordMatches = await verifyPassword(authUser.password_hash, input.password);
    if (!passwordMatches) {
      throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    if (!authUser.is_active) {
      throw new ForbiddenError('Account is inactive', 'ACCOUNT_INACTIVE');
    }

    const rawRefreshToken = generateRefreshToken();
    const refreshTokenHash = hashRefreshToken(rawRefreshToken);
    const refreshTokenId = crypto.randomUUID();
    const tokenFamilyId = crypto.randomUUID();
    const expiresAt = this.computeRefreshExpiresAt();

    const user = await this.dbPools.appDb.withUserTx(authUser.id, async (client) => {
      const profile = await this.repo.findUserProfileById(client, authUser.id);
      if (!profile) {
        throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
      }

      await this.repo.insertRefreshToken(client, {
        id: refreshTokenId,
        userId: authUser.id,
        tokenFamilyId,
        tokenHash: refreshTokenHash,
        expiresAt,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      await this.repo.writePlatformAuditLog(client, {
        actorId: authUser.id,
        action: 'AUTH_LOGIN_SUCCESS',
        resourceType: 'session',
        resourceId: refreshTokenId,
        metadata: { tokenFamilyId },
        correlationId: meta.requestId,
        ipAddress: meta.ipAddress,
      });

      return toSafeUserDto(profile);
    });

    const { token: accessToken } = signAccessToken(
      { userId: user.id, isPlatformAdmin: user.isPlatformAdmin },
      this.env.JWT_ACCESS_SECRET,
      this.env.JWT_ACCESS_TTL,
    );

    return { user, accessToken, rawRefreshToken };
  }

  public async refresh(rawRefreshToken: string, meta: RequestMeta): Promise<AuthSessionResult> {
    const tokenHash = hashRefreshToken(rawRefreshToken);
    const lookup = await this.dbPools.authDb.findRefreshToken(tokenHash);
    if (!lookup) {
      throw new UnauthorizedError('Invalid refresh token', 'INVALID_REFRESH_TOKEN');
    }

    // Important: commit revocations & security audit events BEFORE throwing 401/403
    const outcome: RefreshTxOutcome = await this.dbPools.appDb.withUserTx(
      lookup.user_id,
      async (client) => {
        const locked = await this.repo.lockRefreshTokenById(client, lookup.id);
        if (!locked) {
          return { status: 'NOT_FOUND' };
        }

        // Reuse detection: presenting an already revoked or previously rotated token
        // revokes every active token in the entire token family immediately.
        if (locked.revoked_at !== null || locked.replaced_by_id !== null) {
          const revokedFamilyCount = await this.repo.revokeTokenFamily(
            client,
            locked.token_family_id,
          );
          await this.repo.writePlatformAuditLog(client, {
            actorId: locked.user_id,
            action: 'AUTH_REFRESH_TOKEN_REUSE_DETECTED',
            resourceType: 'refresh_token_family',
            resourceId: locked.token_family_id,
            metadata: {
              reusedTokenId: locked.id,
              revokedFamilyCount,
            },
            correlationId: meta.requestId,
            ipAddress: meta.ipAddress,
          });
          return { status: 'REUSE_DETECTED' };
        }

        if (locked.expires_at.getTime() <= Date.now()) {
          await this.repo.revokeRefreshTokenById(client, locked.id);
          return { status: 'EXPIRED' };
        }

        const profile = await this.repo.findUserProfileById(client, locked.user_id);
        if (!profile || !profile.is_active) {
          await this.repo.revokeTokenFamily(client, locked.token_family_id);
          return { status: 'INACTIVE_USER' };
        }

        const newRawRefreshToken = generateRefreshToken();
        const newRefreshTokenHash = hashRefreshToken(newRawRefreshToken);
        const newTokenId = crypto.randomUUID();
        const newExpiresAt = this.computeRefreshExpiresAt();

        await this.repo.insertRefreshToken(client, {
          id: newTokenId,
          userId: locked.user_id,
          tokenFamilyId: locked.token_family_id,
          tokenHash: newRefreshTokenHash,
          expiresAt: newExpiresAt,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
        });

        const updatedCount = await this.repo.markRefreshTokenRotated(client, {
          tokenId: locked.id,
          replacedById: newTokenId,
        });
        if (updatedCount !== 1) {
          // Defensive fallback: should never happen under FOR UPDATE, treat as reuse
          await this.repo.revokeTokenFamily(client, locked.token_family_id);
          return { status: 'REUSE_DETECTED' };
        }

        return {
          status: 'ROTATED',
          user: toSafeUserDto(profile),
          rawRefreshToken: newRawRefreshToken,
        };
      },
    );

    if (outcome.status === 'REUSE_DETECTED') {
      throw new UnauthorizedError(
        'Refresh token reuse detected; session family revoked',
        'REFRESH_TOKEN_REUSE_DETECTED',
      );
    }
    if (outcome.status === 'EXPIRED') {
      throw new UnauthorizedError('Refresh token has expired', 'REFRESH_TOKEN_EXPIRED');
    }
    if (outcome.status === 'INACTIVE_USER') {
      throw new ForbiddenError('Account is inactive', 'ACCOUNT_INACTIVE');
    }
    if (outcome.status !== 'ROTATED') {
      throw new UnauthorizedError('Invalid refresh token', 'INVALID_REFRESH_TOKEN');
    }

    const { token: accessToken } = signAccessToken(
      { userId: outcome.user.id, isPlatformAdmin: outcome.user.isPlatformAdmin },
      this.env.JWT_ACCESS_SECRET,
      this.env.JWT_ACCESS_TTL,
    );

    return {
      user: outcome.user,
      accessToken,
      rawRefreshToken: outcome.rawRefreshToken,
    };
  }

  public async logout(rawRefreshToken: string | undefined, meta: RequestMeta): Promise<void> {
    if (!rawRefreshToken) {
      return;
    }

    const tokenHash = hashRefreshToken(rawRefreshToken);
    const lookup = await this.dbPools.authDb.findRefreshToken(tokenHash);
    if (!lookup) {
      return;
    }

    await this.dbPools.appDb.withUserTx(lookup.user_id, async (client) => {
      const revoked = await this.repo.revokeRefreshTokenById(client, lookup.id);
      if (revoked > 0) {
        await this.repo.writePlatformAuditLog(client, {
          actorId: lookup.user_id,
          action: 'AUTH_LOGOUT',
          resourceType: 'session',
          resourceId: lookup.id,
          metadata: { tokenFamilyId: lookup.token_family_id },
          correlationId: meta.requestId,
          ipAddress: meta.ipAddress,
        });
      }
    });
  }

  public async logoutAll(userId: string, meta: RequestMeta): Promise<{ revokedCount: number }> {
    return this.dbPools.appDb.withUserTx(userId, async (client) => {
      const revokedCount = await this.repo.revokeAllUserRefreshTokens(client, userId);
      await this.repo.writePlatformAuditLog(client, {
        actorId: userId,
        action: 'AUTH_LOGOUT_ALL',
        resourceType: 'user',
        resourceId: userId,
        metadata: { revokedCount },
        correlationId: meta.requestId,
        ipAddress: meta.ipAddress,
      });
      return { revokedCount };
    });
  }

  public async updateProfile(
    userId: string,
    input: UpdateProfileBody,
    meta: RequestMeta,
  ): Promise<SafeUserDto> {
    return this.dbPools.appDb.withUserTx(userId, async (client) => {
      const updated = await this.repo.updateFullName(client, userId, input.fullName);
      if (!updated) {
        throw new ForbiddenError('Account is inactive', 'ACCOUNT_INACTIVE');
      }
      await this.repo.writePlatformAuditLog(client, {
        actorId: userId,
        action: 'USER_PROFILE_UPDATED',
        resourceType: 'user',
        resourceId: userId,
        metadata: { fields: ['fullName'] },
        correlationId: meta.requestId,
        ipAddress: meta.ipAddress,
      });
      return toSafeUserDto(updated);
    });
  }

  public async getCurrentUser(userId: string): Promise<SafeUserDto> {
    return this.dbPools.appDb.withUserTx(userId, async (client) => {
      const profile = await this.repo.findUserProfileById(client, userId);
      if (!profile) {
        throw new UnauthorizedError('Authenticated user not found', 'USER_NOT_FOUND');
      }
      if (!profile.is_active) {
        throw new ForbiddenError('Account is inactive', 'ACCOUNT_INACTIVE');
      }
      return toSafeUserDto(profile);
    });
  }
}
