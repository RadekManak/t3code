import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as Gitleaks from "./Gitleaks.ts";
import { type PrepareRequest, WORKER_FILES, WorkerReply, WorkerRequest } from "./SnapshotWorker.ts";
import * as ThreadSnapshotCapture from "./ThreadSnapshotCapture.ts";
import { prepareDraft, publishDocument } from "./threadSnapshotJobs.ts";

const decodeRequest = Schema.decodeUnknownEffect(WorkerRequest);
const encodeReply = Schema.encodeEffect(WorkerReply);

/** Read-only: the server owns the database and keeps writing to it meanwhile. */
const layerPrepare = (request: PrepareRequest, directory: string) =>
  Layer.merge(
    ThreadSnapshotCapture.layer.pipe(
      Layer.provide(Layer.mergeAll(ProjectionStore.layer, ProjectStore.layer)),
      Layer.provide(NodeSqliteClient.layer({ filename: request.dbPath, readonly: true })),
    ),
    Gitleaks.layer({ command: request.gitleaks, directory }),
  );

const work = Effect.fn("threadSnapshotWorker.work")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = (name: keyof typeof WORKER_FILES) => path.join(directory, WORKER_FILES[name]);
  const request = yield* fs.readFileString(file("request")).pipe(Effect.flatMap(decodeRequest));
  const reply = yield* Effect.gen(function* () {
    if (request.kind === "publish") {
      const document = yield* publishDocument(request, yield* fs.readFileString(file("draft")));
      yield* fs.writeFile(file("published"), document);
      return { status: "published" } as const;
    }
    const { summary, sent, draft } = yield* prepareDraft(request).pipe(
      Effect.provide(layerPrepare(request, directory)),
    );
    yield* fs.writeFileString(file("sent"), sent);
    yield* fs.writeFileString(file("draft"), draft);
    return { status: "prepared", summary } as const;
  }).pipe(
    Effect.catchTags({
      ThreadSnapshotError: ({ reason }) => Effect.succeed({ status: "failed", reason } as const),
    }),
  );
  yield* fs.writeFileString(file("reply"), yield* encodeReply(reply));
});

export const runThreadSnapshotWorker = (directory: string) =>
  work(directory).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    NodeRuntime.runMain,
  );
