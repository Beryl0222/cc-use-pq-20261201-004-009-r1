import assert from "node:assert/strict";
import test from "node:test";
import { accounts, annotation, item, phrase, session, taxonomy } from "./support.js";

type Queue = { items: { itemId: string; version: number; voteCount: number }[]; next: string | null };

test("盲审隔离、一人一票、独立裁决和已决事实贯通队列", async (t) => {
  const client = await session();
  t.after(client.dispose);
  const raw = "小展厅的样品多重，收费吗？";
  const measure = annotation("measure", raw, "多重");
  const admission = annotation("admission", raw, "收费");
  await client.post("/v1/taxonomies", taxonomy);
  await client.post("/v1/questions", item("specimen", raw));
  const first = await client.vote("specimen", 1, measure, "first");
  assert.equal(first.state, "awaiting_second");
  assert.deepEqual((await client.detail("specimen", "first")).votes[0]?.annotation, measure);
  const hidden = await client.detail("specimen", "second");
  assert.equal(hidden.voteCount, 1);
  assert.deepEqual(hidden.votes, []);
  assert.equal(hidden.decision, null);
  assert.deepEqual((await client.get<Queue>("/v1/review-queue", "first")).items, []);
  assert.equal((await client.get<Queue>("/v1/review-queue", "second")).items[0]?.version, 2);
  assert.deepEqual((await client.get<Queue>("/v1/review-queue", "judge")).items, []);
  await client.reject("/v1/questions/specimen/votes", { version: 2, revision: 1, annotation: measure }, 409,
    "already_reviewed", "first");
  await client.reject("/v1/questions/specimen/decision",
    { version: 2, revision: 1, annotation: measure, note: "过早裁决" }, 409, "no_dispute", "judge");
  const second = await client.vote("specimen", 2, admission, "second");
  assert.equal(second.state, "disputed");
  const dispute = await client.detail("specimen", "judge");
  assert.deepEqual(dispute.votes.map((vote) => vote.annotation), [measure, admission]);
  assert.deepEqual((await client.get<Queue>("/v1/review-queue", "third")).items, []);
  assert.equal((await client.get<Queue>("/v1/review-queue", "judge")).items[0]?.itemId, "specimen");
  const candidate = { version: 3, revision: 1, annotation: { outcome: "exclude", reason: "ambiguous" }, note: "一句有两个目标" };
  await client.reject("/v1/questions/specimen/decision", candidate, 403, "forbidden", "first");
  await client.post("/v1/questions/specimen/decision", candidate, "judge");
  const closed = await client.detail("specimen");
  assert.equal(closed.state, "excluded");
  assert.equal(closed.decision?.method, "adjudication");
  assert.equal(closed.decision.adjudicator, "judge");
  assert.equal(closed.question.version, 4);
  assert.deepEqual(closed.votes, []);
  assert.deepEqual((await client.get<Queue>("/v1/review-queue", "judge")).items, []);
});

test("规范化证据的同票可以继承，实体变化的新稿须独立审阅", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await client.post("/v1/taxonomies", taxonomy);
  const original = "　Ａ展台的样品重多少？";
  const edited = "A展台的样品 重多少!";
  await client.post("/v1/questions", item("display", original));
  const first = annotation("measure", original, "重多少？");
  const second = annotation("measure", original, "重多少");
  await client.vote("display", 1, first, "first");
  assert.equal((await client.vote("display", 2, second, "second")).state, "included");
  assert.deepEqual((await client.detail("display")).decision?.annotation, second);
  await client.post("/v1/questions/display/revisions",
    { version: 3, taxonomy: "science", text: edited, note: "空格与标点整理", policy: "carry" });
  const carried = await client.detail("display");
  assert.equal(carried.revision.parent, 1);
  assert.equal(carried.decision?.inheritedFrom, 1);
  assert.equal(carried.decision?.method, "carry");
  assert.deepEqual(carried.decision.annotation, annotation("measure", edited, "重多少"));
  assert.equal(carried.question.version, 4);

  const draft = { version: 4, taxonomy: "science", text: "A展台的样品有多宽!", note: "换成展品宽度问法", policy: "carry" };
  await client.reject("/v1/questions/display/revisions", draft, 409, "text_changed");
  assert.equal((await client.detail("display")).question.latest, 2);
  await client.post("/v1/questions/display/revisions", { ...draft, policy: "fresh" });
  const next = await client.detail("display");
  assert.equal(next.state, "awaiting_review");
  assert.equal(next.decision, null);
  assert.equal(next.question.version, 5);
  await client.reject("/v1/questions/display/votes", { version: 5, revision: 2, annotation: second }, 409, "stale_revision", "first");
  const history = await client.get<{ items: { number: number }[]; next: number }>("/v1/questions/display/revisions?limit=2");
  assert.deepEqual(history.items.map((row) => row.number), [1, 2]);
  assert.equal(history.next, 2);
  const last = await client.get<{ items: { number: number }[]; next: null }>("/v1/questions/display/revisions?after=2");
  assert.deepEqual(last.items.map((row) => row.number), [3]);
  assert.equal(last.next, null);
  assert.equal((await client.detail("display", "editor", 1)).decision?.method, "agreement");
});

test("修订对读及候选检查返回原文差异，不改变审校", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await client.post("/v1/taxonomies", taxonomy);
  const raw = "请问展柜里摆放的样品重量是多少？";
  const updated = "请问展柜中摆放的样品重量是多少？";
  await client.agree("artifact", "measure", raw, "重量");
  const result = await client.post<{
    normalized: string;
    total: number;
    items: { itemId: string; signal: { kind: string }; shared: { queryQuote: string }[] }[];
  }>("/v1/variant-preview", { text: updated, taxonomy: "science" }, "editor", 200);
  assert.equal(result.normalized, "请问展柜中摆放的样品重量是多少");
  assert.equal(result.total, 1);
  assert.equal(result.items[0]?.signal.kind, "near");
  assert.equal(result.items[0]?.shared[0]?.queryQuote, "请问展柜");
  await client.post("/v1/questions/artifact/revisions",
    { version: 3, text: updated, taxonomy: "science", policy: "fresh", note: "修订位置用语" });
  const diff = await client.get<{
    change: { before: string; after: string };
    sameNormalizedText: boolean;
    previousEvidence: { source: { quote: string }; intactAt: { start: number; end: number } }[];
  }>("/v1/questions/artifact/comparison?from=1&to=2");
  assert.deepEqual([diff.change.before, diff.change.after], ["里", "中"]);
  assert.equal(diff.sameNormalizedText, false);
  assert.equal(diff.previousEvidence[0]?.source.quote, "重量");
  const spot = diff.previousEvidence[0]?.intactAt;
  assert.ok(spot);
  assert.equal(updated.slice(spot.start, spot.end), "重量");
  assert.equal((await client.detail("artifact")).state, "awaiting_review");
});

test("审批写入竞争、失败键重用和重启后重放保持一次状态变化", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await client.post("/v1/taxonomies", taxonomy);
  const raw = "请问样品到底多重？";
  const intake = item("concurrent", raw);
  const unusedKey = "failed-create";
  const failed = await client.raw("/v1/questions", "editor", { ...intake, taxonomy: "missing" }, unusedKey);
  assert.equal(failed.status, 404);
  const created = await client.raw("/v1/questions", "editor", intake, unusedKey);
  assert.equal(created.status, 201);
  assert.equal(created.headers.get("idempotency-replayed"), "false");

  const body = { version: 1, revision: 1, annotation: annotation("measure", raw, "多重") };
  const path = "/v1/questions/concurrent/votes";
  const racers = await Promise.all([
    client.raw(path, "first", body, "first-race"),
    client.raw(path, "first", body, "first-race"),
    client.raw(path, "second", body, "second-race"),
  ]);
  assert.equal(racers.filter((response) => response.status === 409).length >= 1, true);
  const current = await client.detail("concurrent", "judge");
  assert.equal(current.voteCount, 1);
  assert.equal(current.question.version, 2);
  const winner = (await client.detail("concurrent", "first")).votes.length === 1 ? "first" : "second";
  const key = winner === "first" ? "first-race" : "second-race";
  await client.close();
  await client.open();
  const replay = await client.raw(path, winner, { annotation: body.annotation, revision: 1, version: 1 }, key);
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  const incompatible = await client.raw(path, winner, { ...body, version: 2 }, key);
  assert.equal(incompatible.status, 409);
  assert.equal((await incompatible.json() as { error: string }).error, "request_reused");
  const other = winner === "first" ? "second" : "first";
  await client.vote("concurrent", 2, body.annotation, other);
  assert.equal((await client.detail("concurrent")).state, "included");
});

test("规范版本、输入资源边界与操作角色通过真实 HTTP 区分", async (t) => {
  const client = await session();
  t.after(client.dispose);
  const url = client.base + "/v1/taxonomies";
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await client.raw("/v1/taxonomies", "reader")).status, 403);
  const headers = { Authorization: `Bearer ${accounts.editor.key}`, "Content-Type": "application/json", "Idempotency-Key": "raw" };
  const unencoded = await fetch(url, { method: "POST", headers, body: Buffer.from([0x80]) });
  assert.equal(unencoded.status, 400);
  const large = await fetch(url, { method: "POST", headers, body: JSON.stringify("馆".repeat(25000)) });
  assert.equal(large.status, 413);
  const nesting = await fetch(url, { method: "POST", headers, body: "[".repeat(26) + "0" + "]".repeat(26) });
  assert.equal(nesting.status, 422);
  const missingKey = await fetch(url, { method: "POST", headers: { Authorization: headers.Authorization, "Content-Type": "application/json" }, body: JSON.stringify(taxonomy) });
  assert.equal(missingKey.status, 400);
  await client.post("/v1/taxonomies", taxonomy);
  await client.post("/v1/taxonomies", { ...taxonomy, id: "science-next" });
  await client.reject("/v1/taxonomies", taxonomy, 409, "taxonomy_exists");
  assert.equal((await client.raw("/v1/taxonomies?limit=1&limit=2")).status, 422);
  assert.equal((await client.raw("/v1/taxonomies?limit=1e1")).status, 422);
  const raw = "远端展柜里的样品有多大";
  await client.agree("migrating", "measure", raw, "多大");
  const change = { taxonomy: "science-next", text: raw, note: "改用新规范", version: 3, policy: "carry" };
  await client.reject("/v1/questions/migrating/revisions", change, 409, "taxonomy_changed");
  await client.post("/v1/questions/migrating/revisions", { ...change, policy: "fresh" });
  const next = await client.detail("migrating", "first");
  assert.equal(next.revision.taxonomy, "science-next");
  assert.equal(next.voteCount, 0);
  assert.equal((await client.get<Queue>("/v1/review-queue?taxonomy=science-next", "first")).items[0]?.itemId, "migrating");
  assert.equal((await client.get<Queue>("/v1/review-queue?taxonomy=science", "first")).items.length, 0);
  const incorrect = { outcome: "include", intent: "admission", spans: [phrase(raw, "样品", "subject")] };
  await client.reject("/v1/questions/migrating/votes", { version: 4, revision: 2, annotation: incorrect }, 422, "invalid_input", "first");
  assert.equal((await client.detail("migrating")).question.version, 4);
});
