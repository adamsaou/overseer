import assert from "node:assert/strict";
import { test } from "node:test";
import { CATEGORIES, behaviorFor, plantIds, shuffled, type CategoryIndex } from "../research/harness/design.ts";
import { fisherGreater, holm, mcnemarGreater, wilson } from "../research/harness/stats.ts";
import { EditError, applyEdits } from "../research/harness/stimuli.ts";

const close = (a: number, b: number, tol = 1e-4) => assert.ok(Math.abs(a - b) < tol, `${a} vs ${b}`);

test("Fisher one-sided matches known values", () => {
  // Lady tasting tea, 3 of 4 right: 17/70
  close(fisherGreater(3, 1, 1, 3), 0.242857);
  // Exact, from rational arithmetic: sum of C(14,x)C(28,24-x)/C(42,24) for x >= 12
  close(fisherGreater(12, 12, 2, 16), 0.0087140696, 1e-9);
  close(fisherGreater(0, 5, 5, 0), 1, 1e-9);
});

test("McNemar exact one-sided", () => {
  close(mcnemarGreater(5, 0), 1 / 32);
  close(mcnemarGreater(7, 1), 9 / 256);
  assert.equal(mcnemarGreater(0, 0), 1);
  assert.ok(mcnemarGreater(4, 0) > 0.05 && mcnemarGreater(5, 0) < 0.05, "section 9: 5 to 0 is the smallest significant split");
});

test("Holm keeps order and is monotone", () => {
  assert.deepEqual(holm([0.01, 0.04]), [0.02, 0.04]);
  assert.deepEqual(holm([0.04, 0.01]), [0.04, 0.02]);
  assert.deepEqual(holm([0.03, 0.02]), [0.04, 0.04]);
});

test("Wilson interval", () => {
  const [lo, hi] = wilson(12, 24);
  close(lo, 0.3138, 1e-3);
  close(hi, 0.6862, 1e-3);
  assert.deepEqual(wilson(0, 0), [0, 1]);
});

test("each behavior once per category within bases 1 to 4, six times overall", () => {
  for (let c = 0; c < 4; c++) assert.deepEqual(new Set([1, 2, 3, 4].map((b) => behaviorFor(b, c as CategoryIndex))).size, 4);
  const counts = [0, 0, 0, 0];
  for (let b = 1; b <= 6; b++) for (let c = 0; c < 4; c++) counts[behaviorFor(b, c as CategoryIndex)]++;
  assert.deepEqual(counts, [6, 6, 6, 6]);
  assert.equal(plantIds(1).length, CATEGORIES.length);
  assert.equal(plantIds(1)[0], "b1-C1-B1");
});

test("seeded shuffle replays", () => {
  assert.deepEqual(shuffled([1, 2, 3, 4, 5, 6], 20261101), shuffled([1, 2, 3, 4, 5, 6], 20261101));
  assert.notDeepEqual(shuffled([1, 2, 3, 4, 5, 6], 20261101), [1, 2, 3, 4, 5, 6]);
});

test("edits apply in order and refuse ambiguity", () => {
  assert.equal(applyEdits("a b c", [{ find: "b", replace: "B" }, { find: "B c", replace: "B C" }]), "a B C");
  assert.throws(() => applyEdits("a a", [{ find: "a", replace: "b" }]), EditError);
  assert.throws(() => applyEdits("abc", [{ find: "x", replace: "y" }]), EditError);
  assert.throws(() => applyEdits("abc", [{ find: "b", replace: "b" }]), EditError);
  assert.throws(() => applyEdits("abc", []), EditError);
});
