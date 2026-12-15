---
name: fork-changes
description: Change this fork without breaking upstream clients or rollback. Use when adding a fork feature or carry, editing an upstream file, changing packages/contracts or server persistence, or fixing a failing Fork CI surface or wire check.
---

# Changing the fork

This repository is a personal fork that replays its **carries** (commits titled `fork: …`) onto every upstream nightly. Every fork change keeps three promises:

1. **Upstream clients connect.** The hosted web app, store mobile apps, and upstream desktop builds work against a fork server.
2. **Fork features degrade.** A fork client facing an upstream server hides fork features instead of failing.
3. **Rollback keeps data.** Running an upstream build on the fork's data loses nothing.

Fork CI enforces the parts it can see: `surface.sh` (which upstream files carries touch) and `wire-compat.sh` (whether contracts stay an **additive** extension of upstream's). The rest is in the steps below.

## Steps

1. **Classify the change** with the table under [Pitfalls](#pitfalls). Done when every part of the change sits in an allowed row, or you have stopped and told the user which row blocks it.
2. **Put the code in new files.** Fork logic lives in files upstream lacks, reached from upstream code by a small **hook** (an import plus a call). Done when each edited upstream file is a hook of a few lines and is listed under `[hooks]` in `.github/fork/surface.txt`, with the carry that owns it.
3. **Announce server features as a capability.** Add an optional key to `ExecutionEnvironmentCapabilities` and put fork RPCs in their own RPC group in a new file. The fork client reads the capability before it calls the RPC or shows the UI. Done when a fork client connected to an upstream server shows no trace of the feature.
4. **Make it one carry.** One feature is one `fork:` commit on a branch from `main`, merged as an ordinary PR. Never rebuild the carry stack or move `fork: sync, CI, and release workflows` in a feature PR: the next sync replays the previous sync's carries first and appends commits merged after them, so a copied carry gets replayed twice. Keep the subject stable: `carries.sh` matches carries by subject, so a reworded subject reads as a dropped carry and blocks the sync until the user approves the retirement.
   A carry that adapts an open upstream PR ends its message with the trailer `Upstream-PR: <number>`, a plain number with no `#`. Once an upstream nightly merges that PR, rebasebot leaves the carry out of the sync (the `classify` entry in `.rebasebot.yaml`) and the carry check accepts its absence, so the upstream version replaces it with no repair.
5. **Run the gates locally** from the repository root, with dependencies installed and upstream's nightly tags fetched (`git fetch https://github.com/pingdotgg/t3code.git '+refs/tags/v*:refs/tags/v*'`):

   ```sh
   .github/fork/surface.sh check HEAD
   .github/fork/wire-compat.sh
   .github/fork/xref-guard.sh commits HEAD --not --tags='v*-nightly.*'
   ```

   Done when all three pass on the commit you will push.

## Pitfalls

| Change                                                                  | Verdict                                     | Why                                                                                                                                                                                  |
| ----------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| UI-only change on any client                                            | Allowed                                     | Nothing reaches the wire or the disk.                                                                                                                                                |
| New file anywhere outside `apps/server/src/persistence/`                | Allowed                                     | New files never conflict with upstream.                                                                                                                                              |
| New optional key on an existing schema                                  | Allowed                                     | Upstream decoders ignore unknown keys.                                                                                                                                               |
| New RPC method or RPC group                                             | Allowed                                     | Upstream clients never call it; fork clients call it only when the capability is present.                                                                                            |
| New setting                                                             | Allowed as a new optional key               | Upstream builds ignore it. After a rollback, the first upstream save rewrites `settings.json` from upstream's schema and drops it.                                                   |
| Fork data on disk                                                       | Allowed in its own file under `~/.t3/fork/` | Upstream never opens it, so rollback ignores it.                                                                                                                                     |
| Editing an upstream file                                                | Hook only                                   | Every edited line is a future rebase conflict, and conflicts page the repair agent.                                                                                                  |
| New member of an existing union, including a new event or activity type | Blocked by the wire gate                    | Upstream decoders reject the unknown member, so an upstream client's stream fails on it.                                                                                             |
| New value of an existing enum or literal                                | Blocked by the wire gate                    | Same failure as a new union member.                                                                                                                                                  |
| New required key, removed key, retyped key, changed constraint          | Blocked by the wire gate                    | One side sends what the other refuses.                                                                                                                                               |
| Database migration                                                      | Blocked by the surface gate                 | Migration IDs are sequential. A fork migration takes the ID of upstream's next one, and the server then refuses to start (`Migrations.ts`: "would skip required schema migrations"). |
| Any other change under `apps/server/src/persistence/`                   | Blocked by the surface gate                 | That database is shared with upstream builds, and its projections cannot be rebuilt from the bounded event log.                                                                      |

**Data that belongs to a thread** but cannot be a new event type goes in a fork table keyed by thread ID, in the fork's own SQLite file, served by a fork RPC. Only fork clients render it. A write to that file is a separate transaction from the orchestration event it relates to, so design for one side landing without the other.

## What the gates cannot see

- **Meaning.** The wire gate compares shapes. A fork server that sends a new value in a free-form string field, which upstream code switches on, passes the gate and still misleads upstream clients. Keep new meanings in new keys.
- **Android, the hosted web app, and store builds.** These run upstream code that can be newer than the fork's base nightly. The capability pattern covers them; nothing tests them automatically.
- **Behaviour on rollback.** The surface gate keeps carries out of the shared database. Data your feature writes elsewhere under `~/.t3` is ignored by upstream, never migrated back into it.

## When a gate blocks the feature

- **Surface gate, `[hooks]`:** move the change into a new file, or add the hook to `surface.txt` with its owning carry. Remove the line once no carry edits that file; the gate warns when a line goes stale.
- **Surface gate, `[protected]`:** stop and tell the user. Passing needs the `fork/rollback-breaking-approved` label on the PR, and it gives up the rollback promise for that change.
- **Wire gate:** reshape the change into an allowed row. When no row fits, stop and tell the user which change the gate rejects and why; the gate has no override, because promise 1 has no exceptions.
