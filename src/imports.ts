import { realpathSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { SgNode } from "@ast-grep/napi";
import { parseFile } from "./engine.ts";

const MAX_DEFINITIONS = 8;
const MAX_LINES = 120;
const MAX_CHARS = 12_000;
/** 1 is code the flagged lines use, 2 is code which that code uses. */
const MAX_DEPTH = 2;
const MAX_REEXPORTS = 4;
const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

interface Definition {
  path: string;
  name: string;
  start: number;
  end: number;
  text: string;
}

/** Names a file gets from elsewhere: local name to [module, name there]. */
type Imports = Map<string, [from: string, name: string]>;

interface Module {
  path: string;
  top: SgNode[];
  root: SgNode;
  imports: Imports;
}

const unquote = (text: string) => text.slice(1, -1);
const namesIn = (text: string) => new Set(text.match(/[A-Za-z_$][\w$]*/g));

/** The file an import points to, or null for packages and anything outside the repository. */
function resolveImport(root: string, from: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(root, dirname(from), specifier);
  const bare = base.replace(/\.[mc]?jsx?$/, ""); // TypeScript sources are often imported as .js
  const paths = [base, ...[base, bare].flatMap((p) => EXTENSIONS.map((e) => p + e)), ...EXTENSIONS.map((e) => join(base, `index${e}`))];
  for (const path of paths) {
    if (!EXTENSIONS.some((e) => path.endsWith(e)) || !statSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    const real = realpathSync(path);
    return real.startsWith(realpathSync(root) + sep) ? relative(realpathSync(root), real) : null;
  }
  return null;
}

/** `a as b` pairs of an import or export clause. */
function specifiers(node: SgNode, kind: string): [name: string, alias: string][] {
  return node.findAll({ rule: { kind } }).map((s) => {
    const name = s.field("name")!.text();
    return [name, s.field("alias")?.text() ?? name];
  });
}

function readImports(root: SgNode): Imports {
  const imports: Imports = new Map();
  for (const node of root.children()) {
    if (node.kind() === "import_statement") {
      const from = unquote(node.field("source")?.text() ?? "''");
      const clause = node.children().find((c) => c.kind() === "import_clause");
      for (const part of clause?.children() ?? []) if (part.kind() === "identifier") imports.set(part.text(), [from, "default"]);
      for (const [name, alias] of specifiers(node, "import_specifier")) imports.set(alias, [from, name]);
    } else if (node.kind() === "lexical_declaration" || node.kind() === "variable_declaration") {
      for (const d of node.children().filter((c) => c.kind() === "variable_declarator")) {
        const from = d.field("value")?.text().match(/^require\((['"])(.+)\1\)$/)?.[2];
        const target = d.field("name");
        if (!from || !target) continue;
        if (target.kind() === "identifier") imports.set(target.text(), [from, "default"]);
        for (const part of target.kind() === "object_pattern" ? target.children() : []) {
          if (part.kind() === "shorthand_property_identifier_pattern") imports.set(part.text(), [from, part.text()]);
          if (part.kind() === "pair_pattern") imports.set(part.field("value")!.text(), [from, part.field("key")!.text()]);
        }
      }
    }
  }
  return imports;
}

const DECLARATIONS = /^(function_declaration|generator_function_declaration|function_signature|class_declaration|abstract_class_declaration|interface_declaration|type_alias_declaration|enum_declaration)$/;

/** Top-level statements that declare a name, overloads included. */
function declarationsOf(top: SgNode[], name: string): SgNode[] {
  return top.filter((statement) => {
    const node = statement.kind() === "export_statement" ? statement.field("declaration") : statement;
    if (!node) return false;
    if (DECLARATIONS.test(String(node.kind()))) return node.field("name")?.text() === name;
    return node.children().some((c) => c.kind() === "variable_declarator" && c.field("name")?.text() === name);
  });
}

/**
 * Definitions, from this file and the ones it imports, of the code that the
 * flagged lines use. `shown` is the line range the reader already has.
 */
export function usedDefinitions(root: string, path: string, source: string, used: string[], shown: [number, number]): string {
  const modules = new Map<string, Module | null>();
  const found: Definition[] = [];
  const seen = new Set<string>();
  let chars = 0;

  const load = (file: string, text?: string): Module | null => {
    if (!modules.has(file)) {
      const tree = parseFile(file, text ?? readFileSync(join(root, file), "utf8"));
      modules.set(file, tree && { path: file, root: tree, top: tree.children(), imports: readImports(tree) });
    }
    return modules.get(file)!;
  };

  const add = (module: Module, name: string, nodes: SgNode[]): Definition[] =>
    nodes.flatMap((node) => {
      const before = node.prev();
      const from = before?.kind() === "comment" && before.text().startsWith("/**") ? before : node;
      const start = from.range().start.line + 1;
      const end = node.range().end.line + 1;
      const id = `${module.path}:${start}`;
      if (seen.has(id) || (module.path === path && start >= shown[0] && end <= shown[1])) return [];
      const all = (from === node ? "" : `${from.text()}\n`) + node.text();
      const lines = all.split("\n");
      const text = lines.length > MAX_LINES ? `${lines.slice(0, MAX_LINES).join("\n")}\n// ... ${lines.length - MAX_LINES} more lines` : all;
      if (found.length >= MAX_DEFINITIONS || chars + text.length > MAX_CHARS) return [];
      seen.add(id);
      chars += text.length;
      const definition = { path: module.path, name, start, end, text };
      found.push(definition);
      return [definition];
    });

  /** Looks a name up as another file would import it. */
  const exported = (module: Module, name: string, hops: number): Definition[] => {
    if (name === "default") {
      for (const node of module.top) {
        const isDefault = node.kind() === "export_statement" && node.children().some((c) => c.kind() === "default");
        const value = isDefault ? node.field("value") : null;
        if (isDefault && value?.kind() !== "identifier") return add(module, name, [node]);
        const local = value?.text() ?? node.text().match(/^module\.exports\s*=\s*([\w$]+);?$/)?.[1];
        if (local) return lookUp(module, local, hops);
      }
    }
    const here = declarationsOf(module.top, name);
    if (here.length) return add(module, name, here);
    for (const node of module.top.filter((n) => n.kind() === "export_statement")) {
      const from = node.field("source");
      const names = specifiers(node, "export_specifier");
      const match = names.find(([, alias]) => alias === name);
      if (match && !from) return lookUp(module, match[0], hops);
      if (from && (match || (!names.length && !/^export\s+\*\s+as\b/.test(node.text())))) {
        const got = follow(module, unquote(from.text()), match?.[0] ?? name, hops);
        if (got.length) return got;
      }
    }
    return [];
  };

  const follow = (module: Module, specifier: string, name: string, hops: number): Definition[] => {
    const file = hops < MAX_REEXPORTS ? resolveImport(root, module.path, specifier) : null;
    const next = file ? load(file) : null;
    return next ? exported(next, name, hops + 1) : [];
  };

  /** Looks a name up as code inside the file would use it. */
  const lookUp = (module: Module, name: string, hops = 0): Definition[] => {
    const imported = module.imports.get(name);
    return imported ? follow(module, imported[0], imported[1], hops) : add(module, name, declarationsOf(module.top, name));
  };

  const start = load(path, source);
  if (!start) return "";
  let wave: [Module, string][] = used.flatMap((text) => [...namesIn(text)]).map((name) => [start, name]);
  for (let depth = 1; depth <= MAX_DEPTH; depth++) {
    const next: [Module, string][] = [];
    for (const [module, name] of wave) {
      for (const d of lookUp(module, name)) next.push(...[...namesIn(d.text)].map((n): [Module, string] => [load(d.path)!, n]));
    }
    wave = next;
  }
  if (!found.length) return "";
  return `\n\nDefinitions of code it uses (for reference, not editable):\n${found.map((d) => `--- ${d.path}, lines ${d.start}-${d.end}\n${d.text}`).join("\n\n")}`;
}
