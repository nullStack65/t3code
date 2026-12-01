import { describe, expect, it } from "vite-plus/test";

import { mentionedFounders, resolveBotAttention } from "./botAttention.ts";
import { makeThreadInbox, type ThreadInbox } from "./threadInbox.ts";

const bot = { kind: "agent", id: "lead" } as const;

const inbox = (patch: Partial<ThreadInbox> = {}): ThreadInbox => ({
  ...makeThreadInbox({ actor: bot }),
  ...patch,
});

const shared = () => inbox({ audience: "shared", attentionKind: "FYI", reason: "fyi" });

const ask = (founder: "kameron" | "jeff") => ({
  founder,
  kind: "decision" as const,
  question: "Ship it?",
  requestedAt: "2026-11-20T00:00:00.000Z",
});

describe("mentionedFounders", () => {
  it("names only a whole founder mention", () => {
    expect(mentionedFounders("loop in @Jeff and @kameron")).toEqual(["kameron", "jeff"]);
    expect(mentionedFounders("mail @jefferson about it")).toEqual([]);
    expect(mentionedFounders("@Jeff's draft")).toEqual(["jeff"]);
    expect(mentionedFounders(null)).toEqual([]);
  });

  it("ignores names in code, emails and quoted logs, but not a ping beside them", () => {
    expect(mentionedFounders("run `git log @kameron` now")).toEqual([]);
    expect(mentionedFounders("```\nnotify @jeff\n```")).toEqual([]);
    expect(mentionedFounders("```\nnotify @jeff")).toEqual([]);
    expect(mentionedFounders("mail kameron.smith@closura.ai or ops@jeff.example")).toEqual([]);
    expect(mentionedFounders("> @kameron said ship\n  > @jeff too")).toEqual([]);
    expect(mentionedFounders("```\n@kameron\n```\nplease review @Jeff")).toEqual(["jeff"]);
    expect(mentionedFounders("> log @kameron\n`x`\n@kameron decide?")).toEqual(["kameron"]);
  });

  it("reads multi-backtick code spans as one span and ignores unmatched runs", () => {
    expect(mentionedFounders("run ``@kameron`` now")).toEqual([]);
    expect(mentionedFounders("run ``use `x` @jeff`` now")).toEqual([]);
    expect(mentionedFounders("```@kameron``` is code")).toEqual([]);
    expect(mentionedFounders("`` ``\n@jeff look")).toEqual(["jeff"]);
    expect(mentionedFounders("an empty `` pair, @kameron?")).toEqual(["kameron"]);
    expect(mentionedFounders("``a`` `b` @jeff")).toEqual(["jeff"]);
    expect(mentionedFounders("``a ` b`` @kameron")).toEqual(["kameron"]);
  });

  it("closes a fence only on at least as many fence characters and no trailing text", () => {
    // A single-line triple-backtick span must not swallow the lines after it.
    expect(mentionedFounders("```@kameron```\nping @jeff")).toEqual(["jeff"]);
    // A longer fence is not closed by a shorter one, so the ping inside stays code.
    expect(mentionedFounders("````\n```\n@kameron\n```\n````\n@jeff")).toEqual(["jeff"]);
    expect(mentionedFounders("~~~~\n~~~\n@kameron\n~~~~\nping @jeff")).toEqual(["jeff"]);
    // Longer closers and trailing whitespace close; trailing text does not.
    expect(mentionedFounders("```\n@kameron\n`````  \n@jeff")).toEqual(["jeff"]);
    expect(mentionedFounders("```\n@kameron\n``` done\n@jeff\n```\nafter @kameron")).toEqual([
      "kameron",
    ]);
    // A tilde fence is not closed by backticks.
    expect(mentionedFounders("~~~\n@kameron\n```\n@jeff\n~~~\n@kameron")).toEqual(["kameron"]);
  });
});

describe("resolveBotAttention", () => {
  it("stays quiet for ordinary work, even when its attention is action", () => {
    expect(
      resolveBotAttention({
        inbox: inbox({ attentionKind: "action" }),
        viewingFounder: "kameron",
      }),
    ).toEqual({ kind: "quiet" });
    expect(resolveBotAttention({ inbox: null, viewingFounder: "jeff" })).toEqual({
      kind: "quiet",
    });
  });

  it("keeps FYI chatter quiet", () => {
    const shared = inbox({ audience: "shared", attentionKind: "FYI", reason: "fyi" });
    expect(resolveBotAttention({ inbox: shared, viewingFounder: "kameron" })).toEqual({
      kind: "quiet",
    });
    // Nobody is pinged when the viewer has no founder identity.
    expect(resolveBotAttention({ inbox: shared, viewingFounder: undefined })).toEqual({
      kind: "quiet",
    });
  });

  it("badges only an open decision or a founder mention", () => {
    expect(
      resolveBotAttention({
        inbox: inbox({ decisionRequest: ask("jeff") }),
        viewingFounder: "jeff",
      }).kind,
    ).toBe("badge");
    expect(
      resolveBotAttention({
        inbox: inbox({ decisionRequest: { ...ask("kameron"), kind: "approval" } }),
        viewingFounder: "kameron",
      }),
    ).toEqual({ kind: "badge", label: "Approval" });
    expect(
      resolveBotAttention({
        inbox: shared(),
        viewingFounder: "jeff",
        latestText: "please look @Jeff",
      }),
    ).toEqual({ kind: "badge", label: "Jeff" });
  });

  it("prioritizes a mention or a decision over ordinary FYI chatter", () => {
    const shared = inbox({ audience: "shared", attentionKind: "FYI", reason: "fyi" });
    expect(
      resolveBotAttention({ inbox: shared, viewingFounder: "kameron", latestText: "cc @Kameron" })
        .kind,
    ).toBe("badge");
    expect(
      resolveBotAttention({
        inbox: { ...shared, decisionRequest: ask("jeff") },
        viewingFounder: "jeff",
      }).kind,
    ).toBe("badge");
  });

  it("shows both founders' answers on a joint sign-off", () => {
    const signOff = [
      { founder: "jeff" as const, signed: false },
      { founder: "kameron" as const, signed: true },
    ];
    expect(
      resolveBotAttention({
        inbox: inbox({ decisionRequest: { ...ask("kameron"), signOff } }),
        viewingFounder: "jeff",
      }),
    ).toEqual({
      kind: "sign-off",
      founders: [
        { founder: "kameron", signed: true },
        { founder: "jeff", signed: false },
      ],
    });
  });

  it("badges names the shell already resolved, and not text it was not given", () => {
    expect(
      resolveBotAttention({
        inbox: shared(),
        viewingFounder: "jeff",
        mentioned: ["jeff"],
        latestText: "cc @Kameron",
      }),
    ).toEqual({ kind: "badge", label: "Jeff" });
    expect(
      resolveBotAttention({
        inbox: shared(),
        viewingFounder: "kameron",
        mentioned: [],
        latestText: "cc @Kameron",
      }),
    ).toEqual({ kind: "quiet" });
  });

  describe("a mention the viewing founder has read", () => {
    const mentioned = ["kameron" as const];
    const mentionedAt = "2026-11-30T12:00:00.000Z";

    it("badges an unread mention", () => {
      const lastVisitedAt = "2026-11-30T11:00:00.000Z";
      expect(
        resolveBotAttention({
          inbox: shared(),
          viewingFounder: "kameron",
          mentioned,
          mentionedAt,
          lastVisitedAt,
        }),
      ).toEqual({ kind: "badge", label: "Kameron" });
    });

    it("clears the pill once they have read past the message", () => {
      for (const lastVisitedAt of ["2026-11-30T12:00:00.000Z", "2026-11-30T12:05:00.000Z"]) {
        expect(
          resolveBotAttention({
            inbox: shared(),
            viewingFounder: "kameron",
            mentioned,
            mentionedAt,
            lastVisitedAt,
          }),
        ).toEqual({ kind: "quiet" });
      }
    });

    it("shows a fresh pill for a mention that arrives after the visit", () => {
      expect(
        resolveBotAttention({
          inbox: shared(),
          viewingFounder: "kameron",
          mentioned,
          mentionedAt: "2026-11-30T12:10:00.000Z",
          lastVisitedAt: "2026-11-30T12:05:00.000Z",
        }),
      ).toEqual({ kind: "badge", label: "Kameron" });
    });

    it("keeps the pill with no visit stamp or no message time", () => {
      expect(
        resolveBotAttention({ inbox: shared(), viewingFounder: "kameron", mentioned, mentionedAt }),
      ).toEqual({ kind: "badge", label: "Kameron" });
      expect(
        resolveBotAttention({
          inbox: shared(),
          viewingFounder: "kameron",
          mentioned,
          lastVisitedAt: "2026-12-01T00:00:00.000Z",
        }),
      ).toEqual({ kind: "badge", label: "Kameron" });
    });

    it("never clears an open decision, review, approval or sign-off by reading", () => {
      const lastVisitedAt = "2026-12-01T00:00:00.000Z";
      expect(
        resolveBotAttention({
          inbox: inbox({ decisionRequest: ask("kameron") }),
          viewingFounder: "kameron",
          mentioned,
          mentionedAt,
          lastVisitedAt,
        }),
      ).toEqual({ kind: "badge", label: "Decision" });
      expect(
        resolveBotAttention({
          inbox: inbox({
            decisionRequest: {
              ...ask("kameron"),
              signOff: [
                { founder: "jeff", signed: false },
                { founder: "kameron", signed: true },
              ],
            },
          }),
          viewingFounder: "kameron",
          mentioned,
          mentionedAt,
          lastVisitedAt,
        }).kind,
      ).toBe("sign-off");
    });

    it("keeps each founder's read separate on a shared thread", () => {
      const both = ["kameron" as const, "jeff" as const];
      // Kameron has read it; Jeff has not. Each is judged on their own cursor.
      expect(
        resolveBotAttention({
          inbox: shared(),
          viewingFounder: "kameron",
          mentioned: both,
          mentionedAt,
          lastVisitedAt: "2026-11-30T12:30:00.000Z",
        }).kind,
      ).toBe("quiet");
      expect(
        resolveBotAttention({
          inbox: shared(),
          viewingFounder: "jeff",
          mentioned: both,
          mentionedAt,
          lastVisitedAt: null,
        }),
      ).toEqual({ kind: "badge", label: "Jeff" });
    });
  });

  it("isolates names, audiences and per-founder mention times", () => {
    const times = { kameron: "2026-11-30T12:00:00.000Z", jeff: "2026-11-30T13:00:00.000Z" };
    const base = {
      inbox: shared(),
      mentioned: ["kameron", "jeff"] as const,
      mentionedAt: times.jeff,
      mentionedAtByFounder: times,
      lastVisitedAt: "2026-11-30T12:30:00.000Z",
    };
    expect(resolveBotAttention({ ...base, viewingFounder: "kameron" })).toEqual({ kind: "quiet" });
    expect(resolveBotAttention({ ...base, viewingFounder: "jeff" })).toEqual({
      kind: "badge",
      label: "Jeff",
    });
    expect(resolveBotAttention({ ...base, viewingFounder: undefined })).toEqual({ kind: "quiet" });
    expect(
      resolveBotAttention({
        ...base,
        inbox: inbox({ audience: "kameron" }),
        viewingFounder: "jeff",
      }),
    ).toEqual({ kind: "quiet" });
    expect(
      resolveBotAttention({ inbox: shared(), viewingFounder: "kameron", mentioned: ["jeff"] }),
    ).toEqual({ kind: "quiet" });
    expect(
      resolveBotAttention({ ...base, mentionedAtByFounder: {}, viewingFounder: "jeff" }),
    ).toEqual({ kind: "quiet" });
  });

  it("keeps a one-founder ask as a badge", () => {
    expect(
      resolveBotAttention({
        inbox: inbox({
          decisionRequest: { ...ask("kameron"), signOff: [{ founder: "kameron", signed: false }] },
        }),
        viewingFounder: "kameron",
      }).kind,
    ).toBe("badge");
  });

  describe("false founder pills", () => {
    const incidental = [
      "Kameron and Jeff were mentioned in the report",
      "see `@kameron` and `@jeff` in the config",
      "```\n@kameron @jeff\n```",
      "owner kameron.smith@closura.ai, cc jeff@closura.ai, ops@kameron.example",
      "> @kameron @jeff pinged earlier\nall green",
    ];

    it("never badges agent-only work on a name, even an explicit ping", () => {
      const agentOnly = inbox({ audience: "agent-only", attentionKind: "background" });
      for (const latestText of [...incidental, "@Kameron @Jeff please look"]) {
        expect(
          resolveBotAttention({ inbox: agentOnly, viewingFounder: "kameron", latestText }),
        ).toEqual({
          kind: "quiet",
        });
      }
      expect(
        resolveBotAttention({
          inbox: agentOnly,
          viewingFounder: "kameron",
          mentioned: ["kameron", "jeff"],
        }),
      ).toEqual({ kind: "quiet" });
    });

    it("still badges agent-only work that holds a decision request", () => {
      expect(
        resolveBotAttention({
          inbox: inbox({ audience: "agent-only", decisionRequest: ask("kameron") }),
          viewingFounder: "kameron",
          latestText: "@Jeff",
        }),
      ).toEqual({ kind: "badge", label: "Decision" });
    });

    it("keeps shared FYI chatter quiet when names only appear incidentally", () => {
      const fyi = inbox({
        audience: "shared",
        attentionKind: "FYI",
        reason: "fyi",
        assignee: null,
      });
      for (const latestText of incidental) {
        expect(resolveBotAttention({ inbox: fyi, viewingFounder: "kameron", latestText })).toEqual({
          kind: "quiet",
        });
      }
    });

    it("badges shared FYI work for a real ping or a decision request", () => {
      const fyi = inbox({
        audience: "shared",
        attentionKind: "FYI",
        reason: "fyi",
        assignee: null,
      });
      expect(
        resolveBotAttention({
          inbox: fyi,
          viewingFounder: "kameron",
          latestText: "```\n@kameron\n```\n@Jeff @Kameron can you approve?",
        }),
      ).toEqual({ kind: "badge", label: "Kameron" });
      expect(
        resolveBotAttention({
          inbox: { ...fyi, decisionRequest: ask("jeff") },
          viewingFounder: "kameron",
          latestText: "see `@kameron`",
        }),
      ).toEqual({ kind: "badge", label: "Decision" });
    });
  });
});
