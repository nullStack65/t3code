import "../../index.css";

import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ThreadId,
  RunId,
  makeThreadInbox,
  type Founder,
  type LocalApi,
} from "@t3tools/contracts";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";

import { page } from "vite-plus/test/browser";
import { useState } from "react";

import { render, act } from "../../../test/render";
import {
  ensureClientSettingsHydrated,
  __resetClientSettingsPersistenceForTests,
  useClientSettings,
} from "../../hooks/useSettings";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { makeThreadFixture } from "../../test-fixtures";
import { useUiStateStore } from "../../uiStateStore";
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
  readonly mentions?: ReadonlyArray<Founder>;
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
      status: "completed",
      latestRunId: RunId.make("standing-product-designer:run"),
      latestRunCompletedAt: DateTime.makeUnsafe("2026-11-30T12:00:00.000Z"),
      standing: { name: "Product Designer", accent: "violet", avatarId: "halo", role: null },
      inbox: opts.decision
        ? {
            ...inbox,
            decisionRequest: {
              founder: opts.viewer,
              kind: "decision",
              question: "Ship the new nav?",
              requestedAt: "2026-11-30T11:00:00.000Z",
            },
          }
        : inbox,
      ...(opts.mentionedAt === null
        ? {}
        : {
            attentionMentions: opts.mentions ?? [opts.viewer],
            attentionMentionsAtByFounder: Object.fromEntries(
              (opts.mentions ?? [opts.viewer]).map((founder) => [
                founder,
                DateTime.makeUnsafe(opts.mentionedAt!),
              ]),
            ),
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

function RowFixture({ thread }: { readonly thread: ReturnType<typeof productDesigner> }) {
  const [readAt, setReadAt] = useState<string | null>(null);
  const viewer = useClientSettings((settings) => settings.founderInboxOwner);
  const presented =
    readAt === null || viewer === undefined
      ? thread
      : presentThreadShell(
          environmentId,
          {
            ...thread.source,
            visitsByFounder: {
              ...thread.source.visitsByFounder,
              [viewer]: DateTime.makeUnsafe(readAt),
            },
          },
          null,
          viewer,
        );
  return (
    <AppAtomRegistryProvider>
      <div className="w-full max-w-80 bg-sidebar p-2 text-sidebar-foreground">
        <SidebarBotsGroup
          threads={[presented]}
          activeThreadKey={null}
          onThreadClick={() => setReadAt("2026-11-30T12:05:00.000Z")}
          onThreadActivate={noop}
          onContextMenu={noop}
        />
      </div>
    </AppAtomRegistryProvider>
  );
}

function rowUi(thread: ReturnType<typeof productDesigner>) {
  return <RowFixture thread={thread} />;
}

async function renderRow(viewer: Founder, thread: ReturnType<typeof productDesigner>) {
  using _localApi = vi.spyOn(await import("../../localApi"), "ensureLocalApi").mockReturnValue({
    persistence: {
      getClientSettings: async () => ({ ...DEFAULT_CLIENT_SETTINGS, founderInboxOwner: viewer }),
      setClientSettings: vi.fn().mockResolvedValue(undefined),
    },
  } as unknown as LocalApi);
  __resetClientSettingsPersistenceForTests();
  await ensureClientSettingsHydrated();
  return render(rowUi(thread));
}

function resetVisits() {
  const previous = useUiStateStore.getState().threadLastVisitedAtById;
  useUiStateStore.setState({ threadLastVisitedAtById: {} });
  return {
    [Symbol.dispose]: () => useUiStateStore.setState({ threadLastVisitedAtById: previous }),
  };
}

async function setViewport(width: number) {
  await page.viewport(width, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(1280, 800) };
}

it.each([
  { viewer: "kameron" as const, width: 1280 },
  { viewer: "jeff" as const, width: 1280 },
  { viewer: "kameron" as const, width: 390 },
  { viewer: "jeff" as const, width: 390 },
])("one priority cue for $viewer at $width px", async ({ viewer, width }) => {
  using _visits = resetVisits();
  await using _viewport = await setViewport(width);
  const initial = { viewer, mentionedAt: null, visits: { [viewer]: "2026-11-30T11:00:00.000Z" } };
  await using screen = await renderRow(viewer, productDesigner(initial));
  const row = screen.getByTestId("sidebar-bot-row");
  const marks = () => row.element().querySelectorAll("[data-bot-attention]");
  const rightEdgeDots = () =>
    row.element().querySelectorAll(":scope > span.rounded-full:not([data-bot-state])");
  const capture = (state: string) =>
    page.screenshot({
      element: screen.container,
      path: `../../../../../.t3/clo1362-${viewer}-${width}-${state}.png`,
    });

  expect(marks()).toHaveLength(0);
  expect(rightEdgeDots()).toHaveLength(0);
  await capture("quiet");

  const mentioned = {
    viewer,
    mentionedAt: "2026-11-30T12:00:00.000Z",
    visits: { [viewer]: "2026-11-30T11:00:00.000Z" },
  };
  await screen.rerender(rowUi(productDesigner(mentioned)));
  expect(marks()).toHaveLength(1);
  expect(marks()[0]?.textContent).toBe(viewer === "kameron" ? "Kameron" : "Jeff");
  expect(rightEdgeDots()).toHaveLength(1);
  const badgeRect = marks()[0]!.getBoundingClientRect();
  const rowRect = row.element().getBoundingClientRect();
  expect(badgeRect.right).toBeLessThanOrEqual(rowRect.right);
  expect(badgeRect.left).toBeGreaterThan(rowRect.left);
  await capture("mention");

  await row.click();
  await expect.element(row).toHaveAttribute("aria-label", "Product Designer");
  expect(marks()).toHaveLength(0);
  expect(rightEdgeDots()).toHaveLength(0);
  await capture("read");

  await screen.rerender(
    rowUi(productDesigner({ ...mentioned, mentionedAt: "2026-11-30T13:00:00.000Z" })),
  );
  expect(marks()).toHaveLength(1);
  expect(marks()[0]?.textContent).toBe(viewer === "kameron" ? "Kameron" : "Jeff");
  await capture("remention");

  await screen.rerender(rowUi(productDesigner({ ...mentioned, decision: true })));
  await row.click();
  expect(marks()).toHaveLength(1);
  expect(marks()[0]?.textContent).toBe("Decision");
  expect(rightEdgeDots()).toHaveLength(1);
  await capture("decision-read");
});

it("keeps each founder's shared read independent", async () => {
  using _visits = resetVisits();
  const mentionedAt = "2026-11-30T12:00:00.000Z";
  const mentions = ["kameron", "jeff"] as const;
  const visits = { kameron: "2026-11-30T12:05:00.000Z" };
  await using kameron = await renderRow(
    "kameron",
    productDesigner({ viewer: "kameron", mentionedAt, mentions, visits }),
  );
  expect(
    kameron.getByTestId("sidebar-bot-row").element().querySelectorAll("[data-bot-attention]"),
  ).toHaveLength(0);
  await kameron.unmount();
  await act(() => useUiStateStore.setState({ threadLastVisitedAtById: {} }));
  await using jeff = await renderRow(
    "jeff",
    productDesigner({ viewer: "jeff", mentionedAt, mentions, visits }),
  );
  expect(
    jeff.getByTestId("sidebar-bot-row").element().querySelector("[data-bot-attention]")
      ?.textContent,
  ).toBe("Jeff");
});
