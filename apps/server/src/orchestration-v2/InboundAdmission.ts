import {
  isStandingThreadRoot,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2DeliveryClass,
  type OrchestrationV2Notification,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { normalizeThreadPullRequestKey } from "../sourceControl/threadPullRequests.ts";
import {
  admitInbound,
  computeRuntimeDecisionInputDigest,
  isInReportsToChain,
  normalizeSeatRoleKey,
  type InboundAdmissionResult,
  type InboundEvent,
  type InboundEventKind,
  type InboundRecipient,
  type InboundSenderRelation,
  type RuntimeDecisionAudienceContext,
  type RuntimeDecisionRecord,
} from "@t3tools/shared/inboundAdmission";

export type MessageDispatchCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" }
>;

export interface PlannedInboundDecision {
  readonly admission: InboundAdmissionResult;
  readonly enforced: boolean;
  readonly record: Extract<RuntimeDecisionRecord, { readonly kind: "inbound" }>;
  readonly audienceContext: RuntimeDecisionAudienceContext;
}

export interface OrchestratorV2InboundAdmissionOutcome {
  readonly deliverAs: InboundAdmissionResult["deliverAs"];
  readonly requestedAs: OrchestrationV2DeliveryClass;
  readonly capped: boolean;
  readonly wakesThread: boolean;
  readonly enforced: boolean;
  readonly reason: string;
}

export function isInternalDispatchCommand(command: MessageDispatchCommand): boolean {
  return (
    command.humanNote === true ||
    command.creationSource === "provider" ||
    command.commandId.startsWith("provider-continuation:") ||
    command.idleCompaction !== undefined ||
    command.restartContinuationOfRunId !== undefined ||
    command.usageLimitContinuationOfRunId !== undefined ||
    command.manualContinuationOfRunId !== undefined ||
    command.providerFailover !== undefined ||
    command.steerFollowUpOfRunId !== undefined ||
    (command.senderThreadId !== undefined && command.senderThreadId === command.threadId)
  );
}

function classifyInboundRecipient(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
): InboundRecipient {
  const { thread, messages } = projection;
  if (isStandingThreadRoot(thread)) {
    const profile = normalizeSeatRoleKey(thread.standing?.name) ?? undefined;
    return {
      kind: "seat",
      ...(profile === undefined ? {} : { profile }),
      founderMission: false,
    };
  }
  if (thread.lineage.parentThreadId !== null || thread.delegatedFrom !== undefined) {
    return { kind: "worker", founderMission: false };
  }
  const active = thread.settledOverride !== "settled" && thread.archivedAt === null;
  const audience = thread.inbox?.audience;
  const humanAudience = audience === "kameron" || audience === "jeff" || audience === "shared";
  const founderOrigin =
    thread.createdBy === "user" ||
    thread.inbox?.origin?.kind === "human" ||
    (humanAudience &&
      messages.some((message) => message.role === "user" && message.createdBy === "user"));
  if (active && founderOrigin) {
    return { kind: "founder_mission", founderMission: true };
  }
  return { kind: "ordinary", founderMission: false };
}

const ACTIONABLE_PR_SUMMARY_RE =
  /\b(merged|closed|changes requested|comments?|conflict|rebase|failed|failing|removed from merge queue|stopped watching|no observed progress|await(?:ing)? approval)\b/i;

function isPullRequestMonitorNotification(command: MessageDispatchCommand): boolean {
  if (command.notification?.source.kind !== "monitor") return false;
  return (
    command.notification.source.pullRequest !== undefined ||
    (command.notification.source.otherPullRequests?.length ?? 0) > 0 ||
    command.messageId.startsWith("message:pr-watch:")
  );
}

function classifyMonitorPullRequestEvent(
  notification: OrchestrationV2Notification,
): "pr_actionable" | "pr_routine" {
  if (notification.outcome === "failed") return "pr_actionable";
  if (ACTIONABLE_PR_SUMMARY_RE.test(notification.summary)) return "pr_actionable";
  return "pr_routine";
}

function threadPullRequestKey(pr: {
  readonly host?: string | undefined;
  readonly repository: string;
  readonly number: number;
  readonly url?: string | undefined;
}): string {
  const normalized = normalizeThreadPullRequestKey({
    host: pr.host ?? "github.com",
    repository: pr.repository,
    number: pr.number,
    ...(pr.url === undefined ? {} : { url: pr.url }),
  });
  return `${normalized.host}:${normalized.repository.toLowerCase()}#${normalized.number}`;
}

function isPullRequestCoveredByThread(
  thread: Pick<
    OrchestrationV2AppThread,
    "pullRequests" | "linkedPullRequest" | "branchPullRequest"
  >,
  source: Extract<OrchestrationV2Notification["source"], { readonly kind: "monitor" }>,
  founderMission: boolean,
): boolean {
  const stamps = [
    ...(source.pullRequest === undefined ? [] : [source.pullRequest]),
    ...(source.otherPullRequests ?? []),
  ];
  if (stamps.length === 0) return false;

  const linksByKey = new Map(
    (thread.pullRequests ?? []).map((link) => [threadPullRequestKey(link), link] as const),
  );
  const directKeys = new Set<string>();
  if (thread.linkedPullRequest != null) {
    directKeys.add(threadPullRequestKey(thread.linkedPullRequest));
  }
  if (thread.branchPullRequest != null) {
    directKeys.add(threadPullRequestKey(thread.branchPullRequest));
  }

  return stamps.every((stamp) => {
    const key = threadPullRequestKey(stamp);
    const link = linksByKey.get(key);
    if (founderMission) {
      return link !== undefined || directKeys.has(key);
    }
    if (link === undefined) return false;
    return link.watch != null || stamp.watchEnded === true;
  });
}

function requestedClassOf(command: MessageDispatchCommand): OrchestrationV2DeliveryClass {
  if (command.delivery?.class !== undefined) return command.delivery.class;
  if (command.dispatchMode.type === "restart_active" || command.deliveryIntent === "restart") {
    return "interrupt";
  }
  if (command.dispatchMode.type === "steer_active" || command.deliveryIntent === "steer") {
    return "steer_at_tool_boundary";
  }
  return "next_turn";
}

type SenderThreadInfo = Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom" | "standing">;

function resolveCrossThreadSender(
  command: MessageDispatchCommand,
  thread: OrchestrationV2AppThread,
  recipient: InboundRecipient,
  senderShell: SenderThreadInfo | null,
): InboundSenderRelation {
  if (
    senderShell !== null &&
    (senderShell.lineage.parentThreadId === command.threadId ||
      senderShell.delegatedFrom?.threadId === command.threadId)
  ) {
    return "child";
  }
  if (
    command.senderThreadId !== undefined &&
    (thread.lineage.parentThreadId === command.senderThreadId ||
      thread.delegatedFrom?.threadId === command.senderThreadId)
  ) {
    return "delegator";
  }
  if (recipient.kind === "seat" && thread.standing != null) {
    const senderName = senderShell?.standing?.name ?? command.linkedSender?.title;
    if (isInReportsToChain(senderName, thread.standing.name)) {
      return "chain";
    }
  }
  return "peer";
}

function evaluateInboundDispatch(input: {
  readonly command: MessageDispatchCommand;
  readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">;
  readonly senderShell: SenderThreadInfo | null;
  readonly env: string;
  readonly at: string;
  readonly enforced: boolean;
}): PlannedInboundDecision {
  const { command, projection, senderShell, env, at, enforced } = input;
  const recipient = classifyInboundRecipient(projection);
  const requestedClass = requestedClassOf(command);
  const authenticatedSystem = command.creationSource === "server";

  let sender: InboundSenderRelation;
  let kind: InboundEventKind;
  let prCovered: boolean | undefined;
  let itemKey: string | undefined;

  if (
    command.createdBy === "user" &&
    command.scheduledTaskId === undefined &&
    command.notification === undefined &&
    command.delegatedCompletion === undefined
  ) {
    sender = "founder";
    kind = command.inboundEventKind ?? "founder_message";
  } else if (
    command.delegatedCompletion !== undefined ||
    command.notification?.source.kind === "delegated_task" ||
    command.notification?.source.kind === "subagent" ||
    command.notification?.source.kind === "command" ||
    command.notification?.source.kind === "background_task" ||
    (command.notification?.source.kind === "monitor" && !isPullRequestMonitorNotification(command))
  ) {
    sender = "child";
    kind = command.inboundEventKind ?? "child_result";
  } else if (command.notification?.source.kind === "monitor") {
    sender = "system";
    kind = command.inboundEventKind ?? classifyMonitorPullRequestEvent(command.notification);
    prCovered = isPullRequestCoveredByThread(
      projection.thread,
      command.notification.source,
      recipient.founderMission,
    );
    const pr = command.notification.source.pullRequest;
    if (pr !== undefined) {
      itemKey = `pr:${pr.repository}#${pr.number}`;
    }
  } else if (command.notification !== undefined) {
    sender = "system";
    kind =
      command.inboundEventKind ??
      (command.messageId.startsWith("message:delegation-nudge:")
        ? "system_nudge"
        : command.delivery?.category === "fyi"
          ? "status"
          : "alert");
  } else if (command.scheduledTaskId !== undefined) {
    sender = "system";
    kind = command.inboundEventKind ?? "schedule";
  } else {
    sender = resolveCrossThreadSender(command, projection.thread, recipient, senderShell);
    if (command.inboundEventKind !== undefined) {
      kind = command.inboundEventKind;
    } else if (sender === "child") {
      kind = "child_result";
    } else if (sender === "chain" || sender === "delegator") {
      kind =
        command.delivery?.category === "fyi" && command.delivery.class === "digest"
          ? "status"
          : "handoff";
    } else {
      kind = "status";
    }
  }

  const event: InboundEvent = {
    kind,
    requestedClass,
    ...(command.delivery?.coalesceKey === undefined
      ? {}
      : { coalesceKey: command.delivery.coalesceKey }),
    ...(itemKey === undefined ? {} : { itemKey }),
    ...(sender === "system" ? { authenticatedSystem } : {}),
    ...(prCovered === undefined ? {} : { prCovered }),
  };

  const admission = admitInbound(event, sender, recipient);
  const inputDigest = computeRuntimeDecisionInputDigest({
    commandId: command.commandId,
    threadId: command.threadId,
    messageId: command.messageId,
    sender,
    senderThreadId: command.senderThreadId ?? command.linkedSender?.threadId ?? null,
    eventKind: kind,
    requestedClass,
    recipientKind: recipient.kind ?? "ordinary",
    recipientProfile: recipient.profile ?? null,
    recipientFounderMission: recipient.founderMission,
    authenticatedSystem: sender === "system" ? authenticatedSystem : null,
    prCovered: prCovered ?? null,
    itemKey: itemKey ?? null,
  });

  return {
    admission,
    enforced,
    record: {
      at,
      env,
      thread: command.threadId,
      kind: "inbound",
      eventKind: kind,
      recipientFounderMission: recipient.founderMission,
      inputDigest,
      decision: admission.deliverAs,
      reason: admission.reason,
      enforced,
    },
    audienceContext: {
      audience: projection.thread.inbox?.audience ?? null,
    },
  };
}

export function evaluateInboundDispatchSafe(
  input: Parameters<typeof evaluateInboundDispatch>[0],
):
  | { readonly ok: true; readonly planned: PlannedInboundDecision }
  | { readonly ok: false; readonly cause: unknown; readonly planned: PlannedInboundDecision } {
  try {
    return { ok: true, planned: evaluateInboundDispatch(input) };
  } catch (cause) {
    return {
      ok: false,
      cause,
      planned: {
        admission: {
          deliverAs: "digest",
          requestedAs: input.command.delivery?.class ?? "next_turn",
          capped: true,
          wakesThread: false,
          reason: "inbound admission failed; defaulted to digest",
        },
        enforced: input.enforced,
        record: {
          at: input.at,
          env: input.env,
          thread: input.command.threadId,
          kind: "inbound",
          eventKind: input.command.inboundEventKind ?? "status",
          recipientFounderMission: false,
          inputDigest: "error",
          decision: "digest",
          reason: "inbound admission failed; defaulted to digest",
          enforced: input.enforced,
        },
        audienceContext: { audience: input.projection.thread.inbox?.audience ?? null },
      },
    };
  }
}

export function applyInboundAdmissionToCommand(
  command: MessageDispatchCommand,
  admission: InboundAdmissionResult,
): MessageDispatchCommand {
  if (!admission.capped || admission.deliverAs === "log_only") {
    return command;
  }
  const delivery = {
    ...command.delivery,
    class: admission.deliverAs,
    ...(command.delivery?.coalesceKey === undefined && admission.coalesceKey !== undefined
      ? { coalesceKey: admission.coalesceKey }
      : {}),
  };
  const { deliveryIntent: _droppedIntent, ...withoutIntent } = command;
  const dispatchMode =
    admission.deliverAs === "digest" ||
    admission.deliverAs === "next_turn" ||
    admission.deliverAs === "when_idle"
      ? ({ type: "queue_after_active" } as const)
      : admission.deliverAs === "steer_at_tool_boundary" &&
          command.dispatchMode.type === "restart_active"
        ? ({ type: "steer_active", targetRunId: command.dispatchMode.targetRunId } as const)
        : command.dispatchMode;
  return {
    ...withoutIntent,
    delivery,
    dispatchMode,
  };
}

export function toInboundAdmissionOutcome(
  planned: PlannedInboundDecision,
): OrchestratorV2InboundAdmissionOutcome {
  return {
    deliverAs: planned.admission.deliverAs,
    requestedAs: planned.admission.requestedAs,
    capped: planned.admission.capped,
    wakesThread: planned.admission.wakesThread,
    enforced: planned.enforced,
    reason: planned.admission.reason,
  };
}
