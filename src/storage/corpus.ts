import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { conflict } from "../errors.js";
import type { Question, Revision } from "../editing/question.js";
import type { Decision, Vote } from "../editing/review.js";
import type { Taxonomy } from "../editing/taxonomy.js";
import type { Candidate } from "../publication/groups.js";
import type { MemberUse } from "../publication/lineage.js";
import type { CorpusRow, Manifest, Plan } from "../publication/plan.js";
import type { Partition } from "../publication/split.js";
import { initialize } from "./schema.js";

interface QuestionRow {
  id: string;
  family: string;
  channel: Question["channel"];
  batch: string;
  author: string;
  latest: number;
  version: number;
  withdrawn: number;
}

interface RevisionRow {
  item: string;
  number: number;
  taxonomy: string;
  actor: string;
  text: string;
  note: string;
  parent: number | null;
  carry: number;
}

export interface Withdrawal {
  item: string;
  actor: string;
  reason: string;
  at: string;
}

interface ReleaseSummary {
  id: string;
  taxonomy: string;
  fingerprint: string;
  actor: string;
  issuedAt: string;
  withdrawnMembers: number;
}

export interface Issuance extends MemberUse {
  release: string;
  group: string;
  partition: Partition | null;
  issuedAt: string;
}
 
export interface Release extends ReleaseSummary {
  manifest: Manifest;
}

interface CandidateRow extends QuestionRow {
  number: number;
  taxonomy: string;
  actor: string;
  text: string;
  note: string;
  parent: number | null;
  carry: number;
  decision: string | null;
}

interface QueueOptions {
  after: string;
  limit: number;
  taxonomy?: string;
}

interface QueueRow extends CandidateRow {
  voteCount: number;
  ownVote: number;
}

function decode<T>(text: string): T {
  return JSON.parse(text) as T;
}

function questionOf(row: QuestionRow): Question {
  return {
    id: row.id,
    author: row.author,
    family: row.family,
    channel: row.channel,
    batch: row.batch,
    latest: row.latest,
    version: row.version,
    withdrawn: Boolean(row.withdrawn),
  };
}

function revisionOf(row: RevisionRow): Revision {
  return {
    itemId: row.item,
    number: row.number,
    taxonomy: row.taxonomy,
    actor: row.actor,
    text: row.text,
    note: row.note,
    parent: row.parent,
    carry: Boolean(row.carry),
  };
}

function candidateOf(row: CandidateRow): Candidate {
  return {
    question: questionOf(row),
    revision: revisionOf({ ...row, item: row.id }),
    decision: row.decision === null ? undefined : decode<Decision>(row.decision),
  };
}

const selectCandidate = `
  SELECT q.*, r.number, r.taxonomy, r.actor, r.text, r.note, r.parent, r.carry, d.document AS decision
  FROM questions q
  JOIN revisions r ON r.item = q.id AND r.number = q.latest
  LEFT JOIN decisions d ON d.item = r.item AND d.revision = r.number
`;

const releaseSummary = `
  rel.id, rel.taxonomy, rel.fingerprint, rel.actor, rel.issued_at AS issuedAt,
  (SELECT count(*) FROM release_rows rr JOIN withdrawals w ON w.item = rr.item
   WHERE rr.release = rel.id) AS withdrawnMembers
`;

export class Corpus {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    try {
      initialize(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  private statement(sql: string): StatementSync {
    const existing = this.statements.get(sql);
    if (existing) {
      return existing;
    }
    const prepared = this.db.prepare(sql);
    this.statements.set(sql, prepared);
    return prepared;
  }

  private one<T>(sql: string, ...values: SQLInputValue[]): T | undefined {
    return this.statement(sql).get(...values) as T | undefined;
  }

  private all<T>(sql: string, ...values: SQLInputValue[]): T[] {
    return this.statement(sql).all(...values) as T[];
  }

  private run(sql: string, ...values: SQLInputValue[]): void {
    this.statement(sql).run(...values);
  }

  transaction<T>(write: boolean, work: () => T): T {
    this.db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  request<T>(actor: string, key: string, digest: string, work: () => T): { data: T; replayed: boolean } {
    return this.transaction(true, () => {
      const previous = this.one<{ digest: string; response: string }>(
        "SELECT digest, response FROM requests WHERE actor = ? AND request_key = ?", actor, key,
      );
      if (previous) {
        if (digest !== previous.digest) {
          conflict("request_reused", "该操作编号已用于不同的请求内容");
        }
        return { data: decode<T>(previous.response), replayed: true };
      }
      const data = work();
      this.run("INSERT INTO requests VALUES (?, ?, ?, ?)", actor, key, digest, JSON.stringify(data));
      return { data, replayed: false };
    });
  }

  addTaxonomy(taxonomy: Taxonomy): void {
    this.run("INSERT INTO taxonomies VALUES (?, ?)", taxonomy.id, JSON.stringify(taxonomy));
  }

  taxonomy(id: string): Taxonomy | undefined {
    const row = this.one<{ document: string }>("SELECT document FROM taxonomies WHERE id = ?", id);
    return row && decode<Taxonomy>(row.document);
  }

  taxonomies(after: string, limit: number): Taxonomy[] {
    return this.all<{ document: string }>(
      "SELECT document FROM taxonomies WHERE id > ? ORDER BY id LIMIT ?", after, limit,
    ).map((row) => decode<Taxonomy>(row.document));
  }

  addQuestion(question: Question, revision: Revision): void {
    this.run(
      "INSERT INTO questions (id, author, family, channel, batch, latest, version) VALUES (?, ?, ?, ?, ?, ?, ?)",
      question.id, question.author, question.family, question.channel, question.batch, question.latest, question.version,
    );
    this.addRevision(revision);
  }

  question(id: string): Question | undefined {
    const row = this.one<QuestionRow>("SELECT * FROM questions WHERE id = ?", id);
    return row && questionOf(row);
  }

  addRevision(revision: Revision): void {
    this.run(
      "INSERT INTO revisions VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      revision.itemId, revision.number, revision.taxonomy, revision.actor, revision.text,
      revision.note, revision.parent, Number(revision.carry),
    );
    if (revision.parent !== null) {
      this.run("UPDATE questions SET latest = ?, version = version + 1 WHERE id = ?", revision.number, revision.itemId);
    }
  }

  revision(item: string, number: number): Revision | undefined {
    const row = this.one<RevisionRow>("SELECT * FROM revisions WHERE item = ? AND number = ?", item, number);
    return row && revisionOf(row);
  }

  revisions(item: string, after: number, limit: number): Revision[] {
    return this.all<RevisionRow>(
      "SELECT * FROM revisions WHERE item = ? AND number > ? ORDER BY number LIMIT ?", item, after, limit,
    ).map(revisionOf);
  }

  votes(item: string, revision: number): Vote[] {
    return this.all<{ actor: string; annotation: string }>(
      "SELECT actor, annotation FROM votes WHERE item = ? AND revision = ? ORDER BY seat", item, revision,
    ).map((record) => ({ actor: record.actor, annotation: decode<Vote["annotation"]>(record.annotation) }));
  }

  addVote(item: string, revision: number, seat: number, vote: Vote): void {
    this.run("INSERT INTO votes VALUES (?, ?, ?, ?, ?)", item, revision, seat, vote.actor, JSON.stringify(vote.annotation));
    this.touch(item);
  }

  decision(item: string, revision: number): Decision | undefined {
    const row = this.one<{ document: string }>(
      "SELECT document FROM decisions WHERE item = ? AND revision = ?", item, revision,
    );
    return row && decode<Decision>(row.document);
  }

  addDecision(item: string, revision: number, decision: Decision): void {
    this.run("INSERT INTO decisions VALUES (?, ?, ?)", item, revision, JSON.stringify(decision));
  }

  touch(item: string): void {
    this.run("UPDATE questions SET version = version + 1 WHERE id = ?", item);
  }

  withdraw(item: string, actor: string, reason: string, at: string): void {
    this.run("INSERT INTO withdrawals VALUES (?, ?, ?, ?)", item, actor, reason, at);
    this.run("UPDATE questions SET withdrawn = 1, version = version + 1 WHERE id = ?", item);
  }

  withdrawal(item: string): Withdrawal | undefined {
    return this.one<Withdrawal>("SELECT * FROM withdrawals WHERE item = ?", item);
  }

  candidates(taxonomy: string, limit: number): Candidate[] {
    return this.all<CandidateRow>(
      selectCandidate + " WHERE r.taxonomy = ? AND q.withdrawn = 0 ORDER BY q.id LIMIT ?", taxonomy, limit,
    ).map(candidateOf);
  }

  queue(role: "reviewer" | "adjudicator", actor: string, options: QueueOptions) {
    const counts = `(SELECT COUNT(*) FROM votes v WHERE v.item = q.id AND v.revision = q.latest)`;
    const self = `(SELECT COUNT(*) FROM votes v WHERE v.item = q.id AND v.revision = q.latest AND v.actor = ?)`;
    const select = selectCandidate.replace("d.document AS decision", `d.document AS decision, ${counts} AS voteCount, ${self} AS ownVote`);
    const seatCondition = role === "reviewer" ? "voteCount < 2" : "voteCount = 2";
    const rows = this.all<QueueRow>(`
      SELECT * FROM (${select}
        WHERE q.id > ? AND q.withdrawn = 0 AND d.document IS NULL
          AND q.author <> ? AND r.actor <> ? AND (? IS NULL OR r.taxonomy = ?)
      ) AS eligible
      WHERE ownVote = 0 AND ${seatCondition}
      ORDER BY id LIMIT ?
    `, actor, options.after, actor, actor, options.taxonomy ?? null, options.taxonomy ?? null, options.limit);
    return rows.map((row) => ({ ...candidateOf(row), voteCount: row.voteCount }));
  }

  addRelease(id: string, actor: string, date: string, plan: Plan): void {
    this.run(
      "INSERT INTO releases VALUES (?, ?, ?, ?, ?, ?)",
      id, plan.manifest.taxonomy.id, plan.fingerprint, JSON.stringify(plan.manifest), actor, date,
    );
    for (const group of plan.manifest.groups) {
      for (const use of group.uses) {
        this.run("INSERT INTO release_members VALUES (?, ?, ?, ?, ?, ?, ?)",
          id, use.itemId, use.revision, group.id, group.partition, use.status, use.representedBy);
      }
    }
    for (const row of plan.rows) {
      this.run(
        "INSERT INTO release_rows VALUES (?, ?, ?, ?, ?)",
        id, row.itemId, row.revision, row.partition, JSON.stringify(row),
      );
    }
  }

  release(id: string): Release | undefined {
    const row = this.one<ReleaseSummary & { manifest: string }>(
      `SELECT ${releaseSummary}, rel.manifest FROM releases rel WHERE rel.id = ?`, id,
    );
    return row && { ...row, manifest: decode<Manifest>(row.manifest) };
  }

  releases(after: string, limit: number, taxonomy?: string): ReleaseSummary[] {
    return this.all<ReleaseSummary>(
      `SELECT ${releaseSummary} FROM releases rel WHERE rel.id > ? AND (? IS NULL OR rel.taxonomy = ?)
      ORDER BY rel.id LIMIT ?`, after, taxonomy ?? null, taxonomy ?? null, limit,
    );
  }

  issuances(itemId: string, after: string, limit: number): Issuance[] {
    return this.all<Issuance>(`
      SELECT m.item AS itemId, m.revision, m.release, m.group_id AS "group", m.partition,
        m.status, m.represented_by AS representedBy, rel.issued_at AS issuedAt
      FROM release_members m JOIN releases rel ON rel.id = m.release
      WHERE m.item = ? AND m.release > ? ORDER BY m.release LIMIT ?
    `, itemId, after, limit);
  }

  releaseRows(id: string, partition: Partition): CorpusRow[] {
    return this.all<{ document: string }>(
      "SELECT document FROM release_rows WHERE release = ? AND partition = ? ORDER BY item",
      id, partition,
    ).map((row) => decode<CorpusRow>(row.document));
  }

  addRecipient(recipient: { id: string; name: string; actor: string; at: string }): void {
    this.run("INSERT INTO recipients VALUES (?, ?, ?, ?)",
      recipient.id, recipient.name, recipient.actor, recipient.at);
  }

  recipient(id: string): { id: string; name: string; actor: string; createdAt: string } | undefined {
    const row = this.one<{ id: string; name: string; actor: string; createdAt: string }>(
      "SELECT id, name, actor, created_at AS createdAt FROM recipients WHERE id = ?", id,
    );
    return row;
  }

  recipients(after: string, limit: number) {
    return this.all<{ id: string; name: string; actor: string; createdAt: string }>(
      "SELECT id, name, actor, created_at AS createdAt FROM recipients WHERE id > ? ORDER BY id LIMIT ?",
      after, limit,
    );
  }

  claim(row: { release: string; recipient: string; credential: string; actor: string; at: string }): void {
    this.run("INSERT INTO release_claims VALUES (?, ?, ?, ?, ?)",
      row.release, row.recipient, row.credential, row.actor, row.at);
  }

  claimRecord(release: string, recipient: string): { credential: string; claimedAt: string } | undefined {
    return this.one<{ credential: string; claimedAt: string }>(
      "SELECT credential, claimed_at AS claimedAt FROM release_claims WHERE release = ? AND recipient = ?",
      release, recipient,
    );
  }

  claimsOf(recipient: string): { release: string; claimedAt: string }[] {
    return this.all<{ release: string; claimedAt: string }>(
      "SELECT release, claimed_at AS claimedAt FROM release_claims WHERE recipient = ? ORDER BY release",
      recipient,
    );
  }

  addExposure(rows: { recipient: string; item: string; kind: "content" | "relation"; release: string; at: string }[]): void {
    for (const row of rows) {
      this.run(
        "INSERT OR IGNORE INTO exposure_facts VALUES (?, ?, ?, ?, ?)",
        row.recipient, row.item, row.kind, row.release, row.at,
      );
    }
  }

  exposureOf(recipient: string): { item: string; kind: "content" | "relation" }[] {
    return this.all<{ item: string; kind: "content" | "relation" }>(
      "SELECT DISTINCT item, kind FROM exposure_facts WHERE recipient = ? ORDER BY item, kind",
      recipient,
    );
  }

  saveRound(id: string, recipient: string, document: unknown, at: string): void {
    this.run(
      `INSERT INTO release_rounds (id, recipient, document, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET document = excluded.document, updated_at = excluded.updated_at`,
      id, recipient, JSON.stringify(document), at,
    );
  }

  round(id: string): { id: string; recipient: string; document: unknown; updatedAt: string } | undefined {
    const row = this.one<{ id: string; recipient: string; document: string; updatedAt: string }>(
      "SELECT id, recipient, document, updated_at AS updatedAt FROM release_rounds WHERE id = ?", id,
    );
    return row && { ...row, document: decode(row.document) };
  }

  rounds(recipient: string, after: string, limit: number) {
    return this.all<{ id: string; recipient: string; document: string; updatedAt: string }>(
      `SELECT id, recipient, document, updated_at AS updatedAt FROM release_rounds
       WHERE recipient = ? AND id > ? ORDER BY id LIMIT ?`, recipient, after, limit,
    ).map((row) => ({ id: row.id, recipient: row.recipient, updatedAt: row.updatedAt, document: decode(row.document) }));
  }

  allRounds(after: string, limit: number) {
    return this.all<{ id: string; recipient: string; document: string; updatedAt: string }>(
      `SELECT id, recipient, document, updated_at AS updatedAt FROM release_rounds
       WHERE id > ? ORDER BY id LIMIT ?`, after, limit,
    ).map((row) => ({ id: row.id, recipient: row.recipient, updatedAt: row.updatedAt, document: decode(row.document) }));
  }

  putRoundFact(round: string, factKey: string, kind: "group", reused: boolean, document: unknown): void {
    this.run(
      `INSERT INTO round_facts (round, fact_key, kind, reused, document) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(round, fact_key) DO UPDATE SET reused = excluded.reused, document = excluded.document`,
      round, factKey, kind, Number(reused), JSON.stringify(document),
    );
  }

  roundFact(round: string, factKey: string): { kind: "group"; reused: boolean; document: unknown } | undefined {
    const row = this.one<{ kind: "group"; reused: number; document: string }>(
      "SELECT kind, reused, document FROM round_facts WHERE round = ? AND fact_key = ?", round, factKey,
    );
    return row && { kind: row.kind, reused: Boolean(row.reused), document: decode(row.document) };
  }

  roundFacts(round: string): { factKey: string; kind: "group"; reused: boolean; document: unknown }[] {
    return this.all<{ fact_key: string; kind: "group"; reused: number; document: string }>(
      "SELECT fact_key, kind, reused, document FROM round_facts WHERE round = ? ORDER BY fact_key", round,
    ).map((row) => ({ factKey: row.fact_key, kind: row.kind, reused: Boolean(row.reused), document: decode(row.document) }));
  }

  allCandidates(taxonomy: string): Candidate[] {
    const limit = 1000;
    const result: Candidate[] = [];
    let after = "";
    for (;;) {
      const page = this.all<CandidateRow>(
        selectCandidate + " WHERE r.taxonomy = ? AND q.withdrawn = 0 AND q.id > ? ORDER BY q.id LIMIT ?",
        taxonomy, after, limit,
      ).map(candidateOf);
      result.push(...page);
      if (page.length < limit) {
        return result;
      }
      after = page.at(-1)!.question.id;
    }
  }

  questionRevision(item: string, revision: number) {
    const row = this.one<RevisionRow>("SELECT * FROM revisions WHERE item = ? AND number = ?", item, revision);
    return row && revisionOf(row);
  }
}
