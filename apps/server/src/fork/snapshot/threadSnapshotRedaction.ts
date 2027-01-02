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
 * What a snapshot must not say about the machine it came from. Every string in the document is
 * read, keys included, so no field is missed because a rule did not know its name. A long thread
 * repeats most of its strings, so each distinct one is read once and marked wherever it appears.
 */

export interface RedactionContext {
  readonly homeDirectory: string;
  readonly hostname: string;
  /** The OS account the server runs as; shorter than three characters is too common to mask. */
  readonly username?: string;
  /** Checkouts the thread worked in, rewritten to paths relative to them. */
  readonly workspaceRoots: ReadonlyArray<string>;
}

/** A secret a scanner found in the document's text, with the rule that named it. */
interface FoundSecret {
  readonly rule: string;
  readonly value: string;
}

/** What a hidden value reads as in the file. The viewer draws `‹…›` as a pill. */
const placeholder = (kind: ThreadSnapshotFindingKind, rule: string) =>
  rule === "os-username"
    ? "‹user›"
    : `‹${{ path: "path", ip: "ip", hostname: "host", email: "email", credential: "secret" }[kind]}›`;

/** A finding with the occurrences it stands for. Showing its id restores all of them. */
export interface RedactionPlan {
  readonly findings: ReadonlyArray<ThreadSnapshotFinding>;
  /** Occurrences by the string they sit in, for strings that hold any. */
  readonly byText: ReadonlyMap<string, ReadonlyArray<Occurrence>>;
}

interface Occurrence {
  readonly findingId: string;
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

type Json = SnapshotJson;

export interface Candidate {
  readonly kind: ThreadSnapshotFindingKind;
  readonly rule: string;
  readonly priority: number;
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

/** How near a node is to an asset's `dataUri`, a binary payload no text rule can read. */
type Place = "document" | "assets" | "asset" | "binary" | "other";

const placeOf = (parent: Place, name: string): Place => {
  if (parent === "document") return name === "attachments" || name === "media" ? "assets" : "other";
  if (parent === "assets") return "asset";
  return parent === "asset" && name === "dataUri" ? "binary" : "other";
};

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const matches = (pattern: RegExp, text: string) => text.matchAll(pattern);

/** `matches`, skipping the slow patterns for text without a part every match must hold. */
const matchesWith = (part: string, pattern: RegExp, text: string) =>
  text.includes(part) ? matches(pattern, text) : [];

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

interface LocalPathPattern {
  readonly rule: LocalPathMatch["rule"];
  readonly pattern: RegExp;
}

function localPathPatterns(
  context: Pick<RedactionContext, "homeDirectory" | "workspaceRoots">,
): ReadonlyArray<LocalPathPattern> {
  const home = context.homeDirectory.replace(/[/\\]+$/, "");
  return [
    ...context.workspaceRoots.map((root) => ({
      rule: "workspace-root" as const,
      pattern: new RegExp(`${escapeRegExp(root)}(?:[/\\\\]|(?![\\w.-]))`, "g"),
    })),
    { rule: "home-directory", pattern: HOME_UNIX },
    { rule: "home-directory", pattern: HOME_WINDOWS },
    ...(home.length > 1
      ? [
          {
            rule: "home-directory" as const,
            pattern: new RegExp(`${escapeRegExp(home)}(?![\\w.-])`, "g"),
          },
        ]
      : []),
  ];
}

/**
 * Where `text` names this machine's checkouts or home directories. A checkout match takes the
 * separator after the root with it; a home match is the home directory alone.
 */
const localPathMatches = (
  text: string,
  patterns: ReadonlyArray<LocalPathPattern>,
): ReadonlyArray<LocalPathMatch> =>
  patterns.flatMap(({ rule, pattern }) =>
    Array.from(matches(pattern, text), (match) => ({
      rule,
      start: match.index,
      end: match.index + match[0].length,
    })),
  );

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
    localPathMatches(text, localPathPatterns(context)).map(({ rule, start, end }) => ({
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

export interface RedactionPatterns {
  readonly localPaths: ReadonlyArray<LocalPathPattern>;
  readonly names: ReadonlyArray<{ readonly rule: string; readonly pattern: RegExp }>;
}

/** The context's own patterns, compiled once for a whole document. */
export function redactionPatterns(context: RedactionContext): RedactionPatterns {
  const wholeName = (name: string) =>
    new RegExp(`(?<![\\w-])${escapeRegExp(name)}(?![\\w-])`, "gi");
  const hostnames = new Set(
    [context.hostname, context.hostname.split(".")[0] ?? ""]
      .map((name) => name.trim())
      .filter((name) => name.length >= 3 && name.toLowerCase() !== "localhost"),
  );
  const username = context.username?.trim() ?? "";
  return {
    localPaths: localPathPatterns(context),
    names: [
      ...Array.from(hostnames, (name) => ({ rule: "machine-hostname", pattern: wholeName(name) })),
      // An account name is not a hostname, but it names the machine's owner and no other kind
      // fits; a new kind would be a new member of a wire union.
      ...(username.length >= 3 ? [{ rule: "os-username", pattern: wholeName(username) }] : []),
    ],
  };
}

const makeCandidate = (
  kind: ThreadSnapshotFindingKind,
  rule: string,
  priority: number,
  start: number,
  end: number,
  replacement = placeholder(kind, rule),
): Candidate => ({ kind, rule, priority, start, end, replacement });

function secretsIn(text: string, secrets: ReadonlyArray<FoundSecret>): ReadonlyArray<Candidate> {
  const found: Array<Candidate> = [];
  for (const { rule, value } of secrets) {
    for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
      found.push(makeCandidate("credential", rule, PRIORITY.credential, at, at + value.length));
    }
  }
  return found;
}

/** Everything in `text` that names this machine, its owner or its network. */
export function identifiersIn(text: string, patterns: RedactionPatterns): ReadonlyArray<Candidate> {
  const found: Array<Candidate> = [];
  const add = (...parts: Parameters<typeof makeCandidate>) => found.push(makeCandidate(...parts));

  for (const { rule, start, end } of localPathMatches(text, patterns.localPaths)) {
    if (rule === "home-directory") {
      add("path", rule, PRIORITY.home, start, end, "~");
      continue;
    }
    add("path", rule, PRIORITY.root, start, end, checkoutRelative(text, start, end));
  }

  for (const match of matchesWith("@", EMAIL, text)) {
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
  for (const match of matchesWith(":", IPV6, text)) {
    if (NodeNet.isIPv6(match[0]) && isPrivateIpv6(match[0])) {
      add("ip", "private-ipv6", PRIORITY.ip, match.index, match.index + match[0].length);
    }
  }

  for (const { rule, pattern } of patterns.names) {
    for (const match of matches(pattern, text)) {
      add("hostname", rule, PRIORITY.hostname, match.index, match.index + match[0].length);
    }
  }
  for (const match of matchesWith(".ts.net", TAILNET_HOST, text)) {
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

/** Every distinct string in the document, keys included, except binary payloads. */
export function documentStrings(document: Json): ReadonlySet<string> {
  const strings = new Set<string>();
  const walk = (node: Json, place: Place) => {
    if (typeof node === "string") {
      if (place !== "binary") strings.add(node);
    } else if (Array.isArray(node)) {
      node.forEach((child, index) => walk(child, placeOf(place, String(index))));
    } else if (node !== null && typeof node === "object") {
      for (const [name, child] of Object.entries(node)) {
        strings.add(name);
        walk(child, placeOf(place, name));
      }
    }
  };
  walk(document, "document");
  return strings;
}

interface KnownValue {
  readonly findingId: string;
  readonly value: string;
  readonly replacement: string;
}

const TRUNCATION = /…|\.\.\./g;
const MIN_TRUNCATED_PREFIX = 4;
/** A shorter value would mask ordinary words. */
const MIN_SECRET_LENGTH = 4;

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

/** What to hide in a document's `strings`: the `identifiers` found in each, and every secret. */
export function planRedactions(
  strings: ReadonlySet<string>,
  identifiers: ReadonlyMap<string, ReadonlyArray<Candidate>>,
  secrets: ReadonlyArray<FoundSecret>,
): RedactionPlan {
  const maskable = secrets.filter(({ value }) => value.length >= MIN_SECRET_LENGTH);
  const findings = new Map<string, ThreadSnapshotFinding>();
  const byText = new Map<string, ReadonlyArray<Occurrence>>();
  const values: Array<KnownValue> = [];

  for (const text of strings) {
    const candidates = nonOverlapping([
      ...secretsIn(text, maskable),
      ...(identifiers.get(text) ?? []),
    ]);
    if (candidates.length === 0) continue;
    const occurrences = candidates.map((candidate) => {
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
      return {
        findingId: finding.id,
        start: candidate.start,
        end: candidate.end,
        replacement: candidate.replacement,
      };
    });
    byText.set(text, occurrences);
  }

  for (const text of strings) {
    const cut = truncatedIn(text, values);
    if (cut.length === 0) continue;
    const kept = [...(byText.get(text) ?? [])];
    for (const occurrence of cut) {
      if (!kept.some((other) => occurrence.start < other.end && other.start < occurrence.end)) {
        kept.push(occurrence);
      }
    }
    byText.set(
      text,
      kept.toSorted((a, b) => a.start - b.start),
    );
  }
  return { findings: [...findings.values()], byText };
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
  const mark = (text: string) => {
    const occurrences = plan.byText.get(text);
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
  const walk = (node: Json, place: Place): Json => {
    if (typeof node === "string") return place === "binary" ? node : mark(node);
    if (Array.isArray(node))
      return node.map((child, index) => walk(child, placeOf(place, String(index))));
    if (node !== null && typeof node === "object") {
      return Object.fromEntries(
        Object.entries(node).map(([name, child]) => [
          mark(name),
          walk(child, placeOf(place, name)),
        ]),
      );
    }
    return node;
  };
  return { document: walk(document, "document"), variants };
}
