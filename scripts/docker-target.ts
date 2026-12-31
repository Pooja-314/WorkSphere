import { spawnSync } from 'node:child_process';

/**
 * Finds out which Docker engine a command would reach, and refuses all but the local one.
 * Docker can be aimed at another computer by DOCKER_HOST, DOCKER_CONTEXT or `docker context use`,
 * and none of them is visible in the command itself.
 */
export interface DockerResult {
  status: number | null;
  stdout: string;
}
export type DockerCli = (args: string[]) => DockerResult;

/** Settings that choose an engine or an image builder. The verified context replaces them. */
const TARGET_SETTINGS = new Set([
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_TLS',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
  'BUILDX_BUILDER',
  'BUILDKIT_HOST',
]);

export function withoutDockerTarget(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !TARGET_SETTINGS.has(key.toUpperCase())),
  );
}

const setting = (env: NodeJS.ProcessEnv, name: string): string =>
  Object.entries(env)
    .find(([key]) => key.toUpperCase() === name)?.[1]
    ?.trim() ?? '';

/** The dot means this computer. `npipe:////server/pipe/...` would be another one. */
const LOCAL_PIPE = 'npipe:////./pipe/';
const LOCAL_SOCKET = 'unix:///';

/** Compares plain text on purpose: a pattern full of escaped slashes is easy to misread. */
export function isLocalEndpoint(endpoint: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') {
    return endpoint.startsWith(LOCAL_PIPE) && /^[\w.-]+$/.test(endpoint.slice(LOCAL_PIPE.length));
  }
  return endpoint.startsWith(LOCAL_SOCKET) && /^\S+$/.test(endpoint.slice(LOCAL_SOCKET.length));
}

export const runDocker: DockerCli = (args) => {
  const { status, stdout } = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout: 20_000,
    env: withoutDockerTarget(process.env),
  });
  return { status, stdout: stdout ?? '' };
};

function parseJson(result: DockerResult): unknown {
  if (result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

/**
 * Returns the name of the verified context, or throws. Use that name for every later command, so
 * that switching contexts in between cannot redirect it. Only reads; changes nothing.
 */
export function verifyDockerTarget(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  docker: DockerCli = runDocker,
): string {
  const refuse = (reason: string): never => {
    throw new Error(`REFUSED: ${reason} Nothing was changed.`);
  };

  if (setting(env, 'DOCKER_HOST')) {
    refuse(
      'DOCKER_HOST is set, so Docker may point to another computer. Docker Desktop does not need ' +
        'it. In PowerShell: Remove-Item Env:DOCKER_HOST.',
    );
  }

  const active = docker(['context', 'show']);
  const context =
    setting(env, 'DOCKER_CONTEXT') || (active.status === 0 ? active.stdout.trim() : '');
  if (!/^[A-Za-z0-9][\w.+-]*$/.test(context)) refuse('the active Docker context is unknown.');

  const endpoint = parseJson(
    docker(['context', 'inspect', context, '--format', '{{json .Endpoints.docker.Host}}']),
  );
  if (typeof endpoint !== 'string') {
    return refuse(`the Docker context "${context}" could not be read.`);
  }
  if (!isLocalEndpoint(endpoint, platform)) {
    refuse(
      `the Docker context "${context}" does not point to this computer. ` +
        'For Docker Desktop: docker context use desktop-linux.',
    );
  }

  // A local pipe can still lead to a different engine, so the engine has to identify itself
  const engine = parseJson(
    docker([
      ...['--context', context, 'info', '--format'],
      '{"os":{{json .OperatingSystem}},"type":{{json .OSType}}}',
    ]),
  ) as { os?: string; type?: string } | null;
  if (!engine?.os) {
    return refuse(`the engine of context "${context}" did not answer. Is Docker Desktop running?`);
  }
  if (engine.type !== 'linux') refuse('Docker is set to Windows containers; Linux is needed.');

  // GitHub's own runners are Linux machines without Docker Desktop, deleted after each job
  const githubRunner =
    platform === 'linux' &&
    setting(env, 'GITHUB_ACTIONS') === 'true' &&
    setting(env, 'RUNNER_ENVIRONMENT') === 'github-hosted' &&
    endpoint === 'unix:///var/run/docker.sock';
  if (engine.os !== 'Docker Desktop' && !githubRunner) {
    refuse(`the engine of context "${context}" is not Docker Desktop.`);
  }
  return context;
}
