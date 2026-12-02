import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Problem } from "../errors.js";
import { Workspace } from "../editing/workspace.js";
import { Editions } from "../publication/editions.js";
import { RoundEngine } from "../publication/rounds.js";
import { Corpus } from "../storage/corpus.js";
import { Accounts } from "./accounts.js";
import { bodyOf, queryOf, reply, requestSignature, sendError } from "./http.js";
import { Routes } from "./routes.js";

interface ServerOptions {
  database: string;
  accounts: unknown;
  clock?: () => string;
  localReadiness?: boolean;
}

export function createCorpusServer(options: ServerOptions) {
  const accounts = new Accounts(options.accounts);
  const corpus = new Corpus(options.database);
  const clock = options.clock ?? (() => new Date().toISOString());
  const workspace = new Workspace(corpus, clock);
  const rounds = new RoundEngine(corpus, workspace, clock);
  const routes = new Routes(workspace, new Editions(corpus, workspace, clock), rounds);

  async function request(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = req.url ?? "";
    if (options.localReadiness && req.method === "GET" && raw === "/health") {
      reply(res, 200, { ready: true });
      return;
    }
    if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("#")
      || !/^[a-z0-9_/-]+$/.test(raw.split("?", 1)[0] ?? "")) {
      throw new Problem(400, "invalid_path", "请求地址须使用本服务路径");
    }
    const url = new URL(raw, "http://localhost");
    const route = routes.match(req.method ?? "", url.pathname, queryOf(url));
    const actor = accounts.authenticate(req.headers.authorization, route.roles);
    const body = route.mode ? await bodyOf(req) : undefined;
    if (route.mode === "write") {
      const { key, digest } = requestSignature(req, raw, body);
      const result = corpus.request(actor.id, key, digest, () => route.execute(actor, body));
      res.setHeader("Idempotency-Replayed", String(result.replayed));
      reply(res, route.status ?? 200, result.data);
      return;
    }
    const result = corpus.transaction(false, () => route.execute(actor, body));
    reply(res, route.status ?? 200, result, route.jsonLines);
  }

  const server = createServer({ requestTimeout: 20_000 }, (req, res) => {
    void request(req, res).catch((error: unknown) => {
      req.resume();
      sendError(res, error);
    });
  });
  server.headersTimeout = 10_000;
  server.once("close", () => corpus.close());
  return server;
}
