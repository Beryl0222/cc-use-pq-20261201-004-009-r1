import { randomUUID } from "node:crypto";

interface ClientOptions {
  key: string;
  data?: unknown;
  requestKey?: string;
}

export async function localRequest(base: string, resource: string, options: ClientOptions): Promise<Response> {
  const headers = new Headers({ Authorization: `Bearer ${options.key}` });
  if (options.data === undefined) {
    return fetch(base + resource, { headers, signal: AbortSignal.timeout(10_000) });
  }
  headers.set("Content-Type", "application/json");
  headers.set("Idempotency-Key", options.requestKey ?? randomUUID());
  return fetch(base + resource, {
    method: "POST",
    headers,
    body: JSON.stringify(options.data),
    signal: AbortSignal.timeout(10_000),
  });
}
