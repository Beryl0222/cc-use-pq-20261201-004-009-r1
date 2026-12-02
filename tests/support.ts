import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { localRequest } from "../src/api/client.js";
import { createCorpusServer } from "../src/api/server.js";
import type { Question, Revision } from "../src/editing/question.js";
import type { Decision, ReviewState, Vote } from "../src/editing/review.js";
import type { Annotation, Taxonomy, Span, SpanKind } from "../src/editing/taxonomy.js";
import type { CorpusRow, Manifest, Plan } from "../src/publication/plan.js";
import type { RoundView } from "../src/publication/rounds.js";

export const taxonomy: Taxonomy = {
  id: "science",
  name: "合成科普问句",
  intents: [
    { id: "measure", name: "展出量", description: "询问陈列样品或展区的测量数值", required: ["requested"], permitted: ["subject", "requested", "qualifier"] },
    { id: "admission", name: "入馆方式", description: "询问预约、购票或入口", required: ["requested"], permitted: ["subject", "requested", "qualifier"] },
  ],
};
export const policy = { taxonomy: "science", holdoutPercent: 40, minPerIntent: 1, seed: "winter" };
export const accounts = {
  editor: { id: "editor", role: "editor", key: randomUUID() },
  first: { id: "first", role: "reviewer", key: randomUUID() },
  second: { id: "second", role: "reviewer", key: randomUUID() },
  third: { id: "third", role: "reviewer", key: randomUUID() },
  judge: { id: "judge", role: "adjudicator", key: randomUUID() },
  publisher: { id: "publisher", role: "publisher", key: randomUUID() },
  reader: { id: "reader", role: "reader", key: randomUUID() },
};
export type Who = keyof typeof accounts;

export interface Detail {
  question: Question;
  revision: Revision;
  boundaries: number[];
  state: ReviewState;
  votes: Vote[];
  voteCount: number;
  decision: Decision | null;
  withdrawal: { reason: string } | null;
}

export interface Edition {
  id: string;
  fingerprint: string;
  manifest: Manifest;
  downloadable: boolean;
  withdrawnMembers: number;
}

export function phrase(text: string, quote: string, kind: SpanKind = "requested", startAt = 0): Span {
  const start = text.indexOf(quote, startAt);
  assert.ok(start >= 0, `问句中找不到测试片段 ${quote}`);
  return { start, end: start + quote.length, kind, quote };
}

export function annotation(intent: string, text: string, quote: string): Annotation {
  return { outcome: "include", intent, spans: [phrase(text, quote)] };
}

export function item(id: string, text: string, family = id, taxonomy = "science") {
  return { id, family, channel: "desk", batch: "day-one", taxonomy, text, note: "本地合成问句" };
}

export async function session() {
  const dir = await mkdtemp(join(tmpdir(), "science-corpus-"));
  const database = join(dir, "corpus.sqlite");
  let server: Server | undefined;
  let base = "";

  async function open(): Promise<void> {
    const running = createCorpusServer({
      database,
      accounts: Object.values(accounts),
      clock: () => "2026-12-01T08:00:00.000Z",
    });
    await new Promise<void>((resolve, reject) => {
      running.once("error", reject);
      running.listen(0, "127.0.0.1", resolve);
    });
    const bound = running.address();
    assert.ok(bound && typeof bound !== "string");
    base = `http://127.0.0.1:${bound.port}`;
    server = running;
  }

  async function close(): Promise<void> {
    const running = server;
    if (running) {
      await new Promise<void>((resolve, reject) => {
        running.close((error) => error ? reject(error) : resolve());
        running.closeAllConnections();
      });
      server = undefined;
    }
  }

  async function raw(path: string, who: Who = "editor", data?: unknown, requestKey?: string) {
    return localRequest(base, path, { data, key: accounts[who].key, requestKey });
  }

  async function get<T>(path: string, who: Who = "editor"): Promise<T> {
    const response = await raw(path, who);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<T>;
  }

  async function post<T>(path: string, body: unknown, who: Who = "editor", status = 201): Promise<T> {
    const response = await raw(path, who, body);
    assert.equal(response.status, status, await response.clone().text());
    return response.json() as Promise<T>;
  }

  async function reject(path: string, body: unknown, status: number, code: string, who: Who = "editor") {
    const response = await raw(path, who, body);
    assert.equal(response.status, status, await response.clone().text());
    const problem = await response.json() as { error: string; details: unknown };
    assert.equal(problem.error, code);
    return problem.details;
  }

  async function detail(itemId: string, who: Who = "editor", revision?: number) {
    return get<Detail>(`/v1/questions/${itemId}${revision ? "?revision=" + revision : ""}`, who);
  }

  async function vote(itemId: string, version: number, annotation: Annotation, who: Who, revision = 1) {
    return post<{ state: ReviewState; version: number }>(`/v1/questions/${itemId}/votes`, { version, revision, annotation }, who);
  }

  async function agree(itemId: string, intent: string, text: string, quote: string, family = itemId, schema = "science") {
    await post("/v1/questions", item(itemId, text, family, schema));
    const label = annotation(intent, text, quote);
    await vote(itemId, 1, label, "first");
    await vote(itemId, 2, label, "second");
  }

  async function preview(options = policy) {
    return post<Pick<Plan, "manifest" | "blocks" | "fingerprint"> & { ready: boolean }>(
      "/v1/release-plans", options, "publisher", 200,
    );
  }

  async function rows(edition: string, partition: "train" | "holdout") {
    const response = await raw(`/v1/releases/${edition}/rows?partition=${partition}`, "reader");
    assert.equal(response.status, 200, await response.clone().text());
    const text = await response.text();
    const rows = text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as CorpusRow);
    return { rows, text, contentType: response.headers.get("content-type") };
  }

  async function registerRecipient(id: string, name = `团队-${id}`) {
    return post<{ id: string; name: string }>("/v1/recipients", { id, name }, "publisher");
  }

  async function startRound(
    recipient: string,
    id: string,
    options: { budget?: { maxNodes: number; maxMillis: number } } = {},
  ) {
    return post<RoundView>("/v1/release-rounds", {
      id, recipient, policy, ...(options.budget ? { budget: options.budget } : {}),
    }, "publisher");
  }

  async function round(id: string, who: Who = "publisher") {
    return get<RoundView>(`/v1/release-rounds/${id}`, who);
  }

  async function advanceRound(id: string, budget?: { maxNodes: number; maxMillis: number }) {
    return post<RoundView>(`/v1/release-rounds/${id}/advance`, budget ?? {}, "publisher", 200);
  }

  async function refreshRound(id: string) {
    return post<RoundView>(`/v1/release-rounds/${id}/refresh`, {}, "publisher", 200);
  }

  async function issueRound(id: string, releaseId: string) {
    return post<{ release: Edition; allocation: Record<string, string>; coverage: unknown[]; status: string }>(
      `/v1/release-rounds/${id}/issue`, { releaseId }, "publisher");
  }

  async function claim(release: string, recipient: string) {
    return post<{ credential: string; replayed: boolean; claimedAt: string }>(
      "/v1/release-claims", { release, recipient }, "publisher");
  }

  async function exposure(recipient: string, who: Who = "publisher") {
    return get<{ recipient: string; items: string[]; content: string[]; relations: string[] }>(
      `/v1/recipients/${recipient}/exposure`, who);
  }

  await open();
  return {
    database,
    get base() { return base; },
    close,
    open,
    raw,
    get,
    post,
    reject,
    detail,
    vote,
    agree,
    preview,
    rows,
    registerRecipient,
    startRound,
    round,
    advanceRound,
    refreshRound,
    issueRound,
    claim,
    exposure,
    async dispose() {
      await close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
