import { isSharedAddressSpaceHost } from "@t3tools/shared/hostClassification";
import { readTailscaleStatusJson } from "@t3tools/tailscale";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const StatusJson = Context.Reference<typeof readTailscaleStatusJson>(
  "t3/peer/TailscalePeerUrls/StatusJson",
  { defaultValue: () => readTailscaleStatusJson },
);

const decodeStatus = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      BackendState: Schema.Literal("Running"),
      Peer: Schema.Record(
        Schema.String,
        Schema.Struct({ DNSName: Schema.String, TailscaleIPs: Schema.Array(Schema.String) }),
      ),
    }),
  ),
);

export const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const readPeers = (yield* StatusJson).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.flatMap(decodeStatus),
    Effect.map((status) => Object.values(status.Peer)),
    Effect.orElseSucceed(() => []),
  );

  return Effect.fn("TailscalePeerUrls.resolve")(function* (urls: readonly string[]) {
    // Shared IPv4 space also belongs to ISPs. Only the local tailnet can supply the peer name.
    const candidates = urls.map((url) => {
      const parsed = URL.parse(url);
      return parsed?.protocol === "http:" && isSharedAddressSpaceHost(parsed.hostname)
        ? parsed
        : null;
    });
    if (!candidates.some(Boolean)) return urls;
    const peers = yield* readPeers;
    return urls.map((url, index) => {
      const candidate = candidates[index];
      if (!candidate) return url;
      const peer = peers.find((entry) => entry.TailscaleIPs.includes(candidate.hostname));
      const name = peer?.DNSName.replace(/\.$/u, "");
      if (!name || !/^(?:[a-z0-9-]+\.)+ts\.net$/iu.test(name)) return url;
      candidate.hostname = name;
      return candidate.origin;
    });
  });
});
