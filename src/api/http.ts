import type { IncomingMessage, ServerResponse } from "node:http";
import { Problem, invalid } from "../errors.js";
import { fingerprint } from "../input.js";

const MAX_BODY = 64 * 1024;
const MAX_DEPTH = 24;

function checkDepth(body: unknown, depth = 0): void {
  if (typeof body === "number" && !Number.isFinite(body)) {
    invalid("JSON 数字不在支持范围内");
  }
  if (body === null || typeof body !== "object") {
    return;
  }
  if (depth >= MAX_DEPTH) {
    invalid("JSON 嵌套过深");
  }
  for (const value of Object.values(body)) {
    checkDepth(value, depth + 1);
  }
}

export async function bodyOf(request: IncomingMessage): Promise<unknown> {
  const media = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (media !== "application/json") {
    throw new Problem(415, "unsupported_media", "请提交 application/json 请求体");
  }
  const count = Number(request.headers["content-length"]);
  if (count > MAX_BODY) {
    request.resume();
    throw new Problem(413, "body_too_large", "请求体超过 64 KiB");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    total += chunk.length;
    if (total > MAX_BODY) {
      request.resume();
      throw new Problem(413, "body_too_large", "请求体超过 64 KiB");
    }
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    body = JSON.parse(raw) as unknown;
  } catch {
    throw new Problem(400, "invalid_json", "请求体需要有效的 UTF-8 JSON");
  }
  checkDepth(body);
  return body;
}

export function queryOf(url: URL): Record<string, string> {
  const query: Record<string, string> = Object.create(null);
  for (const [key, value] of url.searchParams) {
    if (Object.hasOwn(query, key)) {
      invalid("查询字段不能重复", key);
    }
    query[key] = value;
  }
  return query;
}

export function requestSignature(request: IncomingMessage, pathname: string, body: unknown) {
  const key = request.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[A-Za-z0-9._~-]{1,100}$/.test(key)) {
    throw new Problem(400, "missing_request_key", "写入操作需要有效的 Idempotency-Key");
  }
  return { key, digest: fingerprint([request.method, pathname, body]) };
}

export function reply(response: ServerResponse, status: number, body: unknown, jsonLines = false): void {
  const data = jsonLines ? Buffer.from(body as string) : Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "Content-Type": jsonLines ? "application/x-ndjson; charset=utf-8" : "application/json; charset=utf-8",
    "Content-Length": data.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(status === 401 ? { "WWW-Authenticate": "Bearer" } : {}),
    ...(status === 503 ? { "Retry-After": "1" } : {}),
  });
  response.end(data);
}

export function sendError(response: ServerResponse, error: unknown): void {
  if (response.destroyed || response.writableEnded) {
    return;
  }
  const busy = error instanceof Error && "errcode" in error
    && typeof error.errcode === "number" && [5, 6].includes(error.errcode & 0xff);
  const problem = error instanceof Problem ? error : busy
    ? new Problem(503, "store_busy", "语料库暂忙，可使用原操作编号重试")
    : new Problem(500, "internal", "处理请求时发生内部错误");
  if (problem.status === 500) {
    console.error("语料服务内部错误", error);
  }
  reply(response, problem.status, { error: problem.code, message: problem.message, details: problem.details ?? null });
}
