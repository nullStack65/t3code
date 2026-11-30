import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { compareReservation } from "./ReservationGate.ts";

const stored = { issue: "CLO-1269", delegateId: "delegate-feeder", state: "Ready" };

const live = (override: Record<string, unknown> = {}) => ({
  identifier: "CLO-1269",
  state: { name: "Ready" },
  assignee: null,
  delegate: { id: "delegate-feeder" },
  ...override,
});

it.effect("keeps a reservation that still matches byte for byte", () =>
  Effect.gen(function* () {
    const result = yield* compareReservation(stored, Effect.succeed(live()));
    assert.strictEqual(result._tag, "intact");
  }),
);

it.effect("blocks when a person has assigned the issue", () =>
  Effect.gen(function* () {
    const result = yield* compareReservation(
      stored,
      Effect.succeed(live({ assignee: { id: "person" } })),
    );
    assert.strictEqual(result._tag, "changed");
  }),
);

it.effect("blocks a Done transition", () =>
  Effect.gen(function* () {
    const result = yield* compareReservation(
      stored,
      Effect.succeed(live({ state: { name: "Done" } })),
    );
    assert.strictEqual(result._tag, "changed");
  }),
);

it.effect("blocks a Canceled transition regardless of casing", () =>
  Effect.gen(function* () {
    const result = yield* compareReservation(
      stored,
      Effect.succeed(live({ state: { name: "  Canceled " } })),
    );
    assert.strictEqual(result._tag, "changed");
  }),
);

it.effect("blocks when the delegate changed", () =>
  Effect.gen(function* () {
    const result = yield* compareReservation(
      stored,
      Effect.succeed(live({ delegate: { id: "someone-else" } })),
    );
    assert.strictEqual(result._tag, "changed");
  }),
);

it.effect("blocks when the delegate was removed", () =>
  Effect.gen(function* () {
    const result = yield* compareReservation(stored, Effect.succeed(live({ delegate: null })));
    assert.strictEqual(result._tag, "changed");
  }),
);

it.effect("blocks when the read issue is a different one", () =>
  Effect.gen(function* () {
    const result = yield* compareReservation(
      stored,
      Effect.succeed(live({ identifier: "CLO-9999" })),
    );
    assert.strictEqual(result._tag, "changed");
  }),
);

it.effect("fails closed when the read errors", () =>
  Effect.gen(function* () {
    const result = yield* compareReservation(stored, Effect.fail("network down"));
    assert.strictEqual(result._tag, "unverified");
  }),
);

it.effect("fails closed when the read does not parse", () =>
  Effect.gen(function* () {
    const result = yield* compareReservation(stored, Effect.succeed({ unexpected: true }));
    assert.strictEqual(result._tag, "unverified");
  }),
);
