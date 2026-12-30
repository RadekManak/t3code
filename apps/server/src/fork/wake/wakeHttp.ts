import {
  WAKE_DELIVER_ROUTE,
  WAKE_INFO_ROUTE,
  WakeInfo,
  WakeRelayCommand,
  WakeRelayDelivery,
} from "@t3tools/contracts/rpc";
import * as ByteSize from "effect/ByteSize";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { API_MAX_BODY_BYTES } from "../../http.ts";
import { LINK_EXPIRES_AT_HEADER } from "../../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { boundWakeAdapters, readWakeAdapters } from "./wakeAdapters.ts";
import { deliverWakeMessage } from "./WakeMessageDelivery.ts";

const noStore = { "cache-control": "no-store" };
const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: noStore });

const admitLink = Effect.fn("WakeHttp.admitLink")(function* (fullAccess: boolean) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  const client = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
  if (Option.isNone(client)) return refusal(401, "unauthorized");
  if (!client.value.peerLink) return refusal(403, "not_a_link_session");
  if (settings.managedPolicy?.limits?.linkedEnvironments === false) {
    return refusal(403, "linked_environments_off");
  }
  const ceiling = settings.managedPolicy?.limits?.maxRuntimeMode;
  if (
    fullAccess &&
    (client.value.access !== "full-access" || (ceiling !== undefined && ceiling !== "full-access"))
  )
    return refusal(403, "full_access_required");
  return client.value;
});

const linkHeaders = (link: EnvironmentAuth.McpClientSession) => ({
  ...noStore,
  ...(link.linkExpiresAt === undefined
    ? {}
    : { [LINK_EXPIRES_AT_HEADER]: DateTime.formatIso(link.linkExpiresAt) }),
});

const commandBody = HttpServerRequest.schemaBodyJson(
  Schema.toCodecJson(Schema.Union([WakeRelayDelivery, WakeRelayCommand])),
);
const encodeInfo = Schema.encodeEffect(Schema.toCodecJson(WakeInfo));

const deliver = HttpRouter.add(
  "POST",
  WAKE_DELIVER_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLink(true);
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const command = yield* commandBody.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(API_MAX_BODY_BYTES)),
      Effect.option,
    );
    if (Option.isNone(command)) return refusal(400, "invalid_message");
    const outcome = yield* deliverWakeMessage(
      "command" in command.value ? command.value : { command: command.value },
    ).pipe(Effect.orElseSucceed(() => "unavailable" as const));
    switch (outcome) {
      case "delivered":
        return HttpServerResponse.empty({ status: 204, headers: linkHeaders(admitted) });
      case "not-found":
        return refusal(404, "thread_not_found");
      case "rejected":
        return refusal(422, "message_rejected");
      case "unavailable":
        return refusal(503, "target_unavailable");
    }
  }),
);

const info = Layer.unwrap(
  Effect.gen(function* () {
    const adapters = yield* readWakeAdapters().pipe(
      Effect.map(boundWakeAdapters),
      Effect.flatMap(encodeInfo),
      Effect.orElseSucceed(() => []),
      Effect.cachedWithTTL("60 seconds"),
    );
    return HttpRouter.add(
      "GET",
      WAKE_INFO_ROUTE,
      Effect.gen(function* () {
        const admitted = yield* admitLink(false);
        if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
        return HttpServerResponse.jsonUnsafe(yield* adapters, { headers: linkHeaders(admitted) });
      }),
    );
  }),
);

export const layer = Layer.mergeAll(deliver, info);
