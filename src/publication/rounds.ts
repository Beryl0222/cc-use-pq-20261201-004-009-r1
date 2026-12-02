import { conflict, invalid, missing } from "../errors.js";
import { compare, fields, id, integer, fingerprint } from "../input.js";
import { TEXT_RULES } from "../language/text.js";
import type { Corpus } from "../storage/corpus.js";
import type { Workspace } from "../editing/workspace.js";
import type { Taxonomy } from "../editing/taxonomy.js";
import { formGroups, type Candidate, type Group } from "./groups.js";
import { keepRepresentatives, type Block, type CorpusRow, type Manifest } from "./plan.js";
import { summarizeGroup } from "./lineage.js";
import { packRows } from "./payload.js";
import { readPolicy, type SplitPolicy } from "./split.js";
import {
  buildBuckets, runSolver, startSolver,
  type SolverBudget, type SolverOutcome, type SolverState,
} from "./solver.js";

export type RoundStatus =
  | "blocked_pending_review"
  | "blocked_conflicting_canonical"
  | "feasible"
  | "infeasible"
  | "undetermined"
  | "exposure_locked";

export interface RoundCoverage {
  intent: string;
  total: number;
  components: number;
  train: number;
  holdout: number;
}

export interface RoundGroupFact {
  groupId: string;
  members: string[];
  included: { itemId: string; intent: string }[];
  links: Group["links"];
  aliases: [string, string][];
  tainted: boolean;
  factKey: string;
}

interface RoundBlock {
  code: "pending_review" | "conflicting_canonical";
  items: string[];
}

interface SolverPhaseState {
  phase: "locked" | "unlocked";
  state: SolverState | null;
  outcome: SolverOutcome | null;
}

export interface RoundDocument {
  id: string;
  recipient: string;
  policy: SplitPolicy;
  budget: SolverBudget;
  inputFingerprint: string;
  exposureFingerprint: string;
  blocks: RoundBlock[];
  groups: RoundGroupFact[];
  factsReused: number;
  coverage: RoundCoverage[];
  allocation: Record<string, "train" | "holdout"> | null;
  score: number | null;
  status: RoundStatus;
  phases: SolverPhaseState[];
  nodes: number;
  stale: { input: boolean; exposure: boolean };
  createdAt: string;
  updatedAt: string;
}

export interface RoundView extends RoundDocument {
  canIssue: boolean;
  reconfirmReason: string[];
}

export const DEFAULT_BUDGET: SolverBudget = { maxNodes: 200_000, maxMillis: 4_000 };

function readBudget(value: unknown): SolverBudget {
  if (value === undefined) {
    return { ...DEFAULT_BUDGET };
  }
  const data = fields(value, [], ["maxNodes", "maxMillis"]);
  return {
    maxNodes: data.maxNodes === undefined ? DEFAULT_BUDGET.maxNodes : integer(data.maxNodes, "本轮节点预算", 1, 50_000_000),
    maxMillis: data.maxMillis === undefined ? DEFAULT_BUDGET.maxMillis : integer(data.maxMillis, "当班等待毫秒", 50, 120_000),
  };
}

export function readRoundCreate(value: unknown) {
  const data = fields(value, ["id", "recipient", "policy"], ["budget"]);
  return {
    id: id(data.id, "轮次编号"),
    recipient: id(data.recipient, "团队编号"),
    policy: readPolicy(data.policy),
    budget: readBudget(data.budget),
  };
}

function snapshotInputs(candidates: readonly Candidate[], exposureItems: readonly string[]): string {
  return fingerprint({
    candidates: candidates.map(({ question, revision, decision }) => ({
      id: question.id,
      version: question.version,
      revision: revision.number,
      withdrawn: question.withdrawn,
      decision: decision ?? null,
    })).sort((a, b) => compare(a.id, b.id)),
    exposure: [...exposureItems].sort(compare),
  });
}

function groupFactOf(group: Group, tainted: boolean): RoundGroupFact {
  const fact: RoundGroupFact = {
    groupId: group.id,
    members: group.members.map((candidate) => candidate.question.id),
    included: group.included.map((candidate) => ({
      itemId: candidate.question.id,
      intent: candidate.decision.annotation.intent,
    })),
    links: group.links,
    aliases: [...group.aliases.entries()].sort((a, b) => compare(a[0], b[0])),
    tainted,
    factKey: "",
  };
  fact.factKey = fingerprint({
    members: fact.members,
    included: fact.included,
    links: fact.links.map((link) => [link.left, link.right, link.reason, link.score ?? null]),
    aliases: fact.aliases,
  });
  return fact;
}

function coverageOf(
  groups: readonly Group[],
  allocation: Map<string, "train" | "holdout">,
  intentIds: readonly string[],
): RoundCoverage[] {
  const totals = intentIds.map(() => 0);
  const holdoutCounts = intentIds.map(() => 0);
  const components = intentIds.map(() => new Set<string>());
  const index = new Map(intentIds.map((intent, position) => [intent, position]));
  for (const group of groups) {
    if (!group.included.length) {
      continue;
    }
    const side = allocation.get(group.id);
    for (const candidate of group.included) {
      const position = index.get(candidate.decision.annotation.intent)!;
      totals[position]! += 1;
      components[position]!.add(group.id);
      if (side === "holdout") {
        holdoutCounts[position]! += 1;
      }
    }
  }
  return intentIds.map((intent, position) => ({
    intent,
    total: totals[position]!,
    components: components[position]!.size,
    train: totals[position]! - holdoutCounts[position]!,
    holdout: holdoutCounts[position]!,
  }));
}

export class RoundEngine {
  constructor(
    private readonly corpus: Corpus,
    private readonly workspace: Workspace,
    private readonly clock: () => string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  registerRecipient(value: unknown, actor: string) {
    const data = fields(value, ["id", "name"]);
    const recipientId = id(data.id, "团队编号");
    if (this.corpus.recipient(recipientId)) {
      conflict("recipient_exists", "团队编号已存在");
    }
    const name = typeof data.name === "string" && data.name.trim() && data.name.length <= 120
      ? data.name.trim()
      : invalid("团队名称需要 1 至 120 字的非空文本");
    const at = this.clock();
    this.corpus.addRecipient({ id: recipientId, name, actor, at });
    return this.corpus.recipient(recipientId);
  }

  listRecipients(after: string, limit: number) {
    const rows = this.corpus.recipients(after, limit + 1);
    return { items: rows.slice(0, limit), next: rows.length > limit ? rows.at(-1)!.id : null };
  }

  exposure(recipientId: string) {
    this.expectRecipient(recipientId);
    const rows = this.corpus.exposureOf(recipientId);
    return {
      recipient: recipientId,
      items: rows.map((row) => row.item),
      content: rows.filter((row) => row.kind === "content").map((row) => row.item),
      relations: rows.filter((row) => row.kind === "relation").map((row) => row.item),
    };
  }

  private expectRecipient(recipientId: string) {
    const recipient = this.corpus.recipient(recipientId);
    if (!recipient) {
      missing("团队");
    }
    return recipient!;
  }

  private gather(recipientId: string, policy: SplitPolicy) {
    const taxonomy = this.workspace.taxonomy(policy.taxonomy);
    const candidates = this.corpus.allCandidates(policy.taxonomy);
    const exposure = this.corpus.exposureOf(recipientId);
    const exposureItems = [...new Set(exposure.map((row) => row.item))];
    const synthetic: Candidate[] = [];
    const seen = new Set(candidates.map((candidate) => candidate.question.id));
    for (const itemId of exposureItems) {
      if (seen.has(itemId)) {
        continue;
      }
      const question = this.corpus.question(itemId);
      if (!question) {
        continue;
      }
      const revision = this.corpus.questionRevision(itemId, question.latest);
      if (!revision || revision.taxonomy !== policy.taxonomy) {
        continue;
      }
      // 已撤回或不再作为候选的历史曝光项仍进入联组图，使曝光约束可经家族/相似关系传播
      synthetic.push({ question, revision, decision: this.corpus.decision(itemId, question.latest) });
    }
    return { taxonomy, candidates, exposureItems, synthetic };
  }

  private buildRoundGroups(
    candidates: readonly Candidate[],
    synthetic: readonly Candidate[],
    exposureItems: readonly string[],
  ) {
    const groups = formGroups([...candidates, ...synthetic]);
    const conflictBlocks = keepRepresentatives(groups);
    const syntheticIds = new Set(synthetic.map((candidate) => candidate.question.id));
    // 合成成员来自历史曝光（可能已撤回或不再是候选），只参与联组与污染传播，不参与分配
    for (const group of groups) {
      group.included = group.included.filter((candidate) => !syntheticIds.has(candidate.question.id));
    }
    const exposed = new Set(exposureItems);
    const facts = groups.map((group) =>
      groupFactOf(group, group.members.some((member) => exposed.has(member.question.id))));
    const pending = candidates.filter((candidate) => !candidate.decision).map((candidate) => candidate.question.id);
    const blocks: RoundBlock[] = [];
    if (pending.length) {
      blocks.push({ code: "pending_review", items: pending.sort(compare) });
    }
    for (const block of conflictBlocks) {
      blocks.push({ code: "conflicting_canonical", items: block.items });
    }
    return { groups, facts, blocks };
  }

  create(value: unknown): RoundView {
    const command = readRoundCreate(value);
    this.expectRecipient(command.recipient);
    if (this.corpus.round(command.id)) {
      conflict("round_exists", "轮次编号已存在");
    }
    this.corpus.saveRound(command.id, command.recipient, { placeholder: true }, this.clock());
    const doc = this.compile(command.id, command.recipient, command.policy, command.budget, undefined);
    this.persist(doc);
    return this.view(doc);
  }

  private compile(
    roundId: string,
    recipientId: string,
    policy: SplitPolicy,
    budget: SolverBudget,
    previous: RoundDocument | undefined,
  ): RoundDocument {
    const { taxonomy, candidates, exposureItems, synthetic } = this.gather(recipientId, policy);
    const inputFingerprint = snapshotInputs(candidates, exposureItems);
    const exposureFingerprint = fingerprint([...exposureItems].sort(compare));
    const { groups, facts, blocks } = this.buildRoundGroups(candidates, synthetic, exposureItems);

    const priorFacts = new Map((previous?.groups ?? []).map((fact) => [fact.factKey, fact]));
    let reused = 0;
    for (const fact of facts) {
      const match = priorFacts.get(fact.factKey);
      const isReused = Boolean(match && match.tainted === fact.tainted);
      if (isReused) {
        reused += 1;
      }
      this.corpus.putRoundFact(roundId, fact.factKey, "group", isReused, fact);
    }

    const now = this.clock();
    const doc: RoundDocument = {
      id: roundId,
      recipient: recipientId,
      policy,
      budget,
      inputFingerprint,
      exposureFingerprint,
      blocks,
      groups: facts,
      factsReused: reused,
      coverage: [],
      allocation: null,
      score: null,
      status: "undetermined",
      phases: [],
      nodes: 0,
      stale: { input: false, exposure: false },
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };

    if (blocks.length > 0) {
      doc.status = blocks.some((block) => block.code === "pending_review")
        ? "blocked_pending_review"
        : "blocked_conflicting_canonical";
      return doc;
    }
    return this.solve(doc, taxonomy, groups, previous);
  }

  private solve(
    doc: RoundDocument,
    taxonomy: Taxonomy,
    groups: Group[],
    previous: RoundDocument | undefined,
  ): RoundDocument {
    const intentIds = taxonomy.intents.map((intent) => intent.id).sort(compare);
    const taintedIds = new Set(doc.groups.filter((fact) => fact.tainted).map((fact) => fact.groupId));
    const groupById = new Map(groups.map((group) => [group.id, group]));
    const previousPhases = new Map((previous?.phases ?? []).map((phase) => [phase.phase, phase]));
    const inputsChanged = !previous || previous.inputFingerprint !== doc.inputFingerprint;
    const exposureChanged = !previous || previous.exposureFingerprint !== doc.exposureFingerprint;

    const runPhase = (phase: "locked" | "unlocked", locks: ReadonlySet<string>): SolverPhaseState => {
      const buckets = buildBuckets(groups, intentIds, doc.policy, locks);
      const byId = new Map(buckets.map((bucket) => [bucket.groupId, bucket]));
      const prior = previousPhases.get(phase);
      const canResume = Boolean(prior?.state) && !inputsChanged && !(phase === "locked" && exposureChanged);
      const state = canResume ? prior!.state : startSolver(buckets, intentIds, phase);
      const outcome = runSolver(state!, byId, doc.policy, doc.budget, this.now);
      return { phase, state, outcome };
    };

    const lockedPhase = runPhase("locked", taintedIds);
    doc.phases = [lockedPhase];
    doc.nodes = lockedPhase.outcome?.nodes ?? 0;

    if (lockedPhase.outcome?.verdict === "feasible") {
      doc.status = "feasible";
      this.applyPhase(doc, lockedPhase, intentIds, groupById);
      return doc;
    }

    const unlockedPhase = runPhase("unlocked", new Set());
    doc.phases.push(unlockedPhase);
    doc.nodes += unlockedPhase.outcome?.nodes ?? 0;

    if (unlockedPhase.outcome?.verdict === "feasible") {
      doc.status = "exposure_locked";
      this.applyPhase(doc, unlockedPhase, intentIds, groupById);
      return doc;
    }
    if (unlockedPhase.outcome?.verdict === "infeasible") {
      doc.status = "infeasible";
      doc.coverage = coverageOf(groups, new Map(), intentIds);
      return doc;
    }
    doc.status = "undetermined";
    return doc;
  }

  private applyPhase(
    doc: RoundDocument,
    phase: SolverPhaseState,
    intentIds: readonly string[],
    groupById: Map<string, Group>,
  ): void {
    const holdoutIds = new Set(phase.outcome?.selected ?? []);
    const allocation = new Map<string, "train" | "holdout">();
    for (const groupId of groupById.keys()) {
      allocation.set(groupId, holdoutIds.has(groupId) ? "holdout" : "train");
    }
    doc.allocation = Object.fromEntries(allocation);
    doc.coverage = coverageOf([...groupById.values()], allocation, intentIds);
    doc.score = phase.outcome?.score ?? null;
  }

  private persist(doc: RoundDocument): void {
    this.corpus.saveRound(doc.id, doc.recipient, doc, doc.updatedAt);
  }

  private load(roundId: string): RoundDocument {
    const row = this.corpus.round(roundId);
    if (!row) {
      missing("轮次");
    }
    return row!.document as RoundDocument;
  }

  private currentFingerprints(doc: RoundDocument) {
    const { candidates, exposureItems } = this.gather(doc.recipient, doc.policy);
    return {
      input: snapshotInputs(candidates, exposureItems),
      exposure: fingerprint([...exposureItems].sort(compare)),
    };
  }

  advance(roundId: string, budgetValue?: unknown): RoundView {
    const doc = this.load(roundId);
    const budget = budgetValue === undefined ? doc.budget : readBudget(budgetValue);
    const next = this.compile(doc.id, doc.recipient, doc.policy, budget, doc);
    this.persist(next);
    return this.detail(roundId);
  }

  refresh(roundId: string): RoundView {
    const doc = this.load(roundId);
    const prints = this.currentFingerprints(doc);
    if (prints.input === doc.inputFingerprint && prints.exposure === doc.exposureFingerprint) {
      doc.stale = { input: false, exposure: false };
      this.persist(doc);
      return this.view(doc);
    }
    const next = this.compile(doc.id, doc.recipient, doc.policy, doc.budget, doc);
    this.persist(next);
    return this.detail(roundId);
  }

  detail(roundId: string): RoundView {
    const doc = this.load(roundId);
    const prints = this.currentFingerprints(doc);
    doc.stale = {
      input: prints.input !== doc.inputFingerprint,
      exposure: prints.exposure !== doc.exposureFingerprint,
    };
    return this.view(doc);
  }

  list(recipientId: string | undefined, after: string, limit: number) {
    if (recipientId) {
      this.expectRecipient(recipientId);
    }
    const rows = recipientId
      ? this.corpus.rounds(recipientId, after, limit + 1)
      : this.corpus.allRounds(after, limit + 1);
    const items = rows.slice(0, limit).map((row) => this.view(row.document as RoundDocument));
    return { items, next: rows.length > limit ? rows.at(-1)!.id : null };
  }

  private view(doc: RoundDocument): RoundView {
    const reconfirmReason: string[] = [];
    if (doc.stale.input) {
      reconfirmReason.push("input_changed");
    }
    if (doc.stale.exposure) {
      reconfirmReason.push("exposure_changed");
    }
    return { ...doc, canIssue: doc.status === "feasible" && reconfirmReason.length === 0, reconfirmReason };
  }

  issue(roundId: string, value: unknown, actor: string) {
    const command = fields(value, ["releaseId"]);
    const releaseId = id(command.releaseId, "发行编号");
    const doc = this.load(roundId);
    const prints = this.currentFingerprints(doc);
    const reasons: string[] = [];
    if (prints.input !== doc.inputFingerprint) {
      reasons.push("input_changed");
    }
    if (prints.exposure !== doc.exposureFingerprint) {
      reasons.push("exposure_changed");
    }
    if (reasons.length) {
      conflict("round_stale", "该分法所依据的语料或曝光已变化，须重新确认后再签发", reasons);
    }
    if (doc.status !== "feasible") {
      conflict("round_not_issuable", "当前轮次不存在可直接签发的有效分法", { status: doc.status });
    }
    if (this.corpus.release(releaseId)) {
      conflict("release_exists", "发行编号已存在");
    }
    const plan = this.buildPlan(doc);
    this.corpus.addRelease(releaseId, actor, this.clock(), plan);
    this.recordExposure(releaseId, doc);
    return {
      release: this.corpus.release(releaseId),
      allocation: doc.allocation,
      coverage: doc.coverage,
      status: doc.status,
    };
  }

  private buildPlan(doc: RoundDocument) {
    const { candidates, synthetic, taxonomy } = this.gather(doc.recipient, doc.policy);
    const groups = formGroups([...candidates, ...synthetic]);
    keepRepresentatives(groups);
    const allocation = new Map(Object.entries(doc.allocation ?? {}));
    const rows: CorpusRow[] = [];
    for (const group of groups) {
      const partition = allocation.get(group.id);
      if (!partition) {
        continue;
      }
      for (const { question, revision, decision } of group.included) {
        const annotation = decision!.annotation;
        if (annotation.outcome !== "include") {
          continue;
        }
        rows.push({
          itemId: question.id,
          revision: revision.number,
          text: revision.text,
          intent: annotation.intent,
          spans: annotation.spans,
          channel: question.channel,
          batch: question.batch,
          family: question.family,
          group: group.id,
          partition,
        });
      }
    }
    rows.sort((a, b) => compare(a.itemId, b.itemId));
    const summaries = groups.map((group) => summarizeGroup(group, allocation.get(group.id) ?? null));
    const manifest: Manifest = {
      format: 1,
      textRules: TEXT_RULES,
      splitRules: "intent-coverage-round-v1",
      policy: doc.policy,
      taxonomy,
      groups: summaries,
      coverage: doc.coverage,
      counts: {
        train: doc.coverage.reduce((sum, row) => sum + row.train, 0),
        holdout: doc.coverage.reduce((sum, row) => sum + row.holdout, 0),
      },
      excluded: [...candidates, ...synthetic]
        .filter((candidate) => candidate.decision?.annotation.outcome === "exclude").length,
      exactDuplicates: summaries.reduce((count, group) => count + group.duplicates.length, 0),
      exports: {
        train: packRows(rows.filter((row) => row.partition === "train")).receipt,
        holdout: packRows(rows.filter((row) => row.partition === "holdout")).receipt,
      },
    };
    return {
      fingerprint: fingerprint({ manifest, rows }),
      manifest,
      blocks: [] as Block[],
      rows,
    };
  }

  private recordExposure(releaseId: string, doc: RoundDocument): void {
    const at = this.clock();
    const rows = doc.groups
      .filter((fact) => doc.allocation?.[fact.groupId] === "train")
      .flatMap((fact) => fact.members.map((item) => ({
        recipient: doc.recipient, item, kind: "content" as const, release: releaseId, at,
      })));
    this.corpus.addExposure(rows);
  }

  claimLegacy(value: unknown, actor: string) {
    const data = fields(value, ["release", "recipient"]);
    const releaseId = id(data.release, "发行编号");
    const recipientId = id(data.recipient, "团队编号");
    this.expectRecipient(recipientId);
    const release = this.corpus.release(releaseId) ?? missing("发行");
    const existing = this.corpus.claimRecord(releaseId, recipientId);
    if (existing) {
      return { credential: existing.credential, replayed: true, claimedAt: existing.claimedAt };
    }
    const credential = `cred-${fingerprint([releaseId, recipientId, this.clock(), actor]).slice(0, 40)}`;
    const at = this.clock();
    this.corpus.claim({ release: releaseId, recipient: recipientId, credential, actor, at });
    const rows = release.manifest.groups
      .filter((group) => group.partition === "train")
      .flatMap((group) => group.members.map((item) => ({
        recipient: recipientId, item, kind: "content" as const, release: releaseId, at,
      })));
    this.corpus.addExposure(rows);
    return { credential, replayed: false, claimedAt: at };
  }

  claims(recipientId: string) {
    this.expectRecipient(recipientId);
    return { items: this.corpus.claimsOf(recipientId) };
  }
}
