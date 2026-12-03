import type { OrchestrationV2CommandActor, OrchestrationV2MessageSentBy } from "@t3tools/contracts";

/** A person's client session settles as a founder; a bot's session settles as an agent. */
export const settleActorOf = (
  sentBy: OrchestrationV2MessageSentBy,
): OrchestrationV2CommandActor => ({
  kind: sentBy.deviceType === "bot" ? "agent" : "founder",
  founder: sentBy.founder,
  sessionId: sentBy.sessionId,
  ...(sentBy.device === "" ? {} : { client: sentBy.device }),
});
