import { conflict, Problem } from "../errors.js";
import { fields, fingerprint, integer, labelText } from "../input.js";
import { prepareText } from "../language/text.js";
import { expectLive, expectVersion, type Question, type Revision } from "./question.js";
import { projectEvidence, readAnnotation, type Annotation, type Taxonomy } from "./taxonomy.js";

export interface Vote {
  actor: string;
  annotation: Annotation;
}

export interface Decision {
  annotation: Annotation;
  method: "agreement" | "adjudication" | "carry";
  reviewers: string[];
  adjudicator: string | null;
  note: string | null;
  inheritedFrom: number | null;
}

export type ReviewState = "awaiting_review" | "awaiting_second" | "disputed" | "included" | "excluded";

export function stateOf(votes: readonly Vote[], decision?: Decision): ReviewState {
  if (decision) {
    return decision.annotation.outcome === "include" ? "included" : "excluded";
  }
  switch (votes.length) {
    case 0: return "awaiting_review";
    case 1: return "awaiting_second";
    default: return "disputed";
  }
}

function validateReviewTarget(
  data: { version?: unknown; revision?: unknown },
  question: Question,
  revision: Revision,
  actor: string,
): void {
  expectVersion(question, data.version);
  expectLive(question);
  if (integer(data.revision, "审阅修订号", 1) !== revision.number) {
    conflict("stale_revision", "仅可办理最新修订的审校");
  }
  if (actor === question.author || actor === revision.actor) {
    throw new Problem(403, "reviewer_conflict", "录入者与当前修订者不能审校此稿");
  }
}

export function receiveVote(
  value: unknown,
  actor: string,
  question: Question,
  revision: Revision,
  taxonomy: Taxonomy,
  votes: readonly Vote[],
  decision?: Decision,
): { vote: Vote; agreement?: Decision } {
  const data = fields(value, ["version", "revision", "annotation"]);
  validateReviewTarget(data, question, revision, actor);
  if (decision || votes.length >= 2) {
    conflict("voting_closed", "盲审已结束");
  }
  if (votes.some((vote) => vote.actor === actor)) {
    conflict("already_reviewed", "每人仅可提交一次审阅");
  }
  const annotation = readAnnotation(data.annotation, taxonomy, revision.text);
  const vote = { actor, annotation };
  const previous = votes[0];
  if (previous && fingerprint(previous.annotation) === fingerprint(annotation)) {
    const agreement: Decision = {
      annotation,
      method: "agreement",
      reviewers: [previous.actor, actor],
      adjudicator: null,
      note: null,
      inheritedFrom: null,
    };
    return { vote, agreement };
  }
  return { vote };
}

export function adjudicate(
  value: unknown,
  actor: string,
  question: Question,
  revision: Revision,
  taxonomy: Taxonomy,
  votes: readonly Vote[],
  decision?: Decision,
): Decision {
  const data = fields(value, ["version", "revision", "annotation", "note"]);
  validateReviewTarget(data, question, revision, actor);
  if (stateOf(votes, decision) !== "disputed") {
    conflict("no_dispute", "仅双人审阅不一致的修订可裁决");
  }
  if (votes.some((vote) => vote.actor === actor)) {
    throw new Problem(403, "adjudicator_conflict", "裁决人须独立于两名审阅人");
  }
  return {
    annotation: readAnnotation(data.annotation, taxonomy, revision.text),
    method: "adjudication",
    reviewers: votes.map((vote) => vote.actor),
    adjudicator: actor,
    note: labelText(data.note, "裁决理由", 500),
    inheritedFrom: null,
  };
}

export function carryDecision(
  actor: string,
  from: Revision,
  to: Revision,
  taxonomy: Taxonomy,
  decision?: Decision,
): Decision {
  if (!decision) {
    conflict("no_decision", "尚无可迁移的审校决定");
  }
  if (decision.reviewers.includes(actor) || actor === decision.adjudicator) {
    conflict("carry_conflict", "原审阅人或裁决人修改稿件后需重新审阅");
  }
  if (prepareText(from.text).tokens.join("") !== prepareText(to.text).tokens.join("")) {
    conflict("text_changed", "仅同一归一化问句可以迁移审校决定");
  }
  const annotation = projectEvidence(decision.annotation, from.text, to.text);
  return {
    ...decision,
    annotation: readAnnotation(annotation, taxonomy, to.text),
    method: "carry",
    inheritedFrom: from.number,
  };
}
