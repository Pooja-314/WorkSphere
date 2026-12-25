import type { PoolClient } from 'pg';
import type { SafeUserDto } from './auth.schemas.js';

export interface UserProfileRow {
  id: string;
  email: string;
  full_name: string;
  is_platform_admin: boolean;
  is_active: boolean;
  created_at: Date;
}

export interface RefreshTokenRow {
  id: string;
  user_id: string;
  token_family_id: string;
  expires_at: Date;
  revoked_at: Date | null;
  replaced_by_id: string | null;
}

export function toSafeUserDto(row: UserProfileRow): SafeUserDto {
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    isPlatformAdmin: row.is_platform_admin,
    isActive: row.is_active,
    createdAt: row.created_at.toISOString(),
  };
}

export class AuthRepository {
  public async createUser(
    client: PoolClient,
    params: {
      id: string;
      email: string;
      passwordHash: string;
      fullName: string;
    },
  ): Promise<UserProfileRow> {
    const res = await client.query<UserProfileRow>(
      `INSERT INTO public.users (id, email, password_hash, full_name, is_platform_admin, is_active, updated_at)
       VALUES ($1, $2, $3, $4, false, true, now())
       RETURNING id, email, full_name, is_platform_admin, is_active, created_at`,
      [params.id, params.email, params.passwordHash, params.fullName],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('Failed to create user record');
    }
    return row;
  }

  public async findUserProfileById(
    client: PoolClient,
    userId: string,
  ): Promise<UserProfileRow | null> {
    const res = await client.query<UserProfileRow>(
      `SELECT id, email, full_name, is_platform_admin, is_active, created_at
       FROM public.users
       WHERE id = $1`,
      [userId],
    );
    return res.rows[0] ?? null;
  }

  public async updateFullName(
    client: PoolClient,
    userId: string,
    fullName: string,
  ): Promise<UserProfileRow | null> {
    const res = await client.query<UserProfileRow>(
      `UPDATE public.users
       SET full_name = $2, updated_at = now()
       WHERE id = $1 AND is_active = true
       RETURNING id, email, full_name, is_platform_admin, is_active, created_at`,
      [userId, fullName],
    );
    return res.rows[0] ?? null;
  }

  public async insertRefreshToken(
    client: PoolClient,
    params: {
      id: string;
      userId: string;
      tokenFamilyId: string;
      tokenHash: string;
      expiresAt: Date;
      ipAddress: string | null;
      userAgent: string | null;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO public.refresh_tokens
         (id, user_id, token_family_id, token_hash, expires_at, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        params.id,
        params.userId,
        params.tokenFamilyId,
        params.tokenHash,
        params.expiresAt,
        params.ipAddress,
        params.userAgent,
      ],
    );
  }

  public async lockRefreshTokenById(
    client: PoolClient,
    tokenId: string,
  ): Promise<RefreshTokenRow | null> {
    const res = await client.query<RefreshTokenRow>(
      `SELECT id, user_id, token_family_id, expires_at, revoked_at, replaced_by_id
       FROM public.refresh_tokens
       WHERE id = $1
       FOR UPDATE`,
      [tokenId],
    );
    return res.rows[0] ?? null;
  }

  public async markRefreshTokenRotated(
    client: PoolClient,
    params: { tokenId: string; replacedById: string },
  ): Promise<number> {
    const res = await client.query(
      `UPDATE public.refresh_tokens
       SET revoked_at = now(), replaced_by_id = $1
       WHERE id = $2 AND revoked_at IS NULL`,
      [params.replacedById, params.tokenId],
    );
    return res.rowCount ?? 0;
  }

  public async revokeRefreshTokenById(client: PoolClient, tokenId: string): Promise<number> {
    const res = await client.query(
      `UPDATE public.refresh_tokens
       SET revoked_at = now()
       WHERE id = $1 AND revoked_at IS NULL`,
      [tokenId],
    );
    return res.rowCount ?? 0;
  }

  public async revokeTokenFamily(client: PoolClient, tokenFamilyId: string): Promise<number> {
    const res = await client.query(
      `UPDATE public.refresh_tokens
       SET revoked_at = now()
       WHERE token_family_id = $1 AND revoked_at IS NULL`,
      [tokenFamilyId],
    );
    return res.rowCount ?? 0;
  }

  public async revokeAllUserRefreshTokens(client: PoolClient, userId: string): Promise<number> {
    const res = await client.query(
      `UPDATE public.refresh_tokens
       SET revoked_at = now()
       WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId],
    );
    return res.rowCount ?? 0;
  }

  public async writePlatformAuditLog(
    client: PoolClient,
    params: {
      actorId: string | null;
      action: string;
      resourceType: string;
      resourceId: string | null;
      metadata: Record<string, unknown>;
      correlationId: string;
      ipAddress: string | null;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO public.platform_audit_logs
         (actor_id, action, resource_type, resource_id, metadata, correlation_id, ip_address)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
      [
        params.actorId,
        params.action,
        params.resourceType,
        params.resourceId,
        JSON.stringify(params.metadata),
        params.correlationId,
        params.ipAddress,
      ],
    );
  }
}
