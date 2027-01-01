# Demonstration script

Record the running application, not slides. Target length: 6 minutes. Use only the synthetic demo data, and keep `.env` files, keys and other browser tabs off screen.

## Set up

```bash
npm run infra:up
npm run dev
```

## Scenes

|   # | Show                                                                                       | Say                                                               |
| --: | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
|   1 | Log in as the owner of Acme Alpha and open a task with a file                              | Set the scene.                                                    |
|   2 | Log in as the owner of Globex Beta in another browser                                      | Nothing from Acme is visible.                                     |
|   3 | Paste an Acme task address, then an Acme file download address, as Beta                    | Both are refused.                                                 |
|   4 | psql as `worksphere_app` with Beta's organization set: `SELECT organization_id FROM tasks` | No `WHERE`, and still only Beta's rows. The database enforces it. |
|   5 | Update a task as Alpha with both browsers visible                                          | Only Alpha's screen updates.                                      |
|   6 | Run `npm test -- tenant-isolation` in `apps/api`                                           | Every organization endpoint is tried as an outsider.              |

## Before you publish

- Every number you say must be on screen or in a committed report.
- Say which parts are simulated; the list is in the README.
- Upload to YouTube, then put the link in the README next to "Demonstration video".
