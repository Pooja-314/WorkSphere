/**
 * WorkSphere Idempotent Synthetic Development Seed
 *
 * Security guarantees:
 * - Explicit non-production guard (refuses to run if NODE_ENV === 'production').
 * - Hashes all passwords with Argon2id from local SEED_DEFAULT_PASSWORD (never printed).
 * - Uses `worksphere_app` (DATABASE_URL) with transaction-local `SET LOCAL` context
 *   for ALL ordinary users, organizations, memberships, teams, projects, milestones,
 *   tasks, invitations, activities, and audit logs (zero RLS weakening).
 * - Uses `worksphere_bootstrap` ONLY for the single `is_platform_admin = true` user
 *   row because `users_insert_self` intentionally prohibits `worksphere_app` from
 *   creating Platform Admin accounts.
 * - Strictly idempotent (`ON CONFLICT DO NOTHING` / `skipDuplicates: true`) with zero
 *   destructive resets or truncations.
 */

import crypto from 'node:crypto';
import argon2 from 'argon2';
import { PrismaClient, OrganizationRole, PlanTier, TaskPriority, TaskStatus } from '@prisma/client';
import dotenv from 'dotenv';
import { Client } from 'pg';
import { loadTestEnv } from '../tests/support/testEnv.js';
import { SEED_EMAILS, SEED_IDS } from './seed-constants.js';

// `--test-env` seeds the isolated integration-test database, using only a checked `.env.test`.
// Without it, only the local development database is accepted, as before.
const testEnv = process.argv.includes('--test-env') ? loadTestEnv() : null;
if (!testEnv) dotenv.config();
const TARGET_PORT = testEnv ? Number(testEnv.POSTGRES_PORT) : 5432;
const TARGET_DATABASE = testEnv ? testEnv.POSTGRES_DB! : 'worksphere';

interface BootstrapConnectionConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
}

function assertValidBootstrapConfig(config: BootstrapConnectionConfig): void {
  if (config.host !== '127.0.0.1' && config.host !== 'localhost') {
    throw new Error(`REFUSED: bootstrap host must be localhost or 127.0.0.1, got ${config.host}.`);
  }
  if (!Number.isInteger(config.port) || config.port !== TARGET_PORT) {
    throw new Error(`REFUSED: bootstrap port must be ${TARGET_PORT}, got ${String(config.port)}.`);
  }
  if (config.database !== TARGET_DATABASE) {
    throw new Error(
      `REFUSED: bootstrap database must be ${TARGET_DATABASE}, got ${config.database}.`,
    );
  }
  if (config.user !== 'worksphere_bootstrap') {
    throw new Error(`REFUSED: bootstrap user must be worksphere_bootstrap, got ${config.user}.`);
  }
  if (!config.password) {
    throw new Error('REFUSED: POSTGRES_BOOTSTRAP_PASSWORD is required.');
  }
}

function assertSafeLocalEnvironment(): {
  seedPassword: string;
  bootstrapConfig: BootstrapConnectionConfig;
} {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('REFUSED: prisma/seed.ts must NEVER run in production.');
  }
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    throw new Error('DATABASE_URL is required for seeding.');
  }
  const parsedDb = new URL(dbUrl);
  const dbPort = parsedDb.port || '5432';
  if (
    (parsedDb.hostname !== '127.0.0.1' && parsedDb.hostname !== 'localhost') ||
    dbPort !== String(TARGET_PORT) ||
    parsedDb.pathname !== `/${TARGET_DATABASE}` ||
    parsedDb.username !== 'worksphere_app'
  ) {
    throw new Error(
      `REFUSED: seed.ts only targets worksphere_app@127.0.0.1:${TARGET_PORT}/${TARGET_DATABASE}, got ${parsedDb.username}@${parsedDb.hostname}:${dbPort}${parsedDb.pathname}`,
    );
  }
  const seedPassword = process.env.SEED_DEFAULT_PASSWORD;
  if (!seedPassword || seedPassword.length < 12) {
    throw new Error('SEED_DEFAULT_PASSWORD (>= 12 chars) is required in local .env.');
  }

  const rawBootstrapPort = process.env.POSTGRES_PORT || '5432';
  const bootstrapConfig: BootstrapConnectionConfig = {
    host: process.env.POSTGRES_HOST || '127.0.0.1',
    port: /^\d+$/.test(rawBootstrapPort) ? Number(rawBootstrapPort) : Number.NaN,
    database: process.env.POSTGRES_DB || 'worksphere',
    user: process.env.POSTGRES_BOOTSTRAP_USER || '',
    password: process.env.POSTGRES_BOOTSTRAP_PASSWORD || '',
  };
  assertValidBootstrapConfig(bootstrapConfig);

  return { seedPassword, bootstrapConfig };
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * Provisions ONLY the single Platform Admin user (`is_platform_admin = true`).
 * Required because `users_insert_self` RLS intentionally blocks `worksphere_app`
 * from creating Platform Admin accounts.
 */
async function bootstrapPlatformAdmin(
  passwordHash: string,
  bootstrapConfig: BootstrapConnectionConfig,
): Promise<void> {
  assertValidBootstrapConfig(bootstrapConfig);
  const client = new Client({
    host: bootstrapConfig.host,
    port: bootstrapConfig.port,
    database: bootstrapConfig.database,
    user: bootstrapConfig.user,
    password: bootstrapConfig.password,
  });
  await client.connect();
  try {
    await client.query(
      `INSERT INTO public.users (id, email, password_hash, full_name, is_platform_admin, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, true, true, now(), now())
       ON CONFLICT (id) DO NOTHING`,
      [SEED_IDS.users.platformAdmin, SEED_EMAILS.platformAdmin, passwordHash, 'Platform Admin'],
    );
  } finally {
    await client.end();
  }
}

async function seedRegularUser(
  prisma: PrismaClient,
  id: string,
  email: string,
  fullName: string,
  passwordHash: string,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.current_user_id', ${id}, true)`;
    await tx.user.createMany({
      data: [{ id, email, passwordHash, fullName, isPlatformAdmin: false, isActive: true }],
      skipDuplicates: true,
    });
  });
}

async function main(): Promise<void> {
  const { seedPassword, bootstrapConfig } = assertSafeLocalEnvironment();
  const passwordHash = await argon2.hash(seedPassword, { type: argon2.argon2id });

  // 1. Bootstrap single Platform Admin account (privileged path strictly limited to this 1 row)
  await bootstrapPlatformAdmin(passwordHash, bootstrapConfig);

  // 2. All ordinary application records seeded via `worksphere_app` (DATABASE_URL) under FORCE RLS
  const prisma = new PrismaClient();
  try {
    const regularUsers: Array<[string, string, string]> = [
      [SEED_IDS.users.alphaOwner, SEED_EMAILS.alphaOwner, 'Alpha Owner'],
      [SEED_IDS.users.alphaPm, SEED_EMAILS.alphaPm, 'Alpha Project Manager'],
      [SEED_IDS.users.alphaMember, SEED_EMAILS.alphaMember, 'Alpha Team Member'],
      [SEED_IDS.users.alphaAuditor, SEED_EMAILS.alphaAuditor, 'Alpha Auditor'],
      [SEED_IDS.users.alphaInviteeValid, SEED_EMAILS.alphaInviteeValid, 'Alpha Valid Invitee'],
      [
        SEED_IDS.users.alphaInviteeExpired,
        SEED_EMAILS.alphaInviteeExpired,
        'Alpha Expired Invitee',
      ],
      [SEED_IDS.users.betaOwner, SEED_EMAILS.betaOwner, 'Beta Owner'],
      [SEED_IDS.users.betaPm, SEED_EMAILS.betaPm, 'Beta Project Manager'],
      [SEED_IDS.users.betaMember, SEED_EMAILS.betaMember, 'Beta Team Member'],
      [SEED_IDS.users.betaAuditor, SEED_EMAILS.betaAuditor, 'Beta Auditor'],
    ];

    for (const [id, email, fullName] of regularUsers) {
      await seedRegularUser(prisma, id, email, fullName, passwordHash);
    }

    // 3. Seed Organization Alpha (`acme-alpha`) inside tenant-scoped transaction as Alpha Owner
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_org_id', ${SEED_IDS.orgs.alpha}, true)`;
      await tx.$executeRaw`SELECT set_config('app.current_user_id', ${SEED_IDS.users.alphaOwner}, true)`;

      await tx.organization.createMany({
        data: [
          {
            id: SEED_IDS.orgs.alpha,
            name: 'Acme Alpha',
            slug: 'acme-alpha',
            planTier: PlanTier.PRO,
          },
        ],
        skipDuplicates: true,
      });

      // Bootstrap owner first (org_has_any_member = FALSE on run 1; is_org_owner = TRUE on reruns)
      await tx.membership.createMany({
        data: [
          {
            organizationId: SEED_IDS.orgs.alpha,
            userId: SEED_IDS.users.alphaOwner,
            role: OrganizationRole.OWNER,
          },
        ],
        skipDuplicates: true,
      });

      // Owner adds PM, Member, and Auditor
      await tx.membership.createMany({
        data: [
          {
            organizationId: SEED_IDS.orgs.alpha,
            userId: SEED_IDS.users.alphaPm,
            role: OrganizationRole.PROJECT_MANAGER,
          },
          {
            organizationId: SEED_IDS.orgs.alpha,
            userId: SEED_IDS.users.alphaMember,
            role: OrganizationRole.TEAM_MEMBER,
          },
          {
            organizationId: SEED_IDS.orgs.alpha,
            userId: SEED_IDS.users.alphaAuditor,
            role: OrganizationRole.AUDITOR,
          },
        ],
        skipDuplicates: true,
      });

      await tx.team.createMany({
        data: [
          {
            id: SEED_IDS.teams.alphaEng,
            organizationId: SEED_IDS.orgs.alpha,
            name: 'Alpha Engineering',
            description: 'Core delivery engineering team',
          },
        ],
        skipDuplicates: true,
      });

      await tx.teamMember.createMany({
        data: [
          {
            organizationId: SEED_IDS.orgs.alpha,
            teamId: SEED_IDS.teams.alphaEng,
            userId: SEED_IDS.users.alphaPm,
          },
          {
            organizationId: SEED_IDS.orgs.alpha,
            teamId: SEED_IDS.teams.alphaEng,
            userId: SEED_IDS.users.alphaMember,
          },
        ],
        skipDuplicates: true,
      });

      await tx.project.createMany({
        data: [
          {
            id: SEED_IDS.projects.alphaLaunch,
            organizationId: SEED_IDS.orgs.alpha,
            teamId: SEED_IDS.teams.alphaEng,
            name: 'Alpha Q1 Launch',
            description: 'Customer-facing launch roadmap',
          },
          {
            id: SEED_IDS.projects.alphaInternal,
            organizationId: SEED_IDS.orgs.alpha,
            teamId: SEED_IDS.teams.alphaEng,
            name: 'Alpha Internal Ops',
            description: 'Internal tooling improvements',
          },
        ],
        skipDuplicates: true,
      });

      await tx.milestone.createMany({
        data: [
          {
            id: SEED_IDS.milestones.alphaLaunchM1,
            organizationId: SEED_IDS.orgs.alpha,
            projectId: SEED_IDS.projects.alphaLaunch,
            title: 'Beta Release',
            dueDate: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
          },
          {
            id: SEED_IDS.milestones.alphaInternalM1,
            organizationId: SEED_IDS.orgs.alpha,
            projectId: SEED_IDS.projects.alphaInternal,
            title: 'Internal Freeze',
            dueDate: new Date(Date.now() + 21 * 24 * 60 * 60 * 1000),
          },
        ],
        skipDuplicates: true,
      });

      await tx.task.createMany({
        data: [
          {
            id: SEED_IDS.tasks.alphaTask1,
            organizationId: SEED_IDS.orgs.alpha,
            projectId: SEED_IDS.projects.alphaLaunch,
            milestoneId: SEED_IDS.milestones.alphaLaunchM1,
            assigneeId: SEED_IDS.users.alphaMember,
            title: 'Implement multi-tenant dashboard',
            priority: TaskPriority.HIGH,
            status: TaskStatus.IN_PROGRESS,
            dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          },
        ],
        skipDuplicates: true,
      });

      await tx.task.createMany({
        data: [
          {
            id: SEED_IDS.tasks.alphaSubtask1,
            organizationId: SEED_IDS.orgs.alpha,
            projectId: SEED_IDS.projects.alphaLaunch,
            milestoneId: SEED_IDS.milestones.alphaLaunchM1,
            parentTaskId: SEED_IDS.tasks.alphaTask1,
            assigneeId: SEED_IDS.users.alphaMember,
            title: 'Add keyboard navigation checks',
            priority: TaskPriority.MEDIUM,
            status: TaskStatus.TODO,
          },
        ],
        skipDuplicates: true,
      });

      await tx.taskActivity.createMany({
        data: [
          {
            id: SEED_IDS.activities.alphaTask1Created,
            organizationId: SEED_IDS.orgs.alpha,
            taskId: SEED_IDS.tasks.alphaTask1,
            actorId: SEED_IDS.users.alphaPm,
            action: 'TASK_CREATED',
            newValues: { status: 'IN_PROGRESS', priority: 'HIGH' },
            taskVersion: 1,
            requestId: 'seed-alpha-init',
          },
        ],
        skipDuplicates: true,
      });

      // Deterministic dev invitation token hashes (raw dev tokens derived from SEED_DEFAULT_PASSWORD, never stored/printed)
      const validInviteTokenHash = sha256Hex(`seed-valid-invite:${seedPassword}`);
      const expiredInviteTokenHash = sha256Hex(`seed-expired-invite:${seedPassword}`);

      await tx.invitation.createMany({
        data: [
          {
            id: SEED_IDS.invitations.alphaValid,
            organizationId: SEED_IDS.orgs.alpha,
            email: SEED_EMAILS.alphaInviteeValid,
            role: OrganizationRole.TEAM_MEMBER,
            tokenHash: validInviteTokenHash,
            invitedById: SEED_IDS.users.alphaOwner,
            expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
          },
          {
            id: SEED_IDS.invitations.alphaExpired,
            organizationId: SEED_IDS.orgs.alpha,
            email: SEED_EMAILS.alphaInviteeExpired,
            role: OrganizationRole.TEAM_MEMBER,
            tokenHash: expiredInviteTokenHash,
            invitedById: SEED_IDS.users.alphaOwner,
            expiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
          },
        ],
        skipDuplicates: true,
      });

      await tx.auditLog.createMany({
        data: [
          {
            id: SEED_IDS.audits.alphaInit,
            organizationId: SEED_IDS.orgs.alpha,
            actorId: SEED_IDS.users.alphaOwner,
            action: 'ORG_SEEDED',
            resourceType: 'organization',
            resourceId: SEED_IDS.orgs.alpha,
            correlationId: 'seed-alpha-init',
          },
        ],
        skipDuplicates: true,
      });
    });

    // 4. Seed Organization Beta (`globex-beta`) inside isolated tenant-scoped transaction
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_org_id', ${SEED_IDS.orgs.beta}, true)`;
      await tx.$executeRaw`SELECT set_config('app.current_user_id', ${SEED_IDS.users.betaOwner}, true)`;

      await tx.organization.createMany({
        data: [
          {
            id: SEED_IDS.orgs.beta,
            name: 'Globex Beta',
            slug: 'globex-beta',
            planTier: PlanTier.FREE,
          },
        ],
        skipDuplicates: true,
      });

      await tx.membership.createMany({
        data: [
          {
            organizationId: SEED_IDS.orgs.beta,
            userId: SEED_IDS.users.betaOwner,
            role: OrganizationRole.OWNER,
          },
        ],
        skipDuplicates: true,
      });

      await tx.membership.createMany({
        data: [
          {
            organizationId: SEED_IDS.orgs.beta,
            userId: SEED_IDS.users.betaPm,
            role: OrganizationRole.PROJECT_MANAGER,
          },
          {
            organizationId: SEED_IDS.orgs.beta,
            userId: SEED_IDS.users.betaMember,
            role: OrganizationRole.TEAM_MEMBER,
          },
          {
            organizationId: SEED_IDS.orgs.beta,
            userId: SEED_IDS.users.betaAuditor,
            role: OrganizationRole.AUDITOR,
          },
        ],
        skipDuplicates: true,
      });

      await tx.team.createMany({
        data: [
          {
            id: SEED_IDS.teams.betaOps,
            organizationId: SEED_IDS.orgs.beta,
            name: 'Beta Operations',
            description: 'Cloud migration operations',
          },
        ],
        skipDuplicates: true,
      });

      await tx.teamMember.createMany({
        data: [
          {
            organizationId: SEED_IDS.orgs.beta,
            teamId: SEED_IDS.teams.betaOps,
            userId: SEED_IDS.users.betaMember,
          },
        ],
        skipDuplicates: true,
      });

      await tx.project.createMany({
        data: [
          {
            id: SEED_IDS.projects.betaMigration,
            organizationId: SEED_IDS.orgs.beta,
            teamId: SEED_IDS.teams.betaOps,
            name: 'Beta Data Migration',
            description: 'Isolated tenant migration project',
          },
        ],
        skipDuplicates: true,
      });

      await tx.milestone.createMany({
        data: [
          {
            id: SEED_IDS.milestones.betaMigrationM1,
            organizationId: SEED_IDS.orgs.beta,
            projectId: SEED_IDS.projects.betaMigration,
            title: 'Cutover Window',
            dueDate: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
          },
        ],
        skipDuplicates: true,
      });

      await tx.task.createMany({
        data: [
          {
            id: SEED_IDS.tasks.betaTask1,
            organizationId: SEED_IDS.orgs.beta,
            projectId: SEED_IDS.projects.betaMigration,
            milestoneId: SEED_IDS.milestones.betaMigrationM1,
            assigneeId: SEED_IDS.users.betaMember,
            title: 'Verify Beta backup checksums',
            priority: TaskPriority.URGENT,
            status: TaskStatus.TODO,
          },
          {
            id: SEED_IDS.tasks.betaTask2,
            organizationId: SEED_IDS.orgs.beta,
            projectId: SEED_IDS.projects.betaMigration,
            assigneeId: SEED_IDS.users.betaMember,
            title: 'Prepare Beta runbook',
            priority: TaskPriority.LOW,
            status: TaskStatus.IN_REVIEW,
          },
        ],
        skipDuplicates: true,
      });

      await tx.taskActivity.createMany({
        data: [
          {
            id: SEED_IDS.activities.betaTask1Created,
            organizationId: SEED_IDS.orgs.beta,
            taskId: SEED_IDS.tasks.betaTask1,
            actorId: SEED_IDS.users.betaPm,
            action: 'TASK_CREATED',
            newValues: { status: 'TODO', priority: 'URGENT' },
            taskVersion: 1,
            requestId: 'seed-beta-init',
          },
        ],
        skipDuplicates: true,
      });

      await tx.auditLog.createMany({
        data: [
          {
            id: SEED_IDS.audits.betaInit,
            organizationId: SEED_IDS.orgs.beta,
            actorId: SEED_IDS.users.betaOwner,
            action: 'ORG_SEEDED',
            resourceType: 'organization',
            resourceId: SEED_IDS.orgs.beta,
            correlationId: 'seed-beta-init',
          },
        ],
        skipDuplicates: true,
      });
    });

    // 5. Append-only platform audit log entry (worksphere_app has INSERT-only on platform_audit_logs)
    await prisma.platformAuditLog.createMany({
      data: [
        {
          id: SEED_IDS.audits.platformInit,
          actorId: SEED_IDS.users.platformAdmin,
          action: 'DEV_SEED_COMPLETED',
          resourceType: 'platform',
          resourceId: 'seed',
          correlationId: 'seed-platform-init',
        },
      ],
      skipDuplicates: true,
    });

    console.warn(
      'WorkSphere synthetic seed completed cleanly (2 orgs, 11 users across all 5 roles, 3 projects, 4 tasks, 2 invitations). Zero secrets printed.',
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('Seed failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
