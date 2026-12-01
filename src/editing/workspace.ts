import { conflict, missing, Problem } from "../errors.js";
import { compare, fields, id, integer, labelText } from "../input.js";
import { diagnose, normalizedPreview } from "../language/diagnose.js";
import { prepareText, TEXT_RULES } from "../language/text.js";
import { MAX_CANDIDATES } from "../publication/plan.js";
import type { Corpus } from "../storage/corpus.js";
import { revisionChange } from "./history.js";
import { expectLive, expectVersion, newQuestion, reviseQuestion, type Question } from "./question.js";
import { adjudicate, carryDecision, receiveVote, stateOf, type Vote } from "./review.js";
import { readTaxonomy, type Taxonomy } from "./taxonomy.js";

export const roles = ["editor", "reviewer", "adjudicator", "publisher", "reader"] as const;
export interface Actor {
  id: string;
  role: typeof roles[number];
}

interface StringPage {
  after: string;
  limit: number;
}

interface QueuePage extends StringPage {
  taxonomy?: string;
}

function page<T, Cursor>(values: T[], limit: number, cursor: (value: T) => Cursor) {
  const items = values.slice(0, limit);
  return { items, next: values.length > limit ? cursor(items.at(-1)!) : null };
}

export class Workspace {
  constructor(private readonly corpus: Corpus, private readonly clock: () => string) {}

  define(value: unknown): Taxonomy {
    const taxonomy = readTaxonomy(value);
    if (this.corpus.taxonomy(taxonomy.id)) {
      conflict("taxonomy_exists", "标注规范编号已存在，需另建编号");
    }
    this.corpus.addTaxonomy(taxonomy);
    return taxonomy;
  }

  taxonomy(taxonomyId: string): Taxonomy {
    return this.corpus.taxonomy(taxonomyId) ?? missing("标注规范");
  }

  taxonomies(options: StringPage) {
    return page(this.corpus.taxonomies(options.after, options.limit + 1), options.limit, (item) => item.id);
  }

  ingest(value: unknown, actor: Actor) {
    const { question, revision } = newQuestion(value, actor.id);
    this.taxonomy(revision.taxonomy);
    if (this.corpus.question(question.id)) {
      conflict("item_exists", "问句编号已存在");
    }
    this.corpus.addQuestion(question, revision);
    return { question, revision, state: "awaiting_review" };
  }

  variants(value: unknown) {
    const data = fields(value, ["taxonomy", "text"], ["limit"]);
    const taxonomy = this.taxonomy(id(data.taxonomy, "标注规范编号"));
    const limit = data.limit === undefined ? 12 : integer(data.limit, "候选条数", 1, 50);
    const text = prepareText(data.text);
    const candidates = this.corpus.candidates(taxonomy.id, MAX_CANDIDATES + 1);
    if (candidates.length > MAX_CANDIDATES) {
      conflict("candidate_limit", "该标注规范的当前问句数超出变体检查上限");
    }
    const matches = candidates.flatMap(({ question, revision }) => {
      const evidence = diagnose(text, prepareText(revision.text));
      if (!evidence) {
        return [];
      }
      return [{ itemId: question.id, family: question.family, revision: revision.number, text: revision.text, ...evidence }];
    });
    matches.sort((left, right) => right.signal.score - left.signal.score || compare(left.itemId, right.itemId));
    return {
      taxonomy: taxonomy.id,
      textRules: TEXT_RULES,
      ...normalizedPreview(text.raw),
      total: matches.length,
      items: matches.slice(0, limit),
    };
  }

  private question(itemId: string): Question {
    return this.corpus.question(itemId) ?? missing("问句");
  }

  private revision(itemId: string, number: number) {
    return this.corpus.revision(itemId, number) ?? missing("该修订");
  }

  revise(itemId: string, value: unknown, actor: Actor) {
    const question = this.question(itemId);
    const previous = this.revision(itemId, question.latest);
    const revision = reviseQuestion(value, actor.id, question, previous);
    const taxonomy = this.taxonomy(revision.taxonomy);
    const decision = revision.carry
      ? carryDecision(actor.id, previous, revision, taxonomy, this.corpus.decision(itemId, previous.number))
      : undefined;
    this.corpus.addRevision(revision);
    if (decision) {
      this.corpus.addDecision(itemId, revision.number, decision);
    }
    return {
      question: this.question(itemId),
      revision,
      state: stateOf([], decision),
      decision: decision ?? null,
    };
  }

  vote(itemId: string, value: unknown, actor: Actor) {
    const question = this.question(itemId);
    const revision = this.revision(itemId, question.latest);
    const taxonomy = this.taxonomy(revision.taxonomy);
    const votes = this.corpus.votes(itemId, revision.number);
    const { vote, agreement } = receiveVote(
      value, actor.id, question, revision, taxonomy, votes, this.corpus.decision(itemId, revision.number),
    );
    this.corpus.addVote(itemId, revision.number, votes.length + 1, vote);
    if (agreement) {
      this.corpus.addDecision(itemId, revision.number, agreement);
    }
    return {
      version: question.version + 1,
      revision: revision.number,
      vote: vote.annotation,
      state: stateOf([...votes, vote], agreement),
    };
  }

  decide(itemId: string, value: unknown, actor: Actor) {
    const question = this.question(itemId);
    const revision = this.revision(itemId, question.latest);
    const taxonomy = this.taxonomy(revision.taxonomy);
    const votes = this.corpus.votes(itemId, revision.number);
    const decision = adjudicate(
      value, actor.id, question, revision, taxonomy, votes, this.corpus.decision(itemId, revision.number),
    );
    this.corpus.addDecision(itemId, revision.number, decision);
    this.corpus.touch(itemId);
    return {
      version: question.version + 1,
      revision: revision.number,
      decision,
      state: stateOf(votes, decision),
    };
  }

  withdraw(itemId: string, value: unknown, actor: Actor) {
    const data = fields(value, ["version", "reason"]);
    const question = this.question(itemId);
    expectVersion(question, data.version);
    expectLive(question);
    const reason = labelText(data.reason, "撤回理由", 500);
    this.corpus.withdraw(itemId, actor.id, reason, this.clock());
    return {
      question: this.question(itemId),
      withdrawal: this.corpus.withdrawal(itemId),
    };
  }

  private visibleVotes(actor: Actor, votes: Vote[], question: Question, revisionActor: string): Vote[] {
    const isIndependent = actor.id !== question.author && actor.id !== revisionActor
      && votes.every((vote) => vote.actor !== actor.id);
    if (actor.role === "adjudicator" && isIndependent && votes.length === 2) {
      return votes;
    }
    return votes.filter((vote) => vote.actor === actor.id);
  }

  detail(itemId: string, revisionNumber: number | undefined, actor: Actor) {
    const question = this.question(itemId);
    const revision = this.revision(itemId, revisionNumber ?? question.latest);
    const decision = this.corpus.decision(itemId, revision.number);
    const votes = this.corpus.votes(itemId, revision.number);
    const { graphemes } = prepareText(revision.text);
    return {
      question,
      revision,
      textRules: TEXT_RULES,
      boundaries: [0, ...graphemes.map((entry) => entry.end)],
      state: stateOf(votes, decision),
      voteCount: votes.length,
      votes: this.visibleVotes(actor, votes, question, revision.actor),
      decision: decision ?? null,
      withdrawal: this.corpus.withdrawal(itemId) ?? null,
    };
  }

  compare(itemId: string, from: number, to: number) {
    this.question(itemId);
    const old = this.revision(itemId, from);
    const current = this.revision(itemId, to);
    return revisionChange(old, current, this.corpus.decision(itemId, from));
  }

  issuances(itemId: string, options: StringPage) {
    this.question(itemId);
    const rows = this.corpus.issuances(itemId, options.after, options.limit + 1);
    return page(rows, options.limit, (row) => row.release);
  }

  history(itemId: string, after: number, limit: number) {
    this.question(itemId);
    return page(this.corpus.revisions(itemId, after, limit + 1), limit, (item) => item.number);
  }

  queue(options: QueuePage, actor: Actor) {
    if (options.taxonomy) {
      this.taxonomy(options.taxonomy);
    }
    if (actor.role !== "reviewer" && actor.role !== "adjudicator") {
      throw new Problem(403, "forbidden", "该角色没有审校队列");
    }
    const records = this.corpus.queue(actor.role, actor.id, { ...options, limit: options.limit + 1 });
    const entries = records.map(({ question, revision, voteCount }) => ({
      itemId: question.id,
      revision: revision.number,
      version: question.version,
      taxonomy: revision.taxonomy,
      text: revision.text,
      voteCount,
    }));
    return page(entries, options.limit, (item) => item.itemId);
  }
}

function pageLimit(value: unknown): number {
  if (value === undefined) {
    return 25;
  }
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  return integer(number, "每页数量", 1, 100);
}

export function queueOptions(input: Record<string, string>): QueuePage {
  const data = fields(input, [], ["after", "limit", "taxonomy"]);
  return {
    after: data.after === undefined ? "" : id(data.after, "分页位置"),
    limit: pageLimit(data.limit),
    taxonomy: data.taxonomy === undefined ? undefined : id(data.taxonomy, "标注规范编号"),
  };
}
