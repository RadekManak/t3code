import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId, CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FORK_WAKE_METHODS,
  ForkWakeRpcGroup,
  RpcScopeAuthorization,
  WAKE_DELIVER_ROUTE,
} from "@t3tools/contracts/rpc";
import { type OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ServerRuntimeStartup from "../../serverRuntimeStartup.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as WakeHttp from "./wakeHttp.ts";
import { wakeRpcHandlers } from "./wakeRpc.ts";

it.effect("requires host and orchestration scopes in addition to access management", () =>
  Effect.gen(function* () {
    const group = ForkWakeRpcGroup.middleware(RpcScopeAuthorization);
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          group.toLayer(wakeRpcHandlers()),
          RpcAuthorization.layer([AuthAccessWriteScope]),
        ),
      ),
    );
    const target = {
      environmentId: EnvironmentId.make("desktop"),
      alsoWakes: [],
      method: { type: "command", argv: ["etherwake"] },
    } as const;
    expect(yield* client[FORK_WAKE_METHODS.save](target).pipe(Effect.flip)).toMatchObject({
      requiredPermission: AuthTerminalOperateScope,
    });
    for (const method of [FORK_WAKE_METHODS.cancel, FORK_WAKE_METHODS.retry] as const) {
      expect(
        yield* client[method]({ commandId: CommandId.make("message") }).pipe(Effect.flip),
      ).toMatchObject({
        requiredPermission: AuthOrchestrationOperateScope,
      });
    }
    expect(
      yield* client[FORK_WAKE_METHODS.subscribe]({}).pipe(Stream.runDrain, Effect.flip),
    ).toMatchObject({
      requiredPermission: AuthOrchestrationReadScope,
    });
  }),
);

it.effect("only forwards an ordinary user message from a full-access peer session", () =>
  Effect.gen(function* () {
    const calls: OrchestrationV2ServerCommand[] = [];
    const receipts = new Set<CommandId>();
    const routes = (capped = false) =>
      WakeHttp.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Isolate HTTP admission from credential issuance.
            Layer.mock(EnvironmentAuth.EnvironmentAuth)({
              authenticateMcpClient: (request) => {
                const credential = request.headers.authorization;
                if (credential === undefined)
                  return Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({}));
                return Effect.succeed({
                  sessionId: AuthSessionId.make("wake-peer"),
                  label: "waker",
                  peerLink: credential !== "Bearer client",
                  access:
                    credential === "Bearer limited-peer" ? "approval-required" : "full-access",
                });
              },
            }),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Observe the command crossing into the existing orchestration boundary.
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (threadId) =>
                Effect.succeed(liveThreadShell(threadId, { activeRunId: null })),
              hasReceipt: (commandId) => Effect.sync(() => receipts.has(commandId)),
              dispatch: (command) =>
                Effect.sync(() => {
                  if (!receipts.has(command.commandId)) {
                    calls.push(command);
                    receipts.add(command.commandId);
                  }
                  return { sequence: 0, storedEvents: [] };
                }),
            }),
            Layer.succeed(ServerRuntimeStartup.ServerRuntimeStartup, {
              enqueueCommand: (effect) => effect,
              awaitCommandReady: Effect.void,
              markHttpListening: Effect.void,
            }),
            ServerSettings.layerTest(
              {},
              capped
                ? {
                    organization: "Example",
                    lockedSettings: [],
                    limits: { maxRuntimeMode: "auto" },
                  }
                : undefined,
            ),
            ProcessRunner.layer,
          ),
        ),
        Layer.provideMerge(
          Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer, NodeCrypto.layerDigest),
        ),
      );
    const normal = HttpRouter.toWebHandler(routes(), { disableLogger: true });
    const capped = HttpRouter.toWebHandler(routes(true), { disableLogger: true });
    yield* Effect.addFinalizer(() =>
      Effect.all([Effect.promise(normal.dispose), Effect.promise(capped.dispose)]),
    );
    const message = {
      type: "message.dispatch",
      commandId: "command:wake",
      threadId: ThreadId.make("thread:wake"),
      messageId: "message:wake",
      text: "Wake and send",
      createdBy: "user",
      creationSource: "mobile",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    };
    const post = (
      body: unknown,
      authorization?: string,
      origin?: string,
      handler = normal.handler,
    ) =>
      Effect.promise(() =>
        handler(
          new Request(`http://localhost${WAKE_DELIVER_ROUTE}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(authorization === undefined ? {} : { authorization }),
              ...(origin === undefined ? {} : { origin }),
            },
            body: JSON.stringify(body),
          }),
        ),
      );
    expect((yield* post(message)).status).toBe(401);
    expect((yield* post(message, "Bearer client")).status).toBe(403);
    expect((yield* post(message, "Bearer limited-peer")).status).toBe(403);
    expect((yield* post(message, "Bearer peer", undefined, capped.handler)).status).toBe(403);
    expect((yield* post(message, "Bearer peer", "https://example.com")).status).toBe(403);
    expect((yield* post({ ...message, type: "thread.delete" }, "Bearer peer")).status).toBe(400);
    expect((yield* post({ ...message, senderThreadId: "sender" }, "Bearer peer")).status).toBe(400);
    const delivery = { command: message, runtimeMode: "auto", interactionMode: "plan" };
    expect((yield* post(delivery, "Bearer peer")).status).toBe(204);
    expect((yield* post(delivery, "Bearer peer")).status).toBe(204);
    const sameModes = { ...message, commandId: "command:same", messageId: "message:same" };
    const unchanged = {
      command: sameModes,
      runtimeMode: "full-access",
      interactionMode: "default",
    };
    expect((yield* post(unchanged, "Bearer peer")).status).toBe(204);
    expect(calls).toEqual([
      {
        type: "thread.runtime-mode.set",
        commandId: "command:wake:runtime-mode",
        threadId: message.threadId,
        runtimeMode: "auto",
      },
      {
        type: "thread.interaction-mode.set",
        commandId: "command:wake:interaction-mode",
        threadId: message.threadId,
        interactionMode: "plan",
      },
      message,
      sameModes,
    ]);
  }),
);
