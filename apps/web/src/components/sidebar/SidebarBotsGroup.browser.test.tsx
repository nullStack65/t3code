import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ThreadId,
  makeThreadInbox,
  type Founder,
  type LocalApi,
} from "@t3tools/contracts";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { ensureClientSettingsHydrated } from "../../hooks/useSettings";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { makeThreadFixture } from "../../test-fixtures";
import { SidebarBotsGroup } from "./SidebarBotsGroup";

vi.mock("../../localApi", { spy: true });

const environmentId = EnvironmentId.make("bot-row-environment");
const noop = () => {};

/** Product Designer: a shared FYI conversation whose latest reply names a founder. */
function productDesigner(opts: {
  readonly viewer: Founder;
  readonly mentionedAt: string | null;
  readonly visits?: Partial<Record<Founder, string>>;
  readonly decision?: boolean;
}) {
  const inbox = makeThreadInbox({
    actor: { kind: "agent", id: "standing-product-designer" },
    routing: { owner: null, audience: "shared", attentionKind: "FYI" },
  });
  // The app presents a shared thread with the viewing founder's own read cursor.
  return presentThreadShell(
    environmentId,
    {
      ...makeThreadFixture().source,
      id: ThreadId.make("standing-product-designer"),
      title: "Product Designer",
      standing: { name: "Product Designer", accent: "violet", avatarId: "halo", role: null },
      inbox: opts.decision
        ? {
            ...inbox,
            decisionRequest: {
              founder: "kameron",
              kind: "decision",
              question: "Ship the new nav?",
              requestedAt: "2026-11-30T11:00:00.000Z",
            },
          }
        : inbox,
      ...(opts.mentionedAt === null
        ? {}
        : {
            attentionMentions: ["kameron" as const],
            attentionMentionsAt: DateTime.makeUnsafe(opts.mentionedAt),
          }),
      visitsByFounder: Object.fromEntries(
        Object.entries(opts.visits ?? {}).map(([founder, at]) => [
          founder,
          DateTime.makeUnsafe(at),
        ]),
      ),
    },
    null,
    opts.viewer,
  );
}

async function renderRow(
  viewer: Founder,
  thread: ReturnType<typeof productDesigner>,
): Promise<Awaited<ReturnType<typeof render>>> {
  using _localApi = vi.spyOn(await import("../../localApi"), "ensureLocalApi").mockReturnValue({
    persistence: {
      getClientSettings: async () => ({ ...DEFAULT_CLIENT_SETTINGS, founderInboxOwner: viewer }),
      setClientSettings: vi.fn().mockResolvedValue(undefined),
    },
  } as unknown as LocalApi);
  await ensureClientSettingsHydrated();
  return render(
    <AppAtomRegistryProvider>
      <SidebarBotsGroup
        threads={[thread]}
        activeThreadKey={null}
        onThreadClick={noop}
        onThreadActivate={noop}
        onContextMenu={noop}
      />
    </AppAtomRegistryProvider>,
  );
}

const mark = (screen: Awaited<ReturnType<typeof render>>) =>
  screen.getByTestId("sidebar-bot-row").element().querySelector("[data-bot-attention]");

it("badges a founder mention the viewer has not read", async () => {
  await using screen = await renderRow(
    "kameron",
    productDesigner({
      viewer: "kameron",
      mentionedAt: "2026-11-30T12:00:00.000Z",
      visits: { kameron: "2026-11-30T11:00:00.000Z" },
    }),
  );
  expect(mark(screen)?.getAttribute("data-bot-attention")).toBe("badge");
  expect(mark(screen)?.textContent).toBe("Kameron");
});

it("clears the founder's name pill once they have read past the message", async () => {
  await using screen = await renderRow(
    "kameron",
    productDesigner({
      viewer: "kameron",
      mentionedAt: "2026-11-30T12:00:00.000Z",
      visits: { kameron: "2026-11-30T12:05:00.000Z" },
    }),
  );
  // The shared FYI dot stays; the bright name pill is gone.
  expect(mark(screen)?.getAttribute("data-bot-attention")).toBe("fyi");
});

it("shows a fresh pill for a mention that arrives after the read", async () => {
  await using screen = await renderRow(
    "kameron",
    productDesigner({
      viewer: "kameron",
      mentionedAt: "2026-11-30T13:00:00.000Z",
      visits: { kameron: "2026-11-30T12:05:00.000Z" },
    }),
  );
  expect(mark(screen)?.getAttribute("data-bot-attention")).toBe("badge");
});

it("judges each founder on their own read of a shared thread", async () => {
  const visits = { kameron: "2026-11-30T12:05:00.000Z" };
  const mentionedAt = "2026-11-30T12:00:00.000Z";
  await using kameron = await renderRow(
    "kameron",
    productDesigner({ viewer: "kameron", mentionedAt, visits }),
  );
  expect(mark(kameron)?.getAttribute("data-bot-attention")).toBe("fyi");
  // Jeff has not read it, so Kameron reading it does not silence Jeff's row.
  await using jeff = await renderRow(
    "jeff",
    productDesigner({ viewer: "jeff", mentionedAt, visits }),
  );
  expect(mark(jeff)?.getAttribute("data-bot-attention")).toBe("badge");
});

it("keeps an open decision badged after the founder reads the thread", async () => {
  await using screen = await renderRow(
    "kameron",
    productDesigner({
      viewer: "kameron",
      mentionedAt: "2026-11-30T12:00:00.000Z",
      visits: { kameron: "2026-11-30T12:05:00.000Z" },
      decision: true,
    }),
  );
  expect(mark(screen)?.getAttribute("data-bot-attention")).toBe("badge");
  expect(mark(screen)?.textContent).toBe("Decision");
});
