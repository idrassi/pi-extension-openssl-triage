// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { modelRetryDelay, readRetryHints, transientFailure } from "../src/retry.ts";

test("reads case-insensitive retry hints, including HTTP dates, and otherwise uses bounded backoff", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  assert.deepEqual(readRetryHints({ "Retry-After": "2.5", "X-Should-Retry": " FALSE " }, now), {
    retryAfterMs: 2_500,
    refuseRetry: true,
  });
  assert.equal(readRetryHints({ "Retry-After": "Thu, 01 Jan 2026 00:00:11 GMT" }, now).retryAfterMs, 11_000);
  assert.equal(readRetryHints({ "Retry-After": "Wed, 31 Dec 2025 23:59:59 GMT" }, now).retryAfterMs, 0);
  assert.equal(readRetryHints({ "Retry-After": "4", "retry-after-ms": "125" }, now).retryAfterMs, 125);
  assert.equal(readRetryHints({ "Retry-After": "unknown", "retry-after-ms": "-2" }, now).retryAfterMs, undefined);
  assert.equal(modelRetryDelay(1), 1_000);
  assert.equal(modelRetryDelay(2), 2_000);
  assert.equal(modelRetryDelay(2, 0), 0);
});

test("retries transient statuses but not conflicting permanent statuses or quota errors", () => {
  for (const status of [408, 429, 500, 502, 503, 504, 529])
    assert.deepEqual(transientFailure(undefined, status, false), { status });
  for (const status of [400, 401, 402, 403, 404, 422])
    assert.equal(transientFailure("HTTP 503", status, false), undefined);
  assert.equal(transientFailure("HTTP 401", 503, false), undefined);
  assert.equal(transientFailure("429 insufficient_quota", 429, false), undefined);
  assert.equal(transientFailure("503 upstream busy", 503, true), undefined);
  assert.equal(transientFailure("Unknown error", 200, false), undefined);
  assert.deepEqual(transientFailure("HTTP 502", 200, false), { status: 502 });
  assert.deepEqual(transientFailure("Connection error: ECONNRESET", 200, false), {});
});
