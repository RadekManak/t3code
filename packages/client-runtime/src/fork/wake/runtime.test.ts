import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { chooseWaker, relayableMessageDispatch } from "./runtime.ts";

const desktop = EnvironmentId.make("desktop");
const home = EnvironmentId.make("home");
const cloud = EnvironmentId.make("cloud");

describe("wake routing", () => {
  it("uses a connected host advertising the target and a full link for relay", () => {
    const hosts = [
      {
        environmentId: home,
        label: "Home",
        settings: { targets: [], links: [], wakeable: [desktop], relayable: [] },
      },
      {
        environmentId: cloud,
        label: "Cloud",
        settings: { targets: [], links: [], wakeable: [desktop], relayable: [desktop] },
      },
    ];
    expect(chooseWaker(desktop, false, hosts)).toEqual({
      waker: { environmentId: home, label: "Home" },
      relay: { environmentId: cloud, label: "Cloud" },
      setup: null,
    });
    expect(chooseWaker(desktop, true, hosts)).toEqual({ waker: null, relay: null, setup: null });
    expect(
      chooseWaker(desktop, false, [
        {
          environmentId: cloud,
          label: "Cloud",
          settings: {
            targets: [],
            links: [{ environmentId: desktop, label: "Desktop" }],
            wakeable: [],
            relayable: [],
          },
        },
      ]).setup?.environmentId,
    ).toBe(cloud);
  });

  it("keeps the normal command and message identities", () => {
    const commandId = CommandId.make("original-command");
    const messageId = MessageId.make("original-message");
    const threadId = ThreadId.make("original-thread");
    const command = relayableMessageDispatch(
      {
        threadId,
        creationSource: "mobile",
        message: { role: "user", messageId, text: "Continue", attachments: [] },
        runtimeMode: "full-access",
        interactionMode: "default",
        dispatchMode: "queue",
      },
      commandId,
    );
    expect(command).toMatchObject({
      commandId,
      messageId,
      threadId,
      creationSource: "mobile",
      dispatchMode: { type: "queue_after_active" },
    });
  });
});
