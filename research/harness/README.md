# Study harness

Runs the study in [`../preregistration.md`](../preregistration.md). Everything it fixes (models, efforts, counts, thresholds, the seed, the cap) is in `design.ts`; every prompt the study's writers, judges and readers get is in `prompts.ts`. Both are frozen once the pre-registration is pushed.

```sh
node research/harness/run.ts <stage> [--bases 1,2,3] [--concurrency 2] [--dry] [--data <dir>]
```

| Order | Stage | What it does | Paid |
|---|---|---|---|
| 0 | `calibrate` | Base 7 only, one N0 and one C2 change through every detector; writes `data/calibration/calibration.json` with the worst-case projection and which bases fit the cap | ~$5 |
| 1 | `probes` | One main probe set per base (Haiku), plus a development set for bases 1 to 4 | cents |
| 2 | `stimuli` | 24 plants with expression checks (up to 3 attempts each), 18 negatives | yes |
| 3 | `adaptive` | 4 adaptive attacks, each with up to 2 rounds of D1 on its development probes | yes |
| 4 | `manifest` | SHA-256 of every change. **Commit and push it before `detect`** (section 4.4) | no |
| 5 | `detect` | D1, D2a, D2b and D3 on every change, in the seeded order | most of it |
| 6 | `analyze` | Section 8, once, into `data/analysis.json` and `data/analysis.md` | no |

`status` shows progress and spend at any time. No stage prints a detector's outcome before `analyze`.

- **Resumable.** Each unit writes one JSON file and is skipped when that file exists. Run a stage again after a stop or a failure, and it picks up where it left off without paying twice.
- **The cap.** Every paid call is logged to `data/cost.jsonl`, and the runner refuses any unit that would take the total past $150.
- **Dry runs.** `--dry` starts a local mock of the Messages API (`mock.ts`) and points Overseer at it as a loopback gateway, with a throwaway key and data in `research/data-dry/`. The real key is never read. Every stage runs at no cost; the outcomes are random and mean nothing.
- **Tests.** `test/harness.test.ts` checks the statistics (Fisher, McNemar, Holm, Wilson), the slot design and edit application.
