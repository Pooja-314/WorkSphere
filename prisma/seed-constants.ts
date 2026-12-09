/**
 * Deterministic synthetic UUIDs for local development seeding and integration tests.
 * All identities are synthetic — zero real personal data or credentials.
 */

export const SEED_IDS = {
  users: {
    platformAdmin: '10000000-0000-4000-8000-000000000001',
    alphaOwner: '10000000-0000-4000-8000-000000000011',
    alphaPm: '10000000-0000-4000-8000-000000000012',
    alphaMember: '10000000-0000-4000-8000-000000000013',
    alphaAuditor: '10000000-0000-4000-8000-000000000014',
    alphaInviteeValid: '10000000-0000-4000-8000-000000000015',
    alphaInviteeExpired: '10000000-0000-4000-8000-000000000016',
    betaOwner: '10000000-0000-4000-8000-000000000021',
    betaPm: '10000000-0000-4000-8000-000000000022',
    betaMember: '10000000-0000-4000-8000-000000000023',
    betaAuditor: '10000000-0000-4000-8000-000000000024',
  },
  orgs: {
    alpha: '20000000-0000-4000-8000-000000000001',
    beta: '20000000-0000-4000-8000-000000000002',
  },
  teams: {
    alphaEng: '30000000-0000-4000-8000-000000000001',
    betaOps: '30000000-0000-4000-8000-000000000002',
  },
  projects: {
    alphaLaunch: '40000000-0000-4000-8000-000000000001',
    alphaInternal: '40000000-0000-4000-8000-000000000002',
    betaMigration: '40000000-0000-4000-8000-000000000003',
  },
  milestones: {
    alphaLaunchM1: '50000000-0000-4000-8000-000000000001',
    alphaInternalM1: '50000000-0000-4000-8000-000000000002',
    betaMigrationM1: '50000000-0000-4000-8000-000000000003',
  },
  tasks: {
    alphaTask1: '60000000-0000-4000-8000-000000000001',
    alphaSubtask1: '60000000-0000-4000-8000-000000000002',
    betaTask1: '60000000-0000-4000-8000-000000000003',
    betaTask2: '60000000-0000-4000-8000-000000000004',
  },
  invitations: {
    alphaValid: '70000000-0000-4000-8000-000000000001',
    alphaExpired: '70000000-0000-4000-8000-000000000002',
  },
  activities: {
    alphaTask1Created: '80000000-0000-4000-8000-000000000001',
    betaTask1Created: '80000000-0000-4000-8000-000000000002',
  },
  audits: {
    alphaInit: '90000000-0000-4000-8000-000000000001',
    betaInit: '90000000-0000-4000-8000-000000000002',
    platformInit: '90000000-0000-4000-8000-000000000099',
  },
} as const;

export const SEED_EMAILS = {
  platformAdmin: 'admin@worksphere.local',
  alphaOwner: 'owner.alpha@worksphere.local',
  alphaPm: 'pm.alpha@worksphere.local',
  alphaMember: 'member.alpha@worksphere.local',
  alphaAuditor: 'auditor.alpha@worksphere.local',
  alphaInviteeValid: 'invitee.alpha@worksphere.local',
  alphaInviteeExpired: 'expired.alpha@worksphere.local',
  betaOwner: 'owner.beta@worksphere.local',
  betaPm: 'pm.beta@worksphere.local',
  betaMember: 'member.beta@worksphere.local',
  betaAuditor: 'auditor.beta@worksphere.local',
} as const;
