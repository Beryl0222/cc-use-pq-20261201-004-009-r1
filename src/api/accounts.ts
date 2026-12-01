import { createHash, timingSafeEqual } from "node:crypto";
import { Problem } from "../errors.js";
import { choice, fields, id, list, unique, string } from "../input.js";
import { roles, type Actor } from "../editing/workspace.js";

interface Account {
  actor: Actor;
  digest: Buffer;
}

function digest(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export class Accounts {
  private readonly entries: Account[];

  constructor(value: unknown) {
    const parsed = list(value, "操作员", 1, 128).map((part) => {
      const account = fields(part, ["id", "role", "key"]);
      const token = string(account.key, "操作员密钥", 160);
      if (!/^[A-Za-z0-9._~-]{24,160}$/.test(token)) {
        throw new Error("操作员密钥需使用 24 至 160 位 URL 安全字符");
      }
      const actor = { id: id(account.id, "操作员编号"), role: choice(account.role, "操作员角色", roles) };
      return { actor, digest: digest(token) };
    });
    unique(parsed.map((entry) => entry.actor.id), "操作员编号");
    unique(parsed.map((entry) => entry.digest.toString("hex")), "操作员密钥");
    this.entries = parsed;
  }

  authenticate(header: string | undefined, allowed: readonly Actor["role"][]): Actor {
    const key = header?.match(/^Bearer ([A-Za-z0-9._~-]{24,160})$/i)?.[1];
    if (key) {
      const requested = digest(key);
      let actor: Actor | undefined;
      for (const entry of this.entries) {
        if (timingSafeEqual(entry.digest, requested)) {
          actor = entry.actor;
        }
      }
      if (actor) {
        if (!allowed.includes(actor.role)) {
          throw new Problem(403, "forbidden", "当前角色无权执行该操作");
        }
        return actor;
      }
    }
    throw new Problem(401, "unauthorized", "缺少有效的操作员凭据");
  }
}
