// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

export const MINUTE_MS = 60_000;

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** "1 retry", "2 retries". */
export const plural = (count: number, singular: string, pluralForm = `${singular}s`): string =>
  `${count} ${count === 1 ? singular : pluralForm}`;

/** The object without its undefined properties, as JSON would save it. */
export function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}
