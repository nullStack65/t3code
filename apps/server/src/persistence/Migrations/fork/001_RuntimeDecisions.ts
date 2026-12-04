import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Closura: append-only bot runtime decision log for inbound admission and placement (CLO-1368).
 * Enforces the inbound-field shape and prevents updates or deletes at the database layer.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS runtime_decisions (
      at TEXT NOT NULL,
      env TEXT NOT NULL,
      thread TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('inbound', 'placement')),
      event_kind TEXT,
      recipient_founder_mission INTEGER CHECK (
        recipient_founder_mission IS NULL OR recipient_founder_mission IN (0, 1)
      ),
      input_digest TEXT NOT NULL,
      decision TEXT NOT NULL,
      reason TEXT NOT NULL,
      enforced INTEGER NOT NULL CHECK (enforced IN (0, 1)),
      CHECK (
        (kind = 'inbound' AND event_kind IS NOT NULL AND recipient_founder_mission IS NOT NULL) OR
        (kind = 'placement' AND event_kind IS NULL AND recipient_founder_mission IS NULL)
      )
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS runtime_decisions_kind_at
    ON runtime_decisions (kind, at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS runtime_decisions_thread_at
    ON runtime_decisions (thread, at)
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS runtime_decisions_no_update
    BEFORE UPDATE ON runtime_decisions
    BEGIN
      SELECT RAISE(ABORT, 'runtime_decisions is append-only');
    END
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS runtime_decisions_no_delete
    BEFORE DELETE ON runtime_decisions
    BEGIN
      SELECT RAISE(ABORT, 'runtime_decisions is append-only');
    END
  `;
});
