# Integration tests

Integration tests run against their own PostgreSQL, Redis, Mailpit and MinIO in Docker. They can run next to the local development stack and a PostgreSQL server installed on Windows.

## What is separate

| Service       | Test address               | Container                         | Volume                             | Development uses |
| ------------- | -------------------------- | --------------------------------- | ---------------------------------- | ---------------- |
| PostgreSQL 16 | `127.0.0.1:5433`           | `worksphere-integration-postgres` | `worksphere_integration_pgdata`    | 5432             |
| Redis         | `127.0.0.1:6380`           | `worksphere-integration-redis`    | `worksphere_integration_redisdata` | 6379             |
| Mailpit       | 1026 (SMTP), 8026 (web)    | `worksphere-integration-mailpit`  | none                               | 1025, 8025       |
| MinIO         | 9002 (API), 9003 (console) | `worksphere-integration-minio`    | `worksphere_integration_miniodata` | 9000, 9001       |
| Test runner   | none                       | `worksphere-integration-runner`   | none                               | not used         |

The Compose file is `infra/docker/docker-compose.integration.yml`, project `worksphere-integration`. The database is `worksphere_test`.

## First-time setup (PowerShell)

You need Node.js 22 and Docker Desktop. Run everything from the repository root.

```powershell
# 1. Are the test ports free? No output means yes.
Get-NetTCPConnection -State Listen -LocalPort 5433,6380,1026,8026,9002,9003 -ErrorAction SilentlyContinue |
  Select-Object LocalAddress, LocalPort, OwningProcess

# 2. Packages
npm ci
npm run build -w @worksphere/shared-types
npm run prisma:generate

# 3. Create .env.test with random credentials. It never overwrites an existing file.
npm run test:env:create

# 4. Check the settings. This contacts nothing.
npm run test:env:check
npm run test:env

# 5. Start the services, then migrate and seed the test database
npm run test:infra:up
npm run test:infra:prepare
```

If a port is taken, change it in `.env.test`. Change every line that holds it: PostgreSQL has five, Redis, SMTP, the Mailpit page and the MinIO console have one or two each, and MinIO has two. `npm run test:env:check` names any line that does not agree. Do this before step 5.

## Run the tests

```powershell
npm run test:integration:db       # Database, backup, restore and release tests, in Docker
npm run test:integration:worker   # Worker tests
npm run test:integration:api      # API integration tests
```

Run them one after another: they share one database. The first command builds a Docker image, which needs the internet the first time.

The database tests run in a container because they need `bash` and `pg_dump` 16. On Windows, `bash` starts WSL, whose network differs. `npm run test:db` therefore refuses the backup and release files there.

After changing a migration, run `npm run test:infra:prepare` again. If a migration was edited after it ran, start clean with `test:infra:reset`.

## Stop and clean up

```powershell
npm run test:infra:down    # Remove the test containers, keep their data
npm run test:infra:reset   # Remove the test containers AND the three test volumes
```

`reset` deletes only the three `worksphere_integration_*` volumes. To see that everything else is still there:

```powershell
docker ps -a --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
docker volume ls
```

Do not use `docker compose down -v` without the npm script, `docker volume prune` or `docker system prune`: those can reach other projects.

The passwords are stored in the volume when it is first created. If you delete `.env.test`, reset first, while the old file still exists.

## Safety checks

Every integration test file imports `tests/support/integration.ts` first. It stops the file before any test or hook runs, unless all of this is true:

1. **`.env.test` exists.** The root `.env` is never read as a replacement.
2. **No placeholder is left**, and every required value is there.
3. **The target is right.** The host is this computer. The port is not one of the development ports. The database is `worksphere_test` or starts with `worksphere_test_`.
4. **The database URLs agree** with the separate host, port, database, role and password settings, and hold no hidden options such as `?host=`.
5. **Redis uses the user `worksphere_test`.** Another Redis on that port does not know this user.
6. **No real provider is set** for email or payments.
7. **The server confirms its identity.** The Compose file marks the database when it is created. A different server on port 5433 has no mark and is refused, even if the password were right.

## Docker target

Docker can point to another computer without the command showing it. Before each `test:infra:*` command and `test:integration:db`, the script therefore checks the target. It refuses, and changes nothing, unless all of this is true:

1. **`DOCKER_HOST` is not set.** It overrides the context, and Docker Desktop does not need it.
2. **The context points to this computer.** This is the one in `DOCKER_CONTEXT`, or else the active one. It must use a local pipe or socket; `ssh://`, `tcp://` and pipes on other computers are refused before they are contacted.
3. **The engine says that it is Docker Desktop** and runs Linux containers. The only exception is a GitHub-hosted CI runner.

The checked context is then named in every command, so switching contexts in between has no effect. To see your own settings:

```powershell
$env:DOCKER_HOST       # should print nothing
$env:DOCKER_CONTEXT    # should print nothing, or desktop-linux
docker context ls      # the active one has a *
docker context inspect --format '{{.Endpoints.docker.Host}}'
```

To return to Docker Desktop:

```powershell
Remove-Item Env:DOCKER_HOST, Env:DOCKER_CONTEXT -ErrorAction SilentlyContinue
docker context use desktop-linux
```

## More protection

- Connection settings left in the terminal are removed first, so `.env.test` always decides.
- The npm scripts always name the project `worksphere-integration` and ignore `COMPOSE_*` variables.
- Backup tests open the test database read-only. They restore into, change and drop only databases named `ws_restore_test_<random>` or `ws_release_test_<random>`.
- In the runner container, `127.0.0.1` is the test PostgreSQL container, so these tests cannot reach a server on Windows.

## If something is refused

| Message                                                 | What to do                                                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `.env.test does not exist`                              | `npm run test:env:create`                                                                         |
| `.env.test is not safe to test with`                    | Fix the lines it names                                                                            |
| `ECONNREFUSED 127.0.0.1:5433`                           | `npm run test:infra:up`                                                                           |
| `password authentication failed`                        | The volume was made with an older `.env.test`, or another server uses the port. Check, then reset |
| `it is not marked as a WorkSphere ...`                  | Another server answers on that port. Do not continue; choose a free port in `.env.test`           |
| `DOCKER_HOST is set`, `does not point to this computer` | See [Docker target](#docker-target)                                                               |
| `the engine ... did not answer`                         | Start Docker Desktop and wait until it is ready                                                   |
| `is not Docker Desktop`                                 | Another engine answers. Do not continue; switch to `desktop-linux`                                |
| `this suite needs Linux tools`                          | `npm run test:integration:db`                                                                     |
