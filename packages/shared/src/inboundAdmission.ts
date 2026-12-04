import { sha256 } from "@noble/hashes/sha2";
import type { OrchestrationV2DeliveryClass } from "@t3tools/contracts";

const INBOUND_EVENT_KINDS = [
  "founder_message",
  "decision_answer",
  "handoff",
  "child_result",
  "review_finding",
  "question",
  "status",
  "pr_actionable",
  "pr_routine",
  "alert",
  "schedule",
  "system_nudge",
] as const;
export type InboundEventKind = (typeof INBOUND_EVENT_KINDS)[number];

const INBOUND_SENDER_RELATIONS = [
  "founder",
  "chain",
  "delegator",
  "child",
  "reviewer",
  "peer",
  "system",
] as const;
export type InboundSenderRelation = (typeof INBOUND_SENDER_RELATIONS)[number];

export type InboundDeliveryDecision = OrchestrationV2DeliveryClass | "log_only";

export type RuntimeDecisionKind = "inbound" | "placement";

export type RuntimeEnforcementMode = "off" | "observe" | "enforce";

export type InboundRecipientKind = "founder_mission" | "seat" | "worker" | "ordinary";

export interface InboundEvent {
  readonly kind: InboundEventKind;
  readonly itemKey?: string | undefined;
  readonly severity?: "low" | "normal" | "high" | "critical" | undefined;
  readonly requestedClass?: OrchestrationV2DeliveryClass | undefined;
  readonly coalesceKey?: string | undefined;
  /** True only when authenticated by T3 server/system code, never from a peer sender. */
  readonly authenticatedSystem?: boolean | undefined;
  /** True when the PR was opened/linked by the founder thread or covered by the seat's active watch. */
  readonly prCovered?: boolean | undefined;
}

export interface InboundRecipient {
  readonly kind?: InboundRecipientKind | undefined;
  readonly profile?: string | undefined;
  readonly focus?: string | undefined;
  readonly parked?: ReadonlyArray<string> | undefined;
  readonly founderMission: boolean;
}

export interface InboundAdmissionResult {
  readonly deliverAs: InboundDeliveryDecision;
  readonly requestedAs: OrchestrationV2DeliveryClass;
  readonly capped: boolean;
  readonly wakesThread: boolean;
  readonly coalesceKey?: string | undefined;
  readonly reason: string;
}

const DELIVERY_CLASS_RANK: Readonly<Record<InboundDeliveryDecision, number>> = {
  log_only: 0,
  digest: 1,
  when_idle: 2,
  next_turn: 3,
  steer_at_tool_boundary: 4,
  interrupt: 5,
};

/**
 * Closura: default standing-seat reporting chain mirrored from `config/standing-threads.json`.
 * Used by M0 Inbound Cap v0 to distinguish `chain` senders from `peer` senders on standing seats.
 */
const DEFAULT_SEAT_REPORTS_TO: Readonly<Record<string, string>> = {
  cos: "kameron",
  ceo: "kameron",
  cto: "ceo",
  cfo: "ceo",
  growth: "ceo",
  "product-site": "ceo",
  "product-designer": "product-site",
  "arc-ops": "cto",
  "platform-cto": "cto",
  "ops-bus": "cto",
  "release-engineer": "cto",
  "pr-reviewer": "cto",
  gardening: "cto",
};

const SEAT_ROLE_ALIASES: Readonly<Record<string, string>> = {
  cos: "cos",
  "chief of staff": "cos",
  "chief-of-staff": "cos",
  cto: "cto",
  ceo: "ceo",
  cfo: "cfo",
  "product designer": "product-designer",
  "product-designer": "product-designer",
  designer: "product-designer",
  "arc ops": "arc-ops",
  "arc-ops": "arc-ops",
  infra: "arc-ops",
  "infra / arc ops": "arc-ops",
  "infra/arc ops": "arc-ops",
  "cos (jeff)": "cos-jeff",
  "jeff-cos": "cos-jeff",
  "cos-jeff": "cos-jeff",
  "personal finance": "personal-finance",
  "personal-finance": "personal-finance",
  growth: "growth",
  gardening: "gardening",
  "product / site": "product-site",
  "product site": "product-site",
  "product-site": "product-site",
  platform: "platform-cto",
  "platform / cto": "platform-cto",
  "platform cto": "platform-cto",
  "platform-cto": "platform-cto",
  "ops bus": "ops-bus",
  "ops-bus": "ops-bus",
  "status bus": "ops-bus",
  "release engineer": "release-engineer",
  "release-engineer": "release-engineer",
  "pr reviewer": "pr-reviewer",
  "pr-reviewer": "pr-reviewer",
};

export function normalizeSeatRoleKey(nameOrRole: string | null | undefined): string | null {
  if (nameOrRole == null) return null;
  const normalized = nameOrRole.trim().toLowerCase().replace(/\s+/g, " ");
  if (normalized.length === 0) return null;
  return SEAT_ROLE_ALIASES[normalized] ?? normalized.replace(/\s+/g, "-");
}

/**
 * Walk `reportsTo` upward from `recipientRole` (with cycle guard) and report whether `senderRole`
 * sits above the recipient in its reporting chain.
 */
export function isInReportsToChain(
  senderNameOrRole: string | null | undefined,
  recipientNameOrRole: string | null | undefined,
  reportsToMap: Readonly<Record<string, string>> = DEFAULT_SEAT_REPORTS_TO,
): boolean {
  const sender = normalizeSeatRoleKey(senderNameOrRole);
  const recipient = normalizeSeatRoleKey(recipientNameOrRole);
  if (sender === null || recipient === null || sender === recipient) return false;
  const visited = new Set<string>([recipient]);
  let current: string | undefined = reportsToMap[recipient];
  while (current !== undefined) {
    const manager = normalizeSeatRoleKey(current);
    if (manager === null || visited.has(manager)) return false;
    if (manager === sender) return true;
    visited.add(manager);
    current = reportsToMap[manager];
  }
  return false;
}

function wakesThreadForDecision(decision: InboundDeliveryDecision): boolean {
  return decision !== "digest" && decision !== "log_only";
}

function capDeliveryClass(
  requested: OrchestrationV2DeliveryClass,
  maxAllowed: InboundDeliveryDecision,
): InboundDeliveryDecision {
  return DELIVERY_CLASS_RANK[requested] <= DELIVERY_CLASS_RANK[maxAllowed] ? requested : maxAllowed;
}

function resolveDecision(
  requestedAs: OrchestrationV2DeliveryClass,
  maxAllowed: InboundDeliveryDecision,
  reason: string,
  coalesceKey?: string,
): InboundAdmissionResult {
  const deliverAs = capDeliveryClass(requestedAs, maxAllowed);
  const capped = DELIVERY_CLASS_RANK[deliverAs] < DELIVERY_CLASS_RANK[requestedAs];
  return {
    deliverAs,
    requestedAs,
    capped,
    wakesThread: wakesThreadForDecision(deliverAs),
    ...(coalesceKey === undefined ? {} : { coalesceKey }),
    reason,
  };
}

/**
 * Inbound Cap v0: recipient-side delivery admission.
 * Status and routine PR events never wake; covered system `pr_actionable` evaluates before generic
 * seat/founder-mission caps; all other non-allowlisted senders cap at `digest`.
 */
export function admitInbound(
  event: InboundEvent,
  sender: InboundSenderRelation,
  recipient: InboundRecipient,
): InboundAdmissionResult {
  const requestedAs = event.requestedClass ?? "next_turn";
  const isFounderMission = recipient.founderMission || recipient.kind === "founder_mission";
  const isSeat = !isFounderMission && recipient.kind === "seat";

  if (event.kind === "status") {
    const coalesceKey =
      event.coalesceKey ?? (event.itemKey ? `status:${event.itemKey}` : undefined);
    const reason = isFounderMission
      ? "recipient holds a founder mission; status never starts a turn"
      : "status never starts a turn";
    return resolveDecision(requestedAs, "digest", reason, coalesceKey);
  }

  if (event.kind === "pr_routine") {
    return resolveDecision(requestedAs, "log_only", "routine PR events never wake a thread");
  }

  if (event.kind === "pr_actionable") {
    if (sender === "system" && event.authenticatedSystem === true && event.prCovered === true) {
      const coalesceKey = event.coalesceKey ?? (event.itemKey ? `pr:${event.itemKey}` : undefined);
      const reason = isFounderMission
        ? "authenticated actionable PR event on founder thread PR"
        : "authenticated actionable PR event covered by seat watch";
      return resolveDecision(requestedAs, "next_turn", reason, coalesceKey);
    }
    if (sender === "system") {
      const reason =
        event.authenticatedSystem !== true
          ? "unauthenticated system PR event cannot wake a thread"
          : "system PR event is not covered by the thread's PR or active watch";
      return resolveDecision(requestedAs, "log_only", reason);
    }
    return resolveDecision(
      requestedAs,
      "digest",
      "non-system PR events cannot wake a thread; capped at digest",
      event.coalesceKey,
    );
  }

  if (event.kind === "system_nudge") {
    return resolveDecision(
      requestedAs,
      "digest",
      "system_nudge is capped at digest and never wakes a thread",
      event.coalesceKey,
    );
  }

  if (event.kind === "question") {
    return resolveDecision(
      requestedAs,
      "digest",
      "questions use ask_agent rather than starting a turn; capped at digest",
      event.coalesceKey,
    );
  }

  if (isFounderMission) {
    if (sender === "founder") {
      return resolveDecision(
        requestedAs,
        requestedAs,
        "founder message to founder-mission thread",
        event.coalesceKey,
      );
    }
    if (sender === "child") {
      return resolveDecision(
        requestedAs,
        "steer_at_tool_boundary",
        "own child delivery to founder-mission thread",
        event.coalesceKey,
      );
    }
    return resolveDecision(
      requestedAs,
      "digest",
      "recipient holds a founder mission; only the founder, own children, or covered system PR events may wake it",
      event.coalesceKey,
    );
  }

  if (isSeat) {
    if (sender === "founder") {
      return resolveDecision(
        requestedAs,
        requestedAs,
        "founder message to standing seat",
        event.coalesceKey,
      );
    }
    if (sender === "chain") {
      return resolveDecision(
        requestedAs,
        "steer_at_tool_boundary",
        "reportsTo chain message to standing seat",
        event.coalesceKey,
      );
    }
    if (sender === "child") {
      return resolveDecision(
        requestedAs,
        "steer_at_tool_boundary",
        "own child delivery to standing seat",
        event.coalesceKey,
      );
    }
    if (event.kind === "schedule" && sender === "system" && event.authenticatedSystem === true) {
      return resolveDecision(
        requestedAs,
        "when_idle",
        "authenticated scheduled task for standing seat",
        event.coalesceKey,
      );
    }
    const reason =
      sender === "peer"
        ? "peer messages to a seat are capped at digest; only founders, the reportsTo chain, own children, or covered system PR watches may wake it"
        : "sender is outside the seat's waking allowlist; capped at digest";
    return resolveDecision(requestedAs, "digest", reason, event.coalesceKey);
  }

  if (sender === "founder" || sender === "chain" || sender === "delegator" || sender === "child") {
    return resolveDecision(
      requestedAs,
      sender === "founder" ? requestedAs : "steer_at_tool_boundary",
      `${sender} delivery to thread`,
      event.coalesceKey,
    );
  }

  if (event.kind === "schedule" && sender === "system" && event.authenticatedSystem === true) {
    return resolveDecision(
      requestedAs,
      "when_idle",
      "authenticated scheduled task for thread",
      event.coalesceKey,
    );
  }

  return resolveDecision(
    requestedAs,
    "digest",
    "sender is outside the thread's waking allowlist; capped at digest",
    event.coalesceKey,
  );
}

const KNOWN_COMPANY_AUDIENCES: ReadonlySet<string> = new Set([
  "kameron",
  "jeff",
  "shared",
  "agent-only",
]);

const SENSITIVE_CONTENT_PATTERNS: ReadonlyArray<RegExp> = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/i,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\bsk-[A-Za-z0-9]{20,}/,
  /\blin_api_[A-Za-z0-9]{20,}/,
  /-----BEGIN [A-Z ]+ PRIVATE KEY-----/,
];

export type RuntimeDecisionRecord =
  | {
      readonly at: string;
      readonly env: string;
      readonly thread: string;
      readonly kind: "inbound";
      readonly eventKind: InboundEventKind;
      readonly recipientFounderMission: boolean;
      readonly inputDigest: string;
      readonly decision: InboundDeliveryDecision;
      readonly reason: string;
      readonly enforced: boolean;
    }
  | {
      readonly at: string;
      readonly env: string;
      readonly thread: string;
      readonly kind: "placement";
      readonly eventKind: null;
      readonly recipientFounderMission: null;
      readonly inputDigest: string;
      readonly decision: string;
      readonly reason: string;
      readonly enforced: boolean;
    };

export interface RuntimeDecisionAudienceContext {
  readonly audience?: string | null | undefined;
  readonly containsSecretOrCustomerData?: boolean | undefined;
}

export type RuntimeDecisionFilterResult =
  | { readonly allowed: true; readonly record: RuntimeDecisionRecord }
  | { readonly allowed: false; readonly reason: string };

/**
 * Audience & classification filter applied before appending to `runtime_decisions` (CLO-1368 I8).
 * Fails closed on unknown audiences, secret/customer-data markers, or malformed inbound fields.
 */
export function filterRuntimeDecisionForAudience(
  record: RuntimeDecisionRecord,
  context: RuntimeDecisionAudienceContext = {},
): RuntimeDecisionFilterResult {
  if (context.containsSecretOrCustomerData === true) {
    return { allowed: false, reason: "contains_secret_or_customer_data" };
  }
  if (
    context.audience !== undefined &&
    context.audience !== null &&
    !KNOWN_COMPANY_AUDIENCES.has(context.audience)
  ) {
    return { allowed: false, reason: "unclassifiable_audience" };
  }
  if (record.kind === "inbound") {
    if (!(INBOUND_EVENT_KINDS as readonly string[]).includes(record.eventKind)) {
      return { allowed: false, reason: "unclassifiable_event_kind" };
    }
  } else if (record.eventKind !== null || record.recipientFounderMission !== null) {
    return { allowed: false, reason: "placement_record_has_inbound_fields" };
  }
  const boundedReason = record.reason.trim();
  if (boundedReason.length === 0 || boundedReason.length > 512) {
    return { allowed: false, reason: "unbounded_reason" };
  }
  if (SENSITIVE_CONTENT_PATTERNS.some((pattern) => pattern.test(boundedReason))) {
    return { allowed: false, reason: "sensitive_pattern_in_reason" };
  }
  return {
    allowed: true,
    record:
      record.kind === "inbound"
        ? { ...record, reason: boundedReason }
        : { ...record, reason: boundedReason },
  };
}

/** Deterministic SHA-256 hex digest of structured admission inputs (never raw message text). */
export function computeRuntimeDecisionInputDigest(
  input: Readonly<Record<string, unknown>>,
): string {
  const canonicalKeys = Object.keys(input).sort();
  const normalized: Record<string, unknown> = {};
  for (const key of canonicalKeys) {
    const value = input[key];
    if (value !== undefined) normalized[key] = value;
  }
  const bytes = sha256(new TextEncoder().encode(JSON.stringify(normalized)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
