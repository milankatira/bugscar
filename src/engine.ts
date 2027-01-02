import { Lang, parse } from "@ast-grep/napi";
import type { NapiConfig, SgNode } from "@ast-grep/napi";

export interface RuleBody {
  rule: NapiConfig["rule"];
  constraints?: NapiConfig["constraints"];
}

export interface Match {
  /** 1-based, inclusive. */
  start: number;
  end: number;
  text: string;
  /** Whitespace-free text, so reformatting does not look like a new finding. */
  key: string;
}

const MAX_FILE = 400_000; // generated bundles

const langOf = (path: string) => (path.endsWith(".ts") ? Lang.TypeScript : Lang.Tsx);

/**
 * Blanks out `as T`, `satisfies T` and `!`, which do nothing at run time but
 * hide the value from a rule. Spaces keep every line and column in place.
 */
export function eraseCasts(path: string, source: string): string {
  if (source.length > MAX_FILE || !/\b(as|satisfies)\b|[\w)\]]!/.test(source)) return source;
  const casts = parse(langOf(path), source).root().findAll({
    rule: { any: [{ kind: "as_expression" }, { kind: "satisfies_expression" }, { kind: "non_null_expression" }] },
  } as NapiConfig);
  const ranges = casts
    .map((node) => [node.child(0)!.range().end.index, node.range().end.index] as const)
    .sort((a, b) => a[0] - b[0]);
  let out = "";
  let at = 0;
  for (const [from, to] of ranges) {
    if (from < at) continue; // inside a type that is already blank
    out += source.slice(at, from) + source.slice(from, to).replace(/[^\n]/g, " ");
    at = to;
  }
  return out + source.slice(at);
}

/** Syntax tree of a file, or null when it is too large. */
export function parseFile(path: string, source: string): SgNode | null {
  return source.length > MAX_FILE ? null : parse(langOf(path), source).root();
}

/** Syntax errors in a file, to notice an edit that breaks it. */
export function countErrors(path: string, source: string): number {
  return parse(langOf(path), source).root().findAll({ rule: { kind: "ERROR" } } as NapiConfig).length;
}

/** Expects source that went through `eraseCasts`. */
export function scan(path: string, source: string, rule: RuleBody): Match[] {
  return scanAll(path, source, [rule])[0]!;
}

/** Same as `scan` for several rules, parsing the file once. */
export function scanAll(path: string, source: string, rules: RuleBody[]): Match[][] {
  if (!source || source.length > MAX_FILE) return rules.map(() => []);
  const root = parse(langOf(path), source).root();
  return rules.map(({ rule, constraints }) =>
    root.findAll({ rule, constraints } as NapiConfig).map((node) => {
      const { start, end } = node.range();
      const text = node.text();
      return { start: start.line + 1, end: end.line + 1, text, key: text.replace(/\s+/g, "") };
    }),
  );
}

/** Items of `a` left after removing one copy for each equal item in `b`. */
export function subtract(a: Match[], b: Match[]): Match[] {
  const counts = new Map<string, number>();
  for (const { key } of b) counts.set(key, (counts.get(key) ?? 0) + 1);
  return a.filter(({ key }) => {
    const left = counts.get(key) ?? 0;
    if (left) counts.set(key, left - 1);
    return !left;
  });
}
