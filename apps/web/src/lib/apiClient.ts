import type { ApiErrorPayload } from '@worksphere/shared-types';
import type { SafeUser } from './types';

export const DEFAULT_API_URL = 'http://localhost:4000/api/v1';

export function getApiBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_API_URL;
  return (configured && configured.trim().length > 0 ? configured : DEFAULT_API_URL).replace(
    /\/+$/,
    '',
  );
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: unknown[];
  public readonly requestId: string | null;

  constructor(params: {
    status: number;
    code: string;
    message: string;
    details?: unknown[];
    requestId?: string | null;
  }) {
    super(params.message);
    this.name = 'ApiError';
    this.status = params.status;
    this.code = params.code;
    this.details = params.details;
    this.requestId = params.requestId ?? null;
  }
}

export function isConcurrencyConflict(error: unknown): error is ApiError {
  return (
    error instanceof ApiError &&
    error.status === 409 &&
    (error.code === 'VERSION_CONFLICT' || error.code === 'OPTIMISTIC_CONCURRENCY_CONFLICT')
  );
}

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  rawBody?: BodyInit;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  skipAuthRefresh?: boolean;
}

export interface ApiResponseMeta {
  requestId: string | null;
  status: number;
}

export interface AuthSession {
  user: SafeUser;
  accessToken: string;
}

const NO_REFRESH_PATHS = new Set([
  '/auth/login',
  '/auth/register',
  '/auth/refresh',
  '/auth/logout',
]);

export class ApiClient {
  private accessToken: string | null = null;
  private lastRequestId: string | null = null;
  private refreshInFlight: Promise<AuthSession | null> | null = null;
  private onUnauthorizedCallback: (() => void) | null = null;
  private readonly baseUrl: string;

  constructor(baseUrl?: string) {
    this.baseUrl = (baseUrl ?? getApiBaseUrl()).replace(/\/+$/, '');
  }

  public setAccessToken(token: string | null): void {
    this.accessToken = token;
  }

  public getAccessToken(): string | null {
    return this.accessToken;
  }

  public getLastRequestId(): string | null {
    return this.lastRequestId;
  }

  public setOnUnauthorized(cb: (() => void) | null): void {
    this.onUnauthorizedCallback = cb;
  }

  /**
   * Renews the session from the refresh cookie. Resolves to null only when the
   * server says the session is over; a network or server failure throws, so a
   * dropped connection never signs anyone out.
   */
  public renewSession(): Promise<AuthSession | null> {
    this.refreshInFlight ??= this.withCrossTabLock(() => this.postRefresh()).finally(() => {
      this.refreshInFlight = null;
    });
    return this.refreshInFlight;
  }

  /** Shared by the SSE client, which retries by itself on a null result. */
  public async refreshAccessToken(): Promise<string | null> {
    try {
      const session = await this.renewSession();
      if (!session) {
        this.endSession();
      }
      return session?.accessToken ?? null;
    } catch {
      return null;
    }
  }

  public async request<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
    return this.parseResponse<T>(await this.fetchWithRenewal(path, options));
  }

  /** Sends a file as the raw request body. */
  public async uploadFile<T>(path: string, file: File): Promise<T> {
    return this.parseResponse<T>(
      await this.fetchWithRenewal(path, {
        method: 'POST',
        rawBody: file,
        headers: {
          'Content-Type': file.type || 'application/octet-stream',
          // Headers only carry Latin characters, so the name travels encoded
          'X-File-Name': encodeURIComponent(file.name),
        },
      }),
    );
  }

  public async downloadBlob(path: string): Promise<Blob> {
    const response = await this.fetchWithRenewal(path, { headers: { Accept: '*/*' } });
    if (!response.ok) {
      await this.parseResponse(response);
    }
    return response.blob();
  }

  private async fetchWithRenewal(path: string, options: ApiRequestOptions): Promise<Response> {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const response = await this.executeFetch(normalizedPath, options);
    if (
      response.status !== 401 ||
      options.skipAuthRefresh ||
      NO_REFRESH_PATHS.has(normalizedPath)
    ) {
      return response;
    }
    const session = await this.renewSession();
    if (session) {
      return this.executeFetch(normalizedPath, options);
    }
    this.endSession();
    return response;
  }

  private endSession(): void {
    this.accessToken = null;
    this.onUnauthorizedCallback?.();
  }

  /**
   * Refresh tokens are single use and shared by every tab. Two tabs renewing at
   * once would look like token theft and end the session, so tabs take turns.
   */
  private withCrossTabLock<T>(task: () => Promise<T>): Promise<T> {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    return locks ? (locks.request('worksphere:refresh', task) as Promise<T>) : task();
  }

  private async executeFetch(path: string, options: ApiRequestOptions): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(options.headers ?? {}),
    };

    if (options.body !== undefined && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }

    if (this.accessToken) {
      headers.Authorization = `Bearer ${this.accessToken}`;
    }

    const res = await this.send(`${this.baseUrl}${path}`, {
      method: options.method ?? 'GET',
      credentials: 'include',
      headers,
      body:
        options.rawBody ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined),
      signal: options.signal,
    });

    const headerRequestId = res.headers.get('X-Request-Id');
    if (headerRequestId) {
      this.lastRequestId = headerRequestId;
    }

    return res;
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, init);
    } catch (error) {
      if (init.signal?.aborted) {
        throw error;
      }
      throw new ApiError({
        status: 0,
        code: 'NETWORK_ERROR',
        message: 'WorkSphere could not be reached. Check your connection and try again.',
      });
    }
  }

  private async postRefresh(): Promise<AuthSession | null> {
    const response = await this.executeFetch('/auth/refresh', { method: 'POST' });
    if (response.status === 401 || response.status === 403) {
      return null;
    }
    const session = await this.parseResponse<AuthSession>(response);
    if (!session?.accessToken) {
      return null;
    }
    this.accessToken = session.accessToken;
    return session;
  }

  private async parseResponse<T>(response: Response): Promise<T> {
    const requestId = response.headers.get('X-Request-Id') ?? this.lastRequestId;

    if (response.status === 204) {
      return undefined as T;
    }

    let payload: unknown = null;
    const text = await response.text();
    if (text.length > 0) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { message: text };
      }
    }

    if (!response.ok) {
      const apiPayload = payload as Partial<ApiErrorPayload> | null;
      const errBlock = apiPayload?.error;
      throw new ApiError({
        status: response.status,
        code: errBlock?.code ?? `HTTP_${response.status}`,
        message: errBlock?.message ?? response.statusText ?? 'Request failed',
        details: errBlock?.details,
        requestId: errBlock?.requestId ?? requestId,
      });
    }

    return payload as T;
  }

  public get<T>(path: string, options?: Omit<ApiRequestOptions, 'method' | 'body'>): Promise<T> {
    return this.request<T>(path, { ...options, method: 'GET' });
  }

  public post<T>(
    path: string,
    body?: unknown,
    options?: Omit<ApiRequestOptions, 'method' | 'body'>,
  ): Promise<T> {
    return this.request<T>(path, { ...options, method: 'POST', body });
  }

  public patch<T>(
    path: string,
    body?: unknown,
    options?: Omit<ApiRequestOptions, 'method' | 'body'>,
  ): Promise<T> {
    return this.request<T>(path, { ...options, method: 'PATCH', body });
  }

  public delete<T>(path: string, options?: Omit<ApiRequestOptions, 'method' | 'body'>): Promise<T> {
    return this.request<T>(path, { ...options, method: 'DELETE' });
  }
}

export const apiClient = new ApiClient();
