import { invalid, missing, Problem } from "../errors.js";
import { choice, fields, id, integer } from "../input.js";
import { queueOptions, type Actor, type Workspace } from "../editing/workspace.js";
import type { Editions } from "../publication/editions.js";
import type { RoundEngine } from "../publication/rounds.js";

type Role = Actor["role"];
type Query = Record<string, string>;
interface Route {
  roles: readonly Role[];
  status?: number;
  mode?: "write" | "preview";
  jsonLines?: boolean;
  execute: (actor: Actor, body: unknown) => unknown;
}

const editors = ["editor"] as const;
const publishers = ["publisher"] as const;
const reviewers = ["reviewer", "adjudicator"] as const;
const itemReaders = ["editor", "reviewer", "adjudicator", "publisher"] as const;
const editionReaders = ["publisher", "reader"] as const;
const recipientReaders = ["publisher", "reader"] as const;

function noQuery(query: Query): void {
  fields(query, []);
}

function numeric(input: string | undefined, label: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (input === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(input)) {
    invalid(`${label}须为整数`);
  }
  return integer(Number(input), label, min, max);
}

export class Routes {
  constructor(
    private readonly workspace: Workspace,
    private readonly editions: Editions,
    private readonly rounds: RoundEngine,
  ) {}

  match(method: string, path: string, query: Query): Route {
    const routes = this.at(path, query);
    const route = routes[method];
    if (!Object.hasOwn(routes, method) || !route) {
      throw new Problem(405, "method_not_allowed", "该路径不支持此 HTTP 方法", Object.keys(routes));
    }
    return route;
  }

  private at(path: string, query: Query): Record<string, Route> {
    switch (path) {
      case "/v1/taxonomies":
        return {
          GET: { roles: itemReaders, execute: () => {
            fields(query, [], ["after", "limit"]);
            return this.workspace.taxonomies(queueOptions(query));
          } },
          POST: { roles: editors, mode: "write", status: 201, execute: (_, body) => {
            noQuery(query);
            return this.workspace.define(body);
          } },
        };
      case "/v1/questions":
        return {
          POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.ingest(body, actor);
          } },
        };
      case "/v1/review-queue":
        return {
          GET: { roles: reviewers, execute: (actor) => this.workspace.queue(queueOptions(query), actor) },
        };
      case "/v1/variant-preview":
        return {
          POST: { roles: editors, mode: "preview", execute: (_, body) => {
            noQuery(query);
            return this.workspace.variants(body);
          } },
        };
      case "/v1/release-plans":
        return {
          POST: { roles: publishers, mode: "preview", execute: (_, body) => {
            noQuery(query);
            return this.editions.preview(body);
          } },
        };
      case "/v1/releases":
        return {
          GET: { roles: editionReaders, execute: () => this.editions.list(queueOptions(query)) },
          POST: { roles: publishers, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.editions.issue(body, actor.id);
          } },
        };
      case "/v1/recipients":
        return {
          GET: { roles: recipientReaders, execute: () => {
            fields(query, [], ["after", "limit"]);
            const options = queueOptions(query);
            return this.rounds.listRecipients(options.after, options.limit);
          } },
          POST: { roles: publishers, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.rounds.registerRecipient(body, actor.id);
          } },
        };
      case "/v1/release-rounds":
        return {
          GET: { roles: recipientReaders, execute: () => {
            fields(query, [], ["after", "limit", "recipient"]);
            const options = queueOptions(query);
            return this.rounds.list(query.recipient ? id(query.recipient, "团队编号") : undefined,
              options.after, options.limit);
          } },
          POST: { roles: publishers, mode: "write", status: 201, execute: (_, body) => {
            noQuery(query);
            return this.rounds.create(body);
          } },
        };
      case "/v1/release-claims":
        return {
          POST: { roles: publishers, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.rounds.claimLegacy(body, actor.id);
          } },
        };
    }
    const match = /^\/v1\/(taxonomies|questions|releases|recipients|release-rounds)\/([a-z][a-z0-9_-]{0,47})(?:\/([a-z-]+))?$/.exec(path);
    if (!match) {
      missing("接口");
    }
    const [, section, itemId, action] = match;
    if (section === "questions") {
      return this.question(id(itemId!, "问句编号"), action, query);
    }
    if (section === "taxonomies" && !action) {
      return {
        GET: { roles: itemReaders, execute: () => {
          noQuery(query);
          return this.workspace.taxonomy(itemId!);
        } },
      };
    }
    if (section === "releases") {
      return this.release(id(itemId!, "发行编号"), action, query);
    }
    if (section === "recipients") {
      return this.recipient(id(itemId!, "团队编号"), action, query);
    }
    if (section === "release-rounds") {
      return this.releaseRound(id(itemId!, "轮次编号"), action, query);
    }
    missing("接口");
  }

  private question(itemId: string, action: string | undefined, query: Query): Record<string, Route> {
    switch (action) {
      case undefined:
        return {
          GET: { roles: itemReaders, execute: (actor) => {
            fields(query, [], ["revision"]);
            return this.workspace.detail(itemId, numeric(query.revision, "修订号", 1), actor);
          } },
        };
      case "revisions":
        return {
          GET: { roles: itemReaders, execute: () => {
            fields(query, [], ["after", "limit"]);
            return this.workspace.history(itemId, numeric(query.after, "分页位置", 0) ?? 0, numeric(query.limit, "每页数量", 1, 100) ?? 25);
          } },
          POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.revise(itemId, body, actor);
          } },
        };
      case "issuances":
        return {
          GET: { roles: ["editor", "publisher"], execute: () => {
            fields(query, [], ["after", "limit"]);
            return this.workspace.issuances(itemId, queueOptions(query));
          } },
        };
      case "comparison":
        return {
          GET: { roles: ["editor", "publisher"], execute: () => {
            fields(query, ["from", "to"]);
            const from = numeric(query.from, "起始修订号", 1)!;
            const to = numeric(query.to, "最终修订号", 1)!;
            if (from >= to) {
              invalid("最终修订号须晚于起始修订号");
            }
            return this.workspace.compare(itemId, from, to);
          } },
        };
      case "votes":
        return {
          POST: { roles: ["reviewer"], mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.vote(itemId, body, actor);
          } },
        };
      case "decision":
        return {
          POST: { roles: ["adjudicator"], mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.decide(itemId, body, actor);
          } },
        };
      case "withdrawal":
        return {
          POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.withdraw(itemId, body, actor);
          } },
        };
      default:
        missing("接口");
    }
  }

  private release(itemId: string, action: string | undefined, query: Query): Record<string, Route> {
    if (!action) {
      return {
        GET: { roles: editionReaders, execute: () => {
          noQuery(query);
          return this.editions.detail(itemId);
        } },
      };
    }
    if (action === "rows") {
      return {
        GET: { roles: editionReaders, jsonLines: true, execute: () => {
          const data = fields(query, ["partition"]);
          return this.editions.export(itemId, choice(data.partition, "分区", ["train", "holdout"]));
        } },
      };
    }
    missing("接口");
  }

  private recipient(itemId: string, action: string | undefined, query: Query): Record<string, Route> {
    if (action === "exposure") {
      return {
        GET: { roles: recipientReaders, execute: () => {
          noQuery(query);
          return this.rounds.exposure(itemId);
        } },
      };
    }
    if (action === "claims") {
      return {
        GET: { roles: recipientReaders, execute: () => {
          noQuery(query);
          return this.rounds.claims(itemId);
        } },
      };
    }
    if (!action) {
      return {
        GET: { roles: recipientReaders, execute: () => {
          noQuery(query);
          return this.rounds.listRecipients(itemId, 1).items[0] ?? missing("团队");
        } },
      };
    }
    missing("接口");
  }

  private releaseRound(itemId: string, action: string | undefined, query: Query): Record<string, Route> {
    if (!action) {
      return {
        GET: { roles: recipientReaders, execute: () => {
          noQuery(query);
          return this.rounds.detail(itemId);
        } },
      };
    }
    if (action === "refresh") {
      return {
        POST: { roles: publishers, mode: "write", status: 200, execute: () => {
          noQuery(query);
          return this.rounds.refresh(itemId);
        } },
      };
    }
    if (action === "advance") {
      return {
        POST: { roles: publishers, mode: "write", status: 200, execute: (_, body) => {
          noQuery(query);
          return this.rounds.advance(itemId, body);
        } },
      };
    }
    if (action === "issue") {
      return {
        POST: { roles: publishers, mode: "write", status: 201, execute: (actor, body) => {
          noQuery(query);
          return this.rounds.issue(itemId, body, actor.id);
        } },
      };
    }
    missing("接口");
  }
}
