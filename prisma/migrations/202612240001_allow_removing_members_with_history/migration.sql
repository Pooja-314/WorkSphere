-- =============================================================================
-- Migration 0006: let an organization remove members who have written comments
--                 or uploaded files.
--
-- comments.author_id and attachments.uploaded_by_id referenced memberships with
-- ON DELETE RESTRICT, so removing such a member failed and they kept access.
-- They now reference users, as task_activities.actor_id already does. History
-- keeps its author, no rows are changed, and RLS policies are untouched.
-- =============================================================================

ALTER TABLE "comments" DROP CONSTRAINT "comments_organization_id_author_id_fkey";
ALTER TABLE "comments" ADD CONSTRAINT "comments_author_id_fkey"
  FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "attachments" DROP CONSTRAINT "attachments_organization_id_uploaded_by_id_fkey";
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_uploaded_by_id_fkey"
  FOREIGN KEY ("uploaded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The old constraints also stopped anyone outside the organization from being
-- recorded as an author. Keep that rule for new rows, with the same error code.
CREATE FUNCTION private.require_org_member_author()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_author_id UUID := (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.organization_id = NEW.organization_id AND m.user_id = v_author_id
  ) THEN
    RAISE EXCEPTION '% violates the membership foreign key constraint: not a member of this organization', TG_ARGV[0]
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.require_org_member_author() FROM PUBLIC;

CREATE TRIGGER trg_comments_member_author
  BEFORE INSERT OR UPDATE OF organization_id, author_id ON public.comments
  FOR EACH ROW EXECUTE FUNCTION private.require_org_member_author('author_id');

CREATE TRIGGER trg_attachments_member_uploader
  BEFORE INSERT OR UPDATE OF organization_id, uploaded_by_id ON public.attachments
  FOR EACH ROW EXECUTE FUNCTION private.require_org_member_author('uploaded_by_id');
