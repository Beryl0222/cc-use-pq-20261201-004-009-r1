import { prepareText, type Range, type QuestionText } from "./text.js";
import { surface, similarity, type Similarity } from "./variants.js";

interface Evidence {
  query: Range;
  candidate: Range;
  queryQuote: string;
  candidateQuote: string;
}

interface TextEvidence {
  signal: Similarity;
  shared: Evidence[];
}

// 共同前后缀仅用于定位表面相似处。重复字符的未知对齐保持在中间差异内。
function commonEdges(query: readonly string[], candidate: readonly string[]): [number, number] {
  let prefix = 0;
  let suffix = 0;
  const shorter = Math.min(query.length, candidate.length);
  while (prefix < shorter && query[prefix] === candidate[prefix]) {
    prefix++;
  }
  while (suffix < shorter - prefix && query.at(-1 - suffix) === candidate.at(-1 - suffix)) {
    suffix++;
  }
  return [prefix, suffix];
}

function boundary(text: QuestionText, index: number): boolean {
  return index === 0 || index === text.tokens.length
    || text.tokenRanges[index - 1]!.start !== text.tokenRanges[index]!.start;
}

function ranges(text: QuestionText, side: "prefix" | "suffix", length: number): Range {
  const first = side === "prefix" ? 0 : text.tokens.length - length;
  const last = first + length - 1;
  return { start: text.tokenRanges[first]!.start, end: text.tokenRanges[last]!.end };
}

export function diagnose(query: QuestionText, candidate: QuestionText): TextEvidence | undefined {
  const signal = similarity(surface(query), surface(candidate));
  if (!signal) {
    return undefined;
  }
  let [prefix, suffix] = commonEdges(query.tokens, candidate.tokens);
  while (prefix > 0 && (!boundary(query, prefix) || !boundary(candidate, prefix))) {
    prefix--;
  }
  while (suffix > 0 && (!boundary(query, query.tokens.length - suffix)
    || !boundary(candidate, candidate.tokens.length - suffix))) {
    suffix--;
  }
  const shared: Evidence[] = [];
  for (const [side, length] of [["prefix", prefix], ["suffix", suffix]] as const) {
    if (length === 0) {
      continue;
    }
    const left = ranges(query, side, length);
    const right = ranges(candidate, side, length);
    shared.push({
      query: left,
      candidate: right,
      queryQuote: query.raw.slice(left.start, left.end),
      candidateQuote: candidate.raw.slice(right.start, right.end),
    });
  }
  return { signal, shared };
}

export function normalizedPreview(value: unknown) {
  const text = prepareText(value);
  return {
    raw: text.raw,
    normalized: text.tokens.join(""),
    characters: text.tokens.map((token, index) => ({ token, ...text.tokenRanges[index]! })),
  };
}
