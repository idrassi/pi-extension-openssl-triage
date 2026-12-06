// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { normalizePrivateReferences, parseAssessments } from "./assessment.ts";
import {
  BATCH_SIZE,
  MAX_BATCH_TIMEOUT_MINUTES,
  MAX_ISSUE_NUMBER,
  MAX_PASSES_PER_STEP,
  MAX_RANGE,
  MAX_REVIEW_STEPS,
  MODEL_KEY,
  THINKING_LEVELS,
  type ResolvedPass,
} from "./config.ts";
import { isTriageLabel, type Inventory, type Issue, type IssueEvidence } from "./github.ts";
import type { Checkout } from "./source.ts";
import { atomicWrite, fileVersion } from "./storage.ts";
import type { UsageTotals } from "./workflow.ts";

/** [issue number, canonical section] pairs, in inventory order. */
export type SavedSections = [number, string][];
export type Progress = {
  passIndex: number;
  prior: SavedSections;
  sections: SavedSections;
  verification?: [number, string[]][];
  referrals?: number[];
  memo?: { issues: number[]; text: string };
  reportDigest?: string;
  /** Model usage of all attempts so far. */
  usage?: UsageTotals;
};
export type Checkpoint = {
  version: 1;
  checkout: Checkout;
  inventory: Inventory;
  passes: ResolvedPass[];
  evidence: IssueEvidence[];
  batchSize?: number;
  batchTimeoutMinutes?: number;
  /** The report's version id at approval, or undefined if it did not exist. */
  expected?: string;
  progress: Progress;
};
export const initialProgress = (): Progress => ({ passIndex: 0, prior: [], sections: [] });
export const digest = (text: string): string => createHash("sha256").update(text).digest("hex");
export const checkpointPath = (dir: string, root: string): string => join(dir, "checkpoints", `${digest(root)}.json`);

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_PASSES = 1 + MAX_REVIEW_STEPS * MAX_PASSES_PER_STEP;

const Integer = (minimum: number, maximum = Number.MAX_SAFE_INTEGER) => Type.Integer({ minimum, maximum });
const Amount = Type.Number({ minimum: 0 });
const IssueNumber = Integer(1, MAX_ISSUE_NUMBER);
const Timestamp = Type.String({ pattern: String.raw`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$` });
const ModelKey = Type.String({ maxLength: 250, pattern: MODEL_KEY.source });
const ThinkingLevel = Type.Union(THINKING_LEVELS.map(level => Type.Literal(level)));
const issueFields = {
  number: IssueNumber,
  title: Type.String(),
  state: Type.Union([Type.Literal("OPEN"), Type.Literal("CLOSED")]),
  createdAt: Timestamp,
};
const Sections = Type.Array(Type.Tuple([IssueNumber, Type.String()]), { maxItems: MAX_RANGE });

const CheckpointSchema = Type.Object({
  version: Type.Literal(1),
  checkout: Type.Object({
    root: Type.String(),
    head: Type.String({ pattern: "^(?:[a-f0-9]{40}|[a-f0-9]{64})$" }),
    integrationFrom: Type.Optional(Type.String({ pattern: String.raw`^[\w.-]+/openssl$` })),
  }),
  inventory: Type.Object({
    start: IssueNumber,
    end: IssueNumber,
    capturedAt: Timestamp,
    issues: Type.Array(Type.Object(issueFields), { maxItems: MAX_RANGE }),
    skipped: Type.Optional(
      Type.Array(Type.Object({ ...issueFields, labels: Type.Array(Type.String(), { minItems: 1, maxItems: 100 }) }), {
        maxItems: MAX_RANGE,
      }),
    ),
  }),
  passes: Type.Array(
    Type.Object({
      kind: Type.Union([Type.Literal("draft"), Type.Literal("review")]),
      step: Integer(1, MAX_REVIEW_STEPS + 1),
      repeat: Integer(1, MAX_PASSES_PER_STEP),
      model: ModelKey,
      thinkingLevel: ThinkingLevel,
      earlier: Type.Optional(
        Type.Array(Type.Object({ model: ModelKey, thinkingLevel: ThinkingLevel }), { minItems: 1, maxItems: 20 }),
      ),
    }),
    { minItems: 1, maxItems: MAX_PASSES },
  ),
  evidence: Type.Array(Type.Object({ number: IssueNumber, body: Type.String() })),
  batchSize: Type.Optional(Integer(1, BATCH_SIZE)),
  batchTimeoutMinutes: Type.Optional(Type.Number({ minimum: 0, maximum: MAX_BATCH_TIMEOUT_MINUTES })),
  expected: Type.Optional(Type.String({ pattern: String.raw`^-?\d+(?::-?\d+){4}$` })),
  progress: Type.Object({
    passIndex: Integer(0, MAX_PASSES),
    prior: Sections,
    sections: Sections,
    verification: Type.Optional(
      Type.Array(Type.Tuple([IssueNumber, Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })]), {
        maxItems: MAX_RANGE,
      }),
    ),
    referrals: Type.Optional(Type.Array(IssueNumber, { maxItems: MAX_RANGE, uniqueItems: true })),
    memo: Type.Optional(
      Type.Object({
        issues: Type.Array(IssueNumber, { minItems: 1, maxItems: BATCH_SIZE }),
        text: Type.String({ pattern: String.raw`\S` }),
      }),
    ),
    reportDigest: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
    usage: Type.Optional(
      Type.Object({
        usd: Amount,
        messages: Integer(0),
        tokens: Amount,
        priced: Integer(0),
        estimated: Integer(0),
        unpriced: Integer(0),
      }),
    ),
  }),
});

// Strictly ascending issue numbers within the inventoried range.
function inRangeAndOrder(issues: Issue[], { start, end }: Inventory): boolean {
  return issues.every(
    (issue, i) => issue.number >= start && issue.number <= end && (i === 0 || issue.number > issues[i - 1].number),
  );
}

// The draft, then the review steps in order, each repeated from 1.
function passOrder(passes: ResolvedPass[]): boolean {
  return passes.every((pass, i) => {
    if (i === 0) return pass.kind === "draft" && pass.step === 1 && pass.repeat === 1;
    const previous = passes[i - 1];
    const nextStep = pass.step === previous.step + 1 && pass.repeat === 1;
    const nextRepeat = pass.step === previous.step && pass.repeat === previous.repeat + 1;
    return pass.kind === "review" && pass.step >= 2 && (nextStep || nextRepeat);
  });
}

// Saved sections cover the inventory's first issues, in order, each in the canonical form.
function savedSections(sections: SavedSections, issues: Issue[]): boolean {
  if (sections.length > issues.length) return false;
  return sections.every(([number, section], i) => {
    if (number !== issues[i].number) return false;
    try {
      const normalized = normalizePrivateReferences(number, section);
      if (parseAssessments(section, [issues[i]]).get(number) !== normalized) return false;
      sections[i] = [number, normalized];
      return true;
    } catch {
      return false;
    }
  });
}

function consistent(checkpoint: Checkpoint, root: string): boolean {
  const { checkout, inventory, passes, evidence, progress } = checkpoint;
  const { issues, skipped } = inventory;
  if (checkout.root !== root || inventory.end < inventory.start || inventory.end - inventory.start + 1 > MAX_RANGE) {
    return false;
  }
  if (!inRangeAndOrder(issues, inventory) || !passOrder(passes)) return false;
  if (skipped) {
    const assessed = new Set(issues.map(issue => issue.number));
    const valid = skipped.every(issue => !assessed.has(issue.number) && issue.labels.every(isTriageLabel));
    if (!valid || !inRangeAndOrder(skipped, inventory)) return false;
  }

  const inventoried = new Set(issues.map(issue => issue.number));
  const flagged = progress.verification?.map(([id]) => id) ?? [];
  if (
    new Set(flagged).size !== flagged.length ||
    [...flagged, ...(progress.referrals ?? [])].some(id => !inventoried.has(id))
  )
    return false;
  const withEvidence = new Set(evidence.map(item => item.number));
  if (withEvidence.size !== evidence.length || evidence.some(item => !inventoried.has(item.number))) return false;

  const { passIndex, prior, sections, memo, reportDigest } = progress;
  const finished = passIndex === passes.length;
  if (passIndex > passes.length || !savedSections(prior, issues) || !savedSections(sections, issues)) return false;
  if (prior.length !== (passIndex === 0 ? 0 : issues.length)) return false;
  if (finished ? sections.length !== 0 : issues.length !== 0 && sections.length >= issues.length) return false;
  if (reportDigest !== undefined && !finished) return false;
  // Model work needs every issue's body.
  if ((passIndex > 0 || sections.length || memo) && withEvidence.size !== issues.length) return false;
  if (memo) {
    // A memo belongs to the review batch after the saved sections.
    const pending = issues.slice(sections.length, sections.length + memo.issues.length).map(issue => issue.number);
    if (passIndex === 0 || finished || pending.join() !== memo.issues.join()) return false;
  }
  return true;
}

export function validateCheckpoint(value: unknown, root: string): Checkpoint {
  const checkpoint = value as Checkpoint;
  if (!Value.Check(CheckpointSchema, value) || !consistent(checkpoint, root)) {
    throw new Error(
      "Invalid or incompatible checkpoint. It has been kept. Use /openssl-triage discard to remove it before starting over.",
    );
  }
  return checkpoint;
}

export async function loadCheckpoint(path: string, root: string): Promise<Checkpoint | undefined> {
  const version = await fileVersion(path);
  if (version === undefined) return undefined;
  if (version.size > MAX_FILE_BYTES) throw new Error("Checkpoint exceeds the size limit; it has been kept.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch {
    parsed = undefined;
  }
  return validateCheckpoint(parsed, root);
}

export async function saveCheckpoint(path: string, checkpoint: Checkpoint): Promise<void> {
  const json = JSON.stringify(checkpoint) + "\n";
  if (Buffer.byteLength(json) > MAX_FILE_BYTES) {
    throw new Error("Cannot save checkpoint: size limit exceeded. The earlier checkpoint has been kept.");
  }
  await atomicWrite(path, json);
}

/** Serializes cooperating Pi processes that use the same agent folder and checkout. */
export async function lockCheckpoint(path: string): Promise<() => Promise<void>> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lock = path + ".lock";
  const handle = await open(lock, "wx", 0o600).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        `Checkout already locked for triage. If the owning Pi process has exited, remove the stale lock: ${lock}`,
      );
    }
    throw error;
  });
  const release = async () => {
    try {
      await handle.close();
    } finally {
      await unlink(lock);
    }
  };
  try {
    await handle.writeFile(`${process.pid}\n`);
  } catch (error) {
    await release();
    throw error;
  }
  return release;
}
