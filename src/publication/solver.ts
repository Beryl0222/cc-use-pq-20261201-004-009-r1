import { compare, fingerprint } from "../input.js";
import { objectiveScore, type SplitPolicy } from "./split.js";
import type { Group } from "./groups.js";

export interface SolverBucket {
  groupId: string;
  counts: number[];
  weight: number;
  order: string;
  locked: boolean;
}

export interface SolverBudget {
  maxNodes: number;
  maxMillis: number;
}

export interface SolverOutcome {
  phase: SolverPhase;
  verdict: "feasible" | "infeasible" | "unknown";
  score: number | null;
  selected: string[];
  nodes: number;
  exhausted: boolean;
}

export type SolverPhase = "locked" | "unlocked";

/**
 * 可序列化的搜索状态。stack[i] 标记第 i 个桶的分支探索进度：
 * 0 = 尚未尝试进入留出；1 = 留出子树已展开；2 = 留在训练侧的子树也已展开。
 * 锁定（已对该团队曝光）的桶只能走训练侧，永远不计入留出计数。
 */
export interface SolverState {
  phase: SolverPhase;
  order: string[];
  totals: number[];
  intentIds: string[];
  stack: number[];
  depth: number;
  current: number[];
  nodes: number;
  bestSelected: string[] | null;
  bestScore: number | null;
  finished: boolean;
}

export function buildBuckets(
  groups: readonly Group[],
  intentIds: readonly string[],
  policy: SplitPolicy,
  lockedGroupIds: ReadonlySet<string>,
): SolverBucket[] {
  const index = new Map(intentIds.map((intent, position) => [intent, position]));
  const buckets = groups.filter((group) => group.included.length).map((group): SolverBucket => {
    const counts = intentIds.map(() => 0);
    for (const candidate of group.included) {
      const position = index.get(candidate.decision.annotation.intent)!;
      counts[position] = counts[position]! + 1;
    }
    return {
      groupId: group.id,
      counts,
      weight: group.included.length,
      order: fingerprint([policy.seed, group.id]),
      locked: lockedGroupIds.has(group.id),
    };
  });
  const componentCounts = intentIds.map((_, index) =>
    buckets.filter((bucket) => !bucket.locked && bucket.counts[index]! > 0).length);
  const priority = (bucket: SolverBucket) => bucket.counts.reduce(
    (sum, count, index) => sum + (count > 0 ? 1 / Math.max(1, componentCounts[index]!) : 0), 0,
  );
  buckets.sort((a, b) => priority(b) - priority(a) || b.weight - a.weight || compare(a.order, b.order));
  return buckets;
}

export function totalsOf(buckets: readonly SolverBucket[], intents: number): number[] {
  return Array.from({ length: intents }, (_, index) =>
    buckets.reduce((sum, bucket) => sum + bucket.counts[index]!, 0));
}

function feasible(held: readonly number[], totals: readonly number[], min: number): boolean {
  for (let index = 0; index < totals.length; index++) {
    const holdout = held[index]!;
    if (holdout < min || totals[index]! - holdout < min) {
      return false;
    }
  }
  return true;
}

function optimisticFeasible(
  held: readonly number[],
  remaining: readonly SolverBucket[],
  totals: readonly number[],
  min: number,
): boolean {
  // 锁定桶永远留在训练侧：它们不再增加留出，但其计数已体现在 totals 中，
  // 因此训练侧下限用 totals - held 判断；留出上限只累加未锁定的剩余桶。
  const maxExtra = totals.map(() => 0);
  for (const bucket of remaining) {
    if (bucket.locked) {
      continue;
    }
    for (let index = 0; index < maxExtra.length; index++) {
      maxExtra[index]! += bucket.counts[index]!;
    }
  }
  for (let index = 0; index < totals.length; index++) {
    const holdout = held[index]!;
    if (totals[index]! - holdout < min) {
      return false;
    }
    if (holdout + maxExtra[index]! < min) {
      return false;
    }
  }
  return true;
}

function lowerBoundScore(
  held: readonly number[],
  remaining: readonly SolverBucket[],
  totals: readonly number[],
  policy: SplitPolicy,
): number {
  const target = held.slice();
  for (const bucket of remaining) {
    if (bucket.locked) {
      continue;
    }
    for (let index = 0; index < target.length; index++) {
      const wanted = policy.holdoutPercent * totals[index]! / 100;
      if (target[index]! < wanted) {
        target[index]! += Math.min(wanted - target[index]!, bucket.counts[index]!);
      }
    }
  }
  return objectiveScore(target, totals, policy);
}

export function startSolver(
  buckets: readonly SolverBucket[],
  intentIds: readonly string[],
  phase: SolverPhase,
): SolverState {
  return {
    phase,
    order: buckets.map((bucket) => bucket.groupId),
    totals: totalsOf(buckets, intentIds.length),
    intentIds: [...intentIds],
    stack: [],
    depth: 0,
    current: intentIds.map(() => 0),
    nodes: 0,
    bestSelected: null,
    bestScore: null,
    finished: false,
  };
}

function backtrack(state: SolverState): void {
  while (state.stack.length > 0 && state.stack[state.stack.length - 1] === 2) {
    state.stack.pop();
  }
  if (state.stack.length === 0) {
    state.finished = true;
    state.depth = 0;
    return;
  }
  state.depth = state.stack.length - 1;
}

export function runSolver(
  state: SolverState,
  bucketsById: ReadonlyMap<string, SolverBucket>,
  policy: SplitPolicy,
  budget: SolverBudget,
  now: () => number,
): SolverOutcome {
  const ordered = state.order.map((id) => bucketsById.get(id)!);
  const min = policy.minPerIntent;
  const startedAt = now();

  const withinBudget = (): boolean => {
    if (state.nodes >= budget.maxNodes) {
      return false;
    }
    return now() - startedAt < budget.maxMillis;
  };

  while (!state.finished) {
    if (!withinBudget()) {
      break;
    }
    state.nodes += 1;

    if (state.depth === ordered.length) {
      if (feasible(state.current, state.totals, min)) {
        const score = objectiveScore(state.current, state.totals, policy);
        if (state.bestScore === null || score < state.bestScore - 1e-9) {
          state.bestScore = score;
          state.bestSelected = state.stack
            .map((choice, index) => (choice === 1 ? ordered[index]!.groupId : ""))
            .filter((groupId) => groupId !== "");
        }
      }
      backtrack(state);
      continue;
    }

    const bucket = ordered[state.depth]!;
    const remaining = ordered.slice(state.depth + 1);
    const marker = state.stack[state.depth] ?? 0;

    if (bucket.locked) {
      // 曝光过的桶只能留在训练侧，跳过留出分支，其计数仍计入 totals 的训练侧约束
      state.stack[state.depth] = 2;
      state.depth += 1;
      continue;
    }

    if (marker === 0) {
      // 第一分支：尝试把该桶放入留出
      const afterHoldout = addVector(state.current, bucket.counts);
      const pruned = !optimisticFeasible(afterHoldout, remaining, state.totals, min)
        || (state.bestScore !== null
          && lowerBoundScore(afterHoldout, remaining, state.totals, policy) >= state.bestScore - 1e-9);
      if (pruned) {
        state.stack[state.depth] = 2;
        continue;
      }
      state.current = afterHoldout;
      state.stack[state.depth] = 1;
      state.depth += 1;
      continue;
    }

    if (marker === 1) {
      // 从留出子树返回：撤销留出计数，转入训练侧分支
      state.current = subtractVector(state.current, bucket.counts);
      const trainPruned = !optimisticFeasible(state.current, remaining, state.totals, min)
        || (state.bestScore !== null
          && lowerBoundScore(state.current, remaining, state.totals, policy) >= state.bestScore - 1e-9);
      state.stack[state.depth] = 2;
      if (trainPruned) {
        continue;
      }
      state.depth += 1;
      continue;
    }

    // marker === 2：两个子树都已探索完，回到父节点
    backtrack(state);
  }

  const verdict: SolverOutcome["verdict"] = state.bestSelected !== null
    ? "feasible"
    : state.finished ? "infeasible" : "unknown";
  return {
    phase: state.phase,
    verdict,
    score: state.bestScore,
    selected: state.bestSelected ?? [],
    nodes: state.nodes,
    exhausted: state.finished,
  };
}

function addVector(left: readonly number[], right: readonly number[]): number[] {
  return left.map((value, index) => value + right[index]!);
}

function subtractVector(left: readonly number[], right: readonly number[]): number[] {
  return left.map((value, index) => value - right[index]!);
}
