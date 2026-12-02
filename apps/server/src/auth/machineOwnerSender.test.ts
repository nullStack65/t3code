import type { AuthSessionId, OrchestrationV2MessageSentBy } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { withMachineOwner } from "./machineOwnerSender.ts";

const desktop: OrchestrationV2MessageSentBy = {
  sessionId: "session-desktop" as AuthSessionId,
  device: "T3 Code Desktop",
  deviceType: "desktop",
  founder: null,
};

describe("withMachineOwner", () => {
  it("names the machine owner on the desktop app's own session", () => {
    expect(withMachineOwner(desktop, "desktop-bootstrap", "kameron").founder).toBe("kameron");
  });

  it("keeps a founder another client assigned", () => {
    expect(
      withMachineOwner({ ...desktop, founder: "jeff" }, "desktop-bootstrap", "kameron").founder,
    ).toBe("jeff");
  });

  it("leaves a paired client unnamed rather than guessing who holds it", () => {
    expect(withMachineOwner(desktop, "one-time-token", "kameron").founder).toBeNull();
  });

  it("leaves the session unnamed when the machine has no owner", () => {
    expect(withMachineOwner(desktop, "desktop-bootstrap", null).founder).toBeNull();
  });

  it("never names a bot", () => {
    expect(
      withMachineOwner({ ...desktop, deviceType: "bot" }, "desktop-bootstrap", "kameron").founder,
    ).toBeNull();
  });
});
