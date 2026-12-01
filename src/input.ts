import { createHash } from "node:crypto";
import { invalid } from "./errors.js";

export type Fields = Record<string, unknown>;

export function fields(value: unknown, required: readonly string[], optional: readonly string[] = []): Fields {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    invalid("需要 JSON 对象");
  }
  const result = value as Fields;
  for (const key of required) {
    if (!Object.hasOwn(result, key)) {
      invalid(`缺少字段 ${key}`);
    }
  }
  const allowed = new Set([...required, ...optional]);
  const extra = Object.keys(result).filter((key) => !allowed.has(key));
  if (extra.length > 0) {
    invalid("存在不受支持的字段", extra);
  }
  return result;
}

export function list(value: unknown, label: string, min: number, max: number): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    invalid(`${label}需要包含 ${min} 至 ${max} 项`);
  }
  return value;
}

export function string(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\ud800-\udfff]/u.test(value)) {
    invalid(`${label}需要非空、完整的 Unicode 文本，最多 ${max} 个 UTF-16 单元`);
  }
  return value;
}

export function labelText(value: unknown, label: string, max: number): string {
  const result = string(value, label, max);
  if (/[\p{Cc}\p{Cf}]/u.test(result)) {
    invalid(`${label}不能包含控制字符`);
  }
  return result.trim();
}

export function id(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_-]{0,47}$/.test(value)) {
    invalid(`${label}须以小写字母开头，之后可用小写字母、数字、横线或下划线`);
  }
  return value;
}

export function integer(value: unknown, label: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    invalid(`${label}须为 ${min} 至 ${max} 之间的整数`);
  }
  return value;
}

export function choice<T extends string>(value: unknown, label: string, options: readonly T[]): T {
  const item = options.find((option) => option === value);
  if (item === undefined) {
    invalid(`${label}须为 ${options.join("、")} 之一`);
  }
  return item;
}

export function unique<T>(values: readonly T[], label: string): void {
  if (new Set(values).size !== values.length) {
    invalid(`${label}中有重复项`);
  }
}

export function compare(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return "[" + value.map(stableJson).join(",") + "]";
  }
  if (value !== null && typeof value === "object") {
    const record = value as Fields;
    const ordered = Object.keys(record).sort(compare);
    return "{" + ordered.map((key) => JSON.stringify(key) + ":" + stableJson(record[key])).join(",") + "}";
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) {
    throw new TypeError("无法编码该值");
  }
  return encoded;
}

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

export function sha256(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    invalid(`${label}须为 64 位小写十六进制摘要`);
  }
  return value;
}
