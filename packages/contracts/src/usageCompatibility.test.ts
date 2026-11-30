import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ForwardCompatibleArray } from "./baseSchemas.ts";
import { UsageLimitSourceSnapshot } from "./providerUsageLimits.ts";
import { UsageLimitSourceId } from "./usageLimitSourceId.ts";
import { UsageSource, UsageSummary } from "./usage.ts";

// v0.1.9 (24e77473ecf41bc1f7142529c7911c1c1aae1d76) predates these optional fields.
const { accounting: _accounting, ...legacySummaryFields } = UsageSummary.fields;
const { coverage: _coverage, ...legacySourceFields } = UsageSource.fields;
const legacySummary = Schema.Struct({
  ...legacySummaryFields,
  sources: ForwardCompatibleArray(Schema.Struct(legacySourceFields)),
});
const legacyQuotaSources = ForwardCompatibleArray(
  Schema.Struct({
    id: UsageLimitSourceSnapshot.fields.id,
    kind: Schema.Literal("cliproxy"),
    label: UsageLimitSourceSnapshot.fields.label,
    checkedAt: UsageLimitSourceSnapshot.fields.checkedAt,
    accounts: UsageLimitSourceSnapshot.fields.accounts,
    error: UsageLimitSourceSnapshot.fields.error,
  }),
);

describe("v0.1.9 usage compatibility", () => {
  it("ignores additive accounting and route coverage without dropping transcript totals", () => {
    const decoded = Schema.decodeUnknownSync(legacySummary)({
      contractVersion: 6,
      readAt: "2026-11-30T00:00:00.000Z",
      timeZone: "UTC",
      sinceDay: "2026-11-29",
      untilDay: "2026-11-30",
      buckets: [
        {
          day: "2026-11-29",
          provider: "codex",
          model: "test-model",
          totals: {
            uncachedInputTokens: 10,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 5,
            reasoningTokens: 0,
          },
          costUsd: 0.25,
          cacheSavingsUsd: 0,
          costSource: "providerReported",
          records: 1,
          unpricedRecords: 0,
          sessions: 1,
        },
      ],
      scanDurationMs: 0,
      pricing: { status: "unavailable", source: "test", fetchedAt: null, knownModels: 0 },
      sources: [
        {
          fingerprint: {
            hostId: "host",
            provider: "codex",
            resolvedHomePath: "/test",
            volumeId: "test",
          },
          status: "ok",
          scannedFiles: 1,
          skippedFiles: 0,
          malformedRecords: 0,
          distinctSessions: 1,
          message: null,
          coverage: "transcriptOnly",
        },
      ],
      accounting: {
        consumption: "providerTranscripts",
        gatewayTokens: "notProvided",
        gatewayCost: "notProvided",
        routeCoverage: "unattributed",
      },
    });
    expect(decoded.sources).toHaveLength(1);
    expect(decoded.buckets[0]?.costUsd).toBe(0.25);
    expect(decoded.buckets[0]?.totals.outputTokens).toBe(5);
    expect(decoded.sources[0]).not.toHaveProperty("coverage");
    expect(decoded).not.toHaveProperty("accounting");
  });

  it("skips magpie source variants and ignores extra card fields on a supported source", () => {
    const source = {
      id: UsageLimitSourceId.make("gateway"),
      label: "Gateway",
      accounts: [],
      checkedAt: "2026-11-30T00:00:00.000Z",
      gatewayCards: [],
      gatewayMissingProviders: ["opencode"],
      lastSuccessfulRefreshAt: "2026-11-30T00:00:00.000Z",
    };
    const decoded = Schema.decodeUnknownSync(legacyQuotaSources)([
      { ...source, kind: "magpie" },
      { ...source, id: "supported", kind: "cliproxy" },
    ]);
    expect(decoded).toEqual([
      {
        id: "supported",
        label: "Gateway",
        kind: "cliproxy",
        accounts: [],
        checkedAt: "2026-11-30T00:00:00.000Z",
      },
    ]);
  });
});
