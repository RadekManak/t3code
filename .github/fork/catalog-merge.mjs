#!/usr/bin/env node
// Git merge driver for GT translation catalogs: node catalog-merge.mjs %O %A %B %P
// Upstream and fork carries both append keys at the end, which git's line merge calls a
// conflict. Merges by key, keeping each entry's own formatting; anything else falls back
// to git's conflict markers.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const [basePath, oursPath, theirsPath, displayPath = oursPath] = process.argv.slice(2);

// Splits a formatter-written flat object into one text segment per top-level key.
// A key line is indented exactly two spaces; wrapped values continue deeper or close at "  ]".
function readCatalog(path) {
  const text = NodeFS.readFileSync(path, "utf8");
  const lines = text.replace(/\n$/, "").split("\n");
  if (lines[0] !== "{" || lines.at(-1) !== "}") return null;
  const entries = new Map();
  let current = null;
  for (const line of lines.slice(1, -1)) {
    const key = /^ {2}("(?:[^"\\]|\\.)*"):/.exec(line);
    if (key) {
      const name = JSON.parse(key[1]);
      if (entries.has(name)) return null;
      current = [line];
      entries.set(name, current);
    } else if (current) {
      current.push(line);
    } else {
      return null;
    }
  }
  const catalog = new Map();
  for (const [name, segment] of entries) {
    const entryText = segment.join("\n").replace(/,$/, "");
    const value = JSON.parse(`{${entryText}}`)[name];
    catalog.set(name, { text: entryText, value: JSON.stringify(value) });
  }
  const whole = JSON.stringify(Object.keys(JSON.parse(text)));
  return whole === JSON.stringify([...catalog.keys()]) ? catalog : null;
}

function mergeCatalogs(base, ours, theirs) {
  const merged = new Map(ours);
  const conflicts = [];
  for (const name of new Set([...base.keys(), ...theirs.keys()])) {
    const [b, o, t] = [base.get(name)?.value, ours.get(name)?.value, theirs.get(name)?.value];
    if (t === b || t === o) continue;
    if (o !== b) {
      conflicts.push(name);
    } else if (t === undefined) {
      merged.delete(name);
    } else {
      merged.set(name, theirs.get(name));
    }
  }
  return { merged, conflicts };
}

function fallBackToLineMerge(reason) {
  console.error(`catalog-merge: ${displayPath}: ${reason}; leaving git's conflict markers.`);
  const result = NodeChildProcess.spawnSync(
    "git",
    ["merge-file", "-L", "ours", "-L", "base", "-L", "theirs", oursPath, basePath, theirsPath],
    { stdio: "inherit" },
  );
  process.exit(Math.max(1, result.status ?? 1));
}

let catalogs;
try {
  catalogs = [basePath, oursPath, theirsPath].map(readCatalog);
} catch (error) {
  fallBackToLineMerge(`not valid JSON (${error.message})`);
}
if (catalogs.includes(null)) fallBackToLineMerge("not a flat, formatter-written catalog");

const { merged, conflicts } = mergeCatalogs(...catalogs);
if (conflicts.length > 0) {
  fallBackToLineMerge(
    `both sides changed ${conflicts.length} key(s): ${conflicts.slice(0, 5).join(", ")}`,
  );
}
const body = [...merged.values()].map((entry) => entry.text).join(",\n");
NodeFS.writeFileSync(oursPath, merged.size === 0 ? "{}\n" : `{\n${body}\n}\n`);
