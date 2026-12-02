import { fields, id, integer, compare, fingerprint } from "../input.js";
import type { Group, ReadyCandidate } from "./groups.js";

export type Partition = "train" | "holdout";

export interface SplitPolicy {
  taxonomy: string;
  holdoutPercent: number;
  minPerIntent: number;
  seed: string;
}

export interface Coverage {
  intent: string;
  total: number;
  components: number;
  train: number;
  holdout: number;
}

interface Bucket {
  group: Group;
  counts: number[];
  weight: number;
  order: string;
}

export interface Allocation {
  partitions: Map<string, Partition>;
  coverage: Coverage[];
  trainCount: number;
  holdoutCount: number;
  deficient: string[];
  score: number;
}

export function readPolicy(value: unknown): SplitPolicy {
  const data = fields(value, ["taxonomy", "holdoutPercent", "minPerIntent", "seed"]);
  return {
    taxonomy: id(data.taxonomy, "标注规范编号"),
    holdoutPercent: integer(data.holdoutPercent, "留出比例", 10, 50),
    minPerIntent: integer(data.minPerIntent, "每个意图在每侧的最少样本", 1, 20),
    seed: id(data.seed, "分组种子"),
  };
}

function dimensions(candidates: readonly ReadyCandidate[], intentIds: readonly string[]): number[] {
  const index = new Map(intentIds.map((intent, position) => [intent, position]));
  const counts = intentIds.map(() => 0);
  for (const candidate of candidates) {
    const position = index.get(candidate.decision.annotation.intent)!;
    counts[position] = counts[position]! + 1;
  }
  return counts;
}

function objective(current: readonly number[], totals: readonly number[], policy: SplitPolicy): number {
  let deficit = 0;
  let deviation = 0;
  let holdoutCount = 0;
  let allCount = 0;
  for (const [index, total] of totals.entries()) {
    const held = current[index]!;
    holdoutCount += held;
    allCount += total;
    deficit += Math.max(0, policy.minPerIntent - held) + Math.max(0, policy.minPerIntent - total + held);
    deviation += Math.abs(100 * held - policy.holdoutPercent * total) / Math.max(1, total);
  }
  const totalDeviation = Math.abs(100 * holdoutCount - policy.holdoutPercent * allCount) / Math.max(1, allCount);
  return deficit * (101 * (totals.length + 1)) + deviation + totalDeviation;
}

export function objectiveScore(current: readonly number[], totals: readonly number[], policy: SplitPolicy): number {
  return objective(current, totals, policy);
}

function shift(current: readonly number[], counts: readonly number[], direction: number): number[] {
  return current.map((value, index) => value + direction * counts[index]!);
}

function optimize(
  buckets: readonly Bucket[],
  totals: readonly number[],
  policy: SplitPolicy,
): { selected: Set<string>; current: number[]; score: number } {
  const selected = new Set<string>();
  let current = totals.map(() => 0);
  let score = objective(current, totals, policy);
  for (const bucket of buckets) {
    const next = shift(current, bucket.counts, 1);
    const value = objective(next, totals, policy);
    if (value < score) {
      current = next;
      score = value;
      selected.add(bucket.group.id);
    }
  }
  for (let pass = 0; pass < 8; pass++) {
    let improved = false;
    for (const bucket of buckets) {
      const inside = selected.has(bucket.group.id);
      const next = shift(current, bucket.counts, inside ? -1 : 1);
      const value = objective(next, totals, policy);
      if (value >= score - 1e-9) {
        continue;
      }
      current = next;
      score = value;
      improved = true;
      if (inside) {
        selected.delete(bucket.group.id);
      } else {
        selected.add(bucket.group.id);
      }
    }
    if (!improved) {
      break;
    }
  }
  const inside = buckets.filter((bucket) => selected.has(bucket.group.id));
  const outside = buckets.filter((bucket) => !selected.has(bucket.group.id));
  let best = { score, current, remove: "", add: "" };
  for (const removal of inside) {
    const without = shift(current, removal.counts, -1);
    for (const addition of outside) {
      const next = shift(without, addition.counts, 1);
      const value = objective(next, totals, policy);
      if (value < best.score - 1e-9) {
        best = { score: value, current: next, remove: removal.group.id, add: addition.group.id };
      }
    }
  }
  if (best.remove) {
    selected.delete(best.remove);
    selected.add(best.add);
  }
  return { selected, current: best.current, score: best.score };
}

export function allocate(groups: readonly Group[], intents: readonly string[], policy: SplitPolicy): Allocation {
  const intentIds = [...intents].sort(compare);
  const buckets = groups.filter((group) => group.included.length).map((group): Bucket => ({
    group,
    counts: dimensions(group.included, intentIds),
    weight: group.included.length,
    order: fingerprint([policy.seed, group.id]),
  }));
  const totals = intentIds.map((_, index) => buckets.reduce((sum, item) => sum + item.counts[index]!, 0));
  const componentCounts = intentIds.map((_, index) => buckets.filter((bucket) => bucket.counts[index]! > 0).length);
  const priority = (bucket: Bucket) => bucket.counts.reduce(
    (sum, count, index) => sum + (count > 0 ? 1 / componentCounts[index]! : 0), 0,
  );
  buckets.sort((a, b) => priority(b) - priority(a) || b.weight - a.weight || compare(a.order, b.order));
  const result = optimize(buckets, totals, policy);
  const partitions = new Map<string, Partition>();
  for (const { group } of buckets) {
    partitions.set(group.id, result.selected.has(group.id) ? "holdout" : "train");
  }
  const coverage = intentIds.map((intent, index): Coverage => ({
    intent,
    total: totals[index]!,
    components: componentCounts[index]!,
    train: totals[index]! - result.current[index]!,
    holdout: result.current[index]!,
  }));
  return {
    partitions,
    coverage,
    trainCount: coverage.reduce((sum, row) => sum + row.train, 0),
    holdoutCount: coverage.reduce((sum, row) => sum + row.holdout, 0),
    deficient: coverage.filter((row) => Math.min(row.train, row.holdout) < policy.minPerIntent).map((row) => row.intent),
    score: result.score,
  };
}
