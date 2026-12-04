import type { MenuAction } from "@react-native-menu/menu";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ThreadId } from "@t3tools/contracts";
import { makeThreadShellFixture } from "../../test-fixtures";

const { Slot, nothing, command, harness } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  nothing: () => null,
  command: vi.fn(),
  harness: { actions: [] as MenuAction[], swipeEnabled: undefined as boolean | undefined },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: Slot,
  Text: Slot,
  Pressable: Slot,
  useWindowDimensions: () => ({ width: 400, fontScale: 1 }),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => false }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: command }) }));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../components/ui/RowPressable", () => ({ RowPressable: Slot }));
vi.mock("./CustomSnoozeSheet", () => ({ CustomSnoozeSheet: nothing }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../../state/thread-order", () => ({ threadArrangementOpenAtom: {} }));
vi.mock("../../state/threads", () => ({ threadEnvironment: { pendingSyncAtom: nothing } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => command }));
vi.mock("./use-visible-second-clock", () => ({ useVisibleSecondClock: () => 0 }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: nothing }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Slot }));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({ EnvironmentMachineSymbol: nothing }));
vi.mock("../../components/ProjectFavicon", () => ({ ProjectFavicon: nothing }));
vi.mock("../../components/ProviderIcon", () => ({
  ProviderIcon: nothing,
  ProviderInstanceIcon: nothing,
  providerInstanceNameLabel: nothing,
}));
vi.mock("../../lib/clock", () => ({ useNowAfter: () => Date.UTC(2026, 10, 30) }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: command }));
vi.mock("../../lib/copyThreadReference", () => ({ copyThreadReference: command }));
vi.mock("../../lib/useUniwindTheme", () => ({ useUniwindTheme: () => ({}) }));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  useEnvironmentScopeDenied: () => false,
}));
vi.mock("../../state/pending-new-tasks-model", () => ({
  pendingDraftBranchNeedsRefs: nothing,
  resolvePendingDraftBranch: nothing,
}));
vi.mock("../../state/queries", () => ({ useBranches: nothing }));
vi.mock("./use-new-task-project-defaults", () => ({ useNewTaskProjectDefaults: nothing }));
vi.mock("../../state/thread-pr-presentation", () => ({ resolveThreadPrBadgeAction: nothing }));
vi.mock("../../state/use-thread-pr", () => ({ useThreadPr: nothing }));
vi.mock("../home/swipe-row-activation", () => ({ useSwipeRowDormant: () => false }));
vi.mock("./turnThreadIntoProject", () => ({
  canTurnThreadIntoProject: () => false,
  turnThreadIntoProject: command,
}));
vi.mock("../home/threadArchive", () => ({ threadCanArchive: () => true }));
vi.mock("./useCanShareWithGuest", () => ({ useCanShareWithGuest: () => false }));
vi.mock("./queued-message-icon", () => ({ QueuedMessageIcon: nothing }));
vi.mock("./thread-search-match", () => ({ ThreadSearchMatchExcerpt: nothing }));
vi.mock("../settings/appearance/useScaledTextRole", () => ({
  useScaledTextRole: () => ({ fontSize: 16, lineHeight: 20 }),
}));
vi.mock("../pull-requests/pullRequestGlyphs", () => ({ PullRequestGlyph: nothing }));
vi.mock("../pull-requests/pullRequestStatus", () => ({ pullRequestStatus: nothing }));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({ actions, children }: { actions: MenuAction[]; children: ReactNode }) => {
    harness.actions = actions;
    return children;
  },
}));
vi.mock("../home/thread-swipe-actions", () => ({
  ThreadSwipeable: ({
    enabled,
    children,
  }: {
    enabled?: boolean;
    children: (close: () => void) => ReactNode;
  }) => {
    harness.swipeEnabled = enabled !== false;
    return children(command);
  },
}));

import { ThreadListV2Row } from "./thread-list-v2-items";

it("keeps standing-root rename, pin and snooze menus while disabling only the settle swipe", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const thread = makeThreadShellFixture({
    standing: { name: "Role", avatarId: "bolt", accent: "sky" },
  });
  const root = createRoot(document.createElement("div"));
  const props = {
    variant: "card",
    wokeAt: null,
    timeLabel: "",
    snoozePresetMinute: "2026-11-30T00:00:00.000Z",
    project: null,
    providers: undefined,
    providerInstance: null,
    environmentLabel: null,
    onSelectThread: command,
    onOpenThreadPullRequests: command,
    onDeleteThread: command,
    onNewThreadOnBranch: command,
    onRenameThread: command,
    onRegenerateThreadTitle: command,
    onSettleThread: async () => true,
    onSnoozeThread: command,
    onUnsnoozeThread: command,
    onUnsettleThread: command,
    onArchiveThread: command,
    onPinThread: command,
    onUnpinThread: command,
    onSetThreadAutoSettle: command,
    settlementSupported: true,
    snoozeSupported: true,
    snoozePresets: undefined,
    pinningSupported: true,
    autoSettleOptOutSupported: false,
    titleRegenerationSupported: false,
    onSwipeableWillOpen: command,
    onSwipeableClose: command,
  } as const;
  const leafActions = (actions: readonly MenuAction[]): MenuAction[] =>
    actions.flatMap((action) =>
      action.subactions ? [action, ...leafActions(action.subactions)] : [action],
    );
  try {
    await act(() => root.render(<ThreadListV2Row {...props} thread={thread} />));
    const actions = leafActions(harness.actions);
    expect(actions.map((action) => action.id)).toEqual(
      expect.arrayContaining(["rename", "pin", "snooze"]),
    );
    expect(actions.find((action) => action.id === "settle")?.attributes?.disabled).toBe(true);
    expect(harness.swipeEnabled).toBe(false);

    const child = {
      ...thread,
      lineage: { ...thread.lineage, parentThreadId: ThreadId.make("parent") },
    };
    await act(() => root.render(<ThreadListV2Row {...props} thread={child} />));
    expect(
      leafActions(harness.actions).find((action) => action.id === "settle")?.attributes?.disabled,
    ).toBe(false);
    expect(harness.swipeEnabled).toBe(true);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
