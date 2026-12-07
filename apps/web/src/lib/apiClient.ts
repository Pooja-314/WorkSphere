import type { ApiErrorPayload } from '@worksphere/shared-types';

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
  headers?: Record<string, string>;
  signal?: AbortSignal;
  skipAuthRefresh?: boolean;
}

export interface ApiResponseMeta {
  requestId: string | null;
  status: number;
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
  private refreshInFlight: Promise<string | null> | null = null;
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
   * Public single-flight refresh helper shared by REST and SSE clients so
   * concurrent 401 responses invoke `/auth/refresh` at most once.
   */
  public async refreshAccessToken(): Promise<string | null> {
    const refreshedToken = await this.tryRefreshAccessToken();
    if (!refreshedToken) {
      this.accessToken = null;
      this.onUnauthorizedCallback?.();
    }
    return refreshedToken;
  }

  public async request<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const response = await this.executeFetch(normalizedPath, options);

    if (
      response.status === 401 &&
      !options.skipAuthRefresh &&
      !NO_REFRESH_PATHS.has(normalizedPath)
    ) {
      const refreshedToken = await this.tryRefreshAccessToken();
      if (refreshedToken) {
        const retryResponse = await this.executeFetch(normalizedPath, {
          ...options,
          skipAuthRefresh: true,
        });
        return this.parseResponse<T>(retryResponse);
      }
      this.accessToken = null;
      this.onUnauthorizedCallback?.();
    }

    return this.parseResponse<T>(response);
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

    const res = await fetch(`${this.baseUrl}${path}`, {
      method: options.method ?? 'GET',
      credentials: 'include',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });

    const headerRequestId = res.headers.get('X-Request-Id');
    if (headerRequestId) {
      this.lastRequestId = headerRequestId;
    }

    return res;
  }

  private async tryRefreshAccessToken(): Promise<string | null> {
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    this.refreshInFlight = (async () => {
      try {
        const res = await fetch(`${this.baseUrl}/auth/refresh`, {
          method: 'POST',
          credentials: 'include',
          headers: { Accept: 'application/json' },
        });
        const headerRequestId = res.headers.get('X-Request-Id');
        if (headerRequestId) {
          this.lastRequestId = headerRequestId;
        }
        if (!res.ok) {
          return null;
        }
        const data = (await res.json()) as { accessToken?: string };
        if (typeof data.accessToken === 'string' && data.accessToken.length > 0) {
          this.accessToken = data.accessToken;
          return data.accessToken;
        }
        return null;
      } catch {
        return null;
      } finally {
        this.refreshInFlight = null;
      }
    })();

    return this.refreshInFlight;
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
