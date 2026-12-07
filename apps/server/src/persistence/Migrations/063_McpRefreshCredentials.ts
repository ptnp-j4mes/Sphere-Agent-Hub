import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE mcp_refresh_credentials (
      token_hash TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES auth_sessions(session_id) ON DELETE CASCADE,
      client_hash TEXT NOT NULL,
      resource TEXT NOT NULL,
      runtime_mode TEXT,
      proof_key TEXT,
      expires_at_ms INTEGER NOT NULL,
      consumed_at_ms INTEGER
    )
  `;
  yield* sql`CREATE INDEX mcp_refresh_session_idx ON mcp_refresh_credentials(session_id)`;
  yield* sql`CREATE INDEX mcp_refresh_expiry_idx ON mcp_refresh_credentials(expires_at_ms)`;
});
