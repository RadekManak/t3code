import { WakeError } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../../config.ts";

export const openWakeFile = Effect.fn("WakeFile.open")(function* <A, I>(
  name: string,
  schema: Schema.Codec<A, I>,
  initial: A,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const directory = path.join(config.baseDir, "fork", path.basename(config.stateDir));
  const filename = path.join(directory, name);
  const temporary = `${filename}.tmp`;
  const codec = Schema.fromJsonString(Schema.toCodecJson(schema));
  const lock = yield* Semaphore.make(1);
  const storageError = () => new WakeError({ reason: "storage" });
  const loaded = yield* fs.readFileString(filename).pipe(
    Effect.flatMap((raw) => Schema.decodeEffect(codec)(raw).pipe(Effect.mapError(storageError))),
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.succeed(initial),
    ),
    Effect.mapError(storageError),
    Effect.result,
  );
  const current = yield* SubscriptionRef.make(loaded);
  const read = SubscriptionRef.get(current).pipe(Effect.flatMap(Effect.fromResult));
  const change = <B>(update: (value: A) => Effect.Effect<readonly [A, B], WakeError>) =>
    lock.withPermit(
      Effect.gen(function* () {
        const previous = yield* read;
        const [next, result] = yield* update(previous);
        if (next === previous) return result;
        yield* Effect.gen(function* () {
          const raw = yield* Schema.encodeEffect(codec)(next);
          // `mode` only applies on creation; tighten anything left from an older umask.
          yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
          yield* fs.chmod(directory, 0o700);
          yield* fs.writeFileString(temporary, raw, { mode: 0o600 });
          yield* fs.chmod(temporary, 0o600);
          yield* fs.rename(temporary, filename);
          yield* SubscriptionRef.set(current, Result.succeed(next));
        }).pipe(Effect.mapError(storageError), Effect.uninterruptible);
        return result;
      }),
    );
  const changes = SubscriptionRef.changes(current).pipe(Stream.mapEffect(Effect.fromResult));
  return { read, change, changes };
});
