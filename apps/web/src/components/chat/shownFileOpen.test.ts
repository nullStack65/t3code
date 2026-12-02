import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  latestTimelineCreatedAt,
  shownFileKey,
  shownFileTargets,
  shownFilesToOpen,
  type ShownFileTarget,
} from "./shownFileOpen";

const SECRET = "SECRET_FILE_BYTES_9f3a";

const shownFileEntry = (id: string, at: string) =>
  ({
    id,
    kind: "work",
    createdAt: at,
    entry: {
      id,
      createdAt: at,
      label: "Show a file",
      tone: "tool",
      structuredPayload: {
        type: "dynamic_tool",
        status: "completed",
        completedAt: DateTime.makeUnsafe(at),
        toolName: "show_file",
        output: {
          showFile: { path: `/tmp/${id}.pdf`, byteSize: 12, mediaType: "application/pdf" },
          message: "Shown in the file viewer. Do not read or quote the file.",
        },
      },
    },
  }) as never;

const messageEntry = (id: string, at: string) =>
  ({ id, kind: "message", createdAt: at, message: { id, role: "user", text: id } }) as never;

const planFor = (
  threadKey: string,
  previous: string | null,
  entries: ReadonlyArray<Parameters<typeof shownFileTargets>[0][number]>,
) => {
  const files = shownFileTargets(entries);
  return shownFilesToOpen({
    threadKey,
    previous,
    nextKey: shownFileKey(files),
    files,
    entryCount: entries.length,
    latestCreatedAt: latestTimelineCreatedAt(entries, files),
  });
};

describe("shownFileTargets", () => {
  it("opens from path, size, and type and drops file bytes", () => {
    const targets = shownFileTargets([
      {
        id: "show-1",
        kind: "work",
        createdAt: "2026-01-01T00:00:00.000Z",
        entry: {
          id: "show-1",
          createdAt: "2026-01-01T00:00:00.000Z",
          label: "Show a file",
          tone: "tool",
          structuredPayload: {
            type: "dynamic_tool",
            status: "completed",
            completedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
            toolName: "show_file",
            output: {
              showFile: {
                path: "/tmp/answers.md",
                byteSize: 12,
                mediaType: "text/markdown",
                line: 3,
                contents: SECRET,
              },
              message: "Shown in the file viewer. Do not read or quote the file.",
            },
          },
        },
      } as never,
    ]);
    expect(targets).toEqual([
      { id: "show-1", path: "/tmp/answers.md", createdAt: "2026-01-01T00:00:00.000Z", line: 3 },
    ]);
    expect(JSON.stringify(targets)).not.toContain(SECRET);
  });
});

describe("shownFilesToOpen", () => {
  it("does not open a file that loads with earlier turns when no file was on screen", () => {
    const recent = [
      messageEntry("recent-q", "2026-12-01T10:00:00.000Z"),
      messageEntry("recent-a", "2026-12-01T10:00:05.000Z"),
    ];
    const opened = planFor("env/thread", null, recent);
    const earlier = planFor("env/thread", opened.baseline, [
      messageEntry("older-q", "2026-11-28T09:00:00.000Z"),
      shownFileEntry("older-pdf", "2026-11-28T09:00:10.000Z"),
      ...recent,
    ]);
    expect(earlier.open).toEqual([]);
    const shown = planFor("env/thread", earlier.baseline, [
      messageEntry("older-q", "2026-11-28T09:00:00.000Z"),
      shownFileEntry("older-pdf", "2026-11-28T09:00:10.000Z"),
      ...recent,
      shownFileEntry("new-pdf", "2026-12-01T10:01:00.000Z"),
    ]);
    expect(shown.open.map((file) => file.id)).toEqual(["new-pdf"]);
  });

  const files: ReadonlyArray<ShownFileTarget> = [
    { id: "show-1", path: "/tmp/answers.md", createdAt: "2026-01-02T00:00:00.000Z" },
    { id: "show-2", path: "/tmp/notes.md", createdAt: "2026-01-03T00:00:00.000Z", line: 2 },
  ];
  const nextKey = shownFileKey(files);

  it("does not open files already on screen, including after a thread change", () => {
    expect(
      shownFilesToOpen({
        threadKey: "env/thread",
        previous: null,
        nextKey,
        files,
        entryCount: 2,
        latestCreatedAt: "2026-01-03T00:00:00.000Z",
      }).open,
    ).toEqual([]);
    const baseline = shownFilesToOpen({
      threadKey: "env/thread",
      previous: null,
      nextKey,
      files,
      entryCount: 2,
      latestCreatedAt: "2026-01-03T00:00:00.000Z",
    }).baseline;
    expect(
      shownFilesToOpen({
        threadKey: "env/other",
        previous: baseline,
        nextKey,
        files,
        entryCount: 2,
        latestCreatedAt: "2026-01-03T00:00:00.000Z",
      }).open,
    ).toEqual([]);
  });

  it("does not open history that arrives after an empty timeline", () => {
    const pending = shownFilesToOpen({
      threadKey: "env/thread",
      previous: null,
      nextKey: "",
      files: [],
      entryCount: 0,
      latestCreatedAt: "",
    }).baseline;
    expect(
      shownFilesToOpen({
        threadKey: "env/thread",
        previous: pending,
        nextKey,
        files,
        entryCount: 2,
        latestCreatedAt: "2026-01-03T00:00:00.000Z",
      }).open,
    ).toEqual([]);
  });

  it("does not open an older file that shows up after the thread is open", () => {
    const first = files.slice(0, 1);
    const previous = shownFilesToOpen({
      threadKey: "env/thread",
      previous: null,
      nextKey: shownFileKey(first),
      files: first,
      entryCount: 1,
      latestCreatedAt: "2026-01-02T00:00:00.000Z",
    }).baseline;
    const older: ShownFileTarget = {
      id: "show-old",
      path: "/tmp/old.md",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    expect(
      shownFilesToOpen({
        threadKey: "env/thread",
        previous,
        nextKey: shownFileKey([older, ...first]),
        files: [older, ...first],
        entryCount: 2,
        latestCreatedAt: "2026-01-02T00:00:00.000Z",
      }).open,
    ).toEqual([]);
  });

  it("opens a file that completes in the same millisecond it started", () => {
    const sameTick = "2026-01-02T00:00:00.000Z";
    const running: ShownFileTarget = {
      id: "reasoning-1",
      path: "/tmp/unused.md",
      createdAt: sameTick,
    };
    const previous = shownFilesToOpen({
      threadKey: "env/thread",
      previous: null,
      nextKey: shownFileKey([running]),
      files: [],
      entryCount: 1,
      latestCreatedAt: sameTick,
    }).baseline;
    const completed: ShownFileTarget = {
      id: "show-1",
      path: "/tmp/answers.md",
      createdAt: "2026-01-02T00:00:00.001Z",
    };
    expect(
      shownFilesToOpen({
        threadKey: "env/thread",
        previous,
        nextKey: shownFileKey([completed]),
        files: [completed],
        entryCount: 1,
        latestCreatedAt: sameTick,
      }).open,
    ).toEqual([completed]);
  });

  it("opens a file that finishes after one which completed earlier, even though a row started later", () => {
    const first = files[0]!;
    const previous = shownFilesToOpen({
      threadKey: "env/thread",
      previous: null,
      nextKey: shownFileKey([first]),
      files: [first],
      entryCount: 2,
      latestCreatedAt: first.createdAt,
    }).baseline;
    const slow: ShownFileTarget = {
      id: "show-slow",
      path: "/tmp/slow.md",
      createdAt: "2026-01-02T00:00:00.500Z",
    };
    expect(slow.createdAt > first.createdAt).toBe(true);
    expect(
      shownFilesToOpen({
        threadKey: "env/thread",
        previous,
        nextKey: shownFileKey([first, slow]),
        files: [first, slow],
        entryCount: 3,
        latestCreatedAt: slow.createdAt,
      }).open,
    ).toEqual([slow]);
  });

  it("opens only a file that completed after the newest item already on screen", () => {
    const first = files.slice(0, 1);
    const previous = shownFilesToOpen({
      threadKey: "env/thread",
      previous: null,
      nextKey: shownFileKey(first),
      files: first,
      entryCount: 1,
      latestCreatedAt: "2026-01-02T00:00:00.000Z",
    }).baseline;
    expect(
      shownFilesToOpen({
        threadKey: "env/thread",
        previous,
        nextKey,
        files,
        entryCount: 2,
        latestCreatedAt: "2026-01-03T00:00:00.000Z",
      }).open,
    ).toEqual([files[1]]);
  });
});
