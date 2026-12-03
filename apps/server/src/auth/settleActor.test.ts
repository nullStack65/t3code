import { AuthSessionId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { settleActorOf } from "./settleActor.ts";

const sessionId = AuthSessionId.make("settle-actor-session");

describe("settleActorOf", () => {
  it("names a person's assigned client session as its founder", () => {
    expect(
      settleActorOf(
        { sessionId, device: "Laptop", deviceType: "desktop", founder: "kameron" },
        "paired-client",
      ),
    ).toEqual({ kind: "founder", founder: "kameron", sessionId, client: "Laptop" });
  });

  it("names the desktop app's own bootstrap session a founder before an owner is set", () => {
    expect(
      settleActorOf(
        { sessionId, device: "", deviceType: "desktop", founder: null },
        "desktop-bootstrap",
      ).kind,
    ).toBe("founder");
  });

  it("names a bot's session as an agent, so a founder's inbox refuses its settle", () => {
    expect(
      settleActorOf({ sessionId, device: "", deviceType: "bot", founder: null }, "bot"),
    ).toEqual({ kind: "agent", founder: null, sessionId });
  });

  it("names an unknown or failed sender read an agent", () => {
    expect(
      settleActorOf({ sessionId, device: "", deviceType: "unknown", founder: null }, "x").kind,
    ).toBe("agent");
    expect(
      settleActorOf(
        { sessionId, device: "", deviceType: "unknown", founder: "kameron" },
        "desktop-bootstrap",
      ).kind,
    ).toBe("agent");
  });

  it("names an unassigned paired browser session an agent", () => {
    expect(
      settleActorOf(
        { sessionId, device: "Chrome", deviceType: "desktop", founder: null },
        "paired-client",
      ).kind,
    ).toBe("agent");
  });
});
