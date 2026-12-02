import type { HostResourcesSnapshot } from "@t3tools/contracts";

const GiB = 1024 ** 3;

/**
 * Headroom a machine must keep after placement. A headless machine is full near its limits;
 * an interactive one, a person's computer, is full long before it would feel slow to them.
 */
const LIMITS = {
  headless: { cpu: 0.95, loadPerCpu: 1, memoryShare: 0.05, memoryBytes: 1.5 * GiB, agents: null },
  interactive: { cpu: 0.5, loadPerCpu: 0.5, memoryShare: 0.4, memoryBytes: 3 * GiB, agents: 2 },
} as const;

export interface PlacementHostCap {
  readonly maxLanes: number;
  readonly minAvailableMemoryBytes: number;
}

export function withinHostCap(
  resources: HostResourcesSnapshot | null,
  cap: PlacementHostCap | undefined,
): boolean {
  if (cap === undefined) return true;
  if (resources === null) return false;
  const lanes = resources.activeRuns ?? resources.runningAgents;
  return (
    lanes !== undefined &&
    lanes < cap.maxLanes &&
    resources.availableMemoryBytes >= cap.minAvailableMemoryBytes
  );
}

function headroom(
  resources: HostResourcesSnapshot,
  tier: keyof typeof LIMITS,
  cap: PlacementHostCap | undefined,
): number | null {
  const limits = LIMITS[tier];
  const { cpuUtilization, cpuCount, totalMemoryBytes, availableMemoryBytes } = resources;
  if (cpuUtilization === null || totalMemoryBytes <= 0 || cpuCount <= 0) return null;
  // A headless machine that cannot report load (Windows) or agents (no systemd) is judged
  // without them; someone's computer never is.
  const loadPerCpu = resources.loadPerCpu ?? (tier === "headless" ? 0 : null);
  const agents = resources.runningAgents ?? (tier === "headless" ? 0 : null);
  if (loadPerCpu === null || agents === null) return null;
  const memoryAvailable = availableMemoryBytes / totalMemoryBytes;
  if (
    cpuUtilization >= limits.cpu ||
    loadPerCpu >= limits.loadPerCpu ||
    memoryAvailable <= limits.memoryShare ||
    availableMemoryBytes < limits.memoryBytes ||
    (limits.agents !== null && agents >= limits.agents)
  )
    return null;
  if (!withinHostCap(resources, cap)) return null;
  // Run queues past the core count show saturation that a short CPU sample can miss.
  const busy = Math.max(cpuUtilization, Math.min(1, loadPerCpu));
  return (cpuCount * (1 - busy) * memoryAvailable) / (1 + agents);
}

/**
 * Callers supply only connected machines hosting the project and selected provider. Headless
 * first, then interactive ones whose person is away (an unreported role counts as in use), then
 * both again on battery saver. Within a tier the lowest `rank` with room wins, then the most
 * room; null means nothing has room.
 */
export function chooseLoadBalancedEnvironment(
  candidates: ReadonlyArray<{
    environmentId: string;
    resources: HostResourcesSnapshot | null;
    /** Client receipt time avoids comparing clocks on different machines. */
    receivedAt?: number;
    weight: number;
    rank?: number | undefined;
    cap?: PlacementHostCap | undefined;
  }>,
  now: number,
): string | null {
  // Tiers in preference order: headless, interactive, then each again on battery saver.
  const best = Array.from({ length: 4 }, () => ({
    id: null as string | null,
    rank: Infinity,
    score: 0,
  }));
  for (const { environmentId, resources, receivedAt, weight, rank, cap } of candidates) {
    const sampledAt = receivedAt ?? resources?.sampledAt ?? 0;
    if (
      !resources ||
      !Number.isFinite(weight) ||
      weight <= 0 ||
      now - sampledAt > 15_000 ||
      sampledAt > now + 5_000
    ) {
      continue;
    }
    // A machine that does not say is someone's until it says otherwise, and in use if unsure.
    const tier = resources.placementRole === "headless" ? "headless" : "interactive";
    if (tier === "interactive" && resources.humanActive !== false) continue;
    const room = headroom(resources, tier, cap);
    if (room === null) continue;
    const score = weight * room;
    const order = rank ?? Infinity;
    const index =
      (tier === "headless" ? 0 : 1) + (resources.powerProfile === "battery-saver" ? 2 : 0);
    const current = best[index]!;
    if (order < current.rank || (order === current.rank && score > current.score))
      best[index] = { id: environmentId, rank: order, score };
  }
  return best.find((entry) => entry.id !== null)?.id ?? null;
}
