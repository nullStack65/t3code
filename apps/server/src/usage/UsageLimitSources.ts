import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  HttpQuotaResponse,
  UsageLimitSourceError,
  type UsageLimitSourceConsumeResetCreditInput,
  type ProviderConsumeResetCreditResult,
  type ProviderDriverKind,
  type ServerSettings,
  UsageLimitSourceConfig,
  settingsSecretLiteral,
  type UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { antigravityWindowLimitsModel, hubRoutes } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import type * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClientError from "effect/http/HttpClientError";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import { ProviderExhaustion } from "../orchestration-v2/ProviderExhaustion.ts";
import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { resolveSettingsSecrets } from "../secrets/settingsSecretValue.ts";
import * as Settings from "../serverSettings.ts";
import { makeCliproxyApi } from "./cliproxyApi.ts";
import {
  discoverGatewayOrigins,
  discoverMagpieRoutes,
  gatewayOrigin,
  makeMagpieApi,
  type MagpieGatewayRoute,
} from "./magpieQuotas.ts";

const decodeHttpQuotaJson = Schema.decodeUnknownEffect(Schema.fromJsonString(HttpQuotaResponse));
const decodeHttpQuotaResponse = Effect.fn("UsageLimitSources.decodeHttpQuotaResponse")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  let bytes = 0;
  const text = yield* response.stream.pipe(
    Stream.mapEffect((chunk) => {
      bytes += chunk.byteLength;
      return bytes > 1024 * 1024
        ? Effect.fail(
            new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: "HTTP quota response exceeds 1 MiB.",
            }),
          )
        : Effect.succeed(chunk);
    }),
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => text + chunk,
    ),
  );
  return yield* decodeHttpQuotaJson(text);
});

export class UsageLimitSources extends Context.Service<
  UsageLimitSources,
  {
    readonly current: Effect.Effect<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly streamChanges: Stream.Stream<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly refresh: Effect.Effect<void>;
    /** Manual Limits refresh: reread Magpie cards live and re-probe exhaustion. */
    readonly refreshLive: Effect.Effect<void>;
    readonly consumeResetCredit: (
      input: UsageLimitSourceConsumeResetCreditInput,
    ) => Effect.Effect<ProviderConsumeResetCreditResult, UsageLimitSourceError>;
  }
>()("t3/usage/UsageLimitSources") {}

function sourceLabel(id: string, config: UsageLimitSourceConfig): string {
  if (config.label) return config.label;
  const fallback = id.trim() || "Usage limit source";
  try {
    return new URL(config.url).host || fallback;
  } catch {
    return fallback;
  }
}

/**
 * A refused read of one account keeps its last good reading, as provider probes keep their bars
 * (see ServerProviderUsageLimits); a reading with none to keep stays listed as unreadable.
 */
function keepLastGoodReadings(
  previous: ReadonlyArray<UsageLimitSourceSnapshot>,
  next: ReadonlyArray<UsageLimitSourceSnapshot>,
): ReadonlyArray<UsageLimitSourceSnapshot> {
  return next.map((source) => {
    // Auth file names can be reused, so only the same hub and login may lend a reading.
    const before = previous.find(
      (candidate) => candidate.id === source.id && candidate.endpoint === source.endpoint,
    );
    if (!before) return source;
    return {
      ...source,
      accounts: source.accounts.map((account) => {
        if (account.usageLimits.unavailable?.reason !== "probeFailed") return account;
        // Without a listed login, a reused auth file name cannot be told apart from the old one.
        if (account.email === undefined && account.workspaceId === undefined) return account;
        const last = before.accounts.find(
          (candidate) =>
            candidate.id === account.id &&
            candidate.driver === account.driver &&
            // Fingerprinted Antigravity readings omit the listed identity, so they are never lent.
            candidate.usageLimits.credentialFingerprint === undefined &&
            candidate.email === account.email &&
            candidate.workspaceId === account.workspaceId,
        );
        if (!last || last.usageLimits.unavailable) return account;
        // Only the reading is lent; an unread model list stays unknown.
        return { ...last, models: account.models };
      }),
    };
  });
}

function missingManagementKey(config: UsageLimitSourceConfig): string {
  return typeof config.managementKey === "string"
    ? "No management key configured."
    : "Could not read the management key from its secret provider.";
}

function sourceSnapshotBase(
  id: UsageLimitSourceId,
  config: UsageLimitSourceConfig,
  checkedAt: string,
) {
  const url = URL.parse(config.url);
  return {
    id,
    kind: config.kind,
    label: sourceLabel(id, config),
    ...((config.kind === "cliproxy" || config.kind === "magpie") &&
    url &&
    /^https?:$/.test(url.protocol)
      ? {
          origin: url.origin,
          endpoint: `${url.origin}${url.pathname.replace(/(\/management\.html)?\/*$/i, "")}`,
        }
      : {}),
    checkedAt,
  } as const;
}

function labelDiscoveredMagpie(
  discovered: ReadonlyArray<UsageLimitSourceSnapshot>,
): ReadonlyArray<UsageLimitSourceSnapshot> {
  return discovered.length > 1
    ? discovered.map((source) => ({
        ...source,
        label: `Magpie · ${source.id.slice("magpie:".length)}`,
      }))
    : discovered;
}

/** @public */
export const make = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const magpie = yield* makeMagpieApi;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const settingsService = yield* Settings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const readManagementKey = Effect.fn("UsageLimitSources.readManagementKey")(function* (
    config: UsageLimitSourceConfig,
  ) {
    const resolved = yield* resolveSettingsSecrets(secrets, UsageLimitSourceConfig, config);
    return settingsSecretLiteral(resolved.managementKey);
  });
  const stateRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([]);
  const changes = yield* Effect.acquireRelease(
    PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>(),
    PubSub.shutdown,
  );

  const readSource = Effect.fn("UsageLimitSources.readSource")(function* (
    id: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const base = sourceSnapshotBase(id, config, checkedAt);
    const url = URL.parse(config.url);
    const managementKey = yield* readManagementKey(config);
    if (config.kind === "http") {
      if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
        return { ...base, accounts: [], error: "Invalid HTTP quota source URL." };
      }
      if (typeof config.managementKey !== "string" && !managementKey) {
        return { ...base, accounts: [], error: "Could not resolve the quota source token." };
      }
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("Accept", "application/json"),
      );
      const result = yield* http
        .execute(
          managementKey
            ? request.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${managementKey}`))
            : request,
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(decodeHttpQuotaResponse),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.timeout("10 seconds"),
          Effect.result,
        );
      return result._tag === "Success"
        ? { ...base, accounts: [], quotaAccounts: result.success.accounts }
        : { ...base, accounts: [], error: "Could not read the HTTP quota source." };
    }
    // A Magpie gateway on loopback answers without a key.
    if (config.kind === "cliproxy" && managementKey.length === 0) {
      return { ...base, accounts: [], error: missingManagementKey(config) };
    }
    const result = yield* (
      config.kind === "magpie"
        ? magpie.readSnapshot({ url: config.url, managementKey })
        : api
            .readAccounts({ url: config.url, managementKey })
            .pipe(Effect.map((accounts) => ({ accounts })))
    ).pipe(Effect.result);
    if (result._tag === "Failure") {
      yield* Effect.logDebug("usage limit source read failed", { id, cause: result.failure });
      const before = (yield* Ref.get(stateRef)).find(
        (source) => source.id === id && source.endpoint === base.endpoint,
      );
      return {
        ...base,
        accounts: [],
        ...(config.kind === "magpie" && before
          ? {
              gatewayCards: before.gatewayCards,
              gatewayMissingProviders: before.gatewayMissingProviders,
              lastSuccessfulRefreshAt: before.lastSuccessfulRefreshAt,
            }
          : {}),
        error: result.failure.detail,
      };
    }
    return { ...base, ...result.success, lastSuccessfulRefreshAt: checkedAt };
  });

  const knownGateways = new Map<string, UsageLimitSourceSnapshot>();
  const discoveredSnapshot = (
    origin: string,
    result: Result.Result<
      Effect.Success<ReturnType<typeof magpie.readSnapshot>>,
      UsageLimitSourceError
    >,
    checkedAt: string,
  ): UsageLimitSourceSnapshot | null => {
    const previous = knownGateways.get(origin);
    // Only a valid quotas response establishes an origin as a gateway.
    if (result._tag === "Failure" && !previous) return null;
    const snapshot: UsageLimitSourceSnapshot = {
      id: `magpie:${new URL(origin).host}` as UsageLimitSourceId,
      kind: "magpie",
      label: "Magpie",
      origin,
      endpoint: origin,
      checkedAt,
      ...(result._tag === "Success"
        ? { ...result.success, lastSuccessfulRefreshAt: checkedAt }
        : {
            accounts: [],
            gatewayCards: previous?.gatewayCards,
            gatewayMissingProviders: previous?.gatewayMissingProviders,
            lastSuccessfulRefreshAt: previous?.lastSuccessfulRefreshAt,
            error: result.failure.detail,
          }),
    };
    if (result._tag === "Success") knownGateways.set(origin, snapshot);
    return snapshot;
  };

  const discoverMagpieSources = Effect.fn("UsageLimitSources.discoverMagpieSources")(
    function* (
      settings: ServerSettings | null,
      configured: ReadonlyArray<UsageLimitSourceSnapshot>,
    ) {
      if (!settings) return [];
      const explicit = new Set(
        Object.values(settings.usageLimitSources)
          .filter((config) => config.enabled && config.kind === "magpie")
          .map((config) => gatewayOrigin(config.url)),
      );
      const origins = (yield* discoverGatewayOrigins(settings, process.env).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      )).filter((origin) => !explicit.has(origin));
      const reads = yield* Effect.forEach(
        origins,
        (origin) =>
          magpie.readSnapshot({ url: origin, managementKey: "" }).pipe(
            Effect.result,
            Effect.map((result) => ({ origin, result })),
          ),
        { concurrency: 4 },
      );
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      // A forward and the gateway it reaches report the same accounts: show one.
      const seen = new Set(configured.map((source) => accountSet(source.accounts)));
      const discovered: UsageLimitSourceSnapshot[] = [];
      for (const read of reads) {
        const snapshot = discoveredSnapshot(read.origin, read.result, checkedAt);
        if (!snapshot) continue;
        const key = accountSet(snapshot.accounts);
        if (snapshot.accounts.length > 0 && seen.has(key)) continue;
        seen.add(key);
        discovered.push(snapshot);
      }
      return labelDiscoveredMagpie(discovered);
    },
    Effect.orElseSucceed((): ReadonlyArray<UsageLimitSourceSnapshot> => []),
  );

  const publish = Effect.fn("UsageLimitSources.publish")(function* (
    next: ReadonlyArray<UsageLimitSourceSnapshot>,
  ) {
    const changed = yield* Ref.modify(stateRef, (previous) =>
      Equal.equals(previous, next) ? [false, previous] : [true, next],
    );
    if (changed) yield* PubSub.publish(changes, next);
  });

  // Serialize refreshes so slow old-settings reads cannot resurrect removed sources after newer refreshes.
  const refreshLock = yield* Semaphore.make(1);
  const refresh = Effect.gen(function* () {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed((): ServerSettings | null => null),
    );
    const entries = Object.entries(settings?.usageLimitSources ?? {}).filter(
      ([, config]) => config.enabled,
    );
    const snapshots = yield* Effect.forEach(
      entries,
      ([id, config]) => readSource(id as UsageLimitSourceId, config),
      { concurrency: 4 },
    );
    yield* publish(
      keepLastGoodReadings(yield* Ref.get(stateRef), [
        ...snapshots,
        ...(yield* discoverMagpieSources(settings, snapshots)),
      ]),
    );
  }).pipe(refreshLock.withPermits(1), Effect.ignoreCause({ log: true }));

  const readLiveMagpie = Effect.fn("UsageLimitSources.readLiveMagpie")(function* (
    id: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
    drivers: ReadonlyArray<ProviderDriverKind>,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const managementKey = yield* readManagementKey(config);
    const base = sourceSnapshotBase(id, config, checkedAt);
    const accounts = yield* magpie
      .refreshLiveSnapshot({ url: config.url, managementKey, drivers })
      .pipe(Effect.result);
    if (accounts._tag === "Failure") {
      yield* Effect.logDebug("usage limit source live reread failed", {
        id,
        cause: accounts.failure,
      });
      const before = (yield* Ref.get(stateRef)).find(
        (source) => source.id === id && source.endpoint === base.endpoint,
      );
      return {
        live: false as const,
        snapshot: {
          ...base,
          accounts: [],
          gatewayCards: before?.gatewayCards,
          gatewayMissingProviders: before?.gatewayMissingProviders,
          lastSuccessfulRefreshAt: before?.lastSuccessfulRefreshAt,
          error: accounts.failure.detail,
        },
      };
    }
    return {
      live: true as const,
      snapshot: { ...base, ...accounts.success, lastSuccessfulRefreshAt: checkedAt },
    };
  });

  // Same lock as the cached refresh, so a slow poll cannot put the cache back after a reread.
  const refreshLive = Effect.gen(function* () {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed((): ServerSettings | null => null),
    );
    const entries = Object.entries(settings?.usageLimitSources ?? {}).filter(
      ([, config]) => config.enabled,
    );
    const snapshots = yield* Effect.forEach(
      entries.filter(([, config]) => config.kind !== "magpie"),
      ([id, config]) => readSource(id as UsageLimitSourceId, config),
      { concurrency: 4 },
    );
    const routes =
      settings === null
        ? []
        : yield* discoverMagpieRoutes(settings, process.env).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.orElseSucceed((): ReadonlyArray<MagpieGatewayRoute> => []),
          );
    const driversFor = (origin: string | null) => {
      const seen = new Set<string>();
      const drivers: ProviderDriverKind[] = [];
      for (const route of routes) {
        if (origin === null || route.origin !== origin || seen.has(route.driver)) continue;
        seen.add(route.driver);
        drivers.push(route.driver);
      }
      return drivers;
    };
    const configured = entries.filter(([, config]) => config.kind === "magpie");
    const configuredReads = yield* Effect.forEach(
      configured,
      ([id, config]) =>
        readLiveMagpie(id as UsageLimitSourceId, config, driversFor(gatewayOrigin(config.url))),
      { concurrency: 1 },
    );
    const explicit = new Set(configured.map(([, config]) => gatewayOrigin(config.url)));
    const discoveredOrigins = [...new Set(routes.map((route) => route.origin))].filter(
      (origin) => !explicit.has(origin),
    );
    const discoveredReads = yield* Effect.forEach(
      discoveredOrigins,
      (origin) =>
        magpie
          .refreshLiveSnapshot({ url: origin, managementKey: "", drivers: driversFor(origin) })
          .pipe(
            Effect.result,
            Effect.map((result) => ({ origin, result })),
          ),
      { concurrency: 1 },
    );
    // Closura: a gateway only the fleet's loopback links reach keeps its row through a manual
    // refresh. It is read without the live POST: no route names it, so there is no driver to refresh.
    const fleetOrigins =
      settings === null
        ? []
        : (yield* discoverGatewayOrigins(settings, process.env).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
          )).filter((origin) => !explicit.has(origin) && !discoveredOrigins.includes(origin));
    const fleetReads = yield* Effect.forEach(
      fleetOrigins,
      (origin) =>
        magpie.readSnapshot({ url: origin, managementKey: "" }).pipe(
          Effect.result,
          Effect.map((result) => ({ origin, result })),
        ),
      { concurrency: 4 },
    );
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const seenAccounts = new Set([
      ...snapshots.map((source) => accountSet(source.accounts)),
      ...configuredReads.map((read) => accountSet(read.snapshot.accounts)),
    ]);
    const discovered: UsageLimitSourceSnapshot[] = [];
    const liveByOrigin = new Map<string, UsageLimitSourceSnapshot>();
    for (const read of configuredReads) {
      const origin = read.snapshot.origin;
      if (read.live && origin) liveByOrigin.set(origin, read.snapshot);
    }
    for (const read of [...discoveredReads, ...fleetReads]) {
      const snapshot = discoveredSnapshot(read.origin, read.result, checkedAt);
      if (!snapshot) continue;
      const key = accountSet(snapshot.accounts);
      if (snapshot.accounts.length > 0 && seenAccounts.has(key)) continue;
      seenAccounts.add(key);
      discovered.push(snapshot);
      if (!snapshot.error) liveByOrigin.set(read.origin, snapshot);
    }
    yield* publish([
      ...snapshots,
      ...configuredReads.map((read) => read.snapshot),
      ...labelDiscoveredMagpie(discovered),
    ]);
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    for (const route of routes) {
      const snapshot = liveByOrigin.get(route.origin);
      if (snapshot === undefined) continue;
      const decision = magpieExhaustionDecision([snapshot], route.driver, nowMs);
      if (decision === undefined) continue;
      const until = decision;
      ProviderExhaustion.reapply(route.instanceId, () => until);
    }
  }).pipe(refreshLock.withPermits(1), Effect.ignoreCause({ log: true }));

  // Shares the refresh lock so a stale in-flight read cannot overwrite a redemption.
  const consumeResetCredit = Effect.fn("UsageLimitSources.consumeResetCredit")(function* (
    input: UsageLimitSourceConsumeResetCreditInput,
  ) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(() => new UsageLimitSourceError({ detail: "Could not read hub settings." })),
    );
    const config = settings.usageLimitSources[input.sourceId];
    if (!config?.enabled || config.kind !== "cliproxy") {
      return yield* new UsageLimitSourceError({
        detail: "The usage limit source is missing or disabled.",
      });
    }
    const managementKey = yield* readManagementKey(config);
    if (managementKey.length === 0) {
      return yield* new UsageLimitSourceError({ detail: missingManagementKey(config) });
    }
    const result = yield* api.consume(
      { url: config.url, managementKey },
      input.accountId,
      input.creditId,
    );
    // A redemption changes the reading, so a refused re-read must not bring back the one before it.
    const snapshot = yield* readSource(input.sourceId, config);
    const previous = yield* Ref.get(stateRef);
    yield* publish(previous.map((source) => (source.id === input.sourceId ? snapshot : source)));
    return result;
  }, refreshLock.withPermits(1));

  yield* settingsService.streamChanges.pipe(
    Stream.map((settings) => settings.usageLimitSources),
    Stream.changes,
    Stream.runForEach(() => refresh),
    Effect.forkScoped,
  );

  const interval = settingsService.getSettings.pipe(
    Effect.map(
      (settings) => resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
    ),
    Effect.orElseSucceed(() => DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL),
  );
  yield* Effect.forever(
    interval.pipe(
      Effect.flatMap((wait) => Effect.sleep(Duration.isPositive(wait) ? wait : "60 seconds")),
      Effect.andThen(interval),
      Effect.flatMap((current) =>
        Duration.isPositive(current)
          ? backgroundPolicy.shouldRunScopeWork({ type: "provider-status" })
          : Effect.succeed(false),
      ),
      Effect.flatMap((shouldRun) => (shouldRun ? refresh : Effect.void)),
      Effect.ignoreCause({ log: true }),
    ),
  ).pipe(Effect.forkScoped);

  yield* refresh.pipe(Effect.forkScoped);

  return {
    current: Ref.get(stateRef),
    consumeResetCredit,
    refresh,
    refreshLive,
    get streamChanges() {
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const snapshot = yield* Ref.get(stateRef);
          return Stream.concat(Stream.make(snapshot), Stream.fromSubscription(subscription)).pipe(
            Stream.changes,
          );
        }),
      );
    },
  } satisfies UsageLimitSources["Service"];
});

function accountSet(accounts: ReadonlyArray<{ readonly id: string }>): string {
  return accounts
    .map((account) => account.id)
    .sort()
    .join("\n");
}

export const layer = Layer.effect(UsageLimitSources, make).pipe(
  Layer.provide(SecretResolverLayer.layer),
);

/** A hub returns a usage limit only when every account it routes the model to is spent. */
export function hubPoolResetAt(
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  driver: ProviderDriverKind,
  model: string | null,
  now: number,
): string | null {
  let earliest: number | null = null;
  const routes = hubRoutes(sources, driver, model);
  for (const account of sources.flatMap((source) => source.accounts).filter(routes)) {
    // An unread account may be the one still blocked, so its refill is unknown.
    if (account.usageLimits.unavailable) return null;
    const spent = account.usageLimits.windows.filter(
      (window) =>
        window.usedPercent >= 100 &&
        windowLimitsModel(window, model) &&
        (account.driver !== "antigravity" || antigravityWindowLimitsModel(window, model)),
    );
    if (spent.length === 0) return null;
    const resets = spent.map((window) => Date.parse(window.resetsAt ?? ""));
    if (resets.some((reset) => !Number.isFinite(reset))) return null;
    const recoversAt = Math.max(...resets);
    if (recoversAt <= now) return null;
    earliest = earliest === null ? recoversAt : Math.min(earliest, recoversAt);
  }
  return earliest === null ? null : DateTime.formatIso(DateTime.makeUnsafe(earliest));
}

/**
 * What a live Magpie reread says about one driver.
 * `undefined` means the cards did not decide, so the remembered limit stays.
 * `null` means a readable account has room. A number is the epoch ms every account is out until.
 */
export function magpieExhaustionDecision(
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  driver: ProviderDriverKind,
  nowMs: number,
): number | null | undefined {
  const accounts = sources.flatMap((source) =>
    source.error ? [] : source.accounts.filter((account) => account.driver === driver),
  );
  if (accounts.length === 0) return undefined;
  if (accounts.some((account) => account.usageLimits.unavailable !== undefined)) return undefined;
  let earliest: number | null = null;
  for (const account of accounts) {
    const windows = account.usageLimits.windows.filter((window) => windowLimitsModel(window, null));
    if (windows.length === 0) return undefined;
    if (windows.some((window) => window.usedPercent < 100)) return null;
    const resets = windows.map((window) => Date.parse(window.resetsAt ?? ""));
    if (resets.some((reset) => !Number.isFinite(reset))) return undefined;
    const recoversAt = Math.max(...resets);
    if (recoversAt <= nowMs) return null;
    earliest = earliest === null ? recoversAt : Math.min(earliest, recoversAt);
  }
  return earliest === null ? undefined : earliest;
}

export class UsageLimitResetFallback extends Context.Reference<{
  readonly resetAt: (
    driver: ProviderDriverKind,
    endpoint: string,
    model: string | null,
  ) => Effect.Effect<string | null>;
}>("t3/usage/UsageLimitResetFallback", {
  defaultValue: () => ({ resetAt: () => Effect.succeed(null) }),
}) {}

export const layerResetFallback = Layer.effect(
  UsageLimitResetFallback,
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources;
    return {
      resetAt: Effect.fn("UsageLimitResetFallback.resetAt")(function* (driver, endpoint, model) {
        // Only the hub at the instance's endpoint serves its turns.
        const atEndpoint = Effect.map(sources.current, (current) =>
          current.filter((source) => source.origin === endpoint),
        );
        if ((yield* atEndpoint).length === 0) return null;
        // The pool usually ran out after the last poll, so the cached accounts still show room.
        yield* sources.refresh.pipe(Effect.timeout("5 seconds"), Effect.ignore);
        return hubPoolResetAt(
          yield* atEndpoint,
          driver,
          model,
          DateTime.toEpochMillis(yield* DateTime.now),
        );
      }),
    };
  }),
);
