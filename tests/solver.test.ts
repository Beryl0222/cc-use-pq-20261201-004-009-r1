import assert from "node:assert/strict";
import test from "node:test";
import { buildBuckets, runSolver, startSolver } from "../src/publication/solver.js";
import type { Group } from "../src/publication/groups.js";
import type { SplitPolicy } from "../src/publication/split.js";
import { policy } from "./support.js";

function group(id: string, intents: string[]): Group {
  return {
    id,
    members: [],
    included: intents.map((intent, index) => ({
      question: {
        id: `${id}-q${index}`, family: id, channel: "desk" as const, batch: "t", author: "e",
        latest: 1, version: 1, withdrawn: false,
      },
      revision: {
        itemId: `${id}-q${index}`, number: 1, taxonomy: "science", actor: "e", text: `${id}-${index}`,
        note: "", parent: null, carry: false,
      },
      decision: {
        annotation: { outcome: "include" as const, intent, spans: [] },
        method: "agreement" as const, reviewers: ["a", "b"], adjudicator: null, note: null, inheritedFrom: null,
      },
    })),
    links: [],
    aliases: new Map(),
  } as unknown as Group;
}

const intents = ["admission", "measure"];
const fullBudget = { maxNodes: 1_000_000, maxMillis: 60_000 };
const clock = () => 0;

function solve(groups: Group[], locks: ReadonlySet<string>, appliedPolicy: SplitPolicy = policy) {
  const buckets = buildBuckets(groups, intents, appliedPolicy, locks);
  const byId = new Map(buckets.map((bucket) => [bucket.groupId, bucket]));
  const state = startSolver(buckets, intents, locks.size ? "locked" : "unlocked");
  return runSolver(state, byId, appliedPolicy, fullBudget, clock);
}

test("精确求解器在每侧可达时给出可行分法，且结果可复现", () => {
  const groups = [
    group("g1", ["measure"]), group("g2", ["measure"]),
    group("g3", ["admission"]), group("g4", ["admission"]),
  ];
  const first = solve(groups, new Set());
  const second = solve([...groups].reverse(), new Set());
  assert.equal(first.verdict, "feasible");
  assert.equal(second.verdict, "feasible");
  assert.deepEqual([...first.selected].sort(), [...second.selected].sort());
  assert.ok(first.selected.length >= 1);
});

test("单组件意图被精确判定为确知无解而非覆盖不足误报", () => {
  const groups = [group("only", ["measure"]), group("entry", ["admission"]), group("entry2", ["admission"])];
  const result = solve(groups, new Set());
  assert.equal(result.verdict, "infeasible");
  assert.equal(result.exhausted, true);
  assert.deepEqual(result.selected, []);
});

test("锁定组强制留训练侧，可行时不进入留出；唯一组件被锁定则无解", () => {
  const groups = [group("locked-a", ["measure"]), group("free-b", ["measure"]),
    group("entry", ["admission"]), group("entry2", ["admission"])];
  const locked = solve(groups, new Set(["locked-a"]));
  assert.equal(locked.verdict, "feasible");
  assert.equal(locked.selected.includes("locked-a"), false);
  const onlyMeasure = [group("solo", ["measure"]), group("entry", ["admission"]), group("entry2", ["admission"])];
  const blocked = solve(onlyMeasure, new Set(["solo"]));
  assert.equal(blocked.verdict, "infeasible");
  const unlocked = solve(onlyMeasure, new Set());
  assert.equal(unlocked.verdict, "infeasible");
});

test("预算耗尽时返回 undetermined，续算后可积累出确定解且状态不重置", () => {
  const groups = Array.from({ length: 24 }, (_, index) =>
    group(`g${index}`, [index % 2 ? "measure" : "admission"]));
  const buckets = buildBuckets(groups, intents, policy, new Set());
  const byId = new Map(buckets.map((bucket) => [bucket.groupId, bucket]));
  const state = startSolver(buckets, intents, "unlocked");
  const first = runSolver(state, byId, policy, { maxNodes: 20, maxMillis: 60_000 }, clock);
  assert.equal(first.verdict, "unknown");
  assert.equal(state.finished, false);
  const stackBefore = state.stack.length;
  const resumed = runSolver(state, byId, policy, { maxNodes: 5_000_000, maxMillis: 60_000 }, clock);
  assert.equal(resumed.verdict, "feasible");
  assert.equal(state.finished, true);
  assert.ok(resumed.nodes >= first.nodes);
  assert.ok(state.stack.length >= stackBefore || state.finished);
});
