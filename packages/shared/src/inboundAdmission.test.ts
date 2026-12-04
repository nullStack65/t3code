import { describe, expect, it } from "@effect/vitest";

import {
  admitInbound,
  computeRuntimeDecisionInputDigest,
  filterRuntimeDecisionForAudience,
  isInReportsToChain,
  normalizeSeatRoleKey,
  type InboundEvent,
  type InboundRecipient,
  type InboundSenderRelation,
} from "./inboundAdmission.ts";

describe("admitInbound (M0 Inbound Cap v0)", () => {
  describe("M0 exact check 1: Factory hijack sequence yields 0 turns", () => {
    const factoryThread: InboundRecipient = {
      kind: "founder_mission",
      founderMission: true,
    };

    const ctoSends: ReadonlyArray<{
      readonly at: string;
      readonly event: InboundEvent;
      readonly sender: InboundSenderRelation;
    }> = [
      {
        at: "2026-12-01T21:34:05Z",
        sender: "peer",
        event: {
          kind: "status",
          itemKey: "pr:home:1681",
          requestedClass: "next_turn",
        },
      },
      {
        at: "2026-12-01T21:45:29Z",
        sender: "peer",
        event: {
          kind: "status",
          itemKey: "pr:home:1681",
          requestedClass: "when_idle",
        },
      },
      {
        at: "2026-12-01T22:11:32Z",
        sender: "peer",
        event: {
          kind: "status",
          itemKey: "pr:home:1681",
          requestedClass: "steer_at_tool_boundary",
        },
      },
    ];

    it("caps all three CTO sends to the Software Factory founder thread at digest with 0 turns", () => {
      const results = ctoSends.map(({ event, sender }) =>
        admitInbound(event, sender, factoryThread),
      );

      expect(results.filter((result) => result.wakesThread)).toHaveLength(0);
      for (const result of results) {
        expect(result.deliverAs).toBe("digest");
        expect(result.capped).toBe(true);
        expect(result.coalesceKey).toBe("status:pr:home:1681");
        expect(result.reason).toContain("founder mission");
        expect(result.reason).toContain("status");
      }
    });

    it("also yields 0 turns for foreign PR events and manager handoffs on a founder-mission thread", () => {
      const foreignPr = admitInbound(
        {
          kind: "pr_actionable",
          itemKey: "pr:home:1681",
          requestedClass: "next_turn",
          authenticatedSystem: true,
          prCovered: false,
        },
        "system",
        factoryThread,
      );
      expect(foreignPr.wakesThread).toBe(false);
      expect(foreignPr.deliverAs).toBe("log_only");

      const managerHandoff = admitInbound(
        { kind: "handoff", requestedClass: "steer_at_tool_boundary" },
        "chain",
        factoryThread,
      );
      expect(managerHandoff.wakesThread).toBe(false);
      expect(managerHandoff.deliverAs).toBe("digest");
      expect(managerHandoff.capped).toBe(true);
    });

    it("still wakes a founder-mission thread for the founder, its own children, and its own PR", () => {
      expect(
        admitInbound(
          { kind: "founder_message", requestedClass: "steer_at_tool_boundary" },
          "founder",
          factoryThread,
        ),
      ).toMatchObject({
        deliverAs: "steer_at_tool_boundary",
        wakesThread: true,
        capped: false,
      });

      expect(
        admitInbound({ kind: "child_result", requestedClass: "next_turn" }, "child", factoryThread),
      ).toMatchObject({
        deliverAs: "next_turn",
        wakesThread: true,
        capped: false,
      });

      expect(
        admitInbound(
          {
            kind: "pr_actionable",
            itemKey: "pr:home:2001",
            requestedClass: "next_turn",
            authenticatedSystem: true,
            prCovered: true,
          },
          "system",
          factoryThread,
        ),
      ).toMatchObject({
        deliverAs: "next_turn",
        wakesThread: true,
        capped: false,
        coalesceKey: "pr:pr:home:2001",
      });
    });
  });

  describe("M0 exact check 1: Product Designer run 481 covered vs uncovered/routine PR watches", () => {
    const productDesignerSeat: InboundRecipient = {
      kind: "seat",
      profile: "product-designer",
      founderMission: false,
    };

    it("wakes the seat on an authenticated covered pr_actionable watch event", () => {
      const result = admitInbound(
        {
          kind: "pr_actionable",
          itemKey: "pr:product:481",
          requestedClass: "next_turn",
          authenticatedSystem: true,
          prCovered: true,
        },
        "system",
        productDesignerSeat,
      );

      expect(result.wakesThread).toBe(true);
      expect(result.deliverAs).toBe("next_turn");
      expect(result.capped).toBe(false);
    });

    it("yields 0 turns for an uncovered pr_actionable event and for pr_routine on its own PR", () => {
      const uncovered = admitInbound(
        {
          kind: "pr_actionable",
          itemKey: "pr:product:999",
          requestedClass: "next_turn",
          authenticatedSystem: true,
          prCovered: false,
        },
        "system",
        productDesignerSeat,
      );
      expect(uncovered.wakesThread).toBe(false);
      expect(uncovered.deliverAs).toBe("log_only");

      const routineOnOwnPr = admitInbound(
        {
          kind: "pr_routine",
          itemKey: "pr:product:481",
          requestedClass: "next_turn",
          authenticatedSystem: true,
          prCovered: true,
        },
        "system",
        productDesignerSeat,
      );
      expect(routineOnOwnPr.wakesThread).toBe(false);
      expect(routineOnOwnPr.deliverAs).toBe("log_only");

      const unauthenticated = admitInbound(
        {
          kind: "pr_actionable",
          itemKey: "pr:product:481",
          requestedClass: "next_turn",
          authenticatedSystem: false,
          prCovered: true,
        },
        "system",
        productDesignerSeat,
      );
      expect(unauthenticated.wakesThread).toBe(false);
      expect(unauthenticated.deliverAs).toBe("log_only");

      const spoofedByPeer = admitInbound(
        {
          kind: "pr_actionable",
          itemKey: "pr:product:481",
          requestedClass: "next_turn",
          authenticatedSystem: true,
          prCovered: true,
        },
        "peer",
        productDesignerSeat,
      );
      expect(spoofedByPeer.wakesThread).toBe(false);
      expect(spoofedByPeer.deliverAs).toBe("digest");
    });
  });

  describe("M0 exact check 1: chain send to idle seat yields a turn", () => {
    const platformSeat: InboundRecipient = {
      kind: "seat",
      profile: "platform-cto",
      founderMission: false,
    };

    it("allows a reportsTo chain handoff to wake an idle seat", () => {
      const result = admitInbound(
        { kind: "handoff", requestedClass: "next_turn" },
        "chain",
        platformSeat,
      );
      expect(result.wakesThread).toBe(true);
      expect(result.deliverAs).toBe("next_turn");
      expect(result.capped).toBe(false);
    });

    it("caps peer sends and even chain status messages at digest", () => {
      const peerHandoff = admitInbound(
        { kind: "handoff", requestedClass: "next_turn" },
        "peer",
        platformSeat,
      );
      expect(peerHandoff.wakesThread).toBe(false);
      expect(peerHandoff.deliverAs).toBe("digest");
      expect(peerHandoff.capped).toBe(true);

      const chainStatus = admitInbound(
        { kind: "status", requestedClass: "next_turn" },
        "chain",
        platformSeat,
      );
      expect(chainStatus.wakesThread).toBe(false);
      expect(chainStatus.deliverAs).toBe("digest");
      expect(chainStatus.capped).toBe(true);
    });

    it("never upgrades a sender who already requested digest", () => {
      const quietChain = admitInbound(
        { kind: "handoff", requestedClass: "digest" },
        "chain",
        platformSeat,
      );
      expect(quietChain.deliverAs).toBe("digest");
      expect(quietChain.wakesThread).toBe(false);
      expect(quietChain.capped).toBe(false);
    });
  });
});

describe("reportsTo chain resolution", () => {
  it("resolves direct and transitive standing seat managers", () => {
    expect(normalizeSeatRoleKey("Platform")).toBe("platform-cto");
    expect(normalizeSeatRoleKey("Gardening")).toBe("gardening");
    expect(isInReportsToChain("CTO", "Platform")).toBe(true);
    expect(isInReportsToChain("CEO", "Platform")).toBe(true);
    expect(isInReportsToChain("CTO", "Gardening")).toBe(true);
    expect(isInReportsToChain("CEO", "Gardening")).toBe(true);
    expect(isInReportsToChain("CEO", "CTO")).toBe(true);
    expect(isInReportsToChain("Product / Site", "Product Designer")).toBe(true);
    expect(isInReportsToChain("CEO", "Product Designer")).toBe(true);
  });

  it("rejects peers, subordinates, self, and cyclic maps", () => {
    expect(isInReportsToChain("Platform", "CTO")).toBe(false);
    expect(isInReportsToChain("Gardening", "CTO")).toBe(false);
    expect(isInReportsToChain("CoS", "CTO")).toBe(false);
    expect(isInReportsToChain("Ops Bus", "CTO")).toBe(false);
    expect(isInReportsToChain("CTO", "CTO")).toBe(false);
    expect(isInReportsToChain("a", "b", { a: "b", b: "a" })).toBe(true);
    expect(isInReportsToChain("c", "b", { a: "b", b: "a" })).toBe(false);
  });
});

describe("runtime decision audience filter and digest", () => {
  const baseInbound = {
    at: "2026-12-04T04:00:00.000Z",
    env: "env-1",
    thread: "thread-1",
    kind: "inbound" as const,
    eventKind: "status" as const,
    recipientFounderMission: true,
    inputDigest: computeRuntimeDecisionInputDigest({ b: 2, a: 1 }),
    decision: "digest" as const,
    reason: "recipient holds a founder mission; status never starts a turn",
    enforced: true,
  };

  it("allows known company audiences including both founders and agent-only", () => {
    for (const audience of ["kameron", "jeff", "shared", "agent-only", null, undefined] as const) {
      expect(filterRuntimeDecisionForAudience(baseInbound, { audience }).allowed).toBe(true);
    }
  });

  it("fails closed on unknown audiences, secret markers, and malformed placement rows", () => {
    expect(
      filterRuntimeDecisionForAudience(baseInbound, { audience: "external-customer" }),
    ).toEqual({
      allowed: false,
      reason: "unclassifiable_audience",
    });

    expect(
      filterRuntimeDecisionForAudience(baseInbound, {
        audience: "shared",
        containsSecretOrCustomerData: true,
      }),
    ).toEqual({
      allowed: false,
      reason: "contains_secret_or_customer_data",
    });

    expect(
      filterRuntimeDecisionForAudience({
        ...baseInbound,
        reason: "leaked Bearer abcdefghijklmnop12345",
      }),
    ).toEqual({
      allowed: false,
      reason: "sensitive_pattern_in_reason",
    });

    expect(
      filterRuntimeDecisionForAudience({
        ...baseInbound,
        kind: "placement",
        eventKind: null,
        recipientFounderMission: null,
        decision: "placed:r720",
        reason: "auto placed on headless executor",
      }).allowed,
    ).toBe(true);
  });

  it("produces deterministic SHA-256 hex digests independent of key order", () => {
    const d1 = computeRuntimeDecisionInputDigest({ a: 1, b: "two" });
    const d2 = computeRuntimeDecisionInputDigest({ b: "two", a: 1 });
    expect(d1).toBe(d2);
    expect(d1).toMatch(/^[0-9a-f]{64}$/);
  });
});
