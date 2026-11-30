import type { OrchestrationV2LaunchReservation } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * What a live Linear read has to return for the worker-entry gate to compare it. Only the fields
 * the reservation contract checks are read; anything else in the issue is ignored.
 */
const LiveReservationIssue = Schema.Struct({
  identifier: Schema.String,
  state: Schema.Struct({ name: Schema.String }),
  assignee: Schema.NullOr(Schema.Struct({ id: Schema.String })),
  delegate: Schema.NullOr(Schema.Struct({ id: Schema.String })),
});

const decodeLiveReservationIssue = Schema.decodeUnknownEffect(LiveReservationIssue);

export const RESERVATION_REFUSAL_TITLE = "Turn refused by the reservation gate";

/** The issue was assigned, finished, canceled, or its delegate changed since the launch. */
export const RESERVATION_CHANGED_MESSAGE =
  "The Linear reservation changed before the worker started, so the turn was not started.";

/** The live issue could not be read, so the reservation could not be confirmed. */
export const RESERVATION_UNVERIFIED_MESSAGE =
  "The Linear reservation could not be read before the worker started, so the turn was not started.";

export type ReservationVerdict =
  | { readonly _tag: "intact" }
  | { readonly _tag: "changed" }
  | { readonly _tag: "unverified" };

const TERMINAL_STATES = new Set(["done", "canceled"]);

/**
 * Whether the issue read now still matches the reservation stored at launch. A read that fails or
 * does not parse is unverified, which blocks the start: a reservation that cannot be confirmed is
 * not a reservation.
 */
export const compareReservation = (
  stored: OrchestrationV2LaunchReservation,
  read: Effect.Effect<unknown, string>,
): Effect.Effect<ReservationVerdict> =>
  read.pipe(
    Effect.flatMap((value) =>
      decodeLiveReservationIssue(value).pipe(
        Effect.map((issue): ReservationVerdict => {
          const state = issue.state.name.trim().toLowerCase();
          const intact =
            issue.identifier === stored.issue &&
            issue.assignee === null &&
            !TERMINAL_STATES.has(state) &&
            issue.delegate !== null &&
            issue.delegate.id === stored.delegateId;
          return intact ? { _tag: "intact" } : { _tag: "changed" };
        }),
        Effect.mapError((error): string => String(error)),
      ),
    ),
    Effect.orElseSucceed((): ReservationVerdict => ({ _tag: "unverified" })),
  );
