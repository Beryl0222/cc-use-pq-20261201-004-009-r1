import assert from "node:assert/strict";
import test from "node:test";
import { Problem } from "../src/errors.js";
import { canonicalRange, matchedRanges, prepareText } from "../src/language/text.js";
import { duplicateLinks, similarity, surface } from "../src/language/variants.js";
import { diagnose } from "../src/language/diagnose.js";
import { projectEvidence, readAnnotation, readTaxonomy, type Annotation } from "../src/editing/taxonomy.js";
import { annotation, phrase, taxonomy } from "./support.js";

function code(value: string) {
  return (error: unknown) => error instanceof Problem && error.code === value;
}

test("全角、组合字符和扩展汉字保留可回原文的下标", () => {
  const raw = "　Ａ e\u0301 𠮷 ㍿？";
  const text = prepareText(raw);
  assert.equal(text.raw, raw);
  assert.equal(text.tokens.join(""), "a é𠮷株式会社");
  assert.deepEqual(text.tokenRanges.slice(0, 4), [
    { start: 1, end: 2 },
    { start: 2, end: 3 },
    { start: 3, end: 5 },
    { start: 6, end: 8 },
  ]);
  assert.deepEqual(matchedRanges(text, ["株", "式", "会", "社"]), [{ start: 9, end: 10 }]);
  assert.deepEqual(matchedRanges(text, ["株"]), []);
  assert.throws(() => canonicalRange(text, { start: 3, end: 4 }), code("invalid_input"));
  assert.throws(() => canonicalRange(text, { start: 6, end: 7 }), code("invalid_input"));
  assert.deepEqual(canonicalRange(text, { start: 0, end: 3 }), { start: 1, end: 2 });
});

test("数字的标点保留为语义线索", () => {
  const raw = "样品长１２．５厘米，低于−３℃时能看吗？";
  assert.equal(surface(prepareText(raw)).key, "样品长12.5厘米低于−3°c时能看吗");
  assert.equal(prepareText("样品编号 １　２").tokens.join(""), "样品编号1 2");
  assert.equal(prepareText("展柜 No.    3").tokens.join(""), "展柜no3");
  const percent = prepareText("显示１００％，还是１００？");
  assert.equal(percent.tokens.join(""), "显示100%还是100");
  const one = surface(prepareText("周日1/2展厅还能开放吗"));
  const two = surface(prepareText("周日12展厅还能开放吗"));
  assert.equal(similarity(one, two), undefined);
  const positive = surface(prepareText("下午展柜内的样品可以拍照吗"));
  const negative = surface(prepareText("下午展柜内的样品不可以拍照吗"));
  assert.equal(similarity(positive, negative), undefined);
});

test("近重候选兼顾重叠、长度、问句线索并给出可定位原文", () => {
  const raw = "请问展柜里摆放的样品重量是多少？";
  const other = "请问展柜中摆放的样品重量是多少";
  const query = prepareText(raw);
  const candidate = prepareText(other);
  const evidence = diagnose(query, candidate);
  assert.equal(evidence?.signal.kind, "near");
  assert.deepEqual(evidence?.shared.map((part) => part.queryQuote), ["请问展柜", "摆放的样品重量是多少"]);
  for (const entry of evidence?.shared ?? []) {
    assert.equal(raw.slice(entry.query.start, entry.query.end), entry.queryQuote);
    assert.equal(other.slice(entry.candidate.start, entry.candidate.end), entry.candidateQuote);
  }
  assert.equal(diagnose(query, prepareText("样品多重")), undefined);
  assert.equal(diagnose(query, prepareText("请问展柜里摆放的样品重量是多少"))?.signal.kind, "canonical");
});

test("相同问法保留到第一条的证据并可间接连到近重", () => {
  const forms = [
    { itemId: "a", revision: 3, text: "请问展柜里摆放的样品重量是多少？" },
    { itemId: "b", revision: 1, text: "请问展柜里摆放的样品重量是多少" },
    { itemId: "c", revision: 2, text: "请问展柜中摆放的样品重量是多少" },
    { itemId: "d", revision: 1, text: "能否拍照" },
  ];
  const matches = [...duplicateLinks(forms)];
  assert.deepEqual(matches.map((match) => [match.left.itemId, match.right.itemId, match.signal.kind]), [
    ["a", "b", "canonical"], ["a", "c", "near"],
  ]);
  assert.equal(matches[0]?.left.revision, 3);
  assert.equal(matches[1]?.right.revision, 2);
});

test("排除不可用字符与没有文字的标点串", () => {
  for (const raw of ["…… ！？", "🧪", "\ud800", "a\u0000b", "话\u202e语"]) {
    assert.throws(() => prepareText(raw), code("invalid_input"), raw);
  }
  assert.deepEqual(prepareText("展台\n照明").tokens, ["展", "台", "照", "明"]);
  assert.throws(() => prepareText("例".repeat(401)), code("invalid_input"));
});

test("合并同票前规范端点与顺序，拒绝重叠和不全的证据", () => {
  const raw = "展台，样品多重？";
  const selected = readAnnotation({
    outcome: "include",
    intent: "measure",
    spans: [phrase(raw, "多重？"), phrase(raw, "样品", "subject")],
  }, taxonomy, raw);
  assert.deepEqual(selected, {
    outcome: "include",
    intent: "measure",
    spans: [phrase(raw, "样品", "subject"), phrase(raw, "多重")],
  });
  assert.throws(() => readAnnotation({
    outcome: "include", intent: "measure", spans: [phrase(raw, "样品", "subject")],
  }, taxonomy, raw), code("invalid_input"));
  assert.throws(() => readAnnotation({
    outcome: "include", intent: "measure", spans: [phrase(raw, "样品多重"), phrase(raw, "样品", "subject")],
  }, taxonomy, raw), code("invalid_input"));
  assert.throws(() => readAnnotation({
    outcome: "include", intent: "measure", spans: [{ ...phrase(raw, "多重"), quote: "多大" }],
  }, taxonomy, raw), code("invalid_input"));
  assert.throws(() => readAnnotation({ outcome: "exclude", reason: "ambiguous", intent: "measure" }, taxonomy, raw),
    code("invalid_input"));
});

test("继承时重复短语按出现次序投影且不切开兼容字符", () => {
  const first = " Ａ列问重量，Ｂ列也问重量？";
  const second = "A列问重量 B列也问重 量?";
  const label: Annotation = { outcome: "include", intent: "measure", spans: [phrase(first, "重量", "requested", 8)] };
  assert.deepEqual(projectEvidence(label, first, second), {
    ...label,
    spans: [phrase(second, "重 量", "requested", 8)],
  });
  assert.throws(() => projectEvidence(label, first, "A列问重量 B列也问大小?"), code("text_changed"));
  const split = annotation("measure", "株式会社有多大", "株式");
  assert.throws(() => projectEvidence(split, "株式会社有多大", "㍿有多大"), code("unaligned_span"));
});

test("标注规范拒绝重复类别和无法满足的跨度合同", () => {
  const invalidSet = [
    { ...taxonomy, intents: [taxonomy.intents[0], taxonomy.intents[0]] },
    { ...taxonomy, intents: [{ ...taxonomy.intents[0], permitted: ["subject"] }, taxonomy.intents[1]] },
    { ...taxonomy, intents: [{ ...taxonomy.intents[0], required: ["requested", "requested"] }, taxonomy.intents[1]] },
  ];
  for (const input of invalidSet) {
    assert.throws(() => readTaxonomy(input), code("invalid_input"));
  }
  const normalized = readTaxonomy({ ...taxonomy, name: " 合成科普问句 " });
  assert.deepEqual(normalized, taxonomy);
});

test("带状编辑距离识别开头、中间和结尾插删，不把裁剪外距离当成命中", () => {
  const reference = surface(prepareText("请问展柜里面那块矿石样品标注的重量是多少"));
  for (const value of [
    "想请问展柜里面那块矿石样品标注的重量是多少",
    "请问展柜内那块矿石样品标注的重量是多少",
    "请问展柜里面那块矿石样品标注的重量是多少呢",
  ]) {
    const current = surface(prepareText(value));
    const match = similarity(current, reference);
    assert.equal(match?.kind, "near");
    if (match?.kind === "near") {
      assert.ok(match.distance >= 1);
    }
    assert.deepEqual(match, similarity(reference, current));
  }
  const moved = surface(prepareText("展柜里面那块矿石样品标注的重量是多少请问展柜"));
  assert.equal(similarity(reference, moved), undefined);
});
