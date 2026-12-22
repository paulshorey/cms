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
export async function request<T>(
  path: string,
  account?: string,
  body?: unknown,
  signal?: AbortSignal,
  method?: string,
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
    },
    body:
      body === undefined ? undefined : multipart ? body : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const data = await response.json();
  if (!response.ok)
    throw new HttpError(
      response.status,
      data.code,
      data.current,
      Number(response.headers.get("Retry-After")) * 1000,
    );
  return data;
}
export const uuid = () => crypto.randomUUID() as string;
export async function digest(file: Blob) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", await file.arrayBuffer()),
  );
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
