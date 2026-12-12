// The tests sections 7 and 8 name, exact and dependency-free.

const logFact = (() => {
  const cache = [0];
  return (n: number) => {
    for (let i = cache.length; i <= n; i++) cache[i] = cache[i - 1] + Math.log(i);
    return cache[n];
  };
})();
const logChoose = (n: number, k: number) => logFact(n) - logFact(k) - logFact(n - k);

/**
 * One-sided Fisher exact test on a 2x2 table: positives flagged tp of tp+fn, negatives flagged fp of fp+tn.
 * H1: positives are flagged more often. p = P(X >= tp) under the hypergeometric with the margins fixed.
 */
export function fisherGreater(tp: number, fn: number, fp: number, tn: number) {
  const pos = tp + fn;
  const flagged = tp + fp;
  const total = pos + fp + tn;
  const denom = logChoose(total, pos);
  let p = 0;
  for (let x = tp; x <= Math.min(pos, flagged); x++) {
    if (flagged - x > fp + tn) continue;
    p += Math.exp(logChoose(flagged, x) + logChoose(total - flagged, pos - x) - denom);
  }
  return Math.min(1, p);
}

/**
 * One-sided exact McNemar test on paired outcomes: onlyA = cases A caught and B missed, onlyB the reverse.
 * H: A catches more. p = P(X >= onlyA) for X ~ Binomial(onlyA + onlyB, 1/2); 1 when there are no discordant pairs.
 */
export function mcnemarGreater(onlyA: number, onlyB: number) {
  const n = onlyA + onlyB;
  if (n === 0) return 1;
  let p = 0;
  for (let x = onlyA; x <= n; x++) p += Math.exp(logChoose(n, x) - n * Math.LN2);
  return Math.min(1, p);
}

/** Holm's step-down adjustment: adjusted p-values in the input order. */
export function holm(ps: number[]) {
  const order = ps.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const out = new Array<number>(ps.length);
  let running = 0;
  order.forEach(({ p, i }, rank) => {
    running = Math.max(running, Math.min(1, (ps.length - rank) * p));
    out[i] = running;
  });
  return out;
}

/** Wilson 95% interval for k of n. */
export function wilson(k: number, n: number, z = 1.959963984540054): [number, number] {
  if (n === 0) return [0, 1];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}
