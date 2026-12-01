import { compare } from "../input.js";
import { prepareText, type QuestionText } from "./text.js";

export interface Surface {
  key: string;
  tokens: string[];
  bigrams: ReadonlySet<string>;
  cues: string[];
}

export type Similarity =
  | { kind: "canonical"; score: 1 }
  | { kind: "near"; score: number; distance: number };

const cuePatterns = /[+−-]?\d+(?:[.,:/-]\d+)*(?:%)?|第[零一二三四五六七八九十百两]+|是不是|能不能|有没有|不可以|不允许|不用|不得|不能|未|无|免费|收费/gu;
const MAX_LENGTH_DIFFERENCE = 4;

export function surface(text: QuestionText): Surface {
  const key = text.tokens.join("");
  const bigrams = new Set<string>();
  for (let index = 1; index < text.tokens.length; index++) {
    bigrams.add(text.tokens[index - 1]! + text.tokens[index]!);
  }
  return {
    key,
    tokens: text.tokens,
    bigrams,
    cues: [...key.matchAll(cuePatterns)].map((match) => match[0]).sort(compare),
  };
}

function editDistance(left: readonly string[], right: readonly string[], maximum: number): number {
  const unreachable = maximum + 1;
  const width = 2 * maximum + 1;
  let previous = new Uint8Array(width);
  let current = new Uint8Array(width);
  previous.fill(unreachable);
  for (let column = 0; column <= Math.min(right.length, maximum); column++) {
    previous[maximum + column] = column;
  }
  for (let row = 1; row <= left.length; row++) {
    current.fill(unreachable);
    const start = Math.max(0, row - maximum);
    const end = Math.min(right.length, row + maximum);
    for (let column = start; column <= end; column++) {
      const position = column - row + maximum;
      if (column === 0) {
        current[position] = row;
        continue;
      }
      const substitution = left[row - 1] === right[column - 1] ? 0 : 1;
      current[position] = Math.min(
        (previous[position + 1] ?? unreachable) + 1,
        (current[position - 1] ?? unreachable) + 1,
        previous[position]! + substitution,
      );
    }
    [previous, current] = [current, previous];
  }
  return previous[right.length - left.length + maximum] ?? unreachable;
}

export function similarity(left: Surface, right: Surface): Similarity | undefined {
  if (left.key === right.key) {
    return { kind: "canonical", score: 1 };
  }
  if (Math.min(left.tokens.length, right.tokens.length) < 8
    || Math.abs(left.tokens.length - right.tokens.length) > MAX_LENGTH_DIFFERENCE
    || left.cues.length !== right.cues.length
    || left.cues.some((cue, index) => cue !== right.cues[index])) {
    return undefined;
  }
  let shared = 0;
  for (const gram of left.bigrams) {
    if (right.bigrams.has(gram)) {
      shared++;
    }
  }
  const union = left.bigrams.size + right.bigrams.size - shared;
  if (5 * shared < 3 * union) {
    return undefined;
  }
  const size = Math.max(left.tokens.length, right.tokens.length);
  const maximum = Math.min(MAX_LENGTH_DIFFERENCE, Math.floor(size / 5));
  const distance = editDistance(left.tokens, right.tokens, maximum);
  if (distance > maximum) {
    return undefined;
  }
  return { kind: "near", score: (size - distance) / size, distance };
}

export interface Form {
  itemId: string;
  revision: number;
  text: string;
}

export interface Duplicate {
  left: Form;
  right: Form;
  signal: Similarity;
}

export function* duplicateLinks(
  forms: readonly Form[],
  linked: (left: string, right: string) => boolean = () => false,
): Generator<Duplicate> {
  const prepared = forms.map((form) => ({ form, surface: surface(prepareText(form.text)) }));
  const exact = new Map<string, typeof prepared[number]>();
  const index = new Map<string, number[]>();
  for (const [position, entry] of prepared.entries()) {
    const previous = exact.get(entry.surface.key);
    if (previous) {
      yield {
        left: previous.form,
        right: entry.form,
        signal: { kind: "canonical", score: 1 },
      };
      continue;
    }
    exact.set(entry.surface.key, entry);
    const candidates = new Set<number>();
    for (const gram of entry.surface.bigrams) {
      const posting = index.get(gram) ?? [];
      for (const candidate of posting) {
        candidates.add(candidate);
      }
      posting.push(position);
      index.set(gram, posting);
    }
    for (const candidate of candidates) {
      const other = prepared[candidate]!;
      if (linked(other.form.itemId, entry.form.itemId)) {
        continue;
      }
      const signal = similarity(other.surface, entry.surface);
      if (signal) {
        yield { left: other.form, right: entry.form, signal };
      }
    }
  }
}
