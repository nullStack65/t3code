import type { OrchestrationV2CommandActor, OrchestrationV2MessageSentBy } from "@t3tools/contracts";

const PERSON_DEVICES = new Set(["desktop", "mobile", "tablet"]);

/**
 * Settles as a founder only with positive evidence of a person: a person's device type and either
 * an assigned founder or the desktop app's own bootstrap session. Anything else, an unknown or
 * failed sender read included, settles as an agent, so a founder's inbox refuses it.
 */
export const settleActorOf = (
  sentBy: OrchestrationV2MessageSentBy,
  sessionSubject: string,
): OrchestrationV2CommandActor => ({
  kind:
    PERSON_DEVICES.has(sentBy.deviceType) &&
    (sentBy.founder !== null || sessionSubject === "desktop-bootstrap")
      ? "founder"
      : "agent",
  founder: sentBy.founder,
  sessionId: sentBy.sessionId,
  ...(sentBy.device === "" ? {} : { client: sentBy.device }),
});
