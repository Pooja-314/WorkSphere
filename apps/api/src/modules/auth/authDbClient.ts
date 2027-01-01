import { Pool } from 'pg';
import type { OrganizationRole } from '@worksphere/shared-types';

export interface AuthUserLookupRow {
  id: string;
  email: string;
  password_hash: string;
  is_platform_admin: boolean;
  is_active: boolean;
}

export interface AuthRefreshTokenLookupRow {
  id: string;
  user_id: string;
  token_family_id: string;
  expires_at: Date;
  revoked_at: Date | null;
  replaced_by_id: string | null;
}

export interface AuthInvitationLookupRow {
  id: string;
  organization_id: string;
  role: OrganizationRole;
  expires_at: Date;
  accepted_at: Date | null;
}

/**
 * Isolated PostgreSQL client authenticating strictly as `worksphere_authenticator`.
 * This role has ZERO privileges on `public.*` tables and EXECUTE strictly on the 3
 * audited `private.auth_*` SECURITY DEFINER functions.
 */
export class AuthDbClient {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({
      connectionString,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }

  public async findUserByEmail(email: string): Promise<AuthUserLookupRow | null> {
    const res = await this.pool.query<AuthUserLookupRow>(
      `SELECT id, email, password_hash, is_platform_admin, is_active
       FROM private.auth_find_user_by_email($1)`,
      [email],
    );
    return res.rows[0] ?? null;
  }

  public async findRefreshToken(tokenHash: string): Promise<AuthRefreshTokenLookupRow | null> {
    const res = await this.pool.query<AuthRefreshTokenLookupRow>(
      `SELECT id, user_id, token_family_id, expires_at, revoked_at, replaced_by_id
       FROM private.auth_find_refresh_token($1)`,
      [tokenHash],
    );
    return res.rows[0] ?? null;
  }

  public async findInvitationByToken(tokenHash: string): Promise<AuthInvitationLookupRow | null> {
    const res = await this.pool.query<AuthInvitationLookupRow>(
      `SELECT id, organization_id, role, expires_at, accepted_at
       FROM private.auth_find_invitation_by_token($1)`,
      [tokenHash],
    );
    return res.rows[0] ?? null;
  }

  public async ping(): Promise<boolean> {
    const result = await this.pool.query<{ ok: number }>('SELECT 1 AS ok');
    return result.rows[0]?.ok === 1;
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}
