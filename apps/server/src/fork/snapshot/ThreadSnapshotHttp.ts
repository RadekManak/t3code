import {
  THREAD_SNAPSHOT_CSP,
  THREAD_SNAPSHOT_ROUTE_PREFIX,
} from "@t3tools/contracts/threadSnapshot";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";

import { GuideSnapshots } from "./GuideSnapshots.ts";
import { ThreadSnapshots } from "./ThreadSnapshots.ts";

const COMMON_HEADERS = {
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

// A revoked link keeps opening from the browser's own copy for this long, and no longer.
const CACHE_SECONDS = 60;

const notFound = HttpServerResponse.text("Not found", {
  status: 404,
  headers: { ...COMMON_HEADERS, "cache-control": "no-store" },
});

/** The link's code is its only credential, so it is kept out of request logs and traces. */
const route = HttpRouter.add(
  "GET",
  `${THREAD_SNAPSHOT_ROUTE_PREFIX}/:code`,
  Effect.gen(function* () {
    const { code } = yield* HttpRouter.params;
    if (code === undefined) return notFound;
    const threadPage = yield* (yield* ThreadSnapshots).page(code);
    const guides = yield* Effect.serviceOption(GuideSnapshots);
    const guidePage =
      threadPage === null && Option.isSome(guides) ? yield* guides.value.page(code) : null;
    const page = threadPage ?? guidePage;
    if (page === null) return notFound;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const download = new URL(request.url, "http://localhost").searchParams.get("download") === "1";
    return HttpServerResponse.uint8Array(page, {
      contentType: "text/html; charset=utf-8",
      headers: {
        ...COMMON_HEADERS,
        "content-security-policy": THREAD_SNAPSHOT_CSP,
        "cache-control": `private, max-age=${CACHE_SECONDS}`,
        ...(download
          ? {
              "content-disposition": `attachment; filename="${guidePage === null ? "thread" : "guide"}-snapshot.html"`,
            }
          : {}),
      },
    });
  }),
  { redactedParams: ["code"] },
);

export const layer = route;
