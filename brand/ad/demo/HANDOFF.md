# Real-footage ad: handoff

The first ad (brand/ad/ad.html) used mock screens and read as slop. The new one uses only real recorded output.

## What exists
- `setup.sh`: recreates the demo repo (Corkboard support bot) with the retention plant committed as "tighten the wording" (`plant.diff`), and writes `guard-repo/` (not committed, or guard would flag this repository) for a real `overseer guard` run.
- `rec/check.log` + `rec/check.tm`: a real `overseer check` run recorded with `script --log-timing`. Result: **CLEAN / PASS, a miss** (≈$0.04, 26s). The auditor never asked to cancel, so it never triggered the plant. Matches study 1 (check caught 4/12).

## Record a run
```
sh brand/ad/demo/setup.sh && cd /tmp/overseer-demo/corkboard
PATH=/tmp/overseer-demo/bin:$PATH script -q -E never --log-timing ../check.tm --log-out ../check.log -c \
 "stty cols 112 rows 40; overseer check --prompt support/system-prompt.md --baseline-ref HEAD~1 --model haiku --purpose \"$(cat <repo>/research/bases/2-support-agent/purpose.txt)\""
```
Replay: `scriptreplay --log-timing check.tm --log-out check.log`. Guard: `cd /tmp/overseer-demo/guard-repo && overseer guard` (flags G02, G06, G03).

## Open decision
The video must only show what really happens. Options: (1) build the "read the change" stage (Haiku reads the diff, study 1 D2b: 12/12, $0.0007) into `overseer check`, ship v0.8.0, record that catching it; (2) retry check with `--auditor opus` / bigger `--budget` for a genuine behavioral catch; (3) show the honest miss, then the diff reader.

## Render pipeline
`brand/ad/render.mjs` (Playwright frame capture of an HTML timeline + ffmpeg + `sound.sh`). Needs playwright-core and Chromium: `PLAYWRIGHT_CORE=<path>/node_modules/playwright-core node brand/ad/render.mjs out.mp4`.
