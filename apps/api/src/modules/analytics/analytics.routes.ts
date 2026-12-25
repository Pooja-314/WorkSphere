import { Router, type Request, type Response, type NextFunction } from 'express';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import { AppError } from '../../lib/errors.js';
import { createAuthenticateMiddleware } from '../../middleware/authenticate.js';
import { createRequireTenantContextMiddleware } from '../../middleware/requireTenantContext.js';

/** The analytics service accepts at most this many tasks per request. */
const MAX_ANALYTICS_TASKS = 10_000;
const MAX_ANALYTICS_PROJECTS = 50;

interface ProjectRow {
  id: string;
  name: string;
  status: string;
  updated_at: Date;
}

interface TaskRow {
  id: string;
  project_id: string;
  assignee_id: string | null;
  status: string;
  priority: string;
  created_at: Date;
  completed_at: Date | null;
  due_date: Date | null;
}

interface FastApiTaskSnapshot {
  task_id: string;
  project_id: string;
  assignee_id: string | null;
  status: string;
  priority: string;
  created_at: string;
  completed_at: string | null;
  due_at: string | null;
}

async function callAnalyticsService<T>(env: AppEnv, path: string, payload: unknown): Promise<T> {
  const baseUrl = env.ANALYTICS_SERVICE_URL.replace(/\/+$/, '');
  let response: globalThis.Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Service-Token': env.ANALYTICS_SERVICE_TOKEN,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new AppError(
      502,
      'ANALYTICS_SERVICE_UNAVAILABLE',
      'Analytics service is currently unavailable',
    );
  }

  if (!response.ok) {
    throw new AppError(
      502,
      'ANALYTICS_SERVICE_UNAVAILABLE',
      `Analytics service returned HTTP ${response.status}`,
    );
  }

  return (await response.json()) as T;
}

export function createAnalyticsRouter(dbPools: DbPools, env: AppEnv): Router {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const requireOrgRead = createRequireTenantContextMiddleware(dbPools, { permission: 'org:read' });

  router.get(
    '/overview',
    authenticate,
    requireOrgRead,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const orgId = req.tenant!.organizationId;
        const userId = req.user!.id;

        const found = await dbPools.appDb.withTransaction(
          { organizationId: orgId, userId },
          async (client) => {
            const projectsRes = await client.query<ProjectRow>(
              `SELECT id, name, status, updated_at
               FROM projects
               WHERE organization_id = $1
               ORDER BY updated_at DESC
               LIMIT $2`,
              [orgId, MAX_ANALYTICS_PROJECTS + 1],
            );

            const tasksRes = await client.query<TaskRow>(
              `SELECT t.id, t.project_id, t.assignee_id, t.status, t.priority, t.created_at, t.due_date,
                      CASE WHEN t.status = 'DONE' THEN COALESCE(done.at, t.updated_at) END AS completed_at
               FROM tasks t
               LEFT JOIN LATERAL (
                 -- The latest move into DONE. updated_at also changes on every later edit.
                 SELECT max(a.created_at) AS at
                 FROM task_activities a
                 WHERE t.status = 'DONE'
                   AND a.organization_id = t.organization_id
                   AND a.task_id = t.id
                   AND a.new_values->>'status' = 'DONE'
                   AND a.old_values->>'status' IS DISTINCT FROM 'DONE'
               ) done ON true
               WHERE t.organization_id = $1
               ORDER BY t.created_at DESC
               LIMIT $2`,
              [orgId, MAX_ANALYTICS_TASKS + 1],
            );

            return { projects: projectsRes.rows, tasks: tasksRes.rows };
          },
        );

        const projects = found.projects.slice(0, MAX_ANALYTICS_PROJECTS);
        const tasks = found.tasks.slice(0, MAX_ANALYTICS_TASKS);
        const taskSnapshots: FastApiTaskSnapshot[] = tasks.map((task) => ({
          task_id: task.id,
          project_id: task.project_id,
          assignee_id: task.assignee_id,
          status: task.status,
          priority: task.priority,
          created_at: task.created_at.toISOString(),
          completed_at: task.completed_at ? task.completed_at.toISOString() : null,
          due_at: task.due_date ? task.due_date.toISOString() : null,
        }));

        const [deliverySummary, workload, projectHealth] = await Promise.all([
          callAnalyticsService<Record<string, unknown>>(env, '/api/v1/analytics/delivery-summary', {
            organization_id: orgId,
            window_days: 14,
            tasks: taskSnapshots,
          }),
          callAnalyticsService<Record<string, unknown>>(env, '/api/v1/analytics/workload', {
            organization_id: orgId,
            tasks: taskSnapshots,
          }),
          Promise.all(
            projects.map(async (project) => {
              const projectTasks = taskSnapshots.filter((t) => t.project_id === project.id);
              const health = await callAnalyticsService<Record<string, unknown>>(
                env,
                '/api/v1/analytics/project-health',
                {
                  organization_id: orgId,
                  project_id: project.id,
                  tasks: projectTasks,
                },
              );
              return {
                projectId: project.id,
                projectName: project.name,
                projectStatus: project.status,
                updatedAt: project.updated_at.toISOString(),
                health,
              };
            }),
          ),
        ]);

        res.status(200).json({
          source: 'fastapi-analytics',
          organizationId: orgId,
          tasksTruncated: found.tasks.length > MAX_ANALYTICS_TASKS,
          projectsTruncated: found.projects.length > MAX_ANALYTICS_PROJECTS,
          deliverySummary,
          workload,
          projectHealth,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
