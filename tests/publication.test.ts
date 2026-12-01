import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { allocate } from "../src/publication/split.js";
import { createPlan, MAX_CANDIDATES } from "../src/publication/plan.js";
import type { Issuance } from "../src/storage/corpus.js";
import type { Candidate } from "../src/publication/groups.js";
import { annotation, item, policy, session, taxonomy, type Edition } from "./support.js";

const initial = "请问展柜里摆放的样品重量是多少？";
const near = "请问展柜中摆放的样品重量是多少？";
const precise = "小展台放的矿石有多少毫克";
const wide = "最大的那块陨石有多少克";
const admission = "到展厅之前还要预约吗";
const admission2 = "只有南门能买入馆票吗";

async function populate(client: Awaited<ReturnType<typeof session>>) {
  await client.post("/v1/taxonomies", taxonomy);
  await client.agree("amber", "measure", initial, "重量");
  await client.agree("amber-copy", "measure", initial.replace("？", "!"), "重量");
  await client.post("/v1/questions", item("bridge", near, "walkin"));
  const rejected = { outcome: "exclude", reason: "ambiguous" } as const;
  await client.vote("bridge", 1, rejected, "first");
  await client.vote("bridge", 2, rejected, "second");
  await client.agree("paraphrase", "measure", precise, "多少毫克", "walkin");
  await client.agree("meteorite", "measure", wide, "多少克");
  await client.agree("reserve", "admission", admission, "预约");
  await client.agree("gate", "admission", admission2, "买入馆票");
}

test("规整重样、近重及排除桥接共同限制整个分组，发行哈希对应真实文件", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await populate(client);
  const first = await client.preview();
  assert.deepEqual(first.blocks, []);
  assert.equal(first.ready, true);
  const group = first.manifest.groups.find((row) => row.members.includes("amber"));
  assert.deepEqual(group?.members, ["amber", "amber-copy", "bridge", "paraphrase"]);
  assert.deepEqual(group.duplicates, [{ itemId: "amber-copy", representedBy: "amber" }]);
  assert.deepEqual(new Set(group.links.map((link) => link.reason)), new Set(["family", "near", "canonical"]));
  assert.equal(first.manifest.excluded, 1);
  assert.equal(first.manifest.exactDuplicates, 1);
  assert.equal(first.manifest.coverage.find((row) => row.intent === "measure")?.total, 3);
  assert.equal(first.manifest.coverage.find((row) => row.intent === "measure")?.components, 2);
  const second = await client.preview();
  assert.deepEqual(second, first);
  const edition = await client.post<Edition>("/v1/releases", { id: "edition", policy, fingerprint: first.fingerprint }, "publisher");
  assert.equal(edition.downloadable, true);

  const alias = await client.get<{ items: Issuance[]; next: string | null }>("/v1/questions/amber-copy/issuances");
  assert.deepEqual(alias.items.map(({ release, revision, status, representedBy }) =>
    ({ release, revision, status, representedBy })), [
    { release: "edition", revision: 1, status: "represented", representedBy: "amber" },
  ]);
  const bridge = await client.get<{ items: Issuance[] }>("/v1/questions/bridge/issuances");
  assert.equal(bridge.items[0]?.status, "excluded");
  assert.equal(await client.raw("/v1/questions/amber/issuances", "reader").then((res) => res.status), 403);
  const one = await client.rows(edition.id, "train");
  const two = await client.rows(edition.id, "holdout");
  assert.match(one.contentType ?? "", /^application\/x-ndjson/);
  assert.deepEqual([...one.rows, ...two.rows].map((row) => row.itemId).sort(),
    ["amber", "gate", "meteorite", "paraphrase", "reserve"]);
  for (const [partition, file] of [["train", one], ["holdout", two]] as const) {
    assert.equal(file.rows.length, edition.manifest.counts[partition]);
    assert.ok(file.text.endsWith("\n"));
    assert.deepEqual(edition.manifest.exports[partition], {
      sha256: createHash("sha256").update(file.text).digest("hex"),
      bytes: Buffer.byteLength(file.text),
    });
    assert.ok(file.rows.every((row) => row.partition === partition));
    for (const row of file.rows) {
      assert.ok(row.spans.every((span) => row.text.slice(span.start, span.end) === span.quote));
    }
  }
  const assigned = [...one.rows, ...two.rows].filter((row) => row.group === group.id);
  assert.deepEqual(assigned.map((row) => row.itemId), ["amber", "paraphrase"]);
  assert.ok(assigned.every((row) => row.partition === group.partition));
});

test("修订使预检过期，旧发行保持原文，撤回后只保留旧清单并可另行发行", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await populate(client);
  const original = await client.preview();
  const command = { id: "summer", fingerprint: original.fingerprint, policy };
  const first = await client.raw("/v1/releases", "publisher", command, "issuance");
  assert.equal(first.status, 201);
  const edition = await first.json() as Edition;
  const partition = edition.manifest.groups.find((group) => group.members.includes("amber"))?.partition;
  assert.ok(partition);
  const before = await client.rows("summer", partition);
  const revised = initial.replace("？", "!");
  await client.post("/v1/questions/amber/revisions", {
    text: revised, taxonomy: "science", version: 3, policy: "carry", note: "只修正标点",
  });
  const oldPlan = { id: "old-plan", policy, fingerprint: original.fingerprint };
  await client.reject("/v1/releases", oldPlan, 409, "stale_plan", "publisher");
  const current = await client.preview();
  assert.notEqual(current.fingerprint, original.fingerprint);
  assert.equal((await client.rows("summer", partition)).text, before.text);
  await client.close();
  await client.open();
  const replay = await client.raw("/v1/releases", "publisher", command, "issuance");
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.equal((await replay.json() as Edition).fingerprint, edition.fingerprint);

  await client.post("/v1/questions/bridge/withdrawal", { version: 3, reason: "来源不再可用" });
  assert.equal((await client.get<Edition>("/v1/releases/summer", "reader")).downloadable, true);
  await client.post("/v1/questions/amber/withdrawal", { version: 4, reason: "代表问句须撤回" });
  const withheld = await client.get<Edition>("/v1/releases/summer", "reader");
  assert.equal(withheld.downloadable, false);
  assert.equal(withheld.withdrawnMembers, 1);
  assert.deepEqual(withheld.manifest, edition.manifest);
  await client.reject("/v1/releases/summer/rows?partition=" + partition, undefined, 409, "release_withheld", "reader");
  await client.reject("/v1/questions/amber/votes",
    { version: 5, revision: 2, annotation: annotation("measure", revised, "重量") }, 409, "withdrawn", "first");
  const replacement = await client.preview();
  assert.equal(replacement.ready, true);
  assert.equal(replacement.manifest.groups.find((group) => group.members.includes("amber-copy"))?.members.length, 1);
  const continued = await client.post<Edition>("/v1/releases",
    { id: "winter", policy, fingerprint: replacement.fingerprint }, "publisher");
  const fresh = (await Promise.all([client.rows(continued.id, "train"), client.rows(continued.id, "holdout")]))
    .flatMap((file) => file.rows);
  assert.ok(fresh.some((row) => row.itemId === "amber-copy"));
  const audit = await client.get<{ items: Issuance[]; next: string | null }>("/v1/questions/amber-copy/issuances?limit=1");
  assert.equal(audit.items[0]?.status, "represented");
  assert.equal(audit.next, "summer");
  const following = await client.get<{ items: Issuance[] }>("/v1/questions/amber-copy/issuances?after=summer");
  assert.equal(following.items[0]?.status, "exported");
  assert.ok(!fresh.some((row) => row.itemId === "amber"));
});

test("独立语句覆盖不足、矛盾标签及待审条目各自拦截发行", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await client.post("/v1/taxonomies", taxonomy);
  await client.agree("a", "measure", initial, "重量");
  await client.agree("b", "admission", initial.replace("？", "!"), "重量");
  await client.post("/v1/questions", item("pending", "现在还开放吗"));
  const initialPlan = await client.preview();
  assert.deepEqual(initialPlan.blocks, [
    { code: "pending_review", items: ["pending"] },
    { code: "conflicting_canonical", items: ["a", "b"] },
    { code: "intent_coverage", items: ["admission", "measure"] },
  ]);
  assert.equal(initialPlan.ready, false);
  assert.equal(initialPlan.manifest.coverage.every((row) => row.components === 1), true);
  await client.reject("/v1/releases", { id: "blocked", fingerprint: initialPlan.fingerprint, policy },
    409, "release_blocked", "publisher");
  assert.deepEqual((await client.get<{ items: unknown[] }>("/v1/releases", "reader")).items, []);

  await client.post("/v1/questions/b/withdrawal", { version: 3, reason: "误录的重复问句" });
  const next = await client.preview();
  assert.deepEqual(next.blocks.map((block) => block.code), ["pending_review", "intent_coverage"]);
  await client.reject("/v1/releases", { id: "blocked", fingerprint: initialPlan.fingerprint, policy },
    409, "stale_plan", "publisher");
});

function candidate(id: string, text: string, intent: string, family = id): Candidate {
  return {
    question: { id, family, channel: "desk", batch: "demo", author: "editor", latest: 1, version: 3, withdrawn: false },
    revision: { itemId: id, number: 1, taxonomy: "science", actor: "editor", text, note: "本地合成", parent: null, carry: false },
    decision: { method: "agreement", annotation: annotation(intent, text, text), reviewers: ["first", "second"],
      adjudicator: null, note: null, inheritedFrom: null },
  };
}

test("稳定种子、输入顺序无关与超限语料安全停发", () => {
  const data = [
    candidate("mass-a", "摆出的煤块称起来有多重", "measure"),
    candidate("mass-b", "展厅的陨石标注多少克", "measure"),
    candidate("entry-a", "周一入场可以现场排队吗", "admission"),
    candidate("entry-b", "过了闭馆时间还有侧门开放吗", "admission"),
  ];
  const result = createPlan(taxonomy, policy, data);
  assert.deepEqual(result, createPlan(taxonomy, policy, [...data].reverse()));
  assert.deepEqual(result.blocks, []);
  assert.equal(result.rows.length, 4);
  assert.ok(result.manifest.coverage.every((row) => row.train === 1 && row.holdout === 1));
  const overflow = createPlan(taxonomy, policy, Array.from({ length: MAX_CANDIDATES + 1 }, (_, index) =>
    candidate(`item-${index}`, `编号${index}矿石重多少`, "measure")));
  assert.deepEqual(overflow.blocks, [{ code: "candidate_limit", items: [] }]);
  assert.deepEqual(overflow.rows, []);
  assert.equal(overflow.manifest.counts.train + overflow.manifest.counts.holdout, 0);
  assert.deepEqual(allocate([], ["admission", "measure"], policy).deficient, ["admission", "measure"]);
});
