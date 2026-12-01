import { invalid } from "../errors.js";
import { string } from "../input.js";

export interface Range {
  start: number;
  end: number;
}

export interface Grapheme extends Range {
  raw: string;
  normalized: string;
}

export interface QuestionText {
  raw: string;
  graphemes: Grapheme[];
  tokens: string[];
  tokenRanges: Range[];
}

const segmentation = new Intl.Segmenter("zh-Hans", { granularity: "grapheme" });
const ignorable = /^[\p{White_Space}\p{P}]+$/u;
const whitespace = /^\p{White_Space}+$/u;
const latinOrDigit = /[\p{Script=Latin}0-9]/u;
const arabicDigit = /^\d$/u;
const numericalPunctuation = new Set([".", ",", "/", ":", "-", "%", "+"]);
export const TEXT_LIMIT = 400;
export const TEXT_RULES = "zh-question-graphemes-v1";

function protectedPunctuation(graphemes: readonly Grapheme[], index: number): boolean {
  const current = graphemes[index]!.normalized;
  if (!numericalPunctuation.has(current)) {
    return false;
  }
  const previous = graphemes[index - 1]?.normalized ?? "";
  const next = graphemes[index + 1]?.normalized ?? "";
  if (current === "%") {
    return arabicDigit.test(previous);
  }
  if (current === "-" || current === "+") {
    return arabicDigit.test(next);
  }
  return arabicDigit.test(previous) && arabicDigit.test(next);
}

function wordSeparator(graphemes: readonly Grapheme[], index: number): boolean {
  const previous = graphemes[index - 1]?.normalized;
  if (!previous || !latinOrDigit.test([...previous].at(-1)!)) {
    return false;
  }
  for (let next = index + 1; next < graphemes.length; next++) {
    const following = graphemes[next]!.normalized;
    if (!whitespace.test(following)) {
      return latinOrDigit.test([...following][0]!);
    }
  }
  return false;
}

export function prepareText(value: unknown): QuestionText {
  const raw = string(value, "问句", TEXT_LIMIT);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Bidi_Control}]/u.test(raw)) {
    invalid("问句含不可展示的控制字符");
  }
  const graphemes = Array.from(segmentation.segment(raw), ({ segment, index }) => ({
    raw: segment,
    start: index,
    end: index + segment.length,
    normalized: segment.normalize("NFKC").toLowerCase(),
  }));
  const tokens: string[] = [];
  const tokenRanges: Range[] = [];
  for (const [index, entry] of graphemes.entries()) {
    if (whitespace.test(entry.normalized) && wordSeparator(graphemes, index)) {
      tokens.push(" ");
      tokenRanges.push({ start: entry.start, end: entry.end });
      continue;
    }
    if (!ignorable.test(entry.normalized) || protectedPunctuation(graphemes, index)) {
      for (const token of entry.normalized) {
        tokens.push(token);
        tokenRanges.push({ start: entry.start, end: entry.end });
      }
    }
  }
  if (!tokens.some((token) => /[\p{L}\p{N}]/u.test(token))) {
    invalid("问句必须包含文字或数字");
  }
  return { raw, graphemes, tokens, tokenRanges };
}

export function canonicalRange(text: QuestionText, range: Range): Range {
  if (range.start >= range.end
    || !text.graphemes.some((part) => part.start === range.start)
    || !text.graphemes.some((part) => part.end === range.end)) {
    invalid("证据跨度须按原文 UTF-16 下标选取完整字符", range);
  }
  const covered = text.tokenRanges.filter((part, index) =>
    text.tokens[index] !== " " && part.start >= range.start && part.end <= range.end,
  );
  if (covered.length === 0) {
    invalid("证据跨度需要包含非空白、非断句字符", range);
  }
  return { start: covered[0]!.start, end: covered.at(-1)!.end };
}

export function matchedRanges(text: QuestionText, tokens: readonly string[]): Range[] {
  if (tokens.length === 0) {
    return [];
  }
  const result: Range[] = [];
  let previous: Range | undefined;
  for (let start = 0; start + tokens.length <= text.tokens.length; start++) {
    if (!tokens.every((token, offset) => text.tokens[start + offset] === token)) {
      continue;
    }
    const head = text.tokenRanges[start]!;
    const tail = text.tokenRanges[start + tokens.length - 1]!;
    if (start > 0 && text.tokenRanges[start - 1]!.start === head.start) {
      continue;
    }
    if (text.tokenRanges[start + tokens.length]?.start === tail.start) {
      continue;
    }
    const range = { start: head.start, end: tail.end };
    if (previous?.start !== range.start || previous.end !== range.end) {
      result.push(range);
      previous = range;
    }
  }
  return result;
}
