import {
  EnvironmentId,
  IssueTrackerKind,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type IssueDetail,
  type OrchestrationProjectShell,
  type ThreadIssueLink,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import {
  IssueTrackerError,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer, type Tool } from "effect/ai";

import * as IssueService from "../../../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../../../issue/IssueTrackerRegistry.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import { v2PullRequestThread } from "../../../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as IssueTrackerBindings from "../../../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as IssuesHandlers from "./handlers.ts";
import { IssuesToolkit } from "./tools.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const GITHUB = IssueTrackerKind.make("github");

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "Project",
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  repositoryIdentity: {
    canonicalKey: "github.com/t3tools/t3code",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:T3Tools/T3Code.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "T3Tools/T3Code",
    owner: "T3Tools",
    name: "T3Code",
  },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

function makeThread(issues: ReadonlyArray<ThreadIssueLink>) {
  return {
    ...v2PullRequestThread({
      id: THREAD_ID,
      projectId: PROJECT_ID,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      pullRequests: [],
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-20T00:00:00.000Z",
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      latestUserMessageAt: "2026-08-20T00:00:00.000Z",
    }),
    issues,
  };
}

const detail: IssueDetail = {
  tracker: GITHUB,
  host: "github.com",
  scope: "t3tools/t3code",
  key: "7",
  displayKey: "#7",
  title: "Seven",
  url: "https://github.com/T3Tools/T3Code/issues/7",
  author: null,
  state: { category: "open", name: "open" },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-02T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  projectId: PROJECT_ID,
  projectTitle: "Project",
  writable: true,
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  states: [],
  viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
  viewer: null,
  body: "",
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
};

const projectLayer = Layer.mock(ProjectService.ProjectService)({
  getShell: (id) => Effect.succeed(id === PROJECT_ID ? Option.some(project) : Option.none()),
  listShells: () => Effect.succeed([project]),
});

const makeHarness = Effect.fn("makeIssuesToolkitHarness")(function* (
  issues: ReadonlyArray<ThreadIssueLink> = [],
  issueLayer?: Layer.Layer<IssueService.IssueService>,
) {
  const links = yield* Ref.make<ReadonlyArray<ThreadIssueService.LinkThreadIssueInput>>([]);
  const layerDependencies = Layer.mergeAll(
    projectLayer,
    Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadShell: (id) => Effect.succeed(id === THREAD_ID ? makeThread(issues) : null),
    }),
    issueLayer ??
      Layer.mock(IssueService.IssueService)({
        detail: () => Effect.succeed(detail),
        linkMetadata: () => Effect.succeed(detail),
        projectScope: (projectId) =>
          Effect.succeed({
            projectId,
            tracker: GITHUB,
            host: "github.com",
            scope: "t3tools/t3code",
          }),
        resolveUrl: (url) =>
          Effect.succeed({
            projectId: PROJECT_ID,
            tracker: GITHUB,
            host: "github.com",
            scope: "t3tools/t3code",
            key: url.split("/").at(-1)!,
            writable: true,
          }),
      }),
    Layer.mock(ThreadIssueService.ThreadIssueService)({
      link: (input) =>
        Ref.update(links, (recorded) => [...recorded, input]).pipe(
          Effect.as({ alreadyLinked: false }),
        ),
      unlink: () => Effect.succeed({ wasLinked: true }),
    }),
    McpToolAccessTestkit.liveThreadsLayer,
  );
  const toolkit = yield* IssuesToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(IssuesHandlers.layer).pipe(
        Layer.provide(layerDependencies),
      ),
    ),
  );
  const call = <Name extends keyof typeof IssuesToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["issues"],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof IssuesToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities)),
      Effect.provide(layerDependencies),
    );
  return { links, call };
});

describe("issue toolkit handlers", () => {
  it.effect("returns a Linear issue by URL with one issue read left before the rate limit", () =>
    Effect.gen(function* () {
      const tracker = IssueTrackerKind.make("linear");
      const host = "linear.app";
      const url = "https://linear.app/acme/issue/ENG-7/seven";
      const readsLeft = yield* Ref.make(1);
      const linear: StandaloneIssueTrackerApi = {
        kind: tracker,
        capabilities: detail.capabilities,
        standalone: {
          tracker,
          displayName: "Linear",
          host,
          scopeNoun: "team",
          credential: { label: "Personal API key", helpUrl: null },
        },
        parseIssueUrl: (link) =>
          link.href === url ? { host, workspace: "acme", scope: "ENG", key: "ENG-7" } : null,
        probeCredential: () => Effect.succeed({ account: "user", scopes: [] }),
        getViewer: () => Effect.succeed("user"),
        listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
        getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
        getIssue: ({ key }) =>
          Ref.getAndUpdate(readsLeft, (left) => left - 1).pipe(
            Effect.flatMap((left) =>
              left > 0
                ? Effect.succeed({
                    ...detail,
                    reactions: [],
                    key,
                    url,
                    displayKey: key,
                    body: "Repro steps",
                  })
                : Effect.fail(
                    new IssueTrackerError({
                      tracker,
                      operation: "getIssue",
                      reason: "rate-limited",
                      detail: "Linear's rate limit was reached.",
                    }),
                  ),
            ),
          ),
      };
      const issueLayer = IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            projectLayer,
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
            Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
              list: () => Effect.succeed(new Map([[PROJECT_ID, { tracker, scope: "ENG" }]])),
            }),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([linear]),
            ),
          ),
        ),
      );
      const harness = yield* makeHarness([], issueLayer);
      const result = yield* harness.call("read_issue", { url }).pipe(Effect.result);
      expect(result).toMatchObject({
        _tag: "Success",
        success: { url, displayKey: "ENG-7", title: "Seven", body: "Repro steps" },
      });
    }),
  );

  it.effect("files an issue in the bound Linear team an agent names", () =>
    Effect.gen(function* () {
      const tracker = IssueTrackerKind.make("linear");
      const host = "linear.app";
      const filedIn = yield* Ref.make<ReadonlyArray<string>>([]);
      const linear: StandaloneIssueTrackerApi = {
        kind: tracker,
        capabilities: detail.capabilities,
        standalone: {
          tracker,
          displayName: "Linear",
          host,
          scopeNoun: "team",
          credential: { label: "Personal API key", helpUrl: null },
        },
        parseIssueUrl: () => null,
        probeCredential: () => Effect.succeed({ account: "user", scopes: [] }),
        getViewer: () => Effect.succeed("user"),
        listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
        getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
        getIssue: () => Effect.die("unused"),
        create: ({ scope }) =>
          Ref.update(filedIn, (teams) => [...teams, scope]).pipe(
            Effect.as({
              key: `${scope}-1`,
              url: `https://linear.app/acme/issue/${scope}-1`,
              displayKey: `${scope}-1`,
            }),
          ),
      };
      const issueLayer = IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            projectLayer,
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
            Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
              list: () =>
                Effect.succeed(
                  new Map([[PROJECT_ID, { tracker, scope: "ENG", additionalScopes: ["OPS"] }]]),
                ),
            }),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([linear]),
            ),
          ),
        ),
      );
      const harness = yield* makeHarness([], issueLayer);

      expect(
        yield* harness.call("create_issue", { title: "Backup ran twice", scope: "ops" }),
      ).toMatchObject({ tracker, scope: "OPS", key: "OPS-1" });
      expect(yield* harness.call("create_issue", { title: "Label typo" })).toMatchObject({
        scope: "ENG",
        key: "ENG-1",
      });
      const unbound = yield* harness
        .call("create_issue", { title: "Flaky test", scope: "QA" })
        .pipe(Effect.flip);
      expect(unbound).toMatchObject({ _tag: "IssueOperationError", reason: "not-found" });
      expect(unbound.message).toContain("Use one of: ENG, OPS.");
      expect(yield* Ref.get(filedIn)).toEqual(["OPS", "ENG"]);
    }),
  );

  it.effect("refuses a credential without the issues capability", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const error = yield* harness
        .call("list_thread_issues", {}, ["pull-requests"])
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "McpCapabilityUnavailableError", capability: "issues" });
      // Naming the project or the issue outright must not skip the check.
      const refused = { _tag: "McpCapabilityUnavailableError", capability: "issues" };
      expect(
        yield* harness
          .call("list_issues", { projectId: PROJECT_ID }, ["pull-requests"])
          .pipe(Effect.flip),
      ).toMatchObject(refused);
      expect(
        yield* harness
          .call("read_issue", { projectId: PROJECT_ID, key: "7" }, ["pull-requests"])
          .pipe(Effect.flip),
      ).toMatchObject(refused);
      expect(
        yield* harness
          .call("read_issue", { projectId: PROJECT_ID, url: detail.url }, ["pull-requests"])
          .pipe(Effect.flip),
      ).toMatchObject(refused);
    }),
  );

  it.effect("links by URL with source agent on the token's thread", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const result = yield* harness.call("link_issue", {
        url: "https://github.com/T3Tools/T3Code/issues/7",
      });
      expect(result).toEqual({
        projectId: PROJECT_ID,
        tracker: "github",
        host: "github.com",
        scope: "t3tools/t3code",
        key: "7",
        url: "https://github.com/T3Tools/T3Code/issues/7",
        alreadyLinked: false,
      });
      expect(yield* Ref.get(harness.links)).toEqual([
        {
          threadId: THREAD_ID,
          ref: {
            projectId: PROJECT_ID,
            tracker: "github",
            host: "github.com",
            scope: "t3tools/t3code",
            key: "7",
          },
          url: "https://github.com/T3Tools/T3Code/issues/7",
          displayKey: detail.displayKey,
          title: detail.title,
          source: "agent",
        },
      ]);
    }),
  );

  it.effect("links by key through the thread's project and reads the URL from the tracker", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const result = yield* harness.call("link_issue", { key: "7" });
      expect(result.url).toBe(detail.url);
      expect((yield* Ref.get(harness.links))[0]?.url).toBe(detail.url);
      // Named by key and never read: the identity has no URL rather than an empty one, so it can
      // be handed to another issue tool as it is.
      const unlinked = yield* harness.call("unlink_issue", { key: "7" });
      expect(unlinked).toMatchObject({ key: "7", wasLinked: false });
      expect(unlinked).not.toHaveProperty("url");
    }),
  );

  it.effect("lists linked issues from the thread shell as they were named when linked", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([
        {
          tracker: GITHUB,
          host: "github.com",
          scope: "t3tools/t3code",
          key: "7",
          projectId: PROJECT_ID,
          url: detail.url,
          source: "manual",
          linkedAt: "2026-08-10T00:00:00.000Z",
          displayKey: "#7",
          title: "Seven",
        },
      ]);
      const result = yield* harness.call("list_thread_issues", {});
      expect(result.issues).toMatchObject([{ key: "7", title: "Seven", displayKey: "#7" }]);
      const unlinked = yield* harness.call("unlink_issue", { url: detail.url });
      expect(unlinked.wasLinked).toBe(true);
    }),
  );

  // A named environment is another machine: the call is checked here and run there, and the link
  // is stored on the thread that machine holds. The client shows it from that thread's shell.
  it.effect(
    "links an issue on a linked host, repeats as already linked, and shows it on that host's thread",
    () => {
      const here = EnvironmentId.make("environment-here");
      const box = EnvironmentId.make("environment-box");
      const air = EnvironmentId.make("environment-air");
      // Each host keeps the threads it owns. The caller's host has none of the remote thread.
      const threadsByHost = new Map<string, ReadonlyArray<ThreadIssueLink>>([
        [here, []],
        [box, []],
        [air, []],
      ]);
      const stored = (host: string) => threadsByHost.get(host) ?? [];
      const remember = (host: string, link: ThreadIssueLink) =>
        threadsByHost.set(host, [...stored(host), link]);
      const forget = (host: string, key: string) => {
        const held = stored(host);
        threadsByHost.set(
          host,
          held.filter((link) => link.key !== key),
        );
        return held.some((link) => link.key === key);
      };
      // The in-process server puts the call's host on the fiber before the handler runs, the way
      // the auth middleware does for an HTTP request. The store reads it from there.
      const callerHost = () =>
        Context.getOrUndefined(
          Fiber.getCurrent()!.context,
          McpInvocationContext.McpInvocationContext,
        )!.environmentId;
      // The tracker and the thread store, shared so each host reads and writes its own rows.
      const services = Layer.mergeAll(
        projectLayer,
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadShell: (id) =>
            Effect.succeed(id === THREAD_ID ? makeThread(stored(callerHost())) : null),
        }),
        Layer.mock(IssueService.IssueService)({
          detail: () => Effect.succeed(detail),
          linkMetadata: () => Effect.succeed(detail),
          projectScope: (projectId) =>
            Effect.succeed({
              projectId,
              tracker: GITHUB,
              host: "github.com",
              scope: "t3tools/t3code",
            }),
          resolveUrl: (url) =>
            Effect.succeed({
              projectId: PROJECT_ID,
              tracker: GITHUB,
              host: "github.com",
              scope: "t3tools/t3code",
              key: url.split("/").at(-1)!,
              writable: true,
            }),
        }),
        Layer.mock(ThreadIssueService.ThreadIssueService)({
          link: (input) => {
            const host = callerHost();
            const alreadyLinked = stored(host).some((link) => link.key === input.ref.key);
            if (!alreadyLinked) {
              remember(host, {
                tracker: input.ref.tracker,
                host: input.ref.host,
                scope: input.ref.scope,
                key: input.ref.key,
                projectId: input.ref.projectId,
                url: input.url,
                displayKey: input.displayKey,
                title: input.title,
                source: input.source,
                linkedAt: "2026-08-10T00:00:00.000Z",
              });
            }
            return Effect.succeed({ alreadyLinked });
          },
          unlink: (input) => Effect.succeed({ wasLinked: forget(callerHost(), input.key.key) }),
        }),
      );
      const hosts = McpHttpServer.toolkitRegistration(IssuesToolkit, IssuesHandlers.layer).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mergeAll(
            services,
            McpToolAccessTestkit.hostThreadsLayer((threadId) =>
              threadId === THREAD_ID
                ? {
                    ...makeThread(stored(here)),
                    activeRunId: RunId.make("run-1"),
                    providerInstanceId: ProviderInstanceId.make("codex"),
                  }
                : null,
            ),
          ),
        ),
        // The other machine runs the same tools against its own threads. A built copy of the
        // registration is that machine: its server checks the thread and stores the link there.
        Layer.provide(
          Layer.effect(
            PeerForwarding.PeerForwarding,
            Effect.gen(function* () {
              const there = yield* Layer.build(
                McpHttpServer.toolkitRegistration(IssuesToolkit, IssuesHandlers.layer).pipe(
                  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
                  Layer.provide(
                    Layer.mergeAll(
                      services,
                      McpToolAccessTestkit.hostThreadsLayer((threadId) =>
                        threadId === THREAD_ID ? makeThread(stored(callerHost())) : null,
                      ),
                    ),
                  ),
                ),
              );
              const remote = Context.get(there, McpServer.McpServer);
              return PeerForwarding.PeerForwarding.of({
                // Only call is reached: the three issue tools forward through it.
                ...({} as PeerForwarding.PeerForwarding["Service"]),
                call: (scope, tool, environmentId, params) =>
                  remote
                    .callTool({
                      name: tool.name,
                      arguments: params as Record<string, unknown>,
                    })
                    .pipe(
                      Effect.provideService(McpInvocationContext.McpInvocationContext, {
                        ...scope,
                        environmentId,
                      }),
                      Effect.provideService(McpSchema.McpServerClient, mcpClient),
                      // A refused call comes back as text, the way the remote server sends it.
                      Effect.flatMap((result) =>
                        result.isError
                          ? Effect.fail(
                              new OrchestratorMcpFailure({
                                code: "orchestration_error",
                                message:
                                  result.content.find((part) => part.type === "text")?.text ??
                                  "The linked host refused.",
                              }),
                            )
                          : Effect.succeed(result.structuredContent as never),
                      ),
                      Effect.mapError(
                        (error) =>
                          new OrchestratorMcpFailure({
                            code: "orchestration_error",
                            message: error.message,
                          }),
                      ),
                    ),
              });
            }),
          ),
        ),
      );
      return Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const caller: McpInvocationContext.McpInvocationScope = {
          ...invocation(["issues"]),
          environmentId: here,
        };
        const link = (environmentId: string, threadId: string) =>
          server
            .callTool({
              name: "link_issue",
              arguments: { environmentId, threadId, url: detail.url },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
            );
        const first = yield* link(box, THREAD_ID);
        expect(first.isError).toBeFalsy();
        expect(first.structuredContent).toMatchObject({
          key: "7",
          url: detail.url,
          alreadyLinked: false,
        });
        // The link is stored on the host that owns the thread, not on the caller.
        expect(stored(box)).toMatchObject([{ key: "7", title: "Seven", url: detail.url }]);
        expect(stored(air)).toEqual([]);
        const again = yield* link(box, THREAD_ID);
        expect(again.structuredContent).toMatchObject({ alreadyLinked: true });
        expect(stored(box)).toHaveLength(1);
        // A thread the target host does not have is refused there, not stored here.
        const missing = yield* link(box, "thread-missing");
        expect(missing.isError).toBe(true);
        expect(missing.content).toEqual([
          { type: "text", text: "Thread thread-missing was not found." },
        ]);
        // A second linked host holds the thread too, and stores its own link.
        const elsewhere = yield* link(air, THREAD_ID);
        expect(elsewhere.isError).toBeFalsy();
        expect(elsewhere.structuredContent).toMatchObject({ alreadyLinked: false });
        expect(stored(air)).toMatchObject([{ key: "7", url: detail.url }]);
        expect(stored(box)).toHaveLength(1);
        // Omitting the environment keeps the link on this host.
        const local = yield* server
          .callTool({ name: "link_issue", arguments: { url: detail.url } })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );
        expect(local.isError).toBeFalsy();
        expect(stored(box)).toHaveLength(1);
        // The host that holds the thread lists it, and unlinking there removes only its own.
        const listed = yield* server
          .callTool({
            name: "list_thread_issues",
            arguments: { environmentId: box, threadId: THREAD_ID },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );
        expect(listed.structuredContent).toMatchObject({
          issues: [{ key: "7", title: "Seven", url: detail.url }],
        });
        const removed = yield* server
          .callTool({
            name: "unlink_issue",
            arguments: { environmentId: box, threadId: THREAD_ID, url: detail.url },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );
        expect(removed.structuredContent).toMatchObject({ key: "7", wasLinked: true });
        expect(stored(box)).toEqual([]);
        expect(stored(air)).toHaveLength(1);
      }).pipe(Effect.provide(hosts));
    },
  );

  // No peer service is a machine that cannot reach its linked environments.
  it.effect("refuses a linked host when this machine cannot reach one", () => {
    const unreachable = McpHttpServer.toolkitRegistration(IssuesToolkit, IssuesHandlers.layer).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(
        Layer.mergeAll(
          projectLayer,
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadShell: (id) => Effect.succeed(id === THREAD_ID ? makeThread([]) : null),
          }),
          Layer.mock(IssueService.IssueService)({}),
          Layer.mock(ThreadIssueService.ThreadIssueService)({}),
          McpToolAccessTestkit.hostThreadsLayer((threadId) =>
            threadId === THREAD_ID
              ? {
                  ...makeThread([]),
                  activeRunId: RunId.make("run-1"),
                  providerInstanceId: ProviderInstanceId.make("codex"),
                }
              : null,
          ),
        ),
      ),
    );
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const refused = yield* server
        .callTool({
          name: "link_issue",
          arguments: {
            environmentId: "environment-away",
            threadId: THREAD_ID,
            url: detail.url,
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["issues"])),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
      expect(refused.isError).toBe(true);
      expect(refused.content).toEqual([
        { type: "text", text: "This environment cannot reach linked environments." },
      ]);
    }).pipe(Effect.provide(unreachable));
  });
});
