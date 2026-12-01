import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { integer } from "./input.js";
import { createCorpusServer } from "./api/server.js";

const config = process.env.CORPUS_ACCOUNTS_FILE;
const localDemo = config === undefined && process.env.CORPUS_DATABASE === undefined
  && process.env.NODE_ENV !== "production";
if (!config && !localDemo) {
  throw new Error("请设置 CORPUS_ACCOUNTS_FILE 为操作员配置文件路径");
}
const accounts: unknown = localDemo
  ? [{ id: "local-editor", role: "editor", key: randomUUID() }]
  : JSON.parse(readFileSync(config!, "utf8"));
const database = localDemo ? ":memory:" : (process.env.CORPUS_DATABASE ?? "corpus.sqlite");
const port = integer(Number(process.env.PORT ?? "8080"), "端口", 1, 65535);
const server = createCorpusServer({ database, accounts, localReadiness: localDemo });

server.listen(port, "127.0.0.1", () => {
  console.log(`语料服务监听 http://127.0.0.1:${port}`);
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close((error) => {
      if (error) {
        console.error(error.message);
        process.exitCode = 1;
      }
    });
  });
}
