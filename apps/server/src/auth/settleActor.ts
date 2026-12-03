import type { OrchestrationV2CommandActor, OrchestrationV2MessageSentBy } from "@t3tools/contracts";

const PERSON_DEVICES = new Set(["desktop", "mobile", "tablet"]);

/**
 * Settles as a founder only from a person's device type; an unknown or failed sender read settles
 * as an agent, so a founder's inbox refuses it. Under `requireFounderIdentity` the session must
 * also be enrolled: an assigned founder or the desktop app's own bootstrap session.
 */
export const settleActorOf = (
  sentBy: OrchestrationV2MessageSentBy,
  sessionSubject: string,
  requireFounderIdentity: boolean,
): OrchestrationV2CommandActor => ({
  kind:
    PERSON_DEVICES.has(sentBy.deviceType) &&
    (!requireFounderIdentity || sentBy.founder !== null || sessionSubject === "desktop-bootstrap")
      ? "founder"
      : "agent",
  founder: sentBy.founder,
  sessionId: sentBy.sessionId,
  ...(sentBy.device === "" ? {} : { client: sentBy.device }),
});
