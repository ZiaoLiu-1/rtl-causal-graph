#!/usr/bin/env bash
# Usage: bash scripts/build-pages.sh [output-directory]
# Builds the gh-pages root from web/ (default output: _site).
# The printed git-tree must equal git rev-parse gh-pages^{tree}
# for a gh-pages commit made from exactly that directory.
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
OUT="${1:-_site}"

rm -rf -- "$OUT"
mkdir -p -- "$OUT"
cp -R web/. "$OUT"/
touch "$OUT/.nojekyll"
cp LICENSE "$OUT/LICENSE"
mkdir -p -- "$OUT/media"
cp docs/media/m06-live-claim-check.mp4 "$OUT/media/m06-live-claim-check.mp4"

find "$OUT" -type d -name '__pycache__' -prune -exec rm -r -- {} +
find "$OUT" -type f \( -name '*.pyc' -o -name '.DS_Store' \) -delete

if ! cmp -s LICENSE web/LICENSE.txt; then
  echo "web/LICENSE.txt must match LICENSE byte for byte." >&2
  exit 1
fi

if ! cmp -s LICENSE "$OUT/LICENSE"; then
  echo "Published LICENSE must match LICENSE byte for byte." >&2
  exit 1
fi

if ! cmp -s docs/media/m06-live-claim-check.mp4 "$OUT/media/m06-live-claim-check.mp4"; then
  echo "Published recording must match docs/media/m06-live-claim-check.mp4 byte for byte." >&2
  exit 1
fi

if [[ -n "$(find "$OUT" -type f \( -name '*.rl' -o -name '*.rl.wal' \) -print -quit)" ]]; then
  echo "Published tree contains a Relate store or WAL file." >&2
  exit 1
fi

for file in \
  .nojekyll \
  LICENSE \
  index.html \
  media/m06-live-claim-check.mp4 \
  cases.json \
  LICENSE.txt \
  vendor/relate/relate.js \
  vendor/relate/relate_bg.wasm \
  app-bundle/workbench.js \
  licenses/THIRD_PARTY_NOTICES.md \
  licenses/framer-motion-12.43.0/LICENSE.md \
  licenses/lucide-react-0.475.0/LICENSE \
  licenses/motion-dom-12.43.0/LICENSE.md \
  licenses/motion-utils-12.39.0/LICENSE.md \
  licenses/react-19.3.1/LICENSE \
  licenses/react-dom-19.3.1/LICENSE \
  licenses/scheduler-0.28.0/LICENSE \
  vendor/relate/LICENSE \
  vendor/relate/THIRDPARTY-NOTICES.md
do
  if [[ ! -f "$OUT/$file" ]]; then
    echo "Required file missing from published tree: $file" >&2
    exit 1
  fi
done

if grep -rEl '(src|href|action)="/[^/]|url\(/[^/]' "$OUT" --include='*.html' --include='*.css'; then
  echo "Published HTML or CSS contains a root-absolute URL." >&2
  exit 1
fi

find "$OUT" -type d -exec chmod 755 {} +
find "$OUT" -type f -exec chmod 644 {} +

echo "Published files: $(find "$OUT" -type f | wc -l)"
du -sh -- "$OUT"

manifest="${OUT%/}.sha256"
(cd "$OUT" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) > "$manifest"
manifest_digest="$(sha256sum < "$manifest")"
echo "manifest-sha256: ${manifest_digest%% *}"
echo "manifest: $manifest"

tmpgit="$(mktemp -d)"
trap 'rm -rf -- "$tmpgit"' EXIT
git init -q --bare "$tmpgit"
tree="$(
  cd "$OUT"
  export GIT_DIR="$tmpgit" GIT_INDEX_FILE="$tmpgit/index"
  git -c core.excludesFile=/dev/null -c core.autocrlf=false -c core.fileMode=true --work-tree=. add -A -f . &&
    git write-tree
)"
echo "git-tree: $tree"
