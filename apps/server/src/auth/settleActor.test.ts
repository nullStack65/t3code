import { AuthSessionId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { settleActorOf } from "./settleActor.ts";

const sessionId = AuthSessionId.make("settle-actor-session");

describe("settleActorOf", () => {
  it("names a person's client session as its founder", () => {
    expect(
      settleActorOf({ sessionId, device: "Laptop", deviceType: "desktop", founder: "kameron" }),
    ).toEqual({ kind: "founder", founder: "kameron", sessionId, client: "Laptop" });
  });

  it("names a bot's session as an agent, so a founder's inbox refuses its settle", () => {
    expect(settleActorOf({ sessionId, device: "", deviceType: "bot", founder: null })).toEqual({
      kind: "agent",
      founder: null,
      sessionId,
    });
  });
});
