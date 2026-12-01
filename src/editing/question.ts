import { conflict } from "../errors.js";
import { choice, fields, id, integer, labelText } from "../input.js";
import { prepareText } from "../language/text.js";

export interface Question {
  id: string;
  family: string;
  channel: "desk" | "tour" | "inbox";
  batch: string;
  author: string;
  latest: number;
  version: number;
  withdrawn: boolean;
}

export interface Revision {
  itemId: string;
  number: number;
  taxonomy: string;
  actor: string;
  text: string;
  note: string;
  parent: number | null;
  carry: boolean;
}

export function newQuestion(value: unknown, actor: string): { question: Question; revision: Revision } {
  const data = fields(value, ["id", "family", "channel", "batch", "taxonomy", "text", "note"]);
  const question: Question = {
    id: id(data.id, "问句编号"),
    family: id(data.family, "问法家族"),
    channel: choice(data.channel, "采集渠道", ["desk", "tour", "inbox"] as const),
    batch: id(data.batch, "采集批次"),
    author: actor,
    latest: 1,
    version: 1,
    withdrawn: false,
  };
  const revision: Revision = {
    itemId: question.id,
    number: 1,
    taxonomy: id(data.taxonomy, "标注规范编号"),
    actor,
    text: prepareText(data.text).raw,
    note: labelText(data.note, "录入说明", 300),
    parent: null,
    carry: false,
  };
  return { question, revision };
}

export function expectVersion(question: Question, version: unknown): void {
  const expected = integer(version, "当前语料版本", 1);
  if (question.version !== expected) {
    conflict("stale_item", "问句已有更新，请重新读取", {
      version: question.version,
      revision: question.latest,
    });
  }
}

export function expectLive(question: Question): void {
  if (question.withdrawn) {
    conflict("withdrawn", "已撤回的问句不接受新的审校和修订");
  }
}

export function reviseQuestion(value: unknown, actor: string, question: Question, parent: Revision): Revision {
  const data = fields(value, ["version", "taxonomy", "text", "note", "policy"]);
  expectVersion(question, data.version);
  expectLive(question);
  const text = prepareText(data.text).raw;
  const taxonomy = id(data.taxonomy, "标注规范编号");
  if (parent.text === text && parent.taxonomy === taxonomy) {
    conflict("unchanged", "问句与标注规范均未变化");
  }
  const carry = choice(data.policy, "修订审校方式", ["fresh", "carry"] as const) === "carry";
  if (carry && parent.taxonomy !== taxonomy) {
    conflict("taxonomy_changed", "标注规范变化后需要重新审阅");
  }
  return {
    itemId: question.id,
    number: parent.number + 1,
    taxonomy,
    actor,
    text,
    note: labelText(data.note, "修订说明", 300),
    parent: parent.number,
    carry,
  };
}
