// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import { readFile } from "node:fs/promises";
import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
  type Api,
  type Model,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { atomicWrite } from "./storage.ts";
import { compact, errorMessage, MINUTE_MS } from "./util.ts";

export const MAX_REVIEW_STEPS = 5;
export const MAX_PASSES_PER_STEP = 3;
// GitHub's GraphQL Int, the largest issue number its API can name.
export const MAX_ISSUE_NUMBER = 2 ** 31 - 1;
// A run's range spans at most this many issue/PR numbers, so it never holds more issues than that.
export const MAX_RANGE = 500;
export const DEFAULT_MAX_ISSUES = 80;
export const BATCH_SIZE = 6;
export const DEFAULT_BATCH_SIZE = 4;
// Node's timers overflow past 2^31 - 1 ms.
export const MAX_BATCH_TIMEOUT_MINUTES = Math.floor((2 ** 31 - 1) / MINUTE_MS);
export const DEFAULT_DRAFT_MODEL = "deepseek/deepseek-v4.1-flash-1017";
export const DEFAULT_REVIEW_MODEL = "google/gemini-4-neon";
export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ModelThinkingLevel[];
export const MODEL_KEY = /^[^\s/]+\/\S+$/;
const MAX_MODEL_KEY = 250;

export type Pipeline = {
  version: 1;
  draft: string;
  draftThinkingLevel?: ModelThinkingLevel;
  batchTimeoutMinutes?: number;
  /** Leave out issues that already have a triage label. */
  skipTriaged?: boolean;
  /** Saved only when it differs from DEFAULT_MAX_ISSUES. */
  maxIssues?: number;
  /** Issues per model batch (1–BATCH_SIZE); saved only when it differs from DEFAULT_BATCH_SIZE. */
  batchSize?: number;
  /** The web reader tool to use while a GitHub rate limit is spent, false for none, omitted for automatic. */
  webReader?: false | string;
  reviews: { model: string; passes: number; thinkingLevel?: ModelThinkingLevel }[];
};
export type Pass = {
  kind: "draft" | "review";
  step: number;
  repeat: number;
  model: string;
  thinkingLevel?: ModelThinkingLevel;
};
/** `earlier` lists the models that produced some of this pass's saved work before a resume switched it. */
export type ResolvedPass = Pass & {
  thinkingLevel: ModelThinkingLevel;
  earlier?: { model: string; thinkingLevel: ModelThinkingLevel }[];
};

export const isModelKey = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_MODEL_KEY && MODEL_KEY.test(value);

export function modelKey(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`;
}

export function switchPassModel(
  pass: ResolvedPass,
  model: string,
  thinkingLevel: ModelThinkingLevel,
  hasSavedWork: boolean,
): ResolvedPass {
  if (model === pass.model && thinkingLevel === pass.thinkingLevel) return pass;
  const { earlier: previous = [], ...rest } = pass;
  const all = hasSavedWork ? [...previous, { model: pass.model, thinkingLevel: pass.thinkingLevel }] : previous;
  const same = (a: { model: string; thinkingLevel: string }, b: { model: string; thinkingLevel: string }) =>
    a.model === b.model && a.thinkingLevel === b.thinkingLevel;
  const earlier = all.filter(
    (entry, i) => !same(entry, { model, thinkingLevel }) && all.findIndex(other => same(other, entry)) === i,
  );
  return compact({ ...rest, model, thinkingLevel, earlier: earlier.length ? earlier : undefined });
}

export function expandPipeline(config: Pipeline): Pass[] {
  const draft: Pass = {
    kind: "draft",
    step: 1,
    repeat: 1,
    model: config.draft,
    thinkingLevel: config.draftThinkingLevel,
  };
  const reviews = config.reviews.flatMap(({ model, passes, thinkingLevel }, step) =>
    Array.from({ length: passes }, (_, repeat): Pass => ({
      kind: "review",
      step: step + 2,
      repeat: repeat + 1,
      model,
      thinkingLevel,
    })),
  );
  return [draft, ...reviews];
}

export function defaultThinkingLevel(model: Model<Api>, scopedLevel?: ModelThinkingLevel): ModelThinkingLevel {
  return clampThinkingLevel(model, scopedLevel ?? "medium");
}

export function resolvePass(pass: Pass, model: Model<Api>, scopedLevel?: ModelThinkingLevel): ResolvedPass {
  const { thinkingLevel } = pass;
  if (thinkingLevel !== undefined && !getSupportedThinkingLevels(model).includes(thinkingLevel)) {
    throw new Error(
      `Step ${pass.step}: ${pass.model} no longer offers thinking level ${thinkingLevel}. ` +
        "Choose a supported level or Auto with /openssl-triage thinking.",
    );
  }
  return { ...pass, thinkingLevel: thinkingLevel ?? defaultThinkingLevel(model, scopedLevel) };
}

function parseThinkingLevel(value: unknown, step: number): ModelThinkingLevel | undefined {
  if (value === undefined) return undefined;
  const level = THINKING_LEVELS.find(level => level === value);
  if (!level) throw new Error(`Invalid thinking level in step ${step}`);
  return level;
}

/** 0 means no limit, like undefined. */
export function validateBatchTimeout(value: unknown): number | undefined {
  if (value === undefined || value === 0) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > MAX_BATCH_TIMEOUT_MINUTES) {
    throw new Error(`Batch timeout must be a number of minutes up to ${MAX_BATCH_TIMEOUT_MINUTES}, or 0 for no limit.`);
  }
  return value;
}

export function parseBatchTimeout(input: string): number | undefined {
  const text = input.trim().toLowerCase();
  if (text === "off" || text === "infinite") return undefined;
  return validateBatchTimeout(/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(text) ? Number(text) : NaN);
}

export function formatBatchTimeout(minutes?: number): string {
  return minutes ? `${minutes} ${minutes === 1 ? "minute" : "minutes"}` : "no limit";
}

export function batchDeadline(configured?: number) {
  const minutes = validateBatchTimeout(configured);
  if (minutes === undefined) return undefined;
  const ms = Math.ceil(minutes * MINUTE_MS);
  return { signal: AbortSignal.timeout(ms), expiresAt: performance.now() + ms };
}

export function validateMaxIssues(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_RANGE) {
    throw new Error(`The issue limit must be a whole number from 1 to ${MAX_RANGE}.`);
  }
  return value;
}

export function parseMaxIssues(input: string): number {
  const text = input.trim();
  return validateMaxIssues(/^\d{1,4}$/.test(text) ? Number(text) : NaN);
}

export function validateBatchSize(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > BATCH_SIZE) {
    throw new Error(`Batch size must be a whole number from 1 to ${BATCH_SIZE}.`);
  }
  return value;
}

export function parseBatchSize(input: string): number {
  const text = input.trim();
  return validateBatchSize(/^\d{1,2}$/.test(text) ? Number(text) : NaN);
}

/** A saved or typed web reader choice: "auto" or nothing for automatic, "off" or false for none, or a tool name. */
export function parseWebReader(value: unknown): Pipeline["webReader"] {
  if (value === undefined || value === "auto") return undefined;
  if (value === false || value === "off") return false;
  if (typeof value !== "string" || !/^[\w.-]{1,200}$/.test(value)) {
    throw new Error("webReader must be auto, off, or a tool name");
  }
  return value;
}

function validateReviewStep(step: unknown, number: number): Pipeline["reviews"][number] {
  const { model, passes, thinkingLevel } = (step ?? {}) as Partial<Pipeline["reviews"][number]>;
  const validPasses =
    typeof passes === "number" && Number.isInteger(passes) && passes >= 1 && passes <= MAX_PASSES_PER_STEP;
  if (!isModelKey(model) || !validPasses) throw new Error("Invalid model or pass count in a review step");
  return compact({ model, passes, thinkingLevel: parseThinkingLevel(thinkingLevel, number) });
}

export function validatePipeline(value: unknown): Pipeline {
  if (typeof value !== "object" || !value) throw new Error("Expected a pipeline object");
  const {
    version,
    draft,
    draftThinkingLevel,
    batchTimeoutMinutes,
    skipTriaged,
    maxIssues,
    batchSize,
    webReader,
    reviews,
  } = value as Partial<Pipeline>;
  if (version !== 1 || !isModelKey(draft) || !Array.isArray(reviews) || reviews.length > MAX_REVIEW_STEPS) {
    throw new Error("Invalid version, draft model, or review steps");
  }
  if (skipTriaged !== undefined && typeof skipTriaged !== "boolean") {
    throw new Error("skipTriaged must be true or false");
  }
  const limit = maxIssues === undefined ? DEFAULT_MAX_ISSUES : validateMaxIssues(maxIssues);
  const batch = batchSize === undefined ? DEFAULT_BATCH_SIZE : validateBatchSize(batchSize);
  return compact({
    version,
    draft,
    draftThinkingLevel: parseThinkingLevel(draftThinkingLevel, 1),
    batchTimeoutMinutes: validateBatchTimeout(batchTimeoutMinutes),
    skipTriaged: skipTriaged || undefined,
    maxIssues: limit === DEFAULT_MAX_ISSUES ? undefined : limit,
    batchSize: batch === DEFAULT_BATCH_SIZE ? undefined : batch,
    webReader: parseWebReader(webReader),
    reviews: reviews.map((step, index) => validateReviewStep(step, index + 2)),
  });
}

export async function loadPipeline(path: string): Promise<Pipeline | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return validatePipeline(JSON.parse(raw));
  } catch (error) {
    throw new Error(`Cannot load saved pipeline at ${path}: ${errorMessage(error)}`);
  }
}

export async function savePipeline(path: string, config: Pipeline): Promise<void> {
  await atomicWrite(path, JSON.stringify(validatePipeline(config), null, 2) + "\n");
}

export function parseIssue(input: string): number {
  const match = /^(?:#|https:\/\/github\.com\/openssl\/openssl\/issues\/)?([1-9]\d*)\/?$/.exec(input.trim());
  const n = Number(match?.[1]);
  if (!match || !Number.isSafeInteger(n) || n > MAX_ISSUE_NUMBER) {
    throw new Error("Enter a valid positive issue number or an openssl/openssl issue URL");
  }
  return n;
}

export const USAGE =
  "Usage: /openssl-triage [start [end]], resume [minutes|off], discard, config, batch [1-6], timeout [minutes|off], " +
  "thinking, triaged [skip|include], web [auto|off|<tool>], or stats";

export function parseRange(args: string): { start?: number; end?: number } {
  if (!args.trim()) return {};
  const [from, through, ...extra] = args.trim().split(/\s+/);
  if (extra.length) throw new Error(USAGE);
  const start = parseIssue(from);
  const end = through === undefined ? undefined : parseIssue(through);
  if (end !== undefined && end < start) throw new Error("End issue must be at or after the start issue");
  return { start, end };
}
