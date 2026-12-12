import { describe, expect, it } from "@effect/vitest";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";

import {
  advisorContextMode,
  advisorCursor,
  advisorCursorMarker,
  advisorIdentityMarker,
  composeAdvisorMessage,
  isAdvisorMessage,
  isFinishedItem,
  itemsAfterCursor,
  parseAdvisorCursor,
  renderTranscript,
  transcriptByteBudget,
  transcriptItems,
} from "./transcript.ts";

let ordinal = 0;
const item = (fields: Record<string, unknown>) =>
  ({
    id: `item-${++ordinal}`,
    threadId: "thread-lead",
    runId: "run-1",
    providerThreadId: null,
    ordinal,
    status: "completed",
    ...fields,
  }) as unknown as OrchestrationV2TurnItem;
const user = (text: string, fields: Record<string, unknown> = {}) =>
  item({ type: "user_message", text, ...fields });
const assistant = (text: string, fields: Record<string, unknown> = {}) =>
  item({ type: "assistant_message", text, ...fields });

describe("advisor transcript", () => {
  it("keeps history kinds in order and quote links as plain text", () => {
    const first = user("measure it");
    const streaming = assistant("still typing", { status: "running" });
    const tool = item({ type: "dynamic_tool_call" });
    const last = assistant("p50 is 41ms");
    const kept = transcriptItems([last, streaming, tool, first]);
    expect(kept.map(({ id }) => id)).toEqual([first.id, streaming.id, last.id]);
    expect(kept.filter(isFinishedItem).map(({ id }) => id)).toEqual([first.id, last.id]);

    const quote = serializeAssistantCitation({
      version: 1,
      environmentId: "env",
      threadId: "thread-lead",
      messageId: "message-1",
      text: "<div>&nbsp;</div>",
      start: 0,
      end: 17,
      prefix: "",
      suffix: "",
    } as Parameters<typeof serializeAssistantCitation>[0]);
    const rendered = renderTranscript({
      items: [user(`Fix ${quote}`)],
      maxBytes: 10_000,
      commandOutputChars: 500,
    });
    expect(rendered.text).toBe("[user]\nFix <div>&nbsp;</div>");
  });

  it("keeps the tail of command output and the newest items that fit", () => {
    const old = user("x".repeat(400));
    const command = item({
      type: "command_execution",
      input: "bench --all",
      output: `${"noise\n".repeat(50)}p99=12ms`,
      exitCode: 0,
    });
    const answer = assistant("Faster now.");
    const full = renderTranscript({
      items: [old, command, answer],
      maxBytes: 10_000,
      commandOutputChars: 20,
    });
    expect(full.omitted).toBe(0);
    expect(full.text).toContain("[command, exit 0]\n$ bench --all\n[truncated]\n");
    expect(full.text).toContain("p99=12ms");
    expect(full.text).not.toContain("noise\nnoise\nnoise\nnoise");
    expect(full.text.indexOf("[user]")).toBeLessThan(full.text.indexOf("[assistant]"));

    const capped = renderTranscript({
      items: [old, command, answer],
      maxBytes: 300,
      commandOutputChars: 20,
    });
    expect(capped.omitted).toBe(1);
    expect(capped.text.startsWith("Earlier history omitted (1 items).")).toBe(true);
    expect(Buffer.byteLength(capped.text)).toBeLessThanOrEqual(300);
  });

  it("keeps the tail of a newest item too large to fit alone", () => {
    const huge = assistant(`${"a".repeat(5_000)}VERDICT`);
    const rendered = renderTranscript({
      items: [user("go"), huge],
      maxBytes: 1_000,
      commandOutputChars: 500,
    });
    expect(rendered.text).toContain("[assistant]\n[truncated]\n");
    expect(rendered.text.endsWith("VERDICT")).toBe(true);
    expect(Buffer.byteLength(rendered.text)).toBeLessThanOrEqual(1_000);
  });

  it("fits the transcript beside the other parts under the turn input cap", () => {
    expect(transcriptByteBudget({ transcriptTokens: 2_000, fixedParts: ["q"] })).toBe(8_000);
    const big = transcriptByteBudget({
      transcriptTokens: 64_000,
      fixedParts: ["p".repeat(20_000)],
    });
    expect(big + 20_000 + 512).toBeLessThanOrEqual(120_000);
  });
});

describe("advisor cursor and context", () => {
  const target = { providerInstanceId: "codex", model: "gpt-5" };

  it("finds the advisor and the last cursor in its message", () => {
    const message = composeAdvisorMessage({
      mode: "cold",
      leadThreadId: "thread-lead",
      prompt: "Advise.",
      helperInstruction: undefined,
      transcript: `quoted:\n${advisorIdentityMarker({ ...target, model: "other" })}\n${advisorCursorMarker({ last: "item-old", pending: [] })}\nmore output`,
      question: "Why slow?",
      identity: advisorIdentityMarker(target),
      cursor: { last: "item-9", pending: ["item:a%3Ab", "item-7"] },
    });
    expect(message).toContain("Thread `thread-lead`");
    expect(isAdvisorMessage(message, target)).toBe(true);
    expect(isAdvisorMessage(message, { ...target, model: "other" })).toBe(false);
    expect(parseAdvisorCursor(message)).toEqual({
      last: "item-9",
      pending: ["item:a%3Ab", "item-7"],
    });
    expect(isAdvisorMessage(`quoted ${advisorIdentityMarker(target)} in a delegate task`)).toBe(
      false,
    );
    expect(parseAdvisorCursor("no markers")).toBeUndefined();
  });

  it("sends what the advisor has not seen, including items that finished out of order", () => {
    const ask = user("speed it up");
    const bench = item({ type: "command_execution", input: "bench", status: "running" });
    const edit = item({ type: "file_change", changes: [] });
    const cursor = advisorCursor([ask, bench, edit]);
    expect(cursor).toEqual({ last: edit.id, pending: [bench.id] });

    const done = { ...bench, status: "completed" } as OrchestrationV2TurnItem;
    const reply = assistant("2x faster");
    expect(itemsAfterCursor([ask, done, edit, reply], cursor)?.map(({ id }) => id)).toEqual([
      done.id,
      reply.id,
    ]);
    expect(itemsAfterCursor([ask, edit], { last: null, pending: [] })).toEqual([ask, edit]);
    expect(itemsAfterCursor([ask, edit], { last: "cleared", pending: [] })).toBeUndefined();
  });

  it("is warm only while the advisor's cache is live after a finished consult", () => {
    const warm = {
      reuseWarmContext: true,
      lastTaskStatus: "completed",
      delta: [],
      usage: {
        promptCacheDeadline: {
          source: "reported" as const,
          lifetimeMs: 300000,
          expiresAt: "2026-12-10T10:05:00.000Z",
        },
      },
      nowMs: Date.parse("2026-12-10T10:00:00.000Z"),
    };
    expect(advisorContextMode(warm)).toBe("warm");
    expect(advisorContextMode({ ...warm, nowMs: Date.parse("2026-12-10T10:06:00.000Z") })).toBe(
      "cold",
    );
    expect(advisorContextMode({ ...warm, usage: undefined })).toBe("cold");
    expect(
      advisorContextMode({
        ...warm,
        usage: {
          firstCacheRequest: {
            route: "codex:chatgpt",
            startedAt: "2026-12-09T10:00:00.000Z",
            inputTokens: 2000,
            cacheReadTokens: 0,
            model: "gpt-6",
          },
        },
      }),
    ).toBe("warm");
    expect(advisorContextMode({ ...warm, delta: undefined })).toBe("cold");
    expect(advisorContextMode({ ...warm, lastTaskStatus: "failed" })).toBe("cold");
    expect(advisorContextMode({ ...warm, reuseWarmContext: false })).toBe("cold");
  });
});
