import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseDuration } from "../../lib/duration.mjs";

describe("lib/duration.mjs parseDuration", () => {
  it("parses valid single and compound durations including exact max boundary", () => {
    const validCases = [
      ["1ms", 1],
      ["500ms", 500],
      ["1s", 1_000],
      ["45s", 45_000],
      ["5m", 300_000],
      ["5m30s", 330_000],
      ["5m500ms", 300_500],
      ["1h30m", 5_400_000],
      ["1h30m45s", 5_445_000],
      ["7d", 604_800_000],
      ["2d12h15m10s250ms", 216_910_250],
      ["24d20h31m23s647ms", 2_147_483_647],
    ];
    for (const [input, expected] of validCases) {
      assert.equal(parseDuration(input), expected, `expected ${input} -> ${expected}`);
    }
  });

  it("returns null for zero, negative, malformed, out-of-order, non-string, and overflowing inputs", () => {
    const invalidCases = [
      "",
      "0",
      "0ms",
      "0s",
      "0m0s",
      "30",
      "-5m",
      "1.5m",
      "1h 30m",
      "30s1m",
      "5mms",
      "abc",
      "24d20h31m23s648ms",
      "25d",
      "999999999999999999999h",
      null,
      undefined,
      60_000,
      {},
    ];
    for (const input of invalidCases) {
      assert.equal(parseDuration(input), null, `expected ${String(input)} -> null`);
    }
  });
});
