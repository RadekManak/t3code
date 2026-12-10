# Advisor

The advisor lets an agent ask another model for a second opinion in the middle of its work, for example after each iteration of a long optimization loop. The agent calls `consult_advisor` with its question. The advisor reads a trimmed copy of the agent's thread and answers in its own [subagent](./subagents.md) thread, and its advice returns to the agent as the tool result.

## Turn it on

Open **Settings → Chat → Advisor**, turn on **Consult an advisor model**, and pick an **Advisor model**. Agents only see `consult_advisor` while it is on. Ask an agent to "consult the advisor" when you want it to.

An agent can also name a different model in its call. Each model it consults gets its own advisor thread under the agent's thread.

## What the advisor sees

- Your messages, the agent's replies, errors, plans, file changes, and commands with the end of their output. Tool calls and reasoning stay out.
- The newest history first, up to **Thread history the advisor reads**. Older history is left out of the message, but the advisor can read the whole thread when it needs to. History before a `/clear` is never sent.
- Only the last **Command output per command** characters of each command's output. The agent should put the numbers that matter in its question.

## Warm and cold advice

While the advisor's prompt cache is still warm, a new question reaches the same advisor session with only what changed since its last advice. Once the cache expires, or with **Reuse the advisor's warm context** off, the advisor starts a fresh session with the full trimmed history.

## Waiting

Quick advice comes back to the agent straight away. If the advisor takes longer, the agent gets a link to the advisor thread and ends its turn, and the advice wakes the agent when it lands. Meanwhile the agent's thread shows it is waiting on the advisor. The agent can't ask a second question while the advisor is still answering the first.

## Helper model

Set a **Helper model for the advisor** to let the advisor hand legwork, such as summarizing a long log or writing a quick test, to a cheaper model through a subagent of its own.

## Who can consult

By default only top-level threads can consult the advisor. Choose **Subagents too** under **Who can consult the advisor** to let delegated subagents ask as well. An advisor never consults another advisor.
