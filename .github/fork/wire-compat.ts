// Usage: node wire-compat.ts <upstream-contracts-dir> <fork-contracts-dir>, both resolving one
// `effect` install. Fails unless every upstream schema, including those inside RPC groups and
// HTTP APIs, survives with only new optional keys. Guidance: .agents/skills/fork-changes/SKILL.md
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

type Json = { [key: string]: any };

const [baseDir, headDir] = process.argv.slice(2).map((dir) => NodePath.resolve(dir));
if (!baseDir || !headDir) {
  console.error("usage: wire-compat.ts <upstream-contracts-dir> <fork-contracts-dir>");
  process.exit(2);
}

const effectSchemaPath = NodeModule.createRequire(NodePath.join(headDir, "package.json")).resolve(
  "effect/Schema",
);
const Schema = await import(NodeURL.pathToFileURL(effectSchemaPath).href);

const STREAM = "~effect/rpc/RpcSchema/StreamSchema";
const ANNOTATIONS = new Set([
  "title",
  "description",
  "examples",
  "default",
  "$comment",
  "deprecated",
  "readOnly",
  "writeOnly",
]);

function sourceFiles(dir: string): string[] {
  return NodeFS.readdirSync(NodePath.join(dir, "src"), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.endsWith(".d.ts"))
    .sort()
    .map((file) => NodePath.join(dir, "src", file));
}

// Schemas reachable from module exports, keyed by a path stable across both trees.
async function collect(dir: string): Promise<Map<string, unknown>> {
  const found = new Map<string, unknown>();
  const seen = new WeakSet<object>();
  const visit = (value: unknown, path: string, depth: number) => {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return;
    if (STREAM in (value as object)) {
      const stream = value as Json;
      visit(stream.success, `${path}.success`, depth);
      visit(stream.error, `${path}.error`, depth);
      return;
    }
    if (Schema.isSchema(value)) {
      found.set(path, value);
      return;
    }
    if (depth >= 5 || seen.has(value as object)) return;
    seen.add(value as object);
    const entries =
      value instanceof Map
        ? [...value.entries()].map(([key, item]) => [String(key), item] as const)
        : Object.entries(value as object);
    for (const [key, item] of entries) visit(item, `${path}.${key}`, depth + 1);
  };
  for (const file of sourceFiles(dir)) {
    const module = await import(NodeURL.pathToFileURL(file).href);
    const name = NodePath.relative(NodePath.join(dir, "src"), file);
    for (const [key, value] of Object.entries(module)) visit(value, `${name}:${key}`, 0);
  }
  return found;
}

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );

function compare(baseDoc: Json, headDoc: Json): string[] {
  const problems: string[] = [];
  const visited = new Set<string>();
  const deref = (node: Json, doc: Json): [Json, string | undefined] => {
    let ref: string | undefined;
    while (node && typeof node.$ref === "string") {
      ref = node.$ref;
      node = doc.definitions?.[ref.replace(/^#\/(\$defs|definitions)\//, "")] ?? {};
    }
    return [node, ref];
  };
  const walk = (rawBase: Json, rawHead: Json, at: string) => {
    const [base, baseRef] = deref(rawBase, baseDoc);
    const [head, headRef] = deref(rawHead, headDoc);
    if (baseRef !== undefined || headRef !== undefined) {
      const pair = `${baseRef}|${headRef}`;
      if (visited.has(pair)) return;
      visited.add(pair);
    }
    if (typeof base !== "object" || typeof head !== "object" || base === null || head === null) {
      if (canonical(base) !== canonical(head)) problems.push(`${at}: changed`);
      return;
    }
    const keys = new Set([...Object.keys(base), ...Object.keys(head)]);
    for (const key of keys) {
      if (ANNOTATIONS.has(key) || key === "$ref") continue;
      const b = base[key];
      const h = head[key];
      if (key === "properties") {
        const required = new Set<string>(head.required ?? []);
        for (const name of Object.keys(h ?? {})) {
          if (!(name in (b ?? {}))) {
            if (required.has(name)) problems.push(`${at}.${name}: new required key`);
            else if (base.additionalProperties === false)
              problems.push(`${at}.${name}: new key on a closed object`);
          }
        }
        for (const name of Object.keys(b ?? {})) {
          if (!(name in (h ?? {}))) problems.push(`${at}.${name}: key removed`);
          else walk(b[name], h[name], `${at}.${name}`);
        }
      } else if (key === "anyOf" || key === "oneOf" || key === "allOf" || key === "prefixItems") {
        if (!Array.isArray(b) || !Array.isArray(h) || b.length !== h.length) {
          problems.push(`${at}: ${key} went from ${b?.length ?? 0} to ${h?.length ?? 0} members`);
        } else b.forEach((item, index) => walk(item, h[index], `${at}.${key}[${index}]`));
      } else if (
        key === "items" ||
        key === "additionalProperties" ||
        key === "propertyNames" ||
        key === "not"
      ) {
        if (typeof b === "object" && typeof h === "object" && b !== null && h !== null)
          walk(b, h, `${at}.${key}`);
        else if (canonical(b) !== canonical(h)) problems.push(`${at}.${key}: changed`);
      } else if (key === "patternProperties") {
        if (canonical(Object.keys(b ?? {}).sort()) !== canonical(Object.keys(h ?? {}).sort())) {
          problems.push(`${at}.patternProperties: patterns changed`);
        } else
          for (const pattern of Object.keys(b ?? {}))
            walk(b[pattern], h[pattern], `${at}[${pattern}]`);
      } else if (key === "required") {
        const added = new Set<string>(
          (h ?? []).filter((name: string) => name in (base.properties ?? {})),
        );
        if (canonical([...new Set<string>(b ?? [])].sort()) !== canonical([...added].sort())) {
          problems.push(`${at}: required keys changed`);
        }
      } else if (canonical(b) !== canonical(h)) {
        problems.push(`${at}: ${key} changed from ${canonical(b)} to ${canonical(h)}`);
      }
    }
  };
  walk(baseDoc.schema, headDoc.schema, "");
  return problems;
}

const [base, head] = [await collect(baseDir), await collect(headDir)];
const failures: string[] = [];
const comparedPairs = new Map<unknown, Set<unknown>>();
let differing = 0;
for (const [path, baseSchema] of base) {
  const headSchema = head.get(path);
  if (headSchema === undefined) {
    failures.push(`${path}: removed`);
    continue;
  }
  // Re-exports and shared RPC error types reach one schema by many paths.
  const pairs = comparedPairs.get(baseSchema) ?? new Set();
  comparedPairs.set(baseSchema, pairs);
  if (pairs.has(headSchema)) continue;
  pairs.add(headSchema);
  const [baseDoc, headDoc] = [
    Schema.toJsonSchemaDocument(baseSchema),
    Schema.toJsonSchemaDocument(headSchema),
  ];
  if (canonical(baseDoc) === canonical(headDoc)) continue;
  differing++;
  for (const problem of compare(baseDoc, headDoc)) failures.push(`${path}${problem}`);
}

const added = [...head.keys()].filter((path) => !base.has(path)).length;
if (failures.length > 0) {
  // A changed leaf repeats in every schema that embeds it; the shortest paths name it best.
  const shown = [...failures].sort((a, b) => a.length - b.length).slice(0, 25);
  console.error(
    `Fork wire contracts are no longer compatible with upstream (${failures.length} problems):`,
  );
  for (const failure of shown) console.error(`::error::${failure}`);
  if (failures.length > shown.length)
    console.error(`...and ${failures.length - shown.length} more.`);
  console.error("See .agents/skills/fork-changes/SKILL.md for what a fork may change on the wire.");
  process.exit(1);
}
console.log(
  `Wire contracts compatible: ${base.size} upstream schemas checked, ${differing} changed additively, ${added} added by the fork.`,
);
