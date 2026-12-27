import type { Detail } from "@cms/core/model";
export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    public current?: Detail,
    public delay = 0,
  ) {
    super(code);
  }
}
export function isDefinitePreCommitReject(
  error: unknown,
  ...excludedCodes: string[]
): error is HttpError {
  return (
    error instanceof HttpError &&
    error.status < 500 &&
    error.code !== "request_error" &&
    !excludedCodes.includes(error.code)
  );
}
export function isSessionAuthFailure(error: unknown): error is HttpError {
  return (
    error instanceof HttpError &&
    ((error.status === 401 && error.code !== "invalid_current_password") ||
      error.code === "wrong_account")
  );
}
export function rateLimitMessage(error: HttpError, noun = "attempts") {
  const secs = error.delay ? Math.max(1, Math.ceil(error.delay / 1000)) : 0;
  return secs
    ? `Too many ${noun}. Wait ${secs}s and try again.`
    : `Too many ${noun}. Wait a moment and try again.`;
}
export async function request<T>(
  path: string,
  account?: string,
  body?: unknown,
  signal?: AbortSignal,
  method?: string,
  extraHeaders?: Record<string, string>,
): Promise<T> {
  const multipart = body instanceof FormData || body instanceof Blob;
  const timeout = AbortSignal.timeout(multipart ? 180000 : 20000);
  const response = await fetch("/api/v1" + path, {
    method: method ?? (body !== undefined ? "POST" : "GET"),
    cache: "no-store",
    headers: {
      "X-CMS": "1",
      ...(account ? { "X-Expected-Account-Id": account } : {}),
      ...(body !== undefined && !multipart
        ? { "Content-Type": "application/json" }
        : {}),
      ...extraHeaders,
    },
    body:
      body === undefined ? undefined : multipart ? body : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await response.text();
  let parsed: unknown;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (response.ok) throw new SyntaxError("Invalid JSON response");
    }
  }
  if (!response.ok) {
    const data =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    throw new HttpError(
      response.status,
      typeof data.code === "string"
        ? data.code
        : response.status >= 500
          ? "server_error"
          : "request_error",
      data.current as Detail | undefined,
      Number(response.headers.get("Retry-After")) * 1000,
    );
  }
  return parsed as T;
}
export function sendKeepalive(path: string, account: string, body: unknown) {
  try {
    void fetch("/api/v1" + path, {
      method: "POST",
      keepalive: true,
      cache: "no-store",
      headers: {
        "X-CMS": "1",
        "X-Expected-Account-Id": account,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }).catch(() => {});
  } catch {
    // Ignore unload transport failures.
  }
}
export const uuid = () => crypto.randomUUID() as string;
export async function digest(file: Blob) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", await file.arrayBuffer()),
  );
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
