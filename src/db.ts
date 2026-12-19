import { Pool } from "pg";
import { SessionRecord, TurnRecord } from "./types.js";

export interface SessionRepository {
  readonly backend: "postgres" | "memory";
  init(): Promise<void>;
  saveSession(session: SessionRecord): Promise<void>;
  appendTurn(turn: TurnRecord): Promise<void>;
  getSession(callSid: string): Promise<SessionRecord | null>;
  listSessions(limit?: number): Promise<SessionRecord[]>;
  close(): Promise<void>;
}

export class MemorySessionRepository implements SessionRepository {
  public readonly backend = "memory" as const;
  private readonly sessions = new Map<string, SessionRecord>();

  async init(): Promise<void> {
    // No-op for in-memory store
  }

  async saveSession(session: SessionRecord): Promise<void> {
    const existing = this.sessions.get(session.callSid);
    if (existing && existing.endedAt !== null) {
      return;
    }
    this.sessions.set(session.callSid, structuredClone(session));
  }

  async appendTurn(turn: TurnRecord): Promise<void> {
    const existing = this.sessions.get(turn.callSid);
    if (!existing || existing.endedAt !== null) return;
    const alreadyExists = existing.turns.some((t) => t.id === turn.id);
    if (!alreadyExists) {
      existing.turns.push(structuredClone(turn));
    }
  }

  async getSession(callSid: string): Promise<SessionRecord | null> {
    const found = this.sessions.get(callSid);
    return found ? structuredClone(found) : null;
  }

  async listSessions(limit = 30): Promise<SessionRecord[]> {
    return Array.from(this.sessions.values())
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, limit)
      .map((s) => structuredClone(s));
  }

  async close(): Promise<void> {
    // No-op
  }
}

export class PostgresSessionRepository implements SessionRepository {
  public readonly backend = "postgres" as const;
  private readonly pool: Pool;

  constructor(databaseUrl: string) {
    this.pool = new Pool({
      connectionString: databaseUrl,
      ssl: databaseUrl.includes("localhost") ? undefined : { rejectUnauthorized: false },
      max: 5,
    });
  }

  async init(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS sessions (
        call_sid TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        from_number TEXT NOT NULL,
        to_number TEXT NOT NULL,
        scenario_id TEXT,
        phase TEXT NOT NULL,
        metrics JSONB NOT NULL,
        last_opponent_line TEXT NOT NULL DEFAULT '',
        last_interrupted_utterance TEXT,
        started_at TIMESTAMPTZ NOT NULL,
        ended_at TIMESTAMPTZ,
        scorecard JSONB
      );
    `);

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        call_sid TEXT NOT NULL REFERENCES sessions(call_sid) ON DELETE CASCADE,
        speaker TEXT NOT NULL,
        phase TEXT NOT NULL,
        text TEXT NOT NULL,
        interrupted BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL
      );
    `);

    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_turns_call_sid_created
      ON turns (call_sid, created_at ASC);
    `);
  }

  async saveSession(session: SessionRecord): Promise<void> {
    await this.pool.query(
      `
      INSERT INTO sessions (
        call_sid, session_id, from_number, to_number, scenario_id, phase,
        metrics, last_opponent_line, last_interrupted_utterance,
        started_at, ended_at, scorecard
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10::timestamptz, $11::timestamptz, $12::jsonb)
      ON CONFLICT (call_sid) DO UPDATE SET
        scenario_id = EXCLUDED.scenario_id,
        phase = EXCLUDED.phase,
        metrics = EXCLUDED.metrics,
        last_opponent_line = EXCLUDED.last_opponent_line,
        last_interrupted_utterance = EXCLUDED.last_interrupted_utterance,
        ended_at = EXCLUDED.ended_at,
        scorecard = EXCLUDED.scorecard
      WHERE sessions.ended_at IS NULL;
      `,
      [
        session.callSid,
        session.sessionId,
        session.fromNumber,
        session.toNumber,
        session.scenarioId,
        session.phase,
        JSON.stringify(session.metrics),
        session.lastOpponentLine,
        session.lastInterruptedUtterance,
        session.startedAt,
        session.endedAt,
        session.scorecard ? JSON.stringify(session.scorecard) : null,
      ]
    );
  }

  async appendTurn(turn: TurnRecord): Promise<void> {
    await this.pool.query(
      `
      INSERT INTO turns (id, call_sid, speaker, phase, text, interrupted, created_at)
      SELECT $1, $2, $3, $4, $5, $6, $7::timestamptz
      WHERE EXISTS (SELECT 1 FROM sessions WHERE call_sid = $2 AND ended_at IS NULL)
      ON CONFLICT (id) DO NOTHING;
      `,
      [
        turn.id,
        turn.callSid,
        turn.speaker,
        turn.phase,
        turn.text,
        Boolean(turn.interrupted),
        turn.createdAt,
      ]
    );
  }

  async getSession(callSid: string): Promise<SessionRecord | null> {
    const res = await this.pool.query("SELECT * FROM sessions WHERE call_sid = $1", [callSid]);
    if (res.rows.length === 0) return null;

    const turnsRes = await this.pool.query(
      "SELECT * FROM turns WHERE call_sid = $1 ORDER BY created_at ASC",
      [callSid]
    );

    return mapRowToSession(res.rows[0], turnsRes.rows);
  }

  async listSessions(limit = 30): Promise<SessionRecord[]> {
    const res = await this.pool.query(
      "SELECT * FROM sessions ORDER BY started_at DESC LIMIT $1",
      [limit]
    );
    const sessions: SessionRecord[] = [];
    for (const row of res.rows) {
      const turnsRes = await this.pool.query(
        "SELECT * FROM turns WHERE call_sid = $1 ORDER BY created_at ASC",
        [row.call_sid]
      );
      sessions.push(mapRowToSession(row, turnsRes.rows));
    }
    return sessions;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

function mapRowToSession(row: Record<string, any>, turnRows: Record<string, any>[]): SessionRecord {
  return {
    callSid: row.call_sid,
    sessionId: row.session_id,
    fromNumber: row.from_number,
    toNumber: row.to_number,
    scenarioId: row.scenario_id,
    phase: row.phase,
    metrics: row.metrics,
    lastOpponentLine: row.last_opponent_line ?? "",
    lastInterruptedUtterance: row.last_interrupted_utterance ?? null,
    startedAt: new Date(row.started_at).toISOString(),
    endedAt: row.ended_at ? new Date(row.ended_at).toISOString() : null,
    scorecard: row.scorecard ?? null,
    turns: turnRows.map((t) => ({
      id: t.id,
      callSid: t.call_sid,
      speaker: t.speaker,
      phase: t.phase,
      text: t.text,
      interrupted: Boolean(t.interrupted),
      createdAt: new Date(t.created_at).toISOString(),
    })),
  };
}

export async function createSessionRepository(
  databaseUrl: string | null
): Promise<SessionRepository> {
  if (!databaseUrl) {
    const mem = new MemorySessionRepository();
    await mem.init();
    return mem;
  }

  try {
    const pgRepo = new PostgresSessionRepository(databaseUrl);
    await pgRepo.init();
    return pgRepo;
  } catch (error) {
    console.warn(
      "[db] Failed to initialize Postgres repository; falling back to in-memory store.",
      error instanceof Error ? error.message : String(error)
    );
    const mem = new MemorySessionRepository();
    await mem.init();
    return mem;
  }
}
