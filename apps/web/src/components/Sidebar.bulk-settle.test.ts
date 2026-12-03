import { describe, expect, it } from "vite-plus/test";
import { ThreadId } from "@t3tools/contracts";
import { makeThreadFixture } from "../test-fixtures";
import { selectSidebarSettleTargets } from "./Sidebar.logic";

const role = makeThreadFixture({ standing: { name: "Role", avatarId: "bolt", accent: "sky" } });
const child = makeThreadFixture({
  id: ThreadId.make("child"),
  standing: role.standing,
  lineage: { ...role.lineage, parentThreadId: role.id },
});
const regular = makeThreadFixture({ id: ThreadId.make("regular") });
const settled = makeThreadFixture({ id: ThreadId.make("settled"), settledOverride: "settled" });

describe("standing roots in sidebar bulk settlement", () => {
  it("has no settle targets for a root-only selection, disabling bulk Settle", () => {
    expect(selectSidebarSettleTargets([role])).toEqual([]);
  });
  it("only dispatches eligible children and ordinary threads from a mixed selection", () => {
    expect(selectSidebarSettleTargets([role, child, regular, settled])).toEqual([child, regular]);
    expect(selectSidebarSettleTargets([{ ...regular, standing: role.standing }])).toEqual([]);
  });
});
