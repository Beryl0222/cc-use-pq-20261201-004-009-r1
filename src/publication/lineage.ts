import type { Group, Link } from "./groups.js";
import type { Partition } from "./split.js";

export type UseStatus = "exported" | "represented" | "excluded" | "pending";

export interface MemberUse {
  itemId: string;
  revision: number;
  status: UseStatus;
  representedBy: string | null;
}

export interface GroupSummary {
  id: string;
  members: string[];
  partition: Partition | null;
  links: Link[];
  duplicates: { itemId: string; representedBy: string }[];
  uses: MemberUse[];
}

export function summarizeGroup(group: Group, partition: Partition | null): GroupSummary {
  const exported = new Set(group.included.map((candidate) => candidate.question.id));
  const uses = group.members.map(({ question, revision, decision }): MemberUse => {
    const representedBy = group.aliases.get(question.id) ?? null;
    let status: UseStatus = "pending";
    if (exported.has(question.id)) {
      status = "exported";
    } else if (representedBy) {
      status = "represented";
    } else if (decision?.annotation.outcome === "exclude") {
      status = "excluded";
    }
    return { itemId: question.id, revision: revision.number, status, representedBy };
  });
  return {
    id: group.id,
    members: group.members.map(({ question }) => question.id),
    partition,
    links: group.links,
    duplicates: [...group.aliases].map(([itemId, representedBy]) => ({ itemId, representedBy })),
    uses,
  };
}
