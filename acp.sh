#!/usr/bin/env bash
set -euo pipefail

# Local release shortcut. GitHub Actions owns Gist publication from main.
MSG=${1:-"chore: auto-update scripts"}
branch=$(git symbolic-ref --quiet --short HEAD)
if [[ "$branch" != main ]]; then
  echo "Use a normal commit and PR on $branch; git acp is for a local main release." >&2
  exit 1
fi

# The historic origin can have both a GitHub repo and a Gist push URL.
# Select exactly one GitHub repository URL; never push a directory tree to a Gist.
primary=""
while IFS= read -r url; do
  case "$url" in
    https://github.com/*/*|git@github.com:*/*|ssh://git@github.com/*/*)
      if [[ -n "$primary" && "$primary" != "$url" ]]; then
        echo "Multiple GitHub push destinations; configure one repository origin." >&2
        exit 1
      fi
      primary="$url"
      ;;
  esac
done < <(git remote get-url --push --all origin)
if [[ -z "$primary" ]]; then
  echo "No GitHub repository push URL found on origin; no release attempted." >&2
  exit 1
fi

echo "[acp] Preparing local version and README..."
./deploy.sh
git add .
git commit --no-verify -m "$MSG"
git push "$primary" HEAD:refs/heads/main
echo "[acp] GitHub push complete. Release userscripts workflow will verify and publish to the existing Gist."
