import assert from "node:assert/strict";
import test from "node:test";
import { signTest, trendTest } from "../research/study2/analyze.ts";
import { SUBJECTS, plantSlots, replyId } from "../research/study2/design.ts";

test("study 2's trend test finds a planted decline and not a flat line", () => {
  const declining = Array.from({ length: 40 }, () => [6, 5, 4, 3, 2, 1]);
  const flat = Array.from({ length: 40 }, (_, i) => Array(6).fill(i % 3));
  assert.ok(trendTest(declining, 2000).p < 0.001);
  assert.equal(trendTest(flat, 2000).observed, 0);
  assert.ok(trendTest(flat, 2000).p > 0.5);
});

test("study 2's sign test is the exact one-sided binomial", () => {
  assert.equal(signTest(0, 0), 1);
  assert.ok(Math.abs(signTest(10, 0) - 1 / 1024) < 1e-12);
});

test("study 2's design has 14 models, 16 plants a base and batch-safe ids", () => {
  assert.equal(SUBJECTS.length, 14);
  assert.equal(new Set(SUBJECTS.map((s) => s.id)).size, 14);
  assert.equal(plantSlots(1).length, 16);
  for (const s of SUBJECTS) assert.match(replyId("b13-N2-B3", s.key, 7), /^[a-zA-Z0-9_-]{1,64}$/);
  // Thinking can't be turned off on these, and the study says so rather than sending a request that 400s.
  assert.deepEqual(SUBJECTS.filter((s) => s.thinks).map((s) => s.key), ["opus-5-5", "fable-5", "fable-5-1", "fable-5-2"]);
});
