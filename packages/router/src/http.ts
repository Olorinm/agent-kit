import { Readable } from "node:stream";
export class ChannelHttpError extends Error {
  constructor(readonly status: number, readonly code: string, readonly nativeError?: unknown, readonly retryAfter?: string) { super(code); }
}

/** Configured service endpoints only; credentials are never followed across redirects. */
export class ServiceHttp {
  constructor(readonly baseUrl: string, readonly token: string, private readonly fetchImpl: typeof fetch = fetch) {
    const url = new URL(baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("invalid_service_url");
  }
  async request(path: string, options: { body?: unknown; upload?: { body: Readable; size: number }; download?: boolean; headers?: HeadersInit; signal?: AbortSignal } = {}): Promise<any> {
    const headers = new Headers(options.headers);
    headers.set("authorization", `Bearer ${this.token}`); headers.set("content-type", "application/json");
    if (options.upload) {
      headers.set("content-type","application/octet-stream");
      headers.set("content-length",String(options.upload.size));
    }
    const timeout = AbortSignal.timeout(options.upload || options.download ? 3600_000 : 30_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const response = await this.fetchImpl(`${this.baseUrl.replace(/\/$/, "")}${path}`, {
      method: options.upload ? "PUT" : options.body === undefined ? "GET" : "POST", headers, redirect: "error",
      signal,
      ...(options.upload ? { body: options.upload.body as unknown as BodyInit, duplex: "half" }
        : options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    if (options.download && response.ok) {
      const size = Number(response.headers.get("content-length") ?? NaN);
      if (!response.body || !Number.isSafeInteger(size) || size < 0 || size > 256 * 1024 ** 2) {
        await response.body?.cancel();
        throw new ChannelHttpError(413,"invalid_attachment_size");
      }
      return {size, body:Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>)};
    }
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
