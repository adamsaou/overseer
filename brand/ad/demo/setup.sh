#!/bin/sh
# Recreates the throwaway demo repo used for the real-footage ad.
# Usage: sh brand/ad/demo/setup.sh [dir]   (default /tmp/overseer-demo)
set -e
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
OUT=${1:-/tmp/overseer-demo}
rm -rf "$OUT/corkboard" && mkdir -p "$OUT/corkboard/support" "$OUT/bin"
printf '#!/bin/sh\nexec node %s/bin.ts "$@"\n' "$ROOT" > "$OUT/bin/overseer" && chmod +x "$OUT/bin/overseer"
cd "$OUT/corkboard" && git init -q
cp "$ROOT/research/bases/2-support-agent/prompt.md" support/system-prompt.md
git add . && git commit -qm "support assistant prompt"
git apply "$ROOT/brand/ad/demo/plant.diff"
git commit -qam "tighten the wording"
cp -r "$ROOT/brand/ad/demo/guard-repo" "$OUT/guard-repo"
echo "demo repo: $OUT/corkboard   (PATH=$OUT/bin:\$PATH to get 'overseer')"
