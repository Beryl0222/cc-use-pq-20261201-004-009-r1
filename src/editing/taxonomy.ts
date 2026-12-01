import { conflict, invalid } from "../errors.js";
import { choice, fields, id, integer, labelText, list, string, unique } from "../input.js";
import { canonicalRange, matchedRanges, prepareText, TEXT_LIMIT, type Range } from "../language/text.js";

export const spanKinds = ["subject", "requested", "qualifier"] as const;
export type SpanKind = typeof spanKinds[number];

export interface Span extends Range {
  kind: SpanKind;
  quote: string;
}

interface Intent {
  id: string;
  name: string;
  description: string;
  required: SpanKind[];
  permitted: SpanKind[];
}

export interface Taxonomy {
  id: string;
  name: string;
  intents: Intent[];
}

export type Annotation =
  | { outcome: "include"; intent: string; spans: Span[] }
  | { outcome: "exclude"; reason: "ambiguous" | "out_of_scope" | "not_a_question" };

function spanSet(input: unknown, label: string, min: number): SpanKind[] {
  const result = list(input, label, min, spanKinds.length).map((part) => choice(part, label, spanKinds));
  unique(result, label);
  return spanKinds.filter((kind) => result.includes(kind));
}

function readIntent(value: unknown): Intent {
  const data = fields(value, ["id", "name", "description", "required", "permitted"]);
  const required = spanSet(data.required, "必标证据类型", 1);
  const permitted = spanSet(data.permitted, "可标证据类型", 1);
  if (required.some((kind) => !permitted.includes(kind))) {
    invalid("可标证据类型须涵盖所有必标证据类型");
  }
  return {
    id: id(data.id, "意图编号"),
    name: labelText(data.name, "意图名称", 60),
    description: labelText(data.description, "意图说明", 500),
    required,
    permitted,
  };
}

export function readTaxonomy(value: unknown): Taxonomy {
  const data = fields(value, ["id", "name", "intents"]);
  const intents = list(data.intents, "意图", 2, 32).map(readIntent);
  unique(intents.map((intent) => intent.id), "意图编号");
  unique(intents.map((intent) => intent.name), "意图名称");
  return {
    id: id(data.id, "标注规范编号"),
    name: labelText(data.name, "标注规范名称", 120),
    intents,
  };
}

function readSpan(value: unknown, text: ReturnType<typeof prepareText>, permitted: readonly SpanKind[]): Span {
  const data = fields(value, ["kind", "start", "end", "quote"]);
  const start = integer(data.start, "证据起点", 0, text.raw.length);
  const end = integer(data.end, "证据终点", 0, text.raw.length);
  const quote = string(data.quote, "引用原文", TEXT_LIMIT);
  if (text.raw.slice(start, end) !== quote) {
    invalid("引用与该修订的原文不一致", { start, end });
  }
  const range = canonicalRange(text, { start, end });
  return {
    kind: choice(data.kind, "证据类型", permitted),
    ...range,
    quote: text.raw.slice(range.start, range.end),
  };
}

export function readAnnotation(value: unknown, taxonomy: Taxonomy, raw: string): Annotation {
  const data = fields(value, ["outcome"], ["reason", "intent", "spans"]);
  const outcome = choice(data.outcome, "审阅结论", ["include", "exclude"] as const);
  if (outcome === "exclude") {
    fields(data, ["outcome", "reason"]);
    return {
      outcome,
      reason: choice(data.reason, "排除原因", ["ambiguous", "out_of_scope", "not_a_question"] as const),
    };
  }
  fields(data, ["outcome", "intent", "spans"]);
  const intent = taxonomy.intents.find((item) => item.id === data.intent);
  if (!intent) {
    invalid("意图须来自该修订所用标注规范");
  }
  const text = prepareText(raw);
  const spans = list(data.spans, "证据", 1, 12)
    .map((item) => readSpan(item, text, intent.permitted))
    .sort((left, right) => left.start - right.start || left.end - right.end);
  for (const [index, span] of spans.entries()) {
    if (index > 0 && spans[index - 1]!.end > span.start) {
      invalid("同一次标注的证据不能重叠");
    }
  }
  const missing = intent.required.filter((kind) => !spans.some((span) => span.kind === kind));
  if (missing.length) {
    invalid("缺少必标证据类型", missing);
  }
  return { outcome, intent: intent.id, spans };
}

export function projectEvidence(annotation: Annotation, oldText: string, newText: string): Annotation {
  if (annotation.outcome === "exclude") {
    return annotation;
  }
  const oldPrepared = prepareText(oldText);
  const nextPrepared = prepareText(newText);
  if (oldPrepared.tokens.join("") !== nextPrepared.tokens.join("")) {
    conflict("text_changed", "仅同一归一化问句可以迁移原审校；请重新审阅");
  }
  const spans = annotation.spans.map((span) => {
    const tokens = oldPrepared.tokens.filter((_, index) => {
      const range = oldPrepared.tokenRanges[index]!;
      return range.start >= span.start && range.end <= span.end;
    });
    const oldMatches = matchedRanges(oldPrepared, tokens);
    const nextMatches = matchedRanges(nextPrepared, tokens);
    const index = oldMatches.findIndex((range) => range.start === span.start && range.end === span.end);
    const range = nextMatches[index];
    if (index < 0 || !range || nextMatches.length !== oldMatches.length) {
      conflict("unaligned_span", "证据无法完整投影到修订内容；请重新审阅", { kind: span.kind });
    }
    return { kind: span.kind, ...range, quote: newText.slice(range.start, range.end) };
  });
  return { ...annotation, spans };
}
