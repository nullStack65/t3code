// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import {
  CLOSURA_LAPTOP_ENVIRONMENT_ID,
  CLOSURA_R720_ENVIRONMENT_ID,
  CLOSURA_ASUS_ENVIRONMENT_ID,
  type EnvironmentId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import { makeAsyncRotatingFileSink } from "@t3tools/shared/logging";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { buildCommit, ServerConfig } from "../config.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";

const roleNames = new Map<string, string>([
  ["cos", "cos"],
  ["chief of staff", "cos"],
  ["cto", "cto"],
  ["chief technology officer", "cto"],
  ["ceo", "ceo"],
  ["chief executive officer", "ceo"],
  ["cfo", "cfo"],
  ["chief financial officer", "cfo"],
  ["product designer", "product-designer"],
] as const);

const hostNames = new Map([
  [CLOSURA_LAPTOP_ENVIRONMENT_ID, "laptop"],
  [CLOSURA_R720_ENVIRONMENT_ID, "r720"],
  [CLOSURA_ASUS_ENVIRONMENT_ID, "asus"],
]);

type StandingThread = Pick<OrchestrationV2AppThread, "id" | "title" | "standing" | "lineage">;

function standingExecutionRole(thread: StandingThread) {
  if (thread.lineage.parentThreadId !== null) return undefined;
  // Older role roots predate standing personas. Match their exact titles only.
  const role = thread.standing?.role?.trim().toLowerCase();
  const name = thread.standing?.name.trim().toLowerCase();
  const title = thread.title?.trim().toLowerCase();
  return (
    (role === undefined ? undefined : roleNames.get(role)) ??
    (name === undefined ? undefined : roleNames.get(name)) ??
    (title === undefined ? undefined : roleNames.get(title))
  );
}

export const executionEnvironmentId = Effect.serviceOption(ServerEnvironmentIdentity).pipe(
  Effect.flatMap((identity) =>
    Option.isSome(identity) ? identity.value.getEnvironmentId : Effect.succeed(null),
  ),
);

class StandingExecutionEvidenceError extends Schema.TaggedError<StandingExecutionEvidenceError>()(
  "StandingExecutionEvidenceError",
  { cause: Schema.Defect() },
) {}

class StandingExecutionEvidence extends Context.Service<
  StandingExecutionEvidence,
  { readonly append: (event: object) => Effect.Effect<void, StandingExecutionEvidenceError> }
>()("t3/orchestration-v2/standingExecution/StandingExecutionEvidence") {}

const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const layerStandingExecutionEvidence = Layer.effect(
  StandingExecutionEvidence,
  Effect.gen(function* () {
    const { logsDir } = yield* ServerConfig;
    const { join } = yield* Path.Path;
    const environmentId = yield* (yield* ServerEnvironmentIdentity).getEnvironmentId;
    const host = hostNames.get(environmentId);
    if (host === undefined) return { append: () => Effect.void };
    const streamId = NodeCrypto.randomUUID();
    const lock = yield* Semaphore.make(1);
    const opened = yield* makeAsyncRotatingFileSink({
      filePath: join(logsDir, "standing-execution.ndjson"),
      maxBytes: 256 * 1024,
      maxFiles: 3,
      sync: true,
    }).pipe(Effect.result);
    if (Result.isFailure(opened)) {
      return {
        append: () => Effect.fail(new StandingExecutionEvidenceError({ cause: opened.failure })),
      };
    }
    const sink = opened.success;
    let sequence = 0;
    const write = Effect.fn("StandingExecutionEvidence.write")(
      function* (event: object) {
        const line = yield* encodeRecord({
          ...event,
          event: "t3.standing-execution",
          version: 1,
          host,
          environmentId,
          sourceRevision: buildCommit ?? null,
          streamId,
          sequence: sequence++,
          at: DateTime.formatIso(yield* DateTime.now),
        });
        yield* sink.write(`${line}\n`);
      },
      Effect.mapError((cause) => new StandingExecutionEvidenceError({ cause })),
    );

    const boundary = yield* write({ phase: "coverage-start" }).pipe(Effect.result);
    const append = Effect.fn("StandingExecutionEvidence.append")(function* (event: object) {
      if (Result.isFailure(boundary)) return yield* boundary.failure;
      yield* lock.withPermit(write(event));
    });
    return { append };
  }),
);

export function requiresRemoteStandingExecution(
  environmentId: EnvironmentId | null,
  thread: StandingThread,
  localExecution?: true,
) {
  return (
    environmentId === CLOSURA_LAPTOP_ENVIRONMENT_ID &&
    localExecution !== true &&
    standingExecutionRole(thread) !== undefined
  );
}

export function logStandingExecution(
  phase:
    | "session-open-requested"
    | "turn-start-requested"
    | "turn-start-accepted"
    | "held"
    | "candidate",
  environmentId: EnvironmentId | null,
  thread: StandingThread,
  run: Pick<OrchestrationV2Run, "id" | "activeAttemptId" | "localExecution">,
  candidate?: { environmentId: EnvironmentId; outcome: string },
) {
  const role = standingExecutionRole(thread);
  if (role === undefined) return Effect.void;
  const event = {
    phase,
    host: environmentId === null ? null : (hostNames.get(environmentId) ?? null),
    environmentId,
    sourceRevision: buildCommit ?? null,
    role,
    threadId: thread.id,
    runId: run.id,
    attemptId: run.activeAttemptId,
    localExecution: run.localExecution === true,
    ...(candidate === undefined
      ? {}
      : {
          candidateEnvironmentId: candidate.environmentId,
          candidateOutcome: candidate.outcome,
        }),
  };
  return Effect.gen(function* () {
    const evidence = yield* Effect.serviceOption(StandingExecutionEvidence);
    if (Option.isSome(evidence)) yield* evidence.value.append(event);
    yield* Effect.logInfo("t3.standing-execution").pipe(Effect.annotateLogs(event));
  });
}
