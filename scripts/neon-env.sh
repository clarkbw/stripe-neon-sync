#!/usr/bin/env bash
# Writes the linked Neon project's connection strings into an env file, mode 600, printing no secrets.
#   scripts/neon-env.sh test   → .env.test  (branch "test", plus TEST_DB_ENDPOINT_ID for the truncate guard)
#   scripts/neon-env.sh dev    → .env.local (branch "dev"; other lines in the file are kept)
set -euo pipefail
cd "$(dirname "$0")/.."
target="${1:-}"
case "$target" in
  test) file=.env.test ;;
  dev) file=.env.local ;;
  *) echo "usage: scripts/neon-env.sh test|dev" >&2; exit 2 ;;
esac
pooled=$(neon connection-string "$target" --pooled)
direct=$(neon connection-string "$target")
endpoint=$(node -e 'console.log(new URL(process.argv[1]).hostname.split(".")[0])' "$direct")
umask 077
touch "$file"
chmod 600 "$file"
kept=$(mktemp)
grep -v -E '^(DATABASE_URL|DATABASE_URL_UNPOOLED|TEST_DB_ENDPOINT_ID)=' "$file" > "$kept" || true
{
  cat "$kept"
  printf 'DATABASE_URL=%s\nDATABASE_URL_UNPOOLED=%s\n' "$pooled" "$direct"
  if [[ "$target" == test ]]; then printf 'TEST_DB_ENDPOINT_ID=%s\n' "$endpoint"; fi
} > "$file"
rm -f "$kept"
echo "wrote $file for branch $target (endpoint $endpoint)"
