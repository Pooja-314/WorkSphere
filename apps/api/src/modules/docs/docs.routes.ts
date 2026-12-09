import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';
import { NotFoundError } from '../../lib/errors.js';

export interface DocsRouterOptions {
  openApiPath?: string;
  specUrl?: string;
}

const DEFAULT_SPEC_URL = '/api/v1/openapi.yaml';

function resolveDefaultOpenApiPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, '../../../../../docs/openapi/worksphere-api.openapi.yaml'),
    path.resolve(process.cwd(), 'docs/openapi/worksphere-api.openapi.yaml'),
    path.resolve(process.cwd(), '../../docs/openapi/worksphere-api.openapi.yaml'),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0]!;
}

function buildSwaggerHtml(specUrl: string): string {
  const safeSpecUrl = specUrl.replace(/["'<>]/g, '');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>WorkSphere API Documentation (OpenAPI 3.1)</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css" />
  <style>
    html, body { margin: 0; padding: 0; background: #fafafa; font-family: system-ui, -apple-system, sans-serif; }
    .topbar { display: none; }
    .ws-banner { background: #0f172a; color: #f8fafc; padding: 14px 24px; display: flex; justify-content: space-between; align-items: center; }
    .ws-banner h1 { margin: 0; font-size: 1.1rem; font-weight: 600; }
    .ws-banner a { color: #38bdf8; text-decoration: none; font-size: 0.9rem; }
  </style>
</head>
<body>
  <header class="ws-banner">
    <h1>WorkSphere Multi-Tenant API — OpenAPI 3.1.0</h1>
    <a href="${safeSpecUrl}">Download OpenAPI YAML</a>
  </header>
  <div id="swagger-ui"></div>
  <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>
    window.addEventListener('load', function () {
      if (window.SwaggerUIBundle) {
        window.SwaggerUIBundle({
          url: '${safeSpecUrl}',
          dom_id: '#swagger-ui',
          deepLinking: true,
          persistAuthorization: true,
          displayRequestDuration: true,
          filter: true
        });
      }
    });
  </script>
</body>
</html>
`;
}

/**
 * API Documentation routes mounted under `/api/v1`:
 *   GET /api/v1/openapi.yaml  — OpenAPI 3.1.0 YAML specification
 *   GET /api/v1/docs          — Interactive Swagger UI HTML viewer
 */
export function createDocsRouter(options: DocsRouterOptions = {}): Router {
  const router = Router();
  const openApiPath = options.openApiPath ?? resolveDefaultOpenApiPath();
  const specUrl = options.specUrl ?? DEFAULT_SPEC_URL;
  const docsHtml = buildSwaggerHtml(specUrl);

  router.get(
    '/openapi.yaml',
    async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const yamlContent = await fs.readFile(openApiPath, 'utf8');
        res.status(200);
        res.setHeader('Content-Type', 'application/yaml; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.send(yamlContent);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          next(new NotFoundError('OpenAPI specification not found', 'OPENAPI_SPEC_NOT_FOUND'));
          return;
        }
        next(error);
      }
    },
  );

  router.get('/docs', (_req: Request, res: Response): void => {
    // Relax CSP strictly on the Swagger UI documentation page while keeping frame-ancestors 'none'.
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
        "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
        "img-src 'self' data: https://cdn.jsdelivr.net",
        "connect-src 'self'",
        "object-src 'none'",
        "frame-ancestors 'none'",
      ].join('; '),
    );
    res.status(200);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(docsHtml);
  });

  return router;
}
