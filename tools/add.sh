#!/usr/bin/env bash
# Add or replace a userscript in this repo, regenerate the manifest, commit and push.
#
#   tools/add.sh ~/Downloads/cool-thing.user.js
#   tools/add.sh ~/Downloads/cool-thing.user.js --noversion   # keep the version as-is
#
# It refuses to add a script whose header lacks @downloadURL/@updateURL pointing at this repo,
# unless --fix-header is passed (then it rewrites both lines for you).
set -euo pipefail
cd "$(dirname "$0")/.."

SRC=${1:?usage: tools/add.sh <path-to-userscript.user.js> [--noversion] [--fix-header]}
shift || true

[[ -f $SRC ]] || { echo "no such file: $SRC" >&2; exit 1; }
NAME=$(basename "$SRC")
[[ $NAME == *.user.js ]] || { echo "filename must end in .user.js: $NAME" >&2; exit 1; }
DEST="scripts/$NAME"
RAW="https://raw.githubusercontent.com/dumbzombies/userscripts/main/scripts/$NAME"

mkdir -p scripts
cp "$SRC" "$DEST"

# Fill in / repair the auto-update URLs.
if grep -q '@downloadURL' "$DEST" && grep -q '@updateURL' "$DEST"; then
  sed -i -E "s|^// @downloadURL.*|// @downloadURL  $RAW|; s|^// @updateURL.*|// @updateURL    $RAW|" "$DEST"
elif [[ " $* " == *" --fix-header "* ]]; then
  sed -i -E "/^\/\/ ==\/UserScript==/i\\
// @downloadURL  $RAW\\
// @updateURL    $RAW" "$DEST"
else
  echo "warning: $NAME has no @downloadURL/@updateURL — auto-update will not work (rerun with --fix-header)" >&2
fi

# Syntax gate.
node --check "$DEST" || { echo "syntax error in $NAME — not committing" >&2; exit 1; }

python3 tools/gen_index.py --write
python3 tools/gen_index.py --strict >/dev/null

git add -A scripts README.md
git commit -q -m "add $NAME"
git push -q origin main
SHA=$(sha256sum "$DEST" | cut -c1-12)
echo "pushed $NAME (sha256 $SHA…)"
echo "install: $RAW"
