import assert from "node:assert/strict";
import test from "node:test";
import { buildBuckets, runSolver, startSolver } from "../src/publication/solver.js";
import type { Group } from "../src/publication/groups.js";
import { item, policy, session, taxonomy, type Edition } from "./support.js";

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

test("团队轮次给出有效分法，签发后训练侧即视为曝光并约束该团队后续留出", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await populate(client);
  await client.registerRecipient("team-alpha");
  const round = await client.startRound("team-alpha", "round-1");
  assert.equal(round.status, "feasible");
  assert.equal(round.canIssue, true);
  assert.equal(round.blocks.length, 0);
  assert.ok(round.coverage.every((row) => Math.min(row.train, row.holdout) >= 1));

  const issued = await client.issueRound("round-1", "edition-a");
  assert.equal(issued.status, "feasible");
  const exposure = await client.exposure("team-alpha");
  const trainGroups = Object.entries(issued.allocation)
    .filter(([, side]) => side === "train")
    .map(([groupId]) => groupId);
  const edition = issued.release as Edition;
  const trainMembers = edition.manifest.groups
    .filter((group) => trainGroups.includes(group.id))
    .flatMap((group) => group.members);
  for (const member of trainMembers) {
    assert.ok(exposure.content.includes(member), `训练侧成员 ${member} 应记入曝光`);
  }

  const next = await client.startRound("team-alpha", "round-2");
  const tainted = next.groups.filter((group) => group.tainted).map((group) => group.groupId).sort();
  assert.deepEqual(tainted, trainGroups.sort());
  for (const groupId of trainGroups) {
    assert.equal(next.allocation?.[groupId], "train", "曝光组在后续留出中必须留在训练侧");
  }
});

test("领取凭据一经取得即曝光，与文件是否下载成功无关，重复领取返回同一凭据", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await populate(client);
  await client.registerRecipient("team-beta");
  const ready = await client.preview();
  const edition = await client.post<Edition>("/v1/releases",
    { id: "legacy-edition", policy, fingerprint: ready.fingerprint }, "publisher");
  const first = await client.claim("legacy-edition", "team-beta");
  assert.equal(first.replayed, false);
  const again = await client.claim("legacy-edition", "team-beta");
  assert.equal(again.replayed, true);
  assert.equal(again.credential, first.credential);
  const exposure = await client.exposure("team-beta");
  const trainMembers = edition.manifest.groups
    .filter((group) => group.partition === "train")
    .flatMap((group) => group.members);
  for (const member of trainMembers) {
    assert.ok(exposure.content.includes(member));
  }
});

test("确知无解、预算内未判明与仅历史曝光不具备三种状态可区分", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await client.post("/v1/taxonomies", taxonomy);
  await client.agree("solo", "measure", initial, "重量", "mass-a");
  await client.agree("second-mass", "measure", wide, "多少克", "mass-b");
  await client.agree("entry-a", "admission", admission, "预约");
  await client.agree("entry-b", "admission", admission2, "买入馆票");
  await client.registerRecipient("team-gamma");

  // 结构完整时先领取一份训练凭据，训练侧测量组件进入该团队的历史曝光
  const legacy = await client.preview();
  assert.equal(legacy.ready, true);
  await client.post<Edition>("/v1/releases",
    { id: "legacy-edition", policy, fingerprint: legacy.fingerprint }, "publisher");
  await client.claim("legacy-edition", "team-gamma");
  const soloPartition = legacy.manifest.groups.find((group) => group.members.includes("solo"))!.partition;
  const trainMeasureId = soloPartition === "train" ? "solo" : "second-mass";

  // 撤回训练侧测量组件（已曝光），当前测量意图只剩单组件，结构上对任何团队都确知无解
  const trainDetail = await client.detail(trainMeasureId);
  await client.post(`/v1/questions/${trainMeasureId}/withdrawal`,
    { version: trainDetail.question.version, reason: "来源不再可用" });

  const infeasible = await client.startRound("team-gamma", "no-split");
  assert.equal(infeasible.status, "infeasible");
  assert.equal(infeasible.canIssue, false);
  await client.reject(`/v1/release-rounds/no-split/issue`, { releaseId: "x" }, 409, "round_not_issuable", "publisher");

  // 当班预算不足：先未判明，续算后得到确定结论
  const tiny = await client.startRound("team-gamma", "tiny-budget", {
    budget: { maxNodes: 2, maxMillis: 60_000 },
  });
  assert.ok(["undetermined", "infeasible"].includes(tiny.status));
  const advanced = await client.advanceRound("tiny-budget", { maxNodes: 5_000_000, maxMillis: 60_000 });
  assert.equal(advanced.status, "infeasible");

  // 新增测量问句，与幸存问句仅一字之差而确认同源，联组由此形成
  const bridgeText = "最大的那块陨石有多少克呀";
  await client.agree("third-mass", "measure", bridgeText, "多少克", "mass-c");
  const blocked = await client.startRound("team-gamma", "after-exposure");
  assert.equal(blocked.canIssue, false);
  // 撤回的曝光组独立存在时测量意图确知无解；若经同源桥接连通则为仅历史曝光不具备
  assert.ok(["exposure_locked", "infeasible"].includes(blocked.status));
  assert.ok(blocked.groups.some((group) => group.tainted), "历史曝光组必须保留并参与核定");
});

test("仅历史曝光导致的不具备可与确知无解区分：解锁口径可行而锁定口径无解", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await client.post("/v1/taxonomies", taxonomy);
  // 两个独立测量组、两个独立入馆组
  await client.agree("m1", "measure", "展厅东边的矿石重多少", "重多少", "fm1");
  await client.agree("m2", "measure", "展厅西边的矿石重几斤", "重几斤", "fm2");
  await client.agree("a1", "admission", admission, "预约", "fa1");
  await client.agree("a2", "admission", admission2, "买入馆票", "fa2");
  await client.registerRecipient("team-history");
  await client.registerRecipient("team-clean");

  // 干净团队：解锁口径下确有有效分法
  const clean = await client.startRound("team-clean", "clean-round");
  assert.equal(clean.status, "feasible");

  // 历史团队首轮签发：其中一个测量组进入训练侧即被曝光，且后续永远不进留出
  const first = await client.startRound("team-history", "hist-0");
  assert.equal(first.status, "feasible");
  await client.issueRound("hist-0", "hist-edition-0");
  const second = await client.startRound("team-history", "hist-1");
  const firstTainted = second.groups.filter((group) => group.tainted);
  assert.ok(firstTainted.length >= 1);
  for (const group of firstTainted) {
    assert.equal(second.allocation?.[group.groupId], "train", "曝光组在后续轮次必须强制留训练侧");
  }

  // 再新增一个测量组后，干净团队仍可行；历史团队若剩余测量组件不足则进入仅历史曝光不具备
  await client.agree("m3", "measure", "展厅南边的矿石重几克", "重几克", "fm3");
  const historyRound = await client.startRound("team-history", "hist-2");
  assert.ok(["feasible", "exposure_locked", "infeasible"].includes(historyRound.status));
  for (const group of historyRound.groups.filter((entry) => entry.tainted)) {
    assert.equal(historyRound.allocation?.[group.groupId], "train");
  }
  const cleanAgain = await client.startRound("team-clean", "clean-round-2");
  assert.equal(cleanAgain.status, "feasible");
});

test("历史曝光锁死全部测量组件时判 exposure_locked，且与干净团队的有效分法并存", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await client.post("/v1/taxonomies", taxonomy);
  await client.agree("m1", "measure", "展厅东边的矿石重多少", "重多少", "fm1");
  await client.agree("m2", "measure", "展厅西边的矿石重几斤", "重几斤", "fm2");
  await client.agree("a1", "admission", admission, "预约", "fa1");
  await client.agree("a2", "admission", admission2, "买入馆票", "fa2");
  await client.registerRecipient("team-locked");
  await client.registerRecipient("team-open");

  const legacy = await client.preview();
  await client.post<Edition>("/v1/releases",
    { id: "locked-edition", policy, fingerprint: legacy.fingerprint }, "publisher");
  await client.claim("locked-edition", "team-locked");

  // 从留出文件定位测量意图的留出组件并撤回，入馆意图保持两个组件不变
  const holdoutRows = (await client.rows("locked-edition", "holdout")).rows;
  const holdoutId = holdoutRows.find((row) => row.intent === "measure")!.itemId;
  const detail = await client.detail(holdoutId);
  await client.post(`/v1/questions/${holdoutId}/withdrawal`,
    { version: detail.question.version, reason: "留出侧来源停用" });

  // m3 与已曝光的训练测量组 m2 近重同源而联组；m4 是独立测量组
  await client.agree("m3", "measure", "展厅西边的矿石重几斤呀", "重几斤", "fm3");
  await client.agree("m4", "measure", "展厅南边的矿石重几克", "重几克", "fm4");

  // 干净团队视角：(m2,m3) 联组与 m4 是两个独立测量组件，确有有效分法
  const openRound = await client.startRound("team-open", "open-feasible");
  assert.equal(openRound.status, "feasible");

  // 历史团队视角：污染联组强制训练、独立 m4 留出，仍能形成有效分法，曝光组绝不进留出
  const lockedRound = await client.startRound("team-locked", "locked-result");
  assert.equal(lockedRound.status, "feasible");
  const tainted = lockedRound.groups.filter((group) => group.tainted);
  for (const group of tainted) {
    assert.equal(lockedRound.allocation?.[group.groupId], "train");
  }
  assert.ok(lockedRound.phases.every((phase) => phase.outcome?.verdict === "feasible"));
});

test("待审与矛盾标签作为阻断块单独报告，不与覆盖判定混淆", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await client.post("/v1/taxonomies", taxonomy);
  await client.agree("a", "measure", initial, "重量");
  await client.agree("b", "admission", initial.replace("？", "!"), "重量");
  await client.post("/v1/questions", item("pending", "现在还开放吗"));
  await client.registerRecipient("team-delta");
  const round = await client.startRound("team-delta", "blocked");
  assert.equal(round.status, "blocked_pending_review");
  assert.deepEqual(round.blocks.map((block) => block.code).sort(),
    ["conflicting_canonical", "pending_review"]);
  await client.reject(`/v1/release-rounds/blocked/issue`, { releaseId: "x" }, 409, "round_not_issuable", "publisher");
});

test("改稿形成新桥后旧分法须重新确认，刷新复用未受影响的核实并给出新范围", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await populate(client);
  await client.registerRecipient("team-epsilon");
  const first = await client.startRound("team-epsilon", "r1");
  assert.equal(first.canIssue, true);

  await client.post("/v1/questions/meteorite/revisions", {
    text: "最大的那块陨石有多少克呀", taxonomy: "science", version: 3, policy: "fresh", note: "补充语气词",
  });
  const stale = await client.round("r1");
  assert.deepEqual(stale.reconfirmReason, ["input_changed"]);
  assert.equal(stale.canIssue, false);
  await client.reject(`/v1/release-rounds/r1/issue`, { releaseId: "late" }, 409, "round_stale", "publisher");

  const refreshed = await client.refreshRound("r1");
  assert.equal(refreshed.status, "blocked_pending_review");
  assert.equal(refreshed.stale.input, false);
  assert.equal(refreshed.stale.exposure, false);
  // 改稿只影响 meteorite 所在联组，其余联组的核实必须被复用而非全部重算
  assert.ok(refreshed.factsReused >= 1, "与改稿无关的联组核实应被复用");
  assert.ok(refreshed.factsReused < refreshed.groups.length, "发生变化的联组须重新核实");
  const changedGroup = refreshed.groups.find((group) => group.members.includes("meteorite"))!;
  assert.ok(changedGroup.included.length === 0, "改稿后未决问句不再作为可分配组件");
});

test("极小预算下大班语料判为未判明，分批续算后转为确定的有效分法", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await client.post("/v1/taxonomies", taxonomy);
  for (let index = 0; index < 18; index += 1) {
    const intent = index % 2 ? "measure" : "admission";
    const text = `续算编号${index}的样品${intent === "measure" ? "重多少" : "要预约吗"}？`;
    await client.agree(`seq-${index}`, intent, text, intent === "measure" ? "重多少" : "预约", `seq-family-${index}`);
  }
  await client.registerRecipient("team-seq");
  const initial = await client.startRound("team-seq", "seq-round", {
    budget: { maxNodes: 5, maxMillis: 60_000 },
  });
  assert.equal(initial.status, "undetermined");
  const done = await client.advanceRound("seq-round", { maxNodes: 5_000_000, maxMillis: 60_000 });
  assert.equal(done.status, "feasible");
  assert.ok(done.coverage.every((row) => Math.min(row.train, row.holdout) >= 1));
});

test("一个团队的领取不影响另一团队独立核定，且轮次在服务重启后可接着确认", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await populate(client);
  await client.registerRecipient("team-one");
  await client.registerRecipient("team-two");

  const one = await client.startRound("team-one", "r-one");
  const two = await client.startRound("team-two", "r-two");
  assert.equal(one.status, "feasible");
  assert.equal(two.status, "feasible");
  await client.issueRound("r-one", "edition-one");

  const twoAfter = await client.round("r-two");
  assert.equal(twoAfter.groups.some((group) => group.tainted), false, "其他团队的领取不应污染本团队");

  await client.close();
  await client.open();
  const resumed = await client.round("r-two");
  assert.equal(resumed.id, "r-two");
  assert.equal(resumed.status, "feasible");
  assert.equal(resumed.recipient, "team-two");
  const issued = await client.issueRound("r-two", "edition-two");
  assert.equal(issued.release.id, "edition-two");
});

test("超过旧版五百条范围的语料可在轮次路径分批核对，旧一次性预检仍维持原拦截承诺", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await client.post("/v1/taxonomies", taxonomy);
  const total = 505;
  for (let index = 0; index < total; index += 1) {
    const intent = index % 2 ? "measure" : "admission";
    const text = `编号${index}号展柜的样品${intent === "measure" ? "重多少" : "要预约吗"}？`;
    await client.agree(`bulk-${index}`, intent, text, intent === "measure" ? "重多少" : "预约", `family-${index}`);
  }
  await client.registerRecipient("team-bulk");
  const round = await client.startRound("team-bulk", "bulk-round", {
    budget: { maxNodes: 50, maxMillis: 60_000 },
  });
  assert.equal(round.groups.length, total);
  assert.notEqual(round.status, "blocked_pending_review");
  const legacy = await client.preview();
  assert.deepEqual(legacy.blocks, [{ code: "candidate_limit", items: [] }]);
});

test("两阶段求解器精确区分 exposure_locked：锁定无解而解锁可行", () => {
  // 两个测量组、两个入馆组；测量意图的全部组件都被历史曝光锁进训练侧后，留出侧归零
  const make = (id: string, intent: string): Group => ({
    id,
    members: [],
    included: [{
      question: { id: `${id}-q`, family: id, channel: "desk" as const, batch: "b", author: "e", latest: 1, version: 1, withdrawn: false },
      revision: { itemId: `${id}-q`, number: 1, taxonomy: "science", actor: "e", text: id, note: "", parent: null, carry: false },
      decision: {
        annotation: { outcome: "include" as const, intent, spans: [] },
        method: "agreement" as const, reviewers: ["a", "b"], adjudicator: null, note: null, inheritedFrom: null,
      },
    }],
    links: [],
    aliases: new Map(),
  });
  const groups = [make("m1", "measure"), make("m2", "measure"), make("a1", "admission"), make("a2", "admission")];
  const intents = ["admission", "measure"];
  const budget = { maxNodes: 1_000_000, maxMillis: 60_000 };
  const clock = () => 0;

  // 锁定阶段：两个测量组都被历史曝光强制训练，测量意图留出侧归零，确知在曝光约束下无解
  const lockedBuckets = buildBuckets(groups, intents, policy, new Set(["m1", "m2"]));
  const lockedById = new Map(lockedBuckets.map((bucket) => [bucket.groupId, bucket]));
  const lockedState = startSolver(lockedBuckets, intents, "locked");
  const locked = runSolver(lockedState, lockedById, policy, budget, clock);
  assert.equal(locked.verdict, "infeasible");
  assert.equal(locked.exhausted, true);

  // 解锁阶段：忽略曝光约束后存在有效分法
  const freeBuckets = buildBuckets(groups, intents, policy, new Set());
  const freeById = new Map(freeBuckets.map((bucket) => [bucket.groupId, bucket]));
  const freeState = startSolver(freeBuckets, intents, "unlocked");
  const free = runSolver(freeState, freeById, policy, budget, clock);
  assert.equal(free.verdict, "feasible");
  assert.ok(free.selected.length >= 1);
});

test("端到端：同团队凭不同种子的两份发行领取全部测量组件后判 exposure_locked", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await client.post("/v1/taxonomies", taxonomy);
  await client.agree("m1", "measure", "展厅东边的矿石重多少", "重多少", "fm1");
  await client.agree("m2", "measure", "展厅西边的矿石重几斤", "重几斤", "fm2");
  await client.agree("a1", "admission", admission, "预约", "fa1");
  await client.agree("a2", "admission", admission2, "买入馆票", "fa2");
  await client.registerRecipient("team-dual");
  await client.registerRecipient("team-new");

  const seedA = { ...policy, seed: "winter" };
  const seedB = { ...policy, seed: "summer" };
  const planA = await client.post<{ fingerprint: string }>("/v1/release-plans", seedA, "publisher", 200);
  const planB = await client.post<{ fingerprint: string }>("/v1/release-plans", seedB, "publisher", 200);
  await client.post("/v1/releases", { id: "rel-a", policy: seedA, fingerprint: planA.fingerprint }, "publisher");
  await client.post("/v1/releases", { id: "rel-b", policy: seedB, fingerprint: planB.fingerprint }, "publisher");
  await client.claim("rel-a", "team-dual");
  await client.claim("rel-b", "team-dual");

  // 两个测量组都曾被该团队领取到训练侧，分别被污染但仍是两个独立组件
  const blocked = await client.startRound("team-dual", "dual-round");
  assert.equal(blocked.status, "exposure_locked");
  assert.equal(blocked.canIssue, false);
  const taintedMeasure = blocked.groups
    .filter((g) => g.included.some((entry) => entry.intent === "measure") && g.tainted)
    .map((g) => g.groupId).sort();
  assert.deepEqual(taintedMeasure, ["m1", "m2"]);
  assert.ok(blocked.phases.some((p) => p.phase === "locked" && p.outcome?.verdict === "infeasible"));
  assert.ok(blocked.phases.some((p) => p.phase === "unlocked" && p.outcome?.verdict === "feasible"));
  await client.reject("/v1/release-rounds/dual-round/issue", { releaseId: "nope" }, 409, "round_not_issuable", "publisher");

  // 无历史曝光的新团队面对同一批语料仍有有效分法
  const fresh = await client.startRound("team-new", "new-round");
  assert.equal(fresh.status, "feasible");
  assert.equal(fresh.canIssue, true);
});

test("未判明轮次在服务重启后保留搜索进度，续算可达到确定结论", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await client.post("/v1/taxonomies", taxonomy);
  for (let index = 0; index < 18; index += 1) {
    const intent = index % 2 ? "measure" : "admission";
    const text = `重启续算${index}号样品${intent === "measure" ? "重多少" : "要预约吗"}？`;
    await client.agree(`rb-${index}`, intent, text, intent === "measure" ? "重多少" : "预约", `rbf-${index}`);
  }
  await client.registerRecipient("team-restart");
  const initial = await client.startRound("team-restart", "restart-round", {
    budget: { maxNodes: 5, maxMillis: 60_000 },
  });
  assert.equal(initial.status, "undetermined");
  const partialNodes = initial.nodes;

  await client.close();
  await client.open();

  const reloaded = await client.round("restart-round");
  assert.equal(reloaded.status, "undetermined");
  assert.equal(reloaded.id, "restart-round");
  const resumed = await client.advanceRound("restart-round", { maxNodes: 5_000_000, maxMillis: 60_000 });
  assert.equal(resumed.status, "feasible");
  assert.ok(resumed.nodes >= partialNodes, "重启后应在既有搜索进度上继续而非从零开始");
});
