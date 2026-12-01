import { prepareText, type QuestionText, type Range } from "../language/text.js";
import type { Revision } from "./question.js";
import type { Decision } from "./review.js";
import type { Span } from "./taxonomy.js";

interface TextChange {
  old: Range;
  current: Range;
  before: string;
  after: string;
}

function stablePrefix(left: QuestionText, right: QuestionText): number {
  let length = 0;
  while (length < left.graphemes.length && length < right.graphemes.length
    && left.graphemes[length]!.raw === right.graphemes[length]!.raw) {
    length++;
  }
  return length;
}

function stableSuffix(left: QuestionText, right: QuestionText, prefix: number): number {
  let length = 0;
  while (length < left.graphemes.length - prefix && length < right.graphemes.length - prefix
    && left.graphemes.at(-1 - length)!.raw === right.graphemes.at(-1 - length)!.raw) {
    length++;
  }
  return length;
}

function changedArea(text: QuestionText, prefix: number, suffix: number): Range {
  return {
    start: text.graphemes[prefix - 1]?.end ?? 0,
    end: text.graphemes[text.graphemes.length - suffix - 1]?.end ?? 0,
  };
}

function changeBetween(left: QuestionText, right: QuestionText): TextChange | null {
  if (left.raw === right.raw) {
    return null;
  }
  const prefix = stablePrefix(left, right);
  const suffix = stableSuffix(left, right, prefix);
  const old = changedArea(left, prefix, suffix);
  const current = changedArea(right, prefix, suffix);
  return {
    old,
    current,
    before: left.raw.slice(old.start, old.end),
    after: right.raw.slice(current.start, current.end),
  };
}

function shift(span: Span, change: TextChange | null): Range | undefined {
  if (!change || span.end <= change.old.start) {
    return { start: span.start, end: span.end };
  }
  if (span.start >= change.old.end) {
    const delta = change.current.end - change.old.end;
    return { start: span.start + delta, end: span.end + delta };
  }
  return undefined;
}

function observations(decision: Decision | undefined, next: QuestionText, change: TextChange | null) {
  if (decision?.annotation.outcome !== "include") {
    return [];
  }
  return decision.annotation.spans.map((source) => {
    const range = shift(source, change);
    if (!range || next.raw.slice(range.start, range.end) !== source.quote) {
      return { source, intactAt: null };
    }
    const start = next.tokenRanges.some((part) => part.start === range.start);
    const end = next.tokenRanges.some((part) => part.end === range.end);
    return { source, intactAt: start && end ? range : null };
  });
}

export function revisionChange(old: Revision, current: Revision, priorDecision?: Decision) {
  const left = prepareText(old.text);
  const right = prepareText(current.text);
  const change = changeBetween(left, right);
  return {
    itemId: current.itemId,
    from: old.number,
    to: current.number,
    taxonomyChanged: old.taxonomy !== current.taxonomy,
    sameNormalizedText: left.tokens.join("") === right.tokens.join(""),
    change,
    previousEvidence: observations(priorDecision, right, change),
  };
}
