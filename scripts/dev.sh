#!/usr/bin/env bash
# npm run dev: the function on localhost:8787 against the linked Neon branch, with Stripe test-mode webhooks
# forwarded to it by the Stripe CLI. The CLI's signing secret goes straight into .env.local; it is never printed.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -f .env.local ]] || { echo "Create .env.local first: cp .env.example .env.local (see README)." >&2; exit 1; }
command -v stripe > /dev/null || { echo "Install the Stripe CLI: https://docs.stripe.com/stripe-cli" >&2; exit 1; }
command -v neon > /dev/null || { echo "Install the Neon CLI: npm install -g neon" >&2; exit 1; }

key=$(grep '^STRIPE_SECRET_KEY=' .env.local | cut -d= -f2- || true)
# The same test as isTestKey() in src/lib/config.ts.
[[ "$key" =~ ^(sk|rk)_(org_)?test_ ]] || { echo "Put a test-mode STRIPE_SECRET_KEY (sk_test_… or rk_test_…) in .env.local first." >&2; exit 1; }
# The CLI listens to the account this key belongs to, which is the account the worker reads from. Without it the
# CLI uses its own login, often another account or sandbox, and every fetch would answer 404.
export STRIPE_API_KEY="$key"

secret=$(stripe listen --print-secret)
kept=$(mktemp)
grep -v '^STRIPE_WEBHOOK_SECRET=' .env.local > "$kept" || true
{ cat "$kept"; printf 'STRIPE_WEBHOOK_SECRET=%s\n' "$secret"; } > .env.local
rm -f "$kept"

stripe listen --events "$(node scripts/event-types.ts)" --forward-to localhost:8787/stripe/webhook &
listener=$!
trap 'kill "$listener" 2> /dev/null || true' EXIT

# neon dev loads .env.local and injects the linked branch's DATABASE_URL.
neon dev
