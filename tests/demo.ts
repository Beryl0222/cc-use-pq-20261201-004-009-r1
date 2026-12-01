import assert from "node:assert/strict";
import { annotation, item, policy, session, taxonomy, type Edition } from "./support.js";

const client = await session();
try {
  await client.post("/v1/taxonomies", taxonomy);
  const question = "小展厅里的样品有多重，要买票吗？";
  await client.post("/v1/questions", item("sample", question));
  await client.vote("sample", 1, annotation("measure", question, "多重"), "first");
  assert.deepEqual((await client.detail("sample", "second")).votes, []);
  await client.vote("sample", 2, annotation("admission", question, "买票"), "second");

  await client.agree("weight", "measure", "展柜中这块样品标了多少毫克？", "多少毫克");
  await client.agree("entry-a", "admission", "上午参观需要提前预约吗？", "提前预约");
  await client.agree("entry-b", "admission", "观众可以从后门进馆吗？", "后门进馆");
  const blocked = await client.preview();
  assert.deepEqual(blocked.blocks.find((part) => part.code === "pending_review")?.items, ["sample"]);
  await client.post("/v1/questions/sample/decision", {
    version: 3,
    revision: 1,
    annotation: annotation("measure", question, "多重"),
    note: "保留样品重量的主问，复核记录包含关于票务的另一判断",
  }, "judge");
  const ready = await client.preview();
  assert.equal(ready.ready, true);
  const edition = await client.post<Edition>("/v1/releases",
    { id: "first-edition", policy, fingerprint: ready.fingerprint }, "publisher");
  await client.close();
  await client.open();

  const files = await Promise.all([client.rows(edition.id, "train"), client.rows(edition.id, "holdout")]);
  const rows = files.flatMap((file) => file.rows);
  assert.equal(rows.length, 4);
  const released = rows.find((row) => row.itemId === "sample");
  assert.equal(released?.spans[0]?.quote, "多重");
  await client.post("/v1/questions/sample/withdrawal", { version: 4, reason: "合成源问句已撤回" });
  const archived = await client.get<Edition>("/v1/releases/first-edition", "reader");
  assert.equal(archived.downloadable, false);
  assert.equal(archived.fingerprint, ready.fingerprint);
  await client.reject("/v1/releases/first-edition/rows?partition=train", undefined, 409, "release_withheld", "reader");
  console.log(JSON.stringify({
    裁决前: blocked.blocks,
    已发行: edition.id,
    各侧意图覆盖: edition.manifest.coverage,
    重启后可定位原文: released?.spans,
    撤回后可下载: archived.downloadable,
  }, null, 2));
} finally {
  await client.dispose();
}
