import {
  FORK_THREAD_COST_METHODS,
  THREAD_COST_SUMMARIES_MAX,
  type ThreadCostSummary,
} from "@t3tools/contracts/rpc";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as HttpClient from "effect/http/HttpClient";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { request } from "../rpc/client.ts";
import { createEnvironmentQueryAtomFamily } from "../state/runtime.ts";

/** Changes when a thread's cost can: its latest run starts, changes status, or settles. */
export function threadCostRevision(shell: {
  readonly latestRun: {
    readonly runId: string;
    readonly status: string;
    readonly completedAt: string | null;
  } | null;
}): string {
  const run = shell.latestRun;
  return run === null ? "" : `${run.runId}|${run.status}|${run.completedAt ?? ""}`;
}

const supportsThreadCost = Effect.gen(function* () {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const session = yield* SubscriptionRef.get(supervisor.session);
  if (Option.isNone(session)) return false;
  const config = yield* session.value.initialConfig;
  return config.environment.capabilities.forkThreadCost === true;
});

const fetchSummaries = (threadIds: ReadonlyArray<ThreadId>) =>
  request(FORK_THREAD_COST_METHODS.summaries, { threadIds });
type SummariesExit = Exit.Exit<
  Effect.Success<ReturnType<typeof fetchSummaries>>,
  Effect.Error<ReturnType<typeof fetchSummaries>>
>;

// Rows that mount together share one request; the window only has to span a render.
const BATCH_WINDOW = "10 millis";

export function createThreadCostAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  const pending = new Map<EnvironmentId, Map<ThreadId, Deferred.Deferred<SummariesExit>>>();

  const flush = Effect.fn("forkThreadCost.flush")(function* (environmentId: EnvironmentId) {
    const batch = pending.get(environmentId);
    pending.delete(environmentId);
    if (batch === undefined) return;
    const ids = [...batch.keys()];
    for (let start = 0; start < ids.length; start += THREAD_COST_SUMMARIES_MAX) {
      const chunk = ids.slice(start, start + THREAD_COST_SUMMARIES_MAX);
      const exit = yield* Effect.exit(fetchSummaries(chunk));
      for (const threadId of chunk) {
        const deferred = batch.get(threadId);
        if (deferred !== undefined) yield* Deferred.succeed(deferred, exit);
      }
    }
  });

  return {
    /** A thread's total for the sidebar; null when the server does not price threads. */
    summary: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:fork:thread-cost-summary",
      staleTimeMs: Number.POSITIVE_INFINITY,
      idleTtlMs: 5 * 60_000,
      execute: Effect.fn("forkThreadCost.summary")(function* (input: {
        readonly threadId: ThreadId;
        readonly revision: string;
      }) {
        if (!(yield* supportsThreadCost)) return null;
        const environmentId = (yield* EnvironmentSupervisor.EnvironmentSupervisor).target
          .environmentId;
        let batch = pending.get(environmentId);
        if (batch === undefined) {
          batch = new Map();
          pending.set(environmentId, batch);
          yield* Effect.sleep(BATCH_WINDOW).pipe(
            Effect.andThen(flush(environmentId)),
            Effect.forkDetach,
          );
        }
        let deferred = batch.get(input.threadId);
        if (deferred === undefined) {
          deferred = yield* Deferred.make<SummariesExit>();
          batch.set(input.threadId, deferred);
        }
        const summaries = yield* Effect.flatten(Deferred.await(deferred));
        return (
          summaries.find((summary: ThreadCostSummary) => summary.threadId === input.threadId) ??
          null
        );
      }),
    }),
    /** Per-run, per-model, and delegate costs; null when the server does not price threads. */
    detail: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:fork:thread-cost-detail",
      staleTimeMs: Number.POSITIVE_INFINITY,
      idleTtlMs: 5 * 60_000,
      execute: Effect.fn("forkThreadCost.detail")(function* (input: {
        readonly threadId: ThreadId;
        readonly revision: string;
      }) {
        if (!(yield* supportsThreadCost)) return null;
        return yield* request(FORK_THREAD_COST_METHODS.detail, { threadId: input.threadId });
      }),
    }),
  };
}

export interface CostFlags {
  readonly unpriced: boolean;
  readonly partial: boolean;
  readonly approximate?: boolean;
}

export type CostQualifier = "unpriced" | "partial" | "approximate" | "estimate";

/** USD with two decimals, `<$0.01` for a nonzero amount that would round to nothing. */
function formatUsd(usd: number, locale?: string): string {
  if (usd > 0 && usd < 0.01) return "<$0.01";
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(usd);
}

/**
 * An amount with its trust marker: `—` unpriced, `≥` a lower bound, `~` partly estimated without
 * a cache split, and `≈` on totals, which are always estimates.
 */
export function formatCost(
  usd: number,
  flags: CostFlags,
  options: { readonly total?: boolean; readonly locale?: string } = {},
): { readonly text: string; readonly qualifier: CostQualifier | null } {
  // oxlint-disable-next-line t3code/no-em-dash-copy -- The dash is the "no price" placeholder glyph, not prose.
  if (flags.unpriced) return { text: "—", qualifier: "unpriced" };
  const amount = formatUsd(usd, options.locale);
  if (flags.partial) return { text: `≥${amount}`, qualifier: "partial" };
  if (flags.approximate === true) return { text: `~${amount}`, qualifier: "approximate" };
  return options.total === true
    ? { text: `≈ ${amount}`, qualifier: "estimate" }
    : { text: amount, qualifier: null };
}

/** A delegate add-on such as `+0.11`, empty when there is nothing to add. */
export function formatDelegateUsd(usd: number, locale?: string): string {
  if (usd <= 0) return "";
  if (usd < 0.01) return "+<0.01";
  const amount = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(usd);
  return `+${amount}`;
}
