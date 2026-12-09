import 'dotenv/config';
import crypto from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { SEED_EMAILS, SEED_IDS } from '../../prisma/seed-constants.js';

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function validateLocalDbUrl(envKey: string, expectedUser: string): string {
  const raw = process.env[envKey];
  if (!raw) {
    throw new Error(`REFUSED: ${envKey} must be set in local .env.`);
  }
  const parsed = new URL(raw);
  const actualUser = decodeURIComponent(parsed.username);
  if (
    (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') ||
    parsed.port !== '5432' ||
    parsed.pathname !== '/worksphere' ||
    actualUser !== expectedUser
  ) {
    throw new Error(
      `REFUSED: ${envKey} must target ${expectedUser}@127.0.0.1:5432/worksphere, got ${actualUser}@${parsed.hostname}:${parsed.port}${parsed.pathname}`,
    );
  }
  return raw;
}

describe('WorkSphere Live PostgreSQL Security & Data-Integrity Suite (Phase 1C)', () => {
  let appPool: Pool;
  let authPool: Pool;
  let auditorPool: Pool;
  let adminPool: Pool;

  beforeAll(() => {
    const appUrl = validateLocalDbUrl('DATABASE_URL', 'worksphere_app');
    const authUrl = validateLocalDbUrl('DATABASE_AUTH_URL', 'worksphere_authenticator');
    const auditorUrl = validateLocalDbUrl(
      'DATABASE_PLATFORM_AUDIT_URL',
      'worksphere_platform_auditor',
    );
    const adminUrl = validateLocalDbUrl('DATABASE_MIGRATION_URL', 'worksphere_admin');

    appPool = new Pool({ connectionString: appUrl, max: 6 });
    authPool = new Pool({ connectionString: authUrl, max: 2 });
    auditorPool = new Pool({ connectionString: auditorUrl, max: 2 });
    adminPool = new Pool({ connectionString: adminUrl, max: 2 });
  });

  afterAll(async () => {
    await Promise.all([appPool.end(), authPool.end(), auditorPool.end(), adminPool.end()]);
  });

  async function withAppTx<T>(
    ctx: { orgId?: string; userId?: string; inviteTokenHash?: string },
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      if (ctx.orgId) {
        await client.query(`SELECT set_config('app.current_org_id', $1, true)`, [ctx.orgId]);
      }
      if (ctx.userId) {
        await client.query(`SELECT set_config('app.current_user_id', $1, true)`, [ctx.userId]);
      }
      if (ctx.inviteTokenHash) {
        await client.query(`SELECT set_config('app.invitation_token_hash', $1, true)`, [
          ctx.inviteTokenHash,
        ]);
      }
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // =========================================================================
  // 1. Cross-Tenant SELECT, INSERT, UPDATE, DELETE Isolation & Pool Reset
  // =========================================================================
  describe('1. Cross-tenant RLS isolation & fail-closed context', () => {
    it('fails closed (0 rows on SELECT, RLS error on INSERT) when tenant context is unset', async () => {
      const selectRes = await withAppTx({}, (c) => c.query('SELECT id FROM public.tasks'));
      expect(selectRes.rowCount).toBe(0);

      await expect(
        withAppTx({}, (c) =>
          c.query(
            `INSERT INTO public.tasks (organization_id, project_id, title, updated_at)
             VALUES ($1, $2, 'Should Fail Unset', now())`,
            [SEED_IDS.orgs.alpha, SEED_IDS.projects.alphaLaunch],
          ),
        ),
      ).rejects.toThrow(/row-level security policy/);
    });

    it('restricts SELECT strictly to active tenant and hides cross-tenant rows by ID', async () => {
      const alphaTasks = await withAppTx(
        { orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaMember },
        (c) => c.query('SELECT id, organization_id FROM public.tasks'),
      );
      expect(alphaTasks.rowCount).toBeGreaterThanOrEqual(2);
      expect(alphaTasks.rows.every((r) => r.organization_id === SEED_IDS.orgs.alpha)).toBe(true);

      const crossLookup = await withAppTx(
        { orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaMember },
        (c) => c.query('SELECT id FROM public.tasks WHERE id = $1', [SEED_IDS.tasks.betaTask1]),
      );
      expect(crossLookup.rowCount).toBe(0);
    });

    it('blocks cross-tenant INSERT, UPDATE, org reassignment, and DELETE', async () => {
      // Cross-tenant INSERT
      await expect(
        withAppTx({ orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaOwner }, (c) =>
          c.query(
            `INSERT INTO public.tasks (organization_id, project_id, title, updated_at)
             VALUES ($1, $2, 'Cross-Org Insert', now())`,
            [SEED_IDS.orgs.beta, SEED_IDS.projects.betaMigration],
          ),
        ),
      ).rejects.toThrow(/row-level security policy/);

      // Cross-tenant UPDATE affects 0 rows
      const updRes = await withAppTx(
        { orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaOwner },
        (c) =>
          c.query(`UPDATE public.tasks SET title = 'Hacked', updated_at = now() WHERE id = $1`, [
            SEED_IDS.tasks.betaTask1,
          ]),
      );
      expect(updRes.rowCount).toBe(0);

      // Cross-tenant org reassignment blocked by WITH CHECK
      await expect(
        withAppTx({ orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaOwner }, (c) =>
          c.query(
            `UPDATE public.tasks SET organization_id = $1, updated_at = now() WHERE id = $2`,
            [SEED_IDS.orgs.beta, SEED_IDS.tasks.alphaTask1],
          ),
        ),
      ).rejects.toThrow(/row-level security policy/);

      // Cross-tenant DELETE affects 0 rows
      const delRes = await withAppTx(
        { orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaOwner },
        (c) => c.query(`DELETE FROM public.tasks WHERE id = $1`, [SEED_IDS.tasks.betaTask1]),
      );
      expect(delRes.rowCount).toBe(0);
    });

    it('clears SET LOCAL tenant context automatically after commit before pool reuse', async () => {
      const singleConnPool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
      try {
        const c1 = await singleConnPool.connect();
        await c1.query('BEGIN');
        await c1.query(`SELECT set_config('app.current_org_id', $1, true)`, [SEED_IDS.orgs.alpha]);
        const r1 = await c1.query('SELECT id FROM public.tasks');
        expect(r1.rowCount).toBeGreaterThanOrEqual(2);
        await c1.query('COMMIT');
        c1.release();

        // Reuse the EXACT same connection without setting tenant context
        const c2 = await singleConnPool.connect();
        const r2 = await c2.query('SELECT id FROM public.tasks');
        expect(r2.rowCount).toBe(0);
        c2.release();
      } finally {
        await singleConnPool.end();
      }
    });
  });

  // =========================================================================
  // 2. Organization Membership, RBAC & Context-Bound Boolean Helpers
  // =========================================================================
  describe('2. Organization membership & RBAC enforcement', () => {
    it('prevents ordinary member from self-elevating, adding members, or updating organization', async () => {
      // Self-elevation blocked (0 rows updated because is_org_owner = false)
      const selfElevate = await withAppTx(
        { orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaMember },
        (c) =>
          c.query(
            `UPDATE public.memberships SET role = 'OWNER', updated_at = now() WHERE user_id = $1`,
            [SEED_IDS.users.alphaMember],
          ),
      );
      expect(selfElevate.rowCount).toBe(0);

      // Non-owner adding another user without invitation blocked by RLS
      await expect(
        withAppTx({ orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaMember }, (c) =>
          c.query(
            `INSERT INTO public.memberships (organization_id, user_id, role, updated_at)
             VALUES ($1, $2, 'TEAM_MEMBER', now())`,
            [SEED_IDS.orgs.alpha, SEED_IDS.users.betaMember],
          ),
        ),
      ).rejects.toThrow(/row-level security policy/);

      // Non-owner updating organization blocked (0 rows affected)
      const orgUpd = await withAppTx(
        { orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaMember },
        (c) =>
          c.query(
            `UPDATE public.organizations SET name = 'Hijacked', updated_at = now() WHERE id = $1`,
            [SEED_IDS.orgs.alpha],
          ),
      );
      expect(orgUpd.rowCount).toBe(0);

      // Column-level UPDATE protection on memberships.user_id
      await expect(
        withAppTx({ orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaOwner }, (c) =>
          c.query(`UPDATE public.memberships SET user_id = $1 WHERE user_id = $2`, [
            SEED_IDS.users.betaMember,
            SEED_IDS.users.alphaMember,
          ]),
        ),
      ).rejects.toThrow(/permission denied/);
    });

    it('blocks cross-tenant argument probing on private boolean RLS helpers', async () => {
      const res = await withAppTx(
        { orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaOwner },
        async (c) => {
          const ownOwner = await c.query('SELECT private.is_org_owner($1, $2) AS ok', [
            SEED_IDS.orgs.alpha,
            SEED_IDS.users.alphaOwner,
          ]);
          const crossOwner = await c.query('SELECT private.is_org_owner($1, $2) AS ok', [
            SEED_IDS.orgs.beta,
            SEED_IDS.users.betaOwner,
          ]);
          const crossHasMember = await c.query('SELECT private.org_has_any_member($1) AS ok', [
            SEED_IDS.orgs.beta,
          ]);
          return {
            ownOwner: ownOwner.rows[0].ok,
            crossOwner: crossOwner.rows[0].ok,
            crossHasMember: crossHasMember.rows[0].ok,
          };
        },
      );
      expect(res.ownOwner).toBe(true);
      expect(res.crossOwner).toBe(false);
      expect(res.crossHasMember).toBe(false);
    });
  });

  // =========================================================================
  // 3. Platform Administrator vs. Organization-Level Permissions
  // =========================================================================
  describe('3. Platform admin protection & auditor isolation', () => {
    it('prevents worksphere_app from creating or escalating is_platform_admin or modifying password_hash', async () => {
      const fakeId = crypto.randomUUID();
      await expect(
        withAppTx({ userId: fakeId }, (c) =>
          c.query(
            `INSERT INTO public.users (id, email, password_hash, full_name, is_platform_admin, updated_at)
             VALUES ($1, $2, 'hash', 'Fake Admin', true, now())`,
            [fakeId, `fake-${fakeId}@worksphere.local`],
          ),
        ),
      ).rejects.toThrow(/row-level security policy/);

      await expect(
        withAppTx({ userId: SEED_IDS.users.alphaMember }, (c) =>
          c.query(`UPDATE public.users SET is_platform_admin = true WHERE id = $1`, [
            SEED_IDS.users.alphaMember,
          ]),
        ),
      ).rejects.toThrow(/permission denied/);

      await expect(
        withAppTx({ userId: SEED_IDS.users.alphaMember }, (c) =>
          c.query(`UPDATE public.users SET password_hash = 'tampered' WHERE id = $1`, [
            SEED_IDS.users.alphaMember,
          ]),
        ),
      ).rejects.toThrow(/permission denied/);
    });

    it('isolates platform_audit_logs to worksphere_platform_auditor (read-only) with zero tenant access', async () => {
      // worksphere_app cannot SELECT platform_audit_logs
      await expect(
        withAppTx({}, (c) => c.query('SELECT id FROM public.platform_audit_logs')),
      ).rejects.toThrow(/permission denied/);

      // worksphere_platform_auditor CAN read seeded platform_audit_logs
      const auditRes = await auditorPool.query('SELECT id, action FROM public.platform_audit_logs');
      expect(auditRes.rowCount).toBeGreaterThanOrEqual(1);

      // worksphere_platform_auditor CANNOT read tenant tasks even if it sets app.current_org_id
      const audClient = await auditorPool.connect();
      try {
        await audClient.query('BEGIN');
        await audClient.query(`SELECT set_config('app.current_org_id', $1, true)`, [
          SEED_IDS.orgs.alpha,
        ]);
        await expect(audClient.query('SELECT id FROM public.tasks')).rejects.toThrow(
          /permission denied/,
        );
        await audClient.query('ROLLBACK');
      } finally {
        audClient.release();
      }
    });
  });

  // =========================================================================
  // 4. Invitation Token Verification, Expiry, Role Matching & Column Hiding
  // =========================================================================
  describe('4. Invitation token verification & negative security cases', () => {
    const seedPw = process.env.SEED_DEFAULT_PASSWORD || '';
    const validHash = sha256Hex(`seed-valid-invite:${seedPw}`);
    const expiredHash = sha256Hex(`seed-expired-invite:${seedPw}`);

    it('hides invitations.token_hash from worksphere_app and resolves valid token via worksphere_authenticator', async () => {
      await expect(
        withAppTx({ orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaOwner }, (c) =>
          c.query('SELECT token_hash FROM public.invitations LIMIT 1'),
        ),
      ).rejects.toThrow(/permission denied/);

      const found = await authPool.query(
        'SELECT * FROM private.auth_find_invitation_by_token($1)',
        [validHash],
      );
      expect(found.rowCount).toBe(1);
      expect(found.rows[0].organization_id).toBe(SEED_IDS.orgs.alpha);
      expect(found.rows[0]).not.toHaveProperty('token_hash');
      expect(found.rows[0]).not.toHaveProperty('email');
    });

    it('rejects acceptance with missing token, wrong token, wrong user, elevated role, or expired invite', async () => {
      // Missing token hash (even with matching email!)
      await expect(
        withAppTx({ orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaInviteeValid }, (c) =>
          c.query(
            `INSERT INTO public.memberships (organization_id, user_id, role, updated_at)
               VALUES ($1, $2, 'TEAM_MEMBER', now())`,
            [SEED_IDS.orgs.alpha, SEED_IDS.users.alphaInviteeValid],
          ),
        ),
      ).rejects.toThrow(/row-level security policy/);

      // Wrong token hash
      await expect(
        withAppTx(
          {
            orgId: SEED_IDS.orgs.alpha,
            userId: SEED_IDS.users.alphaInviteeValid,
            inviteTokenHash: sha256Hex('wrong-token'),
          },
          (c) =>
            c.query(
              `INSERT INTO public.memberships (organization_id, user_id, role, updated_at)
               VALUES ($1, $2, 'TEAM_MEMBER', now())`,
              [SEED_IDS.orgs.alpha, SEED_IDS.users.alphaInviteeValid],
            ),
        ),
      ).rejects.toThrow(/row-level security policy/);

      // Wrong user (betaMember) presenting valid invite token
      await expect(
        withAppTx(
          {
            orgId: SEED_IDS.orgs.alpha,
            userId: SEED_IDS.users.betaMember,
            inviteTokenHash: validHash,
          },
          (c) =>
            c.query(
              `INSERT INTO public.memberships (organization_id, user_id, role, updated_at)
               VALUES ($1, $2, 'TEAM_MEMBER', now())`,
              [SEED_IDS.orgs.alpha, SEED_IDS.users.betaMember],
            ),
        ),
      ).rejects.toThrow(/row-level security policy/);

      // Role elevation (invited as TEAM_MEMBER, attempts OWNER)
      await expect(
        withAppTx(
          {
            orgId: SEED_IDS.orgs.alpha,
            userId: SEED_IDS.users.alphaInviteeValid,
            inviteTokenHash: validHash,
          },
          (c) =>
            c.query(
              `INSERT INTO public.memberships (organization_id, user_id, role, updated_at)
               VALUES ($1, $2, 'OWNER', now())`,
              [SEED_IDS.orgs.alpha, SEED_IDS.users.alphaInviteeValid],
            ),
        ),
      ).rejects.toThrow(/row-level security policy/);

      // Expired invitation: neither SELECT nor membership INSERT is permitted
      const expiredSelect = await withAppTx(
        {
          orgId: SEED_IDS.orgs.alpha,
          userId: SEED_IDS.users.alphaInviteeExpired,
          inviteTokenHash: expiredHash,
        },
        (c) =>
          c.query('SELECT id FROM public.invitations WHERE id = $1', [
            SEED_IDS.invitations.alphaExpired,
          ]),
      );
      expect(expiredSelect.rowCount).toBe(0);

      await expect(
        withAppTx(
          {
            orgId: SEED_IDS.orgs.alpha,
            userId: SEED_IDS.users.alphaInviteeExpired,
            inviteTokenHash: expiredHash,
          },
          (c) =>
            c.query(
              `INSERT INTO public.memberships (organization_id, user_id, role, updated_at)
               VALUES ($1, $2, 'TEAM_MEMBER', now())`,
              [SEED_IDS.orgs.alpha, SEED_IDS.users.alphaInviteeExpired],
            ),
        ),
      ).rejects.toThrow(/row-level security policy/);
    });

    it('hides Alpha invitations under Beta organization context even with a valid token hash', async () => {
      // Beta Owner cannot see Alpha's invitation
      const betaOwnerView = await withAppTx(
        { orgId: SEED_IDS.orgs.beta, userId: SEED_IDS.users.betaOwner },
        (c) =>
          c.query('SELECT id FROM public.invitations WHERE id = $1', [
            SEED_IDS.invitations.alphaValid,
          ]),
      );
      expect(betaOwnerView.rowCount).toBe(0);

      // Even the valid Alpha invitee presenting the valid token hash cannot see or accept under Beta org context
      const betaContextInviteeView = await withAppTx(
        {
          orgId: SEED_IDS.orgs.beta,
          userId: SEED_IDS.users.alphaInviteeValid,
          inviteTokenHash: validHash,
        },
        (c) =>
          c.query('SELECT id FROM public.invitations WHERE id = $1', [
            SEED_IDS.invitations.alphaValid,
          ]),
      );
      expect(betaContextInviteeView.rowCount).toBe(0);

      await expect(
        withAppTx(
          {
            orgId: SEED_IDS.orgs.beta,
            userId: SEED_IDS.users.alphaInviteeValid,
            inviteTokenHash: validHash,
          },
          (c) =>
            c.query(
              `INSERT INTO public.memberships (organization_id, user_id, role, updated_at)
               VALUES ($1, $2, 'TEAM_MEMBER', now())`,
              [SEED_IDS.orgs.beta, SEED_IDS.users.alphaInviteeValid],
            ),
        ),
      ).rejects.toThrow(/row-level security policy/);
    });
  });

  // =========================================================================
  // 5. Concurrent Invitation Acceptance (FOR UPDATE Serialization)
  // =========================================================================
  describe('5. Concurrent invitation acceptance', () => {
    it('serializes two parallel acceptances with FOR UPDATE and creates exactly 1 membership', async () => {
      // Deterministic synthetic test user & invitation IDs (0 unbounded row growth across reruns)
      const tempUserId = '10000000-0000-4000-8000-000000000099';
      const tempEmail = 'concurrent.invitee@worksphere.local';
      const tempInvId = '70000000-0000-4000-8000-000000000099';
      const rawToken = crypto.randomBytes(32).toString('base64url');
      const tokenHash = sha256Hex(rawToken);

      await withAppTx({ userId: tempUserId }, (c) =>
        c.query(
          `INSERT INTO public.users (id, email, password_hash, full_name, is_platform_admin, updated_at)
           VALUES ($1, $2, 'argon2-test-hash', 'Concurrent Invitee', false, now())
           ON CONFLICT (id) DO NOTHING`,
          [tempUserId, tempEmail],
        ),
      );

      // Prepare clean deterministic state (handles leftovers from any previously interrupted run)
      await withAppTx(
        { orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaOwner },
        async (c) => {
          await c.query(
            'DELETE FROM public.memberships WHERE organization_id = $1 AND user_id = $2',
            [SEED_IDS.orgs.alpha, tempUserId],
          );

          const existing = await c.query<{
            id: string;
            organization_id: string;
            email: string;
            role: string;
            accepted_at: Date | null;
            expires_at: Date;
          }>(
            `SELECT id, organization_id, email, role, accepted_at, expires_at
             FROM public.invitations
             WHERE id = $1`,
            [tempInvId],
          );

          if (existing.rowCount === 1) {
            const row = existing.rows[0];
            if (
              row.organization_id !== SEED_IDS.orgs.alpha ||
              row.email.toLowerCase() !== tempEmail ||
              row.role !== 'TEAM_MEMBER'
            ) {
              throw new Error(
                `Unexpected invitation occupies deterministic test ID ${tempInvId}: org=${row.organization_id}, email=${row.email}, role=${row.role}`,
              );
            }
            // Replace stale leftover invitation so token_hash, accepted_at, and expires_at are fresh
            await c.query('DELETE FROM public.invitations WHERE id = $1', [tempInvId]);
          }

          await c.query(
            `INSERT INTO public.invitations (id, organization_id, email, role, token_hash, invited_by_id, expires_at)
             VALUES ($1, $2, $3, 'TEAM_MEMBER', $4, $5, now() + interval '1 hour')`,
            [tempInvId, SEED_IDS.orgs.alpha, tempEmail, tokenHash, SEED_IDS.users.alphaOwner],
          );
        },
      );

      // Verify invitation token state via worksphere_authenticator before concurrent acceptance
      const verifiedInv = await authPool.query<{
        id: string;
        organization_id: string;
        role: string;
        expires_at: Date;
        accepted_at: Date | null;
      }>(
        'SELECT id, organization_id, role, expires_at, accepted_at FROM private.auth_find_invitation_by_token($1)',
        [tokenHash],
      );
      expect(verifiedInv.rowCount).toBe(1);
      expect(verifiedInv.rows[0].id).toBe(tempInvId);
      expect(verifiedInv.rows[0].organization_id).toBe(SEED_IDS.orgs.alpha);
      expect(verifiedInv.rows[0].role).toBe('TEAM_MEMBER');
      expect(verifiedInv.rows[0].accepted_at).toBeNull();
      expect(new Date(verifiedInv.rows[0].expires_at).getTime()).toBeGreaterThan(Date.now());

      const attemptAccept = () =>
        withAppTx(
          { orgId: SEED_IDS.orgs.alpha, userId: tempUserId, inviteTokenHash: tokenHash },
          async (c) => {
            const locked = await c.query(
              `SELECT id FROM public.invitations
               WHERE id = $1 AND accepted_at IS NULL AND expires_at > now()
               FOR UPDATE`,
              [tempInvId],
            );
            if (locked.rowCount !== 1) {
              throw new Error('INVITATION_ALREADY_CONSUMED');
            }
            await c.query(
              `INSERT INTO public.memberships (organization_id, user_id, role, updated_at)
               VALUES ($1, $2, 'TEAM_MEMBER', now())`,
              [SEED_IDS.orgs.alpha, tempUserId],
            );
            const upd = await c.query(
              `UPDATE public.invitations SET accepted_at = now() WHERE id = $1 AND accepted_at IS NULL`,
              [tempInvId],
            );
            if (upd.rowCount !== 1) {
              throw new Error('INVITATION_UPDATE_CONFLICT');
            }
            return 'ACCEPTED';
          },
        );

      try {
        const results = await Promise.allSettled([attemptAccept(), attemptAccept()]);
        const fulfilled = results.filter((r) => r.status === 'fulfilled');
        const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

        if (fulfilled.length !== 1 || rejected.length !== 1) {
          const diagnostics = rejected.map((r, idx) => {
            const err = r.reason as {
              code?: string;
              message?: string;
              constraint?: string;
              detail?: string;
              table?: string;
              column?: string;
            };
            return {
              index: idx,
              code: err?.code ?? null,
              message: err?.message ?? String(r.reason),
              constraint: err?.constraint ?? null,
              detail: err?.detail ?? null,
              table: err?.table ?? null,
              column: err?.column ?? null,
            };
          });
          throw new Error(
            `Expected 1 fulfilled and 1 rejected, got ${fulfilled.length} fulfilled / ${rejected.length} rejected. Rejected diagnostics: ${JSON.stringify(diagnostics, null, 2)}`,
          );
        }

        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);

        // Verify exactly 1 membership exists & invitation is consumed
        const memCount = await withAppTx(
          { orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaOwner },
          (c) =>
            c.query(
              'SELECT COUNT(*)::int AS cnt FROM public.memberships WHERE organization_id = $1 AND user_id = $2',
              [SEED_IDS.orgs.alpha, tempUserId],
            ),
        );
        expect(memCount.rows[0].cnt).toBe(1);

        // Accepted invitation remains visible ONLY to the authenticated invitee with matching org + token before expiry
        const acceptedInvSelf = await withAppTx(
          { orgId: SEED_IDS.orgs.alpha, userId: tempUserId, inviteTokenHash: tokenHash },
          (c) =>
            c.query<{ id: string; accepted_at: Date | null }>(
              'SELECT id, accepted_at FROM public.invitations WHERE id = $1',
              [tempInvId],
            ),
        );
        expect(acceptedInvSelf.rowCount).toBe(1);
        expect(acceptedInvSelf.rows[0].accepted_at).not.toBeNull();

        // Wrong token hash, wrong user, and Beta org context must NOT see the accepted invitation
        const acceptedWrongToken = await withAppTx(
          {
            orgId: SEED_IDS.orgs.alpha,
            userId: tempUserId,
            inviteTokenHash: sha256Hex('wrong-after-accept'),
          },
          (c) => c.query('SELECT id FROM public.invitations WHERE id = $1', [tempInvId]),
        );
        expect(acceptedWrongToken.rowCount).toBe(0);

        const acceptedWrongUser = await withAppTx(
          {
            orgId: SEED_IDS.orgs.alpha,
            userId: SEED_IDS.users.betaMember,
            inviteTokenHash: tokenHash,
          },
          (c) => c.query('SELECT id FROM public.invitations WHERE id = $1', [tempInvId]),
        );
        expect(acceptedWrongUser.rowCount).toBe(0);

        const acceptedWrongOrg = await withAppTx(
          { orgId: SEED_IDS.orgs.beta, userId: tempUserId, inviteTokenHash: tokenHash },
          (c) => c.query('SELECT id FROM public.invitations WHERE id = $1', [tempInvId]),
        );
        expect(acceptedWrongOrg.rowCount).toBe(0);

        // Re-acceptance of an already-accepted invitation must fail and create no duplicate membership
        await expect(attemptAccept()).rejects.toThrow(/INVITATION_ALREADY_CONSUMED/);

        // Direct UPDATE without `accepted_at IS NULL` filter is blocked by invitations_update_invitee_only USING
        const replayUpdate = await withAppTx(
          { orgId: SEED_IDS.orgs.alpha, userId: tempUserId, inviteTokenHash: tokenHash },
          (c) =>
            c.query('UPDATE public.invitations SET accepted_at = now() WHERE id = $1', [tempInvId]),
        );
        expect(replayUpdate.rowCount).toBe(0);

        // Direct membership INSERT replay is blocked by private.has_valid_invitation (accepted_at IS NULL)
        await expect(
          withAppTx(
            { orgId: SEED_IDS.orgs.alpha, userId: tempUserId, inviteTokenHash: tokenHash },
            (c) =>
              c.query(
                `INSERT INTO public.memberships (organization_id, user_id, role, updated_at)
                 VALUES ($1, $2, 'TEAM_MEMBER', now())`,
                [SEED_IDS.orgs.alpha, tempUserId],
              ),
          ),
        ).rejects.toThrow(/row-level security policy/);

        // Confirm still exactly 1 membership after all replay attempts
        const memCountAfterReplay = await withAppTx(
          { orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaOwner },
          (c) =>
            c.query(
              'SELECT COUNT(*)::int AS cnt FROM public.memberships WHERE organization_id = $1 AND user_id = $2',
              [SEED_IDS.orgs.alpha, tempUserId],
            ),
        );
        expect(memCountAfterReplay.rows[0].cnt).toBe(1);
      } finally {
        // Clean up temporary membership & invitation (Owner can delete both; temp user stays harmlessly isolated)
        await withAppTx(
          { orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaOwner },
          async (c) => {
            await c.query(
              'DELETE FROM public.memberships WHERE organization_id = $1 AND user_id = $2',
              [SEED_IDS.orgs.alpha, tempUserId],
            );
            await c.query('DELETE FROM public.invitations WHERE id = $1', [tempInvId]);
          },
        );
      }
    });
  });

  // =========================================================================
  // 6. Task Optimistic Concurrency Control (version field — Capstone)
  // =========================================================================
  describe('6. Task optimistic concurrency (version)', () => {
    it('prevents silent overwrites when two updates race on the same task version', async () => {
      const tempTaskId = crypto.randomUUID();
      await withAppTx({ orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaPm }, (c) =>
        c.query(
          `INSERT INTO public.tasks (id, organization_id, project_id, title, version, updated_at)
           VALUES ($1, $2, $3, 'Concurrent Task', 1, now())`,
          [tempTaskId, SEED_IDS.orgs.alpha, SEED_IDS.projects.alphaLaunch],
        ),
      );

      const updateWithVersion = (newTitle: string, expectedVersion: number) =>
        withAppTx({ orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaPm }, async (c) => {
          const res = await c.query(
            `UPDATE public.tasks
             SET title = $1, version = version + 1, updated_at = now()
             WHERE id = $2 AND version = $3
             RETURNING version`,
            [newTitle, tempTaskId, expectedVersion],
          );
          return res.rowCount;
        });

      const [r1, r2] = await Promise.all([
        updateWithVersion('User A Edit', 1),
        updateWithVersion('User B Edit', 1),
      ]);
      expect([r1, r2].sort()).toEqual([0, 1]);

      // Clean up temporary task (has no activities, so DELETE succeeds)
      await withAppTx({ orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaPm }, (c) =>
        c.query('DELETE FROM public.tasks WHERE id = $1', [tempTaskId]),
      );
    });
  });

  // =========================================================================
  // 7. Composite Foreign-Key Tenant & Project Integrity
  // =========================================================================
  describe('7. Composite foreign-key constraints', () => {
    it('blocks cross-project milestone reference within the same organization', async () => {
      await expect(
        withAppTx({ orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaPm }, (c) =>
          c.query(
            `INSERT INTO public.tasks (organization_id, project_id, milestone_id, title, updated_at)
             VALUES ($1, $2, $3, 'Bad Milestone', now())`,
            [
              SEED_IDS.orgs.alpha,
              SEED_IDS.projects.alphaLaunch,
              SEED_IDS.milestones.alphaInternalM1,
            ],
          ),
        ),
      ).rejects.toThrow(/foreign key constraint/);
    });

    it('blocks cross-org team membership, task assignment, comment author, and notification recipient', async () => {
      await expect(
        withAppTx({ orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaOwner }, (c) =>
          c.query(
            `INSERT INTO public.team_members (organization_id, team_id, user_id)
             VALUES ($1, $2, $3)`,
            [SEED_IDS.orgs.alpha, SEED_IDS.teams.alphaEng, SEED_IDS.users.betaMember],
          ),
        ),
      ).rejects.toThrow(/foreign key constraint/);

      await expect(
        withAppTx({ orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaPm }, (c) =>
          c.query(
            `INSERT INTO public.tasks (organization_id, project_id, assignee_id, title, updated_at)
             VALUES ($1, $2, $3, 'Cross Assignee', now())`,
            [SEED_IDS.orgs.alpha, SEED_IDS.projects.alphaLaunch, SEED_IDS.users.betaMember],
          ),
        ),
      ).rejects.toThrow(/foreign key constraint/);

      await expect(
        withAppTx({ orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaMember }, (c) =>
          c.query(
            `INSERT INTO public.comments (organization_id, task_id, author_id, body, updated_at)
             VALUES ($1, $2, $3, 'Cross Comment', now())`,
            [SEED_IDS.orgs.alpha, SEED_IDS.tasks.alphaTask1, SEED_IDS.users.betaMember],
          ),
        ),
      ).rejects.toThrow(/foreign key constraint/);

      await expect(
        withAppTx({ orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaPm }, (c) =>
          c.query(
            `INSERT INTO public.notifications (organization_id, user_id, type, title, body)
             VALUES ($1, $2, 'TEST', 'Cross', 'Cross body')`,
            [SEED_IDS.orgs.alpha, SEED_IDS.users.betaMember],
          ),
        ),
      ).rejects.toThrow(/foreign key constraint/);
    });
  });

  // =========================================================================
  // 8. Append-Only Audit Logs & Task Activities
  // =========================================================================
  describe('8. Append-only audit logs and task activities', () => {
    it('blocks UPDATE and DELETE for worksphere_app AND blocks ordinary DML via trigger for worksphere_admin', async () => {
      await expect(
        withAppTx({ orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaOwner }, (c) =>
          c.query(`UPDATE public.audit_logs SET action = 'TAMPERED' WHERE id = $1`, [
            SEED_IDS.audits.alphaInit,
          ]),
        ),
      ).rejects.toThrow(/permission denied/);

      await expect(
        withAppTx({ orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaOwner }, (c) =>
          c.query(`DELETE FROM public.task_activities WHERE id = $1`, [
            SEED_IDS.activities.alphaTask1Created,
          ]),
        ),
      ).rejects.toThrow(/permission denied/);

      // Even table owner worksphere_admin cannot delete audit_logs:
      // FORCE RLS + absence of a FOR DELETE policy results in 0 rows affected while preserving the record
      const adm = await adminPool.connect();
      try {
        await adm.query('BEGIN');
        await adm.query(`SELECT set_config('app.current_org_id', $1, true)`, [SEED_IDS.orgs.alpha]);
        const delRes = await adm.query(`DELETE FROM public.audit_logs WHERE id = $1`, [
          SEED_IDS.audits.alphaInit,
        ]);
        expect(delRes.rowCount).toBe(0);

        const verifyRes = await adm.query<{ id: string }>(
          `SELECT id FROM public.audit_logs WHERE id = $1`,
          [SEED_IDS.audits.alphaInit],
        );
        expect(verifyRes.rowCount).toBe(1);
        expect(verifyRes.rows[0].id).toBe(SEED_IDS.audits.alphaInit);
        await adm.query('ROLLBACK');
      } finally {
        adm.release();
      }
    });
  });

  // =========================================================================
  // 9 & 10. Workflow, Notification, Outbox & Webhook State Transitions + Idempotency
  // =========================================================================
  describe('9 & 10. Event state transitions, column-level UPDATE & idempotency', () => {
    async function withRolledBackAppTx(
      ctx: { orgId: string; userId: string },
      fn: (client: PoolClient) => Promise<void>,
    ): Promise<void> {
      const client = await appPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.current_org_id', $1, true)`, [ctx.orgId]);
        await client.query(`SELECT set_config('app.current_user_id', $1, true)`, [ctx.userId]);
        await fn(client);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    }

    it('enforces outbox_events idempotency, legal state transitions, and immutable payload', async () => {
      const key = `outbox-test-${crypto.randomUUID()}`;
      const id = crypto.randomUUID();

      await withRolledBackAppTx(
        { orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaPm },
        async (c) => {
          // 1. Initial INSERT succeeds inside transaction
          await c.query(
            `INSERT INTO public.outbox_events (id, organization_id, event_type, aggregate_type, aggregate_id, payload, correlation_id, idempotency_key)
             VALUES ($1, $2, 'TASK_UPDATED', 'task', $3, '{"v":1}'::jsonb, 'req-1', $4)`,
            [id, SEED_IDS.orgs.alpha, SEED_IDS.tasks.alphaTask1, key],
          );

          // 2. Duplicate idempotency_key rejected (isolated via SAVEPOINT)
          await c.query('SAVEPOINT sp_dup');
          await expect(
            c.query(
              `INSERT INTO public.outbox_events (organization_id, event_type, aggregate_type, aggregate_id, payload, correlation_id, idempotency_key)
               VALUES ($1, 'TASK_UPDATED', 'task', $2, '{"v":1}'::jsonb, 'req-2', $3)`,
              [SEED_IDS.orgs.alpha, SEED_IDS.tasks.alphaTask1, key],
            ),
          ).rejects.toThrow(/unique constraint/);
          await c.query('ROLLBACK TO SAVEPOINT sp_dup');

          // 3. Valid transition PENDING -> PUBLISHED succeeds
          await c.query(
            `UPDATE public.outbox_events SET status = 'PUBLISHED', published_at = now() WHERE id = $1`,
            [id],
          );

          // 4. Illegal transition PUBLISHED -> PENDING rejected by trigger
          await c.query('SAVEPOINT sp_bad_trans');
          await expect(
            c.query(`UPDATE public.outbox_events SET status = 'PENDING' WHERE id = $1`, [id]),
          ).rejects.toThrow(/Invalid outbox_events transition: PUBLISHED -> PENDING/);
          await c.query('ROLLBACK TO SAVEPOINT sp_bad_trans');

          // 5. Immutable column `payload` rejected by column-level privilege
          await c.query('SAVEPOINT sp_immut');
          await expect(
            c.query(`UPDATE public.outbox_events SET payload = '{}'::jsonb WHERE id = $1`, [id]),
          ).rejects.toThrow(/permission denied/);
          await c.query('ROLLBACK TO SAVEPOINT sp_immut');
        },
      );
    });

    it('enforces workflow_executions and notification_deliveries state transitions & immutable columns', async () => {
      const ruleId = crypto.randomUUID();
      const execId = crypto.randomUUID();
      const notifId = crypto.randomUUID();
      const delivId = crypto.randomUUID();

      await withRolledBackAppTx(
        { orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaPm },
        async (c) => {
          await c.query(
            `INSERT INTO public.workflow_rules (id, organization_id, name, trigger_type, conditions, action_type, action_config, updated_at)
             VALUES ($1, $2, 'Test Rule', 'TASK_CREATED', '{}'::jsonb, 'SEND_NOTIFICATION', '{}'::jsonb, now())`,
            [ruleId, SEED_IDS.orgs.alpha],
          );
          await c.query(
            `INSERT INTO public.workflow_executions (id, organization_id, workflow_rule_id, trigger_event_id)
             VALUES ($1, $2, $3, 'evt-1')`,
            [execId, SEED_IDS.orgs.alpha, ruleId],
          );
          await c.query(
            `UPDATE public.workflow_executions SET status = 'RUNNING', started_at = now() WHERE id = $1`,
            [execId],
          );
          await c.query(
            `UPDATE public.workflow_executions SET status = 'SUCCEEDED', completed_at = now() WHERE id = $1`,
            [execId],
          );

          await c.query('SAVEPOINT sp_wf_term');
          await expect(
            c.query(`UPDATE public.workflow_executions SET status = 'RUNNING' WHERE id = $1`, [
              execId,
            ]),
          ).rejects.toThrow(/Invalid workflow_executions transition: SUCCEEDED -> RUNNING/);
          await c.query('ROLLBACK TO SAVEPOINT sp_wf_term');

          await c.query(
            `INSERT INTO public.notifications (id, organization_id, user_id, type, title, body)
             VALUES ($1, $2, $3, 'TASK_ASSIGNED', 'Assigned', 'You have a task')`,
            [notifId, SEED_IDS.orgs.alpha, SEED_IDS.users.alphaMember],
          );
          await c.query(
            `INSERT INTO public.notification_deliveries (id, organization_id, notification_id, idempotency_key, channel, updated_at)
             VALUES ($1, $2, $3, $4, 'EMAIL', now())`,
            [delivId, SEED_IDS.orgs.alpha, notifId, `deliv-${delivId}`],
          );
          await c.query(
            `UPDATE public.notification_deliveries SET status = 'FAILED', attempts = 1, updated_at = now() WHERE id = $1`,
            [delivId],
          );
          await c.query(
            `UPDATE public.notification_deliveries SET status = 'DEAD_LETTER', updated_at = now() WHERE id = $1`,
            [delivId],
          );
          await c.query(
            `UPDATE public.notification_deliveries SET status = 'PENDING', updated_at = now() WHERE id = $1`,
            [delivId],
          );
          await c.query(
            `UPDATE public.notification_deliveries SET status = 'SENT', sent_at = now(), updated_at = now() WHERE id = $1`,
            [delivId],
          );

          await c.query('SAVEPOINT sp_nd_term');
          await expect(
            c.query(`UPDATE public.notification_deliveries SET status = 'FAILED' WHERE id = $1`, [
              delivId,
            ]),
          ).rejects.toThrow(/Invalid notification_deliveries transition: SENT -> FAILED/);
          await c.query('ROLLBACK TO SAVEPOINT sp_nd_term');

          await c.query('SAVEPOINT sp_nd_immut');
          await expect(
            c.query(
              `UPDATE public.notification_deliveries SET idempotency_key = 'tampered' WHERE id = $1`,
              [delivId],
            ),
          ).rejects.toThrow(/permission denied/);
          await c.query('ROLLBACK TO SAVEPOINT sp_nd_immut');
        },
      );
    });

    it('enforces webhook_events idempotency & state transitions', async () => {
      const extId = `evt_${crypto.randomUUID()}`;
      const id = crypto.randomUUID();

      await withRolledBackAppTx(
        { orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaOwner },
        async (c) => {
          await c.query(
            `INSERT INTO public.webhook_events (id, organization_id, provider, external_event_id, payload)
             VALUES ($1, $2, 'sandbox', $3, '{"ok":true}'::jsonb)`,
            [id, SEED_IDS.orgs.alpha, extId],
          );

          await c.query('SAVEPOINT sp_wh_dup');
          await expect(
            c.query(
              `INSERT INTO public.webhook_events (organization_id, provider, external_event_id, payload)
               VALUES ($1, 'sandbox', $2, '{"ok":true}'::jsonb)`,
              [SEED_IDS.orgs.alpha, extId],
            ),
          ).rejects.toThrow(/unique constraint/);
          await c.query('ROLLBACK TO SAVEPOINT sp_wh_dup');

          await c.query(
            `UPDATE public.webhook_events SET status = 'PROCESSED', processed_at = now() WHERE id = $1`,
            [id],
          );

          await c.query('SAVEPOINT sp_wh_term');
          await expect(
            c.query(`UPDATE public.webhook_events SET status = 'FAILED' WHERE id = $1`, [id]),
          ).rejects.toThrow(/Invalid webhook_events transition: PROCESSED -> FAILED/);
          await c.query('ROLLBACK TO SAVEPOINT sp_wh_term');
        },
      );
    });
  });

  // =========================================================================
  // 11. Transaction Rollback & Failure Handling
  // =========================================================================
  describe('11. Transaction atomicity and rollback', () => {
    it('rolls back all writes cleanly when a later statement in the transaction fails', async () => {
      const tempTaskId = crypto.randomUUID();
      await expect(
        withAppTx({ orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaPm }, async (c) => {
          await c.query(
            `INSERT INTO public.tasks (id, organization_id, project_id, title, updated_at)
             VALUES ($1, $2, $3, 'Should Roll Back', now())`,
            [tempTaskId, SEED_IDS.orgs.alpha, SEED_IDS.projects.alphaLaunch],
          );
          // Deliberately trigger FK violation inside the same transaction
          await c.query(
            `INSERT INTO public.comments (organization_id, task_id, author_id, body, updated_at)
             VALUES ($1, $2, $3, 'Invalid author', now())`,
            [SEED_IDS.orgs.alpha, tempTaskId, SEED_IDS.users.betaMember],
          );
        }),
      ).rejects.toThrow(/foreign key constraint/);

      const check = await withAppTx(
        { orgId: SEED_IDS.orgs.alpha, userId: SEED_IDS.users.alphaPm },
        (c) => c.query('SELECT id FROM public.tasks WHERE id = $1', [tempTaskId]),
      );
      expect(check.rowCount).toBe(0);
    });
  });

  // =========================================================================
  // 12. Role Isolation, Privilege Escalation & search_path Hijack Resistance
  // =========================================================================
  describe('12. Role isolation, privilege escalation & search_path hardening', () => {
    it('blocks worksphere_app from calling private.auth_* or creating/altering SECURITY DEFINER functions', async () => {
      await expect(
        withAppTx({}, (c) =>
          c.query('SELECT * FROM private.auth_find_user_by_email($1)', [SEED_EMAILS.alphaOwner]),
        ),
      ).rejects.toThrow(/permission denied/);

      await expect(
        withAppTx({}, (c) =>
          c.query(
            `CREATE FUNCTION public.evil_fn() RETURNS INT LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$`,
          ),
        ),
      ).rejects.toThrow(/permission denied/);

      await expect(
        withAppTx({}, (c) =>
          c.query(`ALTER FUNCTION private.auth_find_user_by_email(TEXT) OWNER TO worksphere_app`),
        ),
      ).rejects.toThrow(/must be owner of function/);
    });

    it('resists pg_temp search_path hijacking in private.auth_find_user_by_email', async () => {
      const client = await authPool.connect();
      try {
        // Layer 1: TEMP privilege is revoked from PUBLIC and worksphere_authenticator
        await client.query('BEGIN');
        await expect(
          client.query(
            `CREATE TEMP TABLE users (id UUID, email TEXT, password_hash TEXT, is_platform_admin BOOLEAN, is_active BOOLEAN)`,
          ),
        ).rejects.toThrow(/permission denied to create temporary tables/);
        await client.query('ROLLBACK');

        // Layer 2: Even when session search_path prioritizes pg_temp, private.auth_find_user_by_email
        // pins `SET search_path = pg_catalog` + fully qualified `public.users` and returns only 5 minimal columns
        await client.query('BEGIN');
        await client.query('SET LOCAL search_path = pg_temp, public');

        const missingRes = await client.query('SELECT * FROM private.auth_find_user_by_email($1)', [
          'hijack@evil.local',
        ]);
        expect(missingRes.rowCount).toBe(0);

        const realRes = await client.query('SELECT * FROM private.auth_find_user_by_email($1)', [
          SEED_EMAILS.platformAdmin,
        ]);
        expect(realRes.rowCount).toBe(1);
        expect(Object.keys(realRes.rows[0]).sort()).toEqual([
          'email',
          'id',
          'is_active',
          'is_platform_admin',
          'password_hash',
        ]);
        expect(realRes.rows[0].is_platform_admin).toBe(true);
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    });
  });
});
