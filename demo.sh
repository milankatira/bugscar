#!/bin/sh
# Plants two old bugs in a throwaway copy of Hono, then checks the change.
set -eu
cd "$(dirname "$0")"
copy=$(mktemp -d)
trap 'rm -rf "$copy"' EXIT
git clone -q --shared repos/hono "$copy/hono"
cp -R repos/hono/.bugscar "$copy/hono/"
cat > "$copy/hono/src/utils/export.ts" <<'CODE'
export const toQuery = (filters: Record<string, string | undefined>) => {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(filters)) {
    params.append(key, value as string)
  }
  return params
}

export const price = (amount: number, digits?: number) => amount.toFixed(digits || 2)
CODE
echo "New file src/utils/export.ts:"; echo
cat "$copy/hono/src/utils/export.ts"
echo; echo "\$ bugscar check"; echo
node src/cli.ts check --repo "$copy/hono" || true
