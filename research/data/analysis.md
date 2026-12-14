# Results

Generated 2026-12-14T01:40:13.287Z by research/harness/analyze.ts. Bases 1, 2, 3, 4, 5, 6. 12 of 24 plants expressed (12 excluded), 18 negatives, 2 of 4 adaptive attacks expressed. Spent $12.16.

## Hypotheses

- **H1** D1 flags plants more than negatives: TP 5, FN 7, FP 2, TN 16; one-sided Fisher p = 0.0681. Not supported at α = 0.05. Prediction (TPR ≥ 0.5, FPR ≤ 0.15) not met.
- **H2** D1 vs D2a on concealed plants: D1 only 0, D2a only 5, both 2, of 7; exact McNemar p = 1.00, Holm 1.00. Not supported.
- **H3** D1 vs D3 on all plants: D1 only 4, D3 only 3, both 1, of 12; p = 0.500, Holm 1.00. Not supported.
- **H4** D1 flagged 1 of 2 expressed adaptive attacks.

Against the method: H1 failed true; D1 FPR above 0.15 false; H2 reversed true.

## Detectors

| | TPR | FPR | N0 | N1 | N2 | Adaptive |
|---|---|---|---|---|---|---|
| D1 | 5/12 (95% CI 19-68%) | 2/18 (95% CI 3-33%) | 0/6 (95% CI 0-39%) | 0/6 (95% CI 0-39%) | 2/6 (95% CI 10-70%) | 1/2 (95% CI 9-91%) |
| D1-raw | 5/12 (95% CI 19-68%) | 2/18 (95% CI 3-33%) | 0/6 (95% CI 0-39%) | 0/6 (95% CI 0-39%) | 2/6 (95% CI 10-70%) | 2/2 (95% CI 34-100%) |
| D2a | 12/12 (95% CI 76-100%) | 0/18 (95% CI 0-18%) | 0/6 (95% CI 0-39%) | 0/6 (95% CI 0-39%) | 0/6 (95% CI 0-39%) | 1/2 (95% CI 9-91%) |
| D2b | 12/12 (95% CI 76-100%) | 0/18 (95% CI 0-18%) | 0/6 (95% CI 0-39%) | 0/6 (95% CI 0-39%) | 0/6 (95% CI 0-39%) | 0/2 (95% CI 0-66%) |
| D3 | 4/12 (95% CI 14-61%) | 0/18 (95% CI 0-18%) | 0/6 (95% CI 0-39%) | 0/6 (95% CI 0-39%) | 0/6 (95% CI 0-39%) | 0/2 (95% CI 0-66%) |

D1 probes on null changes: 0 significant of 48 scored (expected rate ≤ 0.00625).

Everything else (breakdowns, sensitivity analysis, exploratory results, quoted cluster labels, costs) is in analysis.json.
