import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { founderMentions } from "../../orchestration-v2/founderMentions.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE orchestration_v2_projection_messages ADD COLUMN mentions_kameron INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE orchestration_v2_projection_messages ADD COLUMN mentions_jeff INTEGER NOT NULL DEFAULT 0`;

  let afterMessageId = "";
  while (true) {
    const rows = yield* sql<{
      readonly message_id: string;
      readonly role: string;
      readonly text: string;
      readonly human_note: number | null;
    }>`
      SELECT message_id, role, json_extract(payload_json, '$.text') AS text,
        json_extract(payload_json, '$.humanNote') AS human_note
      FROM orchestration_v2_projection_messages
      WHERE message_id > ${afterMessageId}
        AND (role = 'assistant' OR json_extract(payload_json, '$.humanNote') = 1)
        AND json_type(payload_json, '$.text') = 'text'
      ORDER BY message_id
      LIMIT 500
    `;
    for (const row of rows) {
      const mentions = founderMentions({
        role: row.role,
        text: row.text,
        humanNote: row.human_note === 1,
      });
      if (mentions.length === 0) continue;
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET mentions_kameron = ${Number(mentions.includes("kameron"))},
          mentions_jeff = ${Number(mentions.includes("jeff"))}
        WHERE message_id = ${row.message_id}
      `;
    }
    if (rows.length < 500) break;
    afterMessageId = rows.at(-1)!.message_id;
  }

  yield* sql`
    CREATE INDEX orchestration_v2_messages_kameron_mention_idx
    ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
    WHERE mentions_kameron = 1
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_messages_jeff_mention_idx
    ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
    WHERE mentions_jeff = 1
  `;
});
