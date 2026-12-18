// oxlint-disable effecttsgo/node-builtin-import -- pure redaction helpers: synchronous sha256 for stable finding ids, and node:net to validate IPv6.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import type {
  ThreadSnapshotFinding,
  ThreadSnapshotFindingKind,
  ThreadSnapshotVariant,
} from "@t3tools/contracts/threadSnapshot";
import { snapshotMark, type SnapshotJson } from "@t3tools/shared/fork/threadSnapshot";

/**
 * What a snapshot must not say about the machine it came from. `scanStrings` finds every string
 * in the document, keys included, that holds one; `markDocument` marks exactly those, so no field
 * is missed because a rule did not know its name.
 */

export interface RedactionContext {
  readonly homeDirectory: string;
  readonly hostname: string;
  /** The OS account the server runs as; shorter than three characters is too common to mask. */
  readonly username?: string;
  /** Checkouts the thread worked in, rewritten to paths relative to them. */
  readonly workspaceRoots: ReadonlyArray<string>;
  /** Secrets a scanner found in the document's text, with the rule that named each. */
  readonly secrets: ReadonlyArray<{ readonly rule: string; readonly value: string }>;
}

/** What a hidden value reads as in the file. The viewer draws `‹…›` as a pill. */
const placeholder = (kind: ThreadSnapshotFindingKind, rule: string) =>
  rule === "os-username"
    ? "‹user›"
    : `‹${{ path: "path", ip: "ip", hostname: "host", email: "email", credential: "secret" }[kind]}›`;

/** A finding with the occurrences it stands for. Showing its id restores all of them. */
export interface RedactionPlan {
  readonly findings: ReadonlyArray<ThreadSnapshotFinding>;
  /** Occurrences by the string they sit in; see `locationKey`. */
  readonly byLocation: ReadonlyMap<string, ReadonlyArray<Occurrence>>;
}

interface Occurrence {
  readonly findingId: string;
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

type Json = SnapshotJson;

interface Candidate {
  readonly kind: ThreadSnapshotFindingKind;
  readonly rule: string;
  readonly priority: number;
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

/** Binary payloads inline in the document, which no text rule can read. */
const isBinaryLeaf = (path: ReadonlyArray<string>) =>
  path.length === 3 && (path[0] === "attachments" || path[0] === "media") && path[2] === "dataUri";

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const matches = (pattern: RegExp, text: string) => text.matchAll(pattern);

const ipv4Bytes = (match: RegExpMatchArray) => match.slice(1, 5).map(Number);

/** 10/8, 172.16/12, 192.168/16, 100.64/10 (CGNAT, Tailscale) and 169.254/16. */
const isPrivateIpv4 = ([a, b]: ReadonlyArray<number>) =>
  a === 10 ||
  (a === 172 && b! >= 16 && b! <= 31) ||
  (a === 192 && b === 168) ||
  (a === 100 && b! >= 64 && b! <= 127) ||
  (a === 169 && b === 254);

/** fc00::/7 (unique local) and fe80::/10 (link local). */
const isPrivateIpv6 = (address: string) => {
  const first = Number.parseInt(address.split(":")[0] || "0", 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
};

const IPV4 = /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\w]|\.\d)/g;
const IPV6 = /(?<![\w:])(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}(?![\w:])/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const HOME_UNIX = /(?<![\w.])\/(?:home|Users)\/[^/\s"'`<>()\\:;,]+/g;
const HOME_WINDOWS = /(?<![\w.])[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`<>()|:;,]+/g;
/** A character that can carry a path on past a separator; quotes, brackets and space end it. */
const PATH_CONTINUES = /[^\s"'`<>()[\]{},;|]/;
const TAILNET_HOST = /(?<![\w.-])[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.ts\.net(?![\w-])/g;

// Earlier rules win where matches overlap: a credential inside a path stays one finding.
const PRIORITY = { credential: 0, root: 1, home: 2, email: 3, ip: 4, hostname: 5 } as const;

interface LocalPathMatch {
  readonly rule: "workspace-root" | "home-directory";
  readonly start: number;
  readonly end: number;
}

/**
 * Where `text` names this machine's checkouts or home directories. A checkout match takes the
 * separator after the root with it; a home match is the home directory alone.
 */
function localPathMatches(
  text: string,
  context: Pick<RedactionContext, "homeDirectory" | "workspaceRoots">,
): ReadonlyArray<LocalPathMatch> {
  const found: Array<LocalPathMatch> = [];
  for (const root of context.workspaceRoots) {
    const pattern = new RegExp(`${escapeRegExp(root)}(?:[/\\\\]|(?![\\w.-]))`, "g");
    for (const match of matches(pattern, text)) {
      found.push({
        rule: "workspace-root",
        start: match.index,
        end: match.index + match[0].length,
      });
    }
  }
  const homes = [HOME_UNIX, HOME_WINDOWS].flatMap((pattern) => [...matches(pattern, text)]);
  for (const match of homes) {
    found.push({ rule: "home-directory", start: match.index, end: match.index + match[0].length });
  }
  const home = context.homeDirectory.replace(/[/\\]+$/, "");
  if (home.length > 1) {
    const pattern = new RegExp(`${escapeRegExp(home)}(?![\\w.-])`, "g");
    for (const match of matches(pattern, text)) {
      found.push({
        rule: "home-directory",
        start: match.index,
        end: match.index + match[0].length,
      });
    }
  }
  return found;
}

/**
 * What a checkout root match becomes. The root and its separator go, leaving a path relative to
 * the checkout. Where no path follows (the bare root, or one with a trailing slash), it becomes
 * `.`, so no path or code span is left empty.
 */
function checkoutRelative(text: string, start: number, end: number): string {
  return /[/\\]$/.test(text.slice(start, end)) && PATH_CONTINUES.test(text[end] ?? "") ? "" : ".";
}

/**
 * `text` with this machine's local paths rewritten and nothing else touched: a path in a
 * checkout reads relative to it and any other home directory `~`.
 */
export function scrubLocalPaths(
  text: string,
  context: Pick<RedactionContext, "homeDirectory" | "workspaceRoots">,
): string {
  const kept = nonOverlapping(
    localPathMatches(text, context).map(({ rule, start, end }) => ({
      kind: "path" as const,
      rule,
      priority: rule === "workspace-root" ? PRIORITY.root : PRIORITY.home,
      start,
      end,
      replacement: rule === "workspace-root" ? checkoutRelative(text, start, end) : "~",
    })),
  );
  let result = "";
  let at = 0;
  for (const candidate of kept) {
    result += text.slice(at, candidate.start) + candidate.replacement;
    at = candidate.end;
  }
  return result + text.slice(at);
}

function candidatesIn(text: string, context: RedactionContext): ReadonlyArray<Candidate> {
  const found: Array<Candidate> = [];
  const add = (
    kind: ThreadSnapshotFindingKind,
    rule: string,
    priority: number,
    start: number,
    end: number,
    replacement = placeholder(kind, rule),
  ) => found.push({ kind, rule, priority, start, end, replacement });

  for (const secret of context.secrets) {
    if (secret.value.length < 4) continue;
    for (let at = text.indexOf(secret.value); at !== -1; at = text.indexOf(secret.value, at + 1)) {
      add("credential", secret.rule, PRIORITY.credential, at, at + secret.value.length);
    }
  }

  for (const { rule, start, end } of localPathMatches(text, context)) {
    if (rule === "home-directory") {
      add("path", rule, PRIORITY.home, start, end, "~");
      continue;
    }
    add("path", rule, PRIORITY.root, start, end, checkoutRelative(text, start, end));
  }

  for (const match of matches(EMAIL, text)) {
    const end = match.index + match[0].length;
    const local = match[0].slice(0, match[0].indexOf("@"));
    // `git@host:org/repo` is a remote, not a person; `host:22` would be a port.
    if (local === "git" || (text[end] === ":" && !/\d/.test(text[end + 1] ?? ""))) continue;
    add("email", "email-address", PRIORITY.email, match.index, end);
  }

  for (const match of matches(IPV4, text)) {
    const bytes = ipv4Bytes(match);
    if (bytes.every((byte) => byte <= 255) && isPrivateIpv4(bytes)) {
      add("ip", "private-ipv4", PRIORITY.ip, match.index, match.index + match[0].length);
    }
  }
  for (const match of matches(IPV6, text)) {
    if (NodeNet.isIPv6(match[0]) && isPrivateIpv6(match[0])) {
      add("ip", "private-ipv6", PRIORITY.ip, match.index, match.index + match[0].length);
    }
  }

  const names = new Set(
    [context.hostname, context.hostname.split(".")[0] ?? ""]
      .map((name) => name.trim())
      .filter((name) => name.length >= 3 && name.toLowerCase() !== "localhost"),
  );
  for (const name of names) {
    const pattern = new RegExp(`(?<![\\w-])${escapeRegExp(name)}(?![\\w-])`, "gi");
    for (const match of matches(pattern, text)) {
      add(
        "hostname",
        "machine-hostname",
        PRIORITY.hostname,
        match.index,
        match.index + match[0].length,
      );
    }
  }
  // An account name is not a hostname, but it names the machine's owner and no other kind fits;
  // a new kind would be a new member of a wire union.
  const username = context.username?.trim() ?? "";
  if (username.length >= 3) {
    const pattern = new RegExp(`(?<![\\w-])${escapeRegExp(username)}(?![\\w-])`, "gi");
    for (const match of matches(pattern, text)) {
      add("hostname", "os-username", PRIORITY.hostname, match.index, match.index + match[0].length);
    }
  }
  for (const match of matches(TAILNET_HOST, text)) {
    add(
      "hostname",
      "tailnet-hostname",
      PRIORITY.hostname,
      match.index,
      match.index + match[0].length,
    );
  }
  return found;
}

/** Highest priority first, then earliest; a candidate overlapping a kept one is dropped. */
function nonOverlapping(candidates: ReadonlyArray<Candidate>): ReadonlyArray<Candidate> {
  const kept: Array<Candidate> = [];
  const ordered = candidates.toSorted(
    (a, b) => a.priority - b.priority || a.start - b.start || b.end - a.end,
  );
  for (const candidate of ordered) {
    if (!kept.some((other) => candidate.start < other.end && other.start < candidate.end)) {
      kept.push(candidate);
    }
  }
  return kept.toSorted((a, b) => a.start - b.start);
}

/** A credential is never sent whole, even to the owner's own client. */
const label = (kind: ThreadSnapshotFindingKind, value: string) =>
  kind === "credential" ? `${value.slice(0, 4)}…` : value;

/** The same value gets the same id in every draft, so a choice survives preparing again. */
const findingId = (rule: string, value: string) =>
  `f${NodeCrypto.createHash("sha256").update(`${rule}\u0000${value}`).digest("base64url").slice(0, 12)}`;

const locationKey = (path: ReadonlyArray<string>, isKey: boolean) =>
  `${isKey ? "k" : "v"}${JSON.stringify(path)}`;

/** Every string in the document, keys included, except binary payloads. */
function eachString(
  document: Json,
  visit: (text: string, path: ReadonlyArray<string>, isKey: boolean) => void,
) {
  const walk = (node: Json, path: ReadonlyArray<string>) => {
    if (typeof node === "string") {
      if (!isBinaryLeaf(path)) visit(node, path, false);
    } else if (Array.isArray(node)) {
      node.forEach((child, index) => walk(child, [...path, String(index)]));
    } else if (node !== null && typeof node === "object") {
      for (const [name, child] of Object.entries(node)) {
        visit(name, [...path, name], true);
        walk(child, [...path, name]);
      }
    }
  };
  walk(document, []);
}

interface KnownValue {
  readonly findingId: string;
  readonly value: string;
  readonly replacement: string;
}

const TRUNCATION = /…|\.\.\./g;
const MIN_TRUNCATED_PREFIX = 4;

/**
 * Where text was cut short ("someone@…", as a title is made from a first message), the start of
 * a value found whole elsewhere, which no pattern can recognise on its own.
 */
function truncatedIn(text: string, values: ReadonlyArray<KnownValue>): ReadonlyArray<Occurrence> {
  const found: Array<Occurrence> = [];
  const lower = text.toLowerCase();
  for (const mark of text.matchAll(TRUNCATION)) {
    const end = mark.index;
    for (const { findingId, value, replacement } of values) {
      const wanted = value.toLowerCase();
      for (let length = Math.min(wanted.length, end); length >= MIN_TRUNCATED_PREFIX; length--) {
        const start = end - length;
        if (lower.startsWith(wanted.slice(0, length), start) && !/\w/.test(text[start - 1] ?? "")) {
          found.push({ findingId, start, end, replacement });
          break;
        }
      }
    }
  }
  return found;
}

/** Finds everything in `document` that identifies the machine or holds a secret. */
export function scanStrings(document: Json, context: RedactionContext): RedactionPlan {
  const findings = new Map<string, ThreadSnapshotFinding>();
  const byLocation = new Map<string, Array<Occurrence>>();
  const values: Array<KnownValue> = [];

  const scan = (text: string, path: ReadonlyArray<string>, isKey: boolean) => {
    const occurrences = nonOverlapping(candidatesIn(text, context));
    if (occurrences.length === 0) return;
    const key = locationKey(path, isKey);
    for (const candidate of occurrences) {
      const value = text.slice(candidate.start, candidate.end);
      const identity = `${candidate.rule}\u0000${value}`;
      let finding = findings.get(identity);
      if (finding === undefined) {
        finding = {
          id: findingId(candidate.rule, value),
          kind: candidate.kind,
          rule: candidate.rule,
          label: label(candidate.kind, value),
        };
        findings.set(identity, finding);
        values.push({
          findingId: finding.id,
          value,
          replacement: placeholder(candidate.kind, candidate.rule),
        });
      }
      const list = byLocation.get(key) ?? [];
      list.push({
        findingId: finding.id,
        start: candidate.start,
        end: candidate.end,
        replacement: candidate.replacement,
      });
      byLocation.set(key, list);
    }
  };

  eachString(document, scan);

  eachString(document, (text, path, isKey) => {
    const cut = truncatedIn(text, values);
    if (cut.length === 0) return;
    const key = locationKey(path, isKey);
    const list = byLocation.get(key) ?? [];
    for (const occurrence of cut) {
      if (list.some((other) => occurrence.start < other.end && other.start < occurrence.end)) {
        continue;
      }
      list.push(occurrence);
    }
    byLocation.set(
      key,
      list.toSorted((a, b) => a.start - b.start),
    );
  });
  return { findings: [...findings.values()], byLocation };
}

/**
 * `document` with every occurrence replaced by a mark naming its variant: what it reads as
 * shown and hidden. Text that already holds a mark character loses it first, so only these
 * marks resolve.
 */
export function markDocument(
  document: Json,
  plan: RedactionPlan,
): { readonly document: Json; readonly variants: ReadonlyArray<ThreadSnapshotVariant> } {
  const variants: Array<ThreadSnapshotVariant> = [];
  const indexByVariant = new Map<string, number>();
  const variantOf = (findingId: string, original: string, replacement: string) => {
    const key = JSON.stringify([findingId, original, replacement]);
    let index = indexByVariant.get(key);
    if (index === undefined) {
      index = variants.length;
      variants.push({ findingId, original, replacement });
      indexByVariant.set(key, index);
    }
    return index;
  };
  const clean = (text: string) => text.replace(/[\uE000\uE001]/g, "\uFFFD");
  const mark = (text: string, path: ReadonlyArray<string>, isKey: boolean) => {
    const occurrences = plan.byLocation.get(locationKey(path, isKey));
    if (occurrences === undefined) return clean(text);
    let out = "";
    let at = 0;
    for (const occurrence of occurrences) {
      const original = text.slice(occurrence.start, occurrence.end);
      out +=
        clean(text.slice(at, occurrence.start)) +
        snapshotMark(variantOf(occurrence.findingId, original, occurrence.replacement));
      at = occurrence.end;
    }
    return out + clean(text.slice(at));
  };
  const walk = (node: Json, path: ReadonlyArray<string>): Json => {
    if (typeof node === "string") return isBinaryLeaf(path) ? node : mark(node, path, false);
    if (Array.isArray(node))
      return node.map((child, index) => walk(child, [...path, String(index)]));
    if (node !== null && typeof node === "object") {
      return Object.fromEntries(
        Object.entries(node).map(([name, child]) => [
          mark(name, [...path, name], true),
          walk(child, [...path, name]),
        ]),
      );
    }
    return node;
  };
  return { document: walk(document, []), variants };
}

/** Every string in the document that a scanner should read, in one pass. */
export function documentStrings(document: Json): ReadonlyArray<string> {
  const strings: Array<string> = [];
  eachString(document, (text) => strings.push(text));
  return strings;
}
