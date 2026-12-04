import { AuthSessionId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { settleActorOf } from "./settleActor.ts";

const sessionId = AuthSessionId.make("settle-actor-session");
const pairedBrowser = {
  sessionId,
  device: "Chrome",
  deviceType: "desktop",
  founder: null,
} as const;

describe("settleActorOf", () => {
  it("names a person's assigned client session as its founder", () => {
    expect(
      settleActorOf(
        { sessionId, device: "Laptop", deviceType: "desktop", founder: "kameron" },
        "one-time-token",
        true,
      ),
    ).toEqual({ kind: "founder", founder: "kameron", sessionId, client: "Laptop" });
  });

  it("names the desktop app's own bootstrap session a founder before an owner is set", () => {
    expect(
      settleActorOf(
        { sessionId, device: "", deviceType: "desktop", founder: null },
        "desktop-bootstrap",
        true,
      ).kind,
    ).toBe("founder");
  });

  it("names a bot's session as an agent, so a founder's inbox refuses its settle", () => {
    expect(
      settleActorOf({ sessionId, device: "", deviceType: "bot", founder: null }, "bot", false),
    ).toEqual({ kind: "agent", founder: null, sessionId });
  });

  it("names an unknown or failed sender read an agent", () => {
    expect(
      settleActorOf({ sessionId, device: "", deviceType: "unknown", founder: null }, "x", false)
        .kind,
    ).toBe("agent");
    expect(
      settleActorOf(
        { sessionId, device: "", deviceType: "unknown", founder: "kameron" },
        "desktop-bootstrap",
        false,
      ).kind,
    ).toBe("agent");
  });

  it("names an unassigned paired person session a founder unless founder identity is required", () => {
    expect(settleActorOf(pairedBrowser, "one-time-token", false).kind).toBe("founder");
    expect(settleActorOf(pairedBrowser, "one-time-token", true).kind).toBe("agent");
  });
});
