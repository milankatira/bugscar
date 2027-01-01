#!/bin/sh
# Plants two old bugs in a throwaway copy of Hono and lets Bugscar fix them. Uses AI.
set -eu
cd "$(dirname "$0")"
copy=$(mktemp -d)
trap 'rm -rf "$copy"' EXIT
git clone -q --shared repos/hono "$copy/hono"
cp -R repos/hono/.bugscar "$copy/hono/"
file="$copy/hono/src/utils/export.ts"
cat > "$file" <<'CODE'
export const toQuery = (filters: Record<string, string | undefined>) => {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(filters)) {
    params.append(key, value as string)
  }
  return params
}

export const price = (amount: number, digits?: number) => amount.toFixed(digits || 2)
CODE
try_it() {
  node --input-type=module -e "
    const { toQuery, price } = await import('file://$file');
    console.log('  price(10, 0)                       ', price(10, 0));
    console.log('  toQuery({ tag: \"a\", page: undefined })', String(toQuery({ tag: 'a', page: undefined })));"
}
echo "BEFORE"; try_it
echo; echo "\$ bugscar fix"; echo
node src/cli.ts fix --repo "$copy/hono" || true
echo; echo "AFTER"; try_it
