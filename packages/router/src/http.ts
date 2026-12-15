export class ChannelHttpError extends Error {
  constructor(readonly status: number, readonly code: string, readonly nativeError?: unknown, readonly retryAfter?: string) { super(code); }
}

/** Configured service endpoints only; credentials are never followed across redirects. */
export class ServiceHttp {
  constructor(readonly baseUrl: string, readonly token: string, private readonly fetchImpl: typeof fetch = fetch) {
    const url = new URL(baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("invalid_service_url");
  }
  async request(path: string, options: { body?: unknown; headers?: HeadersInit; signal?: AbortSignal } = {}): Promise<any> {
    const headers = new Headers(options.headers);
    headers.set("authorization", `Bearer ${this.token}`); headers.set("content-type", "application/json");
    const timeout = AbortSignal.timeout(30_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const response = await this.fetchImpl(`${this.baseUrl.replace(/\/$/, "")}${path}`, {
      method: options.body === undefined ? "GET" : "POST", headers, redirect: "error",
      signal,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const value = await response.json().catch(() => { signal.throwIfAborted(); return null; }) as Record<string, unknown> | null;
    if (!response.ok) {
      const nested = value?.error && typeof value.error === "object" ? value.error as Record<string, unknown> : undefined;
      const code = typeof value?.error === "string" ? value.error : typeof value?.code === "string" ? value.code :
        typeof nested?.code === "string" ? nested.code : `http_${response.status}`;
      const retryAfter = response.status === 429 ? response.headers?.get("retry-after") : undefined;
      throw new ChannelHttpError(response.status, code, value?.nativeError, retryAfter ?? undefined);
    }
    if (!value) throw new Error("invalid_service_response");
    return value;
  }
}
