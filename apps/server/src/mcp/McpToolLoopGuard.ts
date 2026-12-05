import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { McpSchema } from "effect/ai";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";

import { toolOutcome } from "../telemetry/ProviderDimensions.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";

/** Allow one retry after an initial failure; refuse a third identical failing attempt unchanged. */
export const MAX_IDENTICAL_FAILING_TOOL_CALLS = 2;
export const TOOL_CALL_LOOP_BLOCKED_CODE = "repeated_failure_blocked";
/** External non-linked MCP clients have no turn epoch, so failure streaks expire after 60s. */
export const CLIENT_LOOP_GUARD_TTL_MS = 60_000;
const MAX_TRACKED_KEYS = 512;

interface FailureStreak {
  readonly failureKey: string;
  readonly count: number;
  readonly updatedAtMs: number;
}

const textOfContent = (content: ReadonlyArray<McpSchema.ContentBlock>): string =>
  content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim();

const stringProperty = (value: unknown, key: string): string | undefined =>
  Predicate.isReadonlyObject(value) && typeof value[key] === "string" ? value[key] : undefined;

/**
 * Classifies an MCP tool exit for loop detection:
 * - `string`: normalized failure fingerprint
 * - `null`: tool succeeded (clears any prior streak for this call)
 * - `undefined`: neutral outcome (interrupt or elicitation)
 */
export function failureFingerprintFromExit(
  exit: Exit.Exit<McpSchema.CallToolResult | McpSchema.InputRequired, unknown>,
): string | null | undefined {
  if (Exit.isFailure(exit)) {
    if (Cause.hasInterruptsOnly(exit.cause)) return undefined;
    const error = Option.getOrElse(Cause.findErrorOption(exit.cause), () =>
      Cause.squash(exit.cause),
    );
    const tag = stringProperty(error, "_tag") ?? (error instanceof Error ? error.name : "");
    const code = stringProperty(error, "code") ?? "";
    const message =
      stringProperty(error, "message") ?? (error instanceof Error ? error.message : String(error));
    return `fail:${tag}:${code}:${message.trim()}`;
  }
  const value = exit.value;
  if (value instanceof McpSchema.InputRequired) return undefined;
  const outcome = toolOutcome(value);
  if (value.isError !== true && outcome.outcome !== "error") return null;
  const tag = stringProperty(value.structuredContent, "_tag") ?? "";
  const code = outcome.outcome === "error" ? outcome.errorCode : "";
  const structuredMessage = stringProperty(value.structuredContent, "message") ?? "";
  const text = textOfContent(value.content);
  return `result:${tag}:${code}:${structuredMessage || text}`;
}

/** Server-to-server peer link transport is excluded so remote follower retries keep working. */
export function loopGuardScopeKey(
  scope: McpInvocationContext.McpInvocationScope | undefined,
  toolResultEpoch: number | undefined,
): string | undefined {
  if (scope === undefined) return undefined;
  if (scope.thread !== undefined) {
    return `thread:${scope.thread.threadId}:${scope.thread.providerSessionId}:${toolResultEpoch ?? 0}`;
  }
  if (scope.client !== undefined && scope.client.linked !== true) {
    return `client:${scope.client.sessionId}`;
  }
  return undefined;
}

export function loopGuardTtlMs(
  scope: McpInvocationContext.McpInvocationScope | undefined,
): number | undefined {
  if (scope?.thread !== undefined) return undefined;
  if (scope?.client !== undefined && scope.client.linked !== true) {
    return CLIENT_LOOP_GUARD_TTL_MS;
  }
  return undefined;
}

export function toolCallLoopKey(scopeKey: string, toolName: string, payload: unknown): string {
  return `${scopeKey}\0${toolName}\0${McpProviderSessions.hashToolInput(payload)}`;
}

export function toolCallLoopBlockedResult(
  toolName: string,
  priorFailures: number,
): McpSchema.CallToolResult {
  const message = `Blocked: \`${toolName}\` with identical arguments already failed ${priorFailures} times with the same error. Do not retry this call unchanged; change the arguments or take a different approach.`;
  return new McpSchema.CallToolResult({
    isError: true,
    structuredContent: {
      _tag: "ToolCallLoopBlocked",
      code: TOOL_CALL_LOOP_BLOCKED_CODE,
      tool: toolName,
      priorFailures,
      message,
    },
    content: [{ type: "text", text: message }],
  });
}

export interface ToolCallLoopGuard {
  readonly check: (
    key: string,
    ttlMs?: number,
  ) => Effect.Effect<
    { readonly blocked: true; readonly priorFailures: number } | { readonly blocked: false }
  >;
  readonly record: (
    key: string,
    fingerprint: string | null | undefined,
    ttlMs?: number,
  ) => Effect.Effect<void>;
}

const isExpired = (entry: FailureStreak, nowMs: number, ttlMs: number | undefined): boolean =>
  ttlMs !== undefined && nowMs - entry.updatedAtMs >= ttlMs;

export const makeToolCallLoopGuard = Effect.fn("McpToolLoopGuard.make")(function* () {
  const streaks = yield* Ref.make(new Map<string, FailureStreak>());
  return {
    check: Effect.fn("McpToolLoopGuard.check")(function* (key: string, ttlMs?: number) {
      const current = yield* Ref.get(streaks);
      const entry = current.get(key);
      if (entry === undefined) return { blocked: false } as const;
      if (ttlMs !== undefined && isExpired(entry, yield* Clock.currentTimeMillis, ttlMs)) {
        return { blocked: false } as const;
      }
      return entry.count >= MAX_IDENTICAL_FAILING_TOOL_CALLS
        ? ({ blocked: true, priorFailures: entry.count } as const)
        : ({ blocked: false } as const);
    }),
    record: Effect.fn("McpToolLoopGuard.record")(function* (
      key: string,
      fingerprint: string | null | undefined,
      ttlMs?: number,
    ) {
      if (fingerprint === undefined) return;
      const nowMs = yield* Clock.currentTimeMillis;
      yield* Ref.update(streaks, (current) => {
        if (fingerprint === null) {
          if (!current.has(key)) return current;
          const next = new Map(current);
          next.delete(key);
          return next;
        }
        const next = new Map(current);
        const existing = next.get(key);
        const previous =
          existing !== undefined && !isExpired(existing, nowMs, ttlMs) ? existing : undefined;
        const updated: FailureStreak =
          previous?.failureKey === fingerprint
            ? { failureKey: fingerprint, count: previous.count + 1, updatedAtMs: nowMs }
            : { failureKey: fingerprint, count: 1, updatedAtMs: nowMs };
        next.delete(key);
        next.set(key, updated);
        while (next.size > MAX_TRACKED_KEYS) {
          const oldest = next.keys().next().value;
          if (oldest === undefined) break;
          next.delete(oldest);
        }
        return next;
      });
    }),
  } satisfies ToolCallLoopGuard;
});
