import type { UsageSource } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import {
  formatRelativeHourShort as formatRelativeHourShortWith,
  usageSourceMessages as usageSourceMessagesWith,
} from "./usageFormat.ts";
import type { MergedUsage, UsageContractMismatch } from "./usageMerge.ts";
import { formatTokens, formatUsd } from "./usageFormat.ts";

/** @public */
export function usageAccountingMessages(
  merged: MergedUsage,
  resolve: MFunctionType = mFallback,
): readonly string[] {
  return [
    resolve(
      msg("Measured consumption: {tokens} tokens from provider transcripts.", {
        tokens: formatTokens(merged.totalTokens),
      }),
    ),
    resolve(
      msg(
        "Subscription quota: provider windows and balances are shown under Limits. Quota is not added to consumption or cost.",
      ),
    ),
    resolve(
      msg(
        "Billed or estimated cost: {reported} provider-reported usage value; {estimated} model-priced estimate. These values are not verified invoices.",
        {
          reported:
            merged.costQuality.providerReportedUsd === undefined ||
            merged.costQuality.providerReportedShare === 0
              ? resolve(msg("Not provided"))
              : formatUsd(merged.costQuality.providerReportedUsd),
          estimated:
            merged.costQuality.modelPricedUsd === undefined ||
            merged.costQuality.modelPricedShare === 0
              ? resolve(msg("Not provided"))
              : formatUsd(merged.costQuality.modelPricedUsd),
        },
      ),
    ),
    resolve(
      msg(
        "Magpie quota source does not provide token totals or billed cost. No gateway consumption is added to these totals.",
      ),
    ),
    resolve(
      msg(
        "Coverage: provider transcripts only. Direct and gateway routes are unattributed; usage without a gateway observation stays included with this coverage label.",
      ),
    ),
  ];
}

/** @public */
export function usageSourceMessages(
  sources: readonly UsageSource[],
  resolve: MFunctionType = mFallback,
): readonly string[] {
  return usageSourceMessagesWith(sources, (count) =>
    resolve(
      msg(
        "{count, plural, one {{count} malformed or inconsistent usage record(s) were skipped; usage may be incomplete.} other {{count} malformed or inconsistent usage record(s) were skipped; usage may be incomplete.}}",
        { count },
      ),
    ),
  );
}

/** @public */
export function formatUsageContractMismatch(
  environmentLabel: string,
  mismatch: Pick<UsageContractMismatch, "direction">,
  resolve: MFunctionType = mFallback,
): string {
  return mismatch.direction === "serverBehind"
    ? resolve(
        msg("{environment} runs an older server version and is excluded from totals.", {
          environment: environmentLabel,
        }),
      )
    : resolve(
        msg(
          "This client is older than the server on {environment}; its usage is excluded from totals.",
          { environment: environmentLabel },
        ),
      );
}

/** @public */
export function formatRelativeHourShort(
  hourStart: string,
  relativeTo: string,
  timeZone?: string,
  hour12 = true,
  resolve: MFunctionType = mFallback,
  locale?: string,
): string {
  return formatRelativeHourShortWith(
    hourStart,
    relativeTo,
    timeZone,
    hour12,
    (hour, daysAgo) =>
      daysAgo === 0
        ? resolve(msg("{hour} today", { hour }))
        : resolve(msg("{hour} yesterday", { hour })),
    locale,
  );
}
