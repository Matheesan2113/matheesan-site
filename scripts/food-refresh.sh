#!/usr/bin/env bash
# food-refresh.sh — refresh src/data/food.json from Immich and push the public data file.
#
# Intended for a homelab timer on VM505 (the Immich host), not for GitHub Actions:
# Immich is on the LAN, so CI cannot reach it. See docs/FOOD-AND-RESTAURANTS.md.
#
# Usage:
#   scripts/food-refresh.sh                       # import, commit, push
#   scripts/food-refresh.sh --dry-run             # import only, print the summary
#   FOOD_ENV_FILE=/etc/matheesan-food/env scripts/food-refresh.sh
#
# The key is read from the environment or FOOD_ENV_FILE (default
# ~/.config/matheesan-food/env, mode 600). It is never written to the repo.

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"

ENV_FILE="${FOOD_ENV_FILE:-$HOME/.config/matheesan-food/env}"
BRANCH="${FOOD_BRANCH:-main}"

if [ -f "$ENV_FILE" ]; then
  perms="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || echo '')"
  case "$perms" in
    *00) ;;
    '') ;;
    *) echo "warning: $ENV_FILE is mode $perms; it should be 600" >&2 ;;
  esac
  # shellcheck disable=SC1090
  set -a
  . "$ENV_FILE"
  set +a
fi

: "${IMMICH_API_KEY:?IMMICH_API_KEY is not set (put it in $ENV_FILE or export it)}"

mkdir -p .food-import
exec 9>.food-import/refresh.lock
if ! flock -n 9; then
  echo "food-refresh: another run holds .food-import/refresh.lock; exiting"
  exit 0
fi

if [ "${FOOD_SKIP_GIT:-0}" != "1" ]; then
  current_branch="$(git rev-parse --abbrev-ref HEAD)"
  if [ "$current_branch" != "$BRANCH" ]; then
    echo "food-refresh: on branch '$current_branch', expected '$BRANCH'; refusing to commit/push" >&2
    exit 1
  fi

  if ! git diff --quiet || ! git diff --cached --quiet; then
    echo "food-refresh: working tree is dirty; commit or stash first (only src/data/food.json may change here)" >&2
    exit 1
  fi

  git fetch --quiet origin "$BRANCH"
  git merge --ff-only --quiet "origin/$BRANCH"
fi

TIMELINE_FILE="${FOOD_TIMELINE_FILE:-/srv/food-import/Timeline_pixel.json}"
DISCARD_FILE="${FOOD_DISCARD_FILE:-/srv/food-import/discard.json}"
extra_args=()
has_timeline_arg=0
has_discard_arg=0
for arg in "$@"; do
  case "$arg" in
    --timeline|--no-timeline) has_timeline_arg=1 ;;
    --discard|--no-discard) has_discard_arg=1 ;;
  esac
done
if [ "$has_timeline_arg" -eq 0 ] && [ -f "$TIMELINE_FILE" ]; then
  extra_args+=(--timeline "$TIMELINE_FILE")
fi
if [ "$has_discard_arg" -eq 0 ] && [ -f "$DISCARD_FILE" ]; then
  extra_args+=(--discard "$DISCARD_FILE")
fi

if [ "${#extra_args[@]}" -gt 0 ]; then
  node scripts/food-import.mjs "${extra_args[@]}" "$@"
else
  node scripts/food-import.mjs "$@"
fi

if printf '%s\n' "$@" | grep -qx -- '--dry-run'; then
  echo "food-refresh: dry run, not committing"
  exit 0
fi

if [ "${FOOD_SKIP_GIT:-0}" = "1" ]; then
  echo "food-refresh: FOOD_SKIP_GIT=1, not committing"
  exit 0
fi

if git diff --quiet -- src/data/food.json; then
  echo "food-refresh: no change in src/data/food.json"
  exit 0
fi

git add -- src/data/food.json
git commit --quiet -m "Update food list from Immich ($(date -u +%F))" -- src/data/food.json
git push --quiet origin "$BRANCH" || {
  echo "food-refresh: push failed; the commit is local and will go out on the next successful run" >&2
  exit 1
}

echo "food-refresh: pushed src/data/food.json to $BRANCH"
