import { compare } from "../input.js";
import { duplicateLinks, type Duplicate } from "../language/variants.js";
import type { Question, Revision } from "../editing/question.js";
import type { Decision } from "../editing/review.js";

export interface Candidate {
  question: Question;
  revision: Revision;
  decision?: Decision;
}

export type ReadyCandidate = Candidate & {
  decision: Decision & { annotation: { outcome: "include" } };
};

export interface Link {
  left: string;
  right: string;
  reason: "family" | "canonical" | "near";
  score?: number;
}

export interface Group {
  id: string;
  members: Candidate[];
  included: ReadyCandidate[];
  links: Link[];
  aliases: Map<string, string>;
}

function included(candidate: Candidate): candidate is ReadyCandidate {
  return candidate.decision?.annotation.outcome === "include";
}

class Components {
  private readonly parent = new Map<string, string>();

  constructor(ids: readonly string[]) {
    for (const item of ids) {
      this.parent.set(item, item);
    }
  }

  root(item: string): string {
    let current = item;
    while (this.parent.get(current) !== current) {
      current = this.parent.get(current)!;
    }
    let next = item;
    while (next !== current) {
      const parent = this.parent.get(next)!;
      this.parent.set(next, current);
      next = parent;
    }
    return current;
  }

  join(left: string, right: string): void {
    const a = this.root(left);
    const b = this.root(right);
    if (compare(a, b) < 0) {
      this.parent.set(b, a);
    } else if (a !== b) {
      this.parent.set(a, b);
    }
  }
}

function duplicateLink(duplicate: Duplicate): Link {
  return {
    left: duplicate.left.itemId,
    right: duplicate.right.itemId,
    reason: duplicate.signal.kind,
    score: duplicate.signal.score,
  };
}

export function formGroups(candidates: readonly Candidate[]): Group[] {
  const sorted = [...candidates].sort((a, b) => compare(a.question.id, b.question.id));
  const cc = new Components(sorted.map((candidate) => candidate.question.id));
  const links: Link[] = [];
  const families = new Map<string, string>();
  for (const { question } of sorted) {
    const first = families.get(question.family);
    if (first) {
      links.push({ left: first, right: question.id, reason: "family" });
    } else {
      families.set(question.family, question.id);
    }
  }
  for (const link of links) {
    cc.join(link.left, link.right);
  }
  const forms = sorted.map(({ revision }) => ({
    itemId: revision.itemId,
    revision: revision.number,
    text: revision.text,
  }));
  for (const duplicate of duplicateLinks(forms, (left, right) => cc.root(left) === cc.root(right))) {
    const link = duplicateLink(duplicate);
    links.push(link);
    cc.join(link.left, link.right);
  }
  const groups = new Map<string, Group>();
  for (const candidate of sorted) {
    const root = cc.root(candidate.question.id);
    let group = groups.get(root);
    if (!group) {
      group = { id: root, members: [], included: [], links: [], aliases: new Map() };
      groups.set(root, group);
    }
    group.members.push(candidate);
    if (included(candidate)) {
      group.included.push(candidate);
    }
  }
  for (const link of links) {
    const group = groups.get(cc.root(link.left))!;
    group.links.push(link);
    if (link.reason === "canonical") {
      group.aliases.set(link.right, link.left);
    }
  }
  return [...groups.values()];
}
