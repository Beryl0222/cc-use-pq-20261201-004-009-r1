import { createHash } from "node:crypto";
import { Problem } from "../errors.js";
import type { CorpusRow, Manifest } from "./plan.js";
import type { Partition } from "./split.js";

export interface PayloadReceipt {
  sha256: string;
  bytes: number;
}

export function packRows(rows: readonly CorpusRow[]): { text: string; receipt: PayloadReceipt } {
  const text = rows.map((row) => JSON.stringify(row) + "\n").join("");
  return {
    text,
    receipt: { sha256: createHash("sha256").update(text, "utf8").digest("hex"), bytes: Buffer.byteLength(text, "utf8") },
  };
}

export function packPartition(rows: readonly CorpusRow[], manifest: Manifest, partition: Partition): string {
  const { text, receipt } = packRows(rows);
  const expected = manifest.exports[partition];
  if (receipt.bytes !== expected.bytes || receipt.sha256 !== expected.sha256 || rows.length !== manifest.counts[partition]) {
    throw new Problem(503, "payload_unavailable", "发行文件与清单核对失败，暂时无法提供下载");
  }
  return text;
}
