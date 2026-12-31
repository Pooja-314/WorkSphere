-- =============================================================================
-- Migration 0008: only worksphere_admin may touch Prisma's migration history.
--
-- Prisma creates this table as worksphere_admin, so the default grants for new
-- tables also gave worksphere_app write access to it. With that, a compromised
-- application could hide or invent migrations and mislead the release checks.
--
-- worksphere_admin keeps its rights as the owner, which is what
-- `prisma migrate deploy` uses. Nothing in the application reads this table.
-- The default grants stay as they are, because new application tables need them.
-- =============================================================================
DO $$
BEGIN
  -- Absent when the SQL files are run without Prisma, as some local setups do
  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    REVOKE ALL ON TABLE public._prisma_migrations
      FROM PUBLIC, worksphere_app, worksphere_authenticator, worksphere_platform_auditor,
           worksphere_auth_definer;
  END IF;
END
$$;
