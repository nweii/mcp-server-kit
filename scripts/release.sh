#!/usr/bin/env bash
# ABOUTME: Publishes a GitHub release for the kit's version when that version has none yet.
# With --check it only verifies the changelog and prints the release notes.
set -euo pipefail

cd "$(dirname "$0")/.."

version=$(jq -r .version package.json)
tag="v$version"

fail() {
  echo "release: $1" >&2
  exit 1
}

# The notes are the changelog section for this version, without its heading.
notes=$(awk -v heading="## $version " '
  index($0, heading) == 1 { found = 1; next }
  found && /^## / { exit }
  found { print }
' CHANGELOG.md)
[ -n "${notes//[[:space:]]/}" ] || fail "CHANGELOG.md has no section for $version"

if [ "${1:-}" = "--check" ]; then
  echo "$tag"
  echo "$notes"
  exit 0
fi

released=$(gh release list --limit 1000 --json tagName --jq '.[].tagName')
if grep -qx "$tag" <<<"$released"; then
  echo "release: $tag is already released"
  exit 0
fi

gh release create "$tag" --target "$GITHUB_SHA" --title "$tag" --notes "$notes"
