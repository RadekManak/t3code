import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, servePeer } from "./PeerLinks.testkit.ts";
import * as PeerNameLookup from "./PeerNameLookup.ts";
import * as TailscalePeerUrls from "./TailscalePeerUrls.ts";

const status = (state: string) =>
  Effect.succeed(
    JSON.stringify({
      BackendState: state,
      Peer: {
        desktop: { DNSName: "desktop.example.ts.net.", TailscaleIPs: ["100.80.1.2"] },
      },
    }),
  );

it.effect("ignores stale Tailscale peers when the local daemon is stopped", () =>
  Effect.gen(function* () {
    const resolve = yield* TailscalePeerUrls.make.pipe(
      Effect.provideService(TailscalePeerUrls.StatusJson, status("Stopped")),
    );
    const urls = ["http://100.80.1.2:3774", "https://example.com"];
    expect(yield* resolve(urls)).toEqual(urls);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "links a saved Tailscale IPv4 endpoint by its peer name only after checking the environment",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tools = Toolkit.make();
        const fedora = descriptorOf("environment-fedora", "Fedora");
        const peer = yield* servePeer(
          fedora,
          McpHttpServer.toolkitRegistration(tools, McpToolAccess.toLayer(tools, {})),
        );
        const source = yield* Layer.build(
          layerLinkingEnvironment(descriptorOf("environment-source", "Source")),
        ).pipe(
          Effect.provideService(TailscalePeerUrls.StatusJson, status("Running")),
          Effect.provideService(PeerNameLookup.Resolver, {
            concurrent: 1,
            lookup: async (host) =>
              host === "desktop.example.ts.net" ? [{ address: "127.0.0.1", family: 4 }] : [],
          }),
        );
        const links = Context.get(source, PeerLinks.PeerLinks);
        const pairing = yield* peer.auth.issuePairingCredential({
          purpose: "peer-link",
          access: "auto",
        });
        const input = {
          url: peer.url.replace("127.0.0.1", "100.80.1.2"),
          access: "auto" as const,
          pairingCode: pairing.credential,
        };
        const saved = { ...input, expectedEnvironmentId: fedora.environmentId };
        expect((yield* links.link(input).pipe(Effect.flip)).reason).toBe("unreachable");
        expect(
          (yield* links
            .link({ ...saved, url: input.url.replace("100.80.1.2", "100.80.1.3") })
            .pipe(Effect.flip)).reason,
        ).toBe("unreachable");
        const other = descriptorOf("environment-windows", "Windows");
        const wrong = yield* links
          .link({ ...input, expectedEnvironmentId: other.environmentId })
          .pipe(Effect.flip);
        expect(wrong.answeredAs).toBe("Fedora");
        expect(yield* peer.linkedSessions).toEqual([]);
        const link = yield* links.link({ ...saved, alternateUrls: ["http://192.168.0.10:3775"] });
        expect(link.urls).toEqual([peer.url.replace("127.0.0.1", "desktop.example.ts.net")]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
