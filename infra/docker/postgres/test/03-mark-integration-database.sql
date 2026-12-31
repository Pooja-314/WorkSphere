-- Marks this database as disposable. The integration tests refuse any server without this mark.
-- Mounted only by docker-compose.integration.yml, and refuses any other database name.
\set ON_ERROR_STOP 1
DO $$
BEGIN
  IF current_database() !~ '^worksphere_test(_[a-z0-9]+)*$' THEN
    RAISE EXCEPTION 'REFUSED: % is not an integration-test database', current_database();
  END IF;
  EXECUTE format('ALTER DATABASE %I SET worksphere.environment = %L', current_database(), 'integration-test');
END
$$;
