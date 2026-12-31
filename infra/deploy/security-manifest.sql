-- Lists every rule that decides who may do what in this database, one per line and in a stable
-- order. The backup stores this list and the restore must reproduce it exactly, so a permission
-- can neither get lost nor appear.
WITH ns AS (
  SELECT oid, nspname, nspowner, nspacl FROM pg_namespace WHERE nspname IN ('public', 'private')
), rel AS (
  SELECT c.oid, format('%I.%I', ns.nspname, c.relname) AS name, c.relkind, c.relowner, c.relacl,
         c.relrowsecurity, c.relforcerowsecurity
  FROM pg_class c JOIN ns ON ns.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
), fn AS (
  SELECT p.oid, format('%I.%I(%s)', ns.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) AS name,
         p.proowner, p.proacl, p.prosecdef, p.proconfig
  FROM pg_proc p JOIN ns ON ns.oid = p.pronamespace
), typ AS (
  SELECT format('%I.%I', ns.nspname, t.typname) AS name, t.typowner, t.typacl
  FROM pg_type t JOIN ns ON ns.oid = t.typnamespace WHERE t.typtype IN ('e', 'd')
), db AS (
  SELECT datdba, datacl FROM pg_database WHERE datname = current_database()
), acl AS (
  SELECT 'database' AS kind, '-' AS name, a.*
  FROM db, aclexplode(COALESCE(datacl, acldefault('d', datdba))) a
  UNION ALL SELECT 'schema', nspname, a.*
  FROM ns, aclexplode(COALESCE(nspacl, acldefault('n', nspowner))) a
  UNION ALL SELECT 'relation', name, a.*
  FROM rel, aclexplode(COALESCE(relacl, acldefault(CASE relkind WHEN 'S' THEN 's' ELSE 'r' END::"char", relowner))) a
  UNION ALL SELECT 'column', rel.name || '.' || quote_ident(att.attname), a.*
  FROM rel JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attacl IS NOT NULL, aclexplode(att.attacl) a
  UNION ALL SELECT 'function', name, a.*
  FROM fn, aclexplode(COALESCE(proacl, acldefault('f', proowner))) a
  UNION ALL SELECT 'type', name, a.*
  FROM typ, aclexplode(COALESCE(typacl, acldefault('T', typowner))) a
  UNION ALL SELECT 'default:' || d.defaclobjtype::text,
         d.defaclrole::regrole || ' in ' || COALESCE(n.nspname, '*'), a.*
  FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace, aclexplode(d.defaclacl) a
), owners AS (
  SELECT 'database' AS kind, '-' AS name, datdba AS role FROM db
  UNION ALL SELECT 'schema', nspname, nspowner FROM ns
  UNION ALL SELECT 'relation', name, relowner FROM rel
  UNION ALL SELECT 'function', name, proowner FROM fn
  UNION ALL SELECT 'type', name, typowner FROM typ
), roles AS (
  SELECT r.* FROM pg_roles r
  WHERE r.rolname !~ '^pg_' AND r.oid IN (SELECT role FROM owners UNION SELECT grantee FROM acl)
), lines(line) AS (
  SELECT concat_ws('|', 'role', rolname, 'super=' || rolsuper, 'inherit=' || rolinherit,
                   'createrole=' || rolcreaterole, 'createdb=' || rolcreatedb, 'login=' || rolcanlogin,
                   'replication=' || rolreplication, 'bypassrls=' || rolbypassrls)
  FROM roles
  UNION ALL
  SELECT concat_ws('|', 'member', roles.rolname, 'of', m.roleid::regrole)
  FROM pg_auth_members m JOIN roles ON roles.oid = m.member
  UNION ALL SELECT concat_ws('|', 'owner', kind, name, role::regrole) FROM owners
  UNION ALL
  SELECT concat_ws('|', 'grant', kind, name,
                   CASE grantee WHEN 0 THEN 'PUBLIC' ELSE grantee::regrole::text END,
                   privilege_type, CASE WHEN is_grantable THEN 'grantable' END)
  FROM acl
  UNION ALL
  SELECT concat_ws('|', 'rls', name, 'enabled=' || relrowsecurity, 'forced=' || relforcerowsecurity)
  FROM rel WHERE relkind IN ('r', 'p')
  UNION ALL
  SELECT concat_ws('|', 'policy', rel.name, p.polname, 'cmd=' || p.polcmd::text, 'permissive=' || p.polpermissive,
                   'roles=' || array_to_string(ARRAY(
                     SELECT CASE r WHEN 0 THEN 'PUBLIC' ELSE r::regrole::text END FROM unnest(p.polroles) r ORDER BY 1), ','),
                   'using=' || pg_get_expr(p.polqual, p.polrelid),
                   'check=' || pg_get_expr(p.polwithcheck, p.polrelid))
  FROM pg_policy p JOIN rel ON rel.oid = p.polrelid
  UNION ALL
  SELECT concat_ws('|', 'function', name, 'definer=' || prosecdef, array_to_string(proconfig, ','))
  FROM fn
  UNION ALL
  SELECT concat_ws('|', 'trigger', rel.name, t.tgname, 'enabled=' || t.tgenabled::text, pg_get_triggerdef(t.oid))
  FROM pg_trigger t JOIN rel ON rel.oid = t.tgrelid WHERE NOT t.tgisinternal
)
SELECT regexp_replace(line, '\s+', ' ', 'g') AS line FROM lines ORDER BY line COLLATE "C";
