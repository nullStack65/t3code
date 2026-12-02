import type { Founder, OrchestrationV2MessageSentBy } from "@t3tools/contracts";

/**
 * The desktop app's own bootstrap session is the person at this machine, so it takes the
 * admin-set machine owner. Every launch mints a fresh session, so an assignment cannot stick.
 * An explicit assignment wins; paired clients and bots stay as assigned.
 */
export const withMachineOwner = (
  sentBy: OrchestrationV2MessageSentBy,
  sessionSubject: string,
  ownerFounder: Founder | null,
): OrchestrationV2MessageSentBy =>
  sentBy.founder === null &&
  ownerFounder !== null &&
  sessionSubject === "desktop-bootstrap" &&
  sentBy.deviceType !== "bot"
    ? { ...sentBy, founder: ownerFounder }
    : sentBy;
