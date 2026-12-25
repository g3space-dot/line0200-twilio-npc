/**
 * Persistent SQLite caller-memory store powered by Node.js built-in `node:sqlite`.
 * Persists caller relationships across callbacks so Line 0200 genuinely remembers
 * what each caller left behind, how often they interrupt, and which drawer clues unlocked.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function normalizeCallerId(raw) {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return '+15550100200';
  return cleaned.replace(/\s+/g, '');
}

function safeJsonParse(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

export class MemoryStore {
  constructor(dbPath = './data/line0200.sqlite') {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;

      CREATE TABLE IF NOT EXISTS callers (
        caller_id TEXT PRIMARY KEY,
        call_count INTEGER NOT NULL DEFAULT 0,
        total_turns INTEGER NOT NULL DEFAULT 0,
        trust_score INTEGER NOT NULL DEFAULT 10,
        mood TEXT NOT NULL DEFAULT 'dry',
        episode_stage INTEGER NOT NULL DEFAULT 1,
        interruption_count INTEGER NOT NULL DEFAULT 0,
        window_open_cm INTEGER NOT NULL DEFAULT 5,
        caller_name TEXT NOT NULL DEFAULT '',
        items_logged TEXT NOT NULL DEFAULT '[]',
        items_claimed TEXT NOT NULL DEFAULT '[]',
        clues_unlocked TEXT NOT NULL DEFAULT '[]',
        last_item_tag TEXT NOT NULL DEFAULT '',
        last_summary TEXT NOT NULL DEFAULT '',
        first_called_at TEXT NOT NULL,
        last_called_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS call_sessions (
        session_id TEXT PRIMARY KEY,
        call_sid TEXT NOT NULL,
        caller_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        turns_in_call INTEGER NOT NULL DEFAULT 0,
        interruptions_in_call INTEGER NOT NULL DEFAULT 0,
        dtmf_events INTEGER NOT NULL DEFAULT 0,
        ai_mode TEXT NOT NULL DEFAULT 'local'
      );

      CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        caller_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        was_interrupted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
    `);
  }

  close() {
    try {
      this.db.close();
    } catch {
      // already closed
    }
  }

  _hydrateCaller(row) {
    if (!row) return null;
    return {
      callerId: row.caller_id,
      callCount: row.call_count,
      totalTurns: row.total_turns,
      trustScore: row.trust_score,
      mood: row.mood,
      episodeStage: row.episode_stage,
      interruptionCount: row.interruption_count,
      windowOpenCm: row.window_open_cm,
      callerName: row.caller_name,
      itemsLogged: safeJsonParse(row.items_logged, []),
      itemsClaimed: safeJsonParse(row.items_claimed, []),
      cluesUnlocked: safeJsonParse(row.clues_unlocked, []),
      lastItemTag: row.last_item_tag,
      lastSummary: row.last_summary,
      firstCalledAt: row.first_called_at,
      lastCalledAt: row.last_called_at,
    };
  }

  getCaller(rawCallerId) {
    const callerId = normalizeCallerId(rawCallerId);
    const row = this.db.prepare('SELECT * FROM callers WHERE caller_id = ?').get(callerId);
    return this._hydrateCaller(row);
  }

  listCallers(limit = 30) {
    const rows = this.db
      .prepare('SELECT * FROM callers ORDER BY last_called_at DESC LIMIT ?')
      .all(limit);
    return rows.map((r) => this._hydrateCaller(r));
  }

  deleteCaller(rawCallerId) {
    const callerId = normalizeCallerId(rawCallerId);
    this.db.prepare('DELETE FROM turns WHERE caller_id = ?').run(callerId);
    this.db.prepare('DELETE FROM call_sessions WHERE caller_id = ?').run(callerId);
    const res = this.db.prepare('DELETE FROM callers WHERE caller_id = ?').run(callerId);
    return res.changes > 0;
  }

  resetAll() {
    this.db.prepare('DELETE FROM turns').run();
    this.db.prepare('DELETE FROM call_sessions').run();
    const res = this.db.prepare('DELETE FROM callers').run();
    return res.changes;
  }

  /**
   * Starts or resumes a caller record when a new Twilio ConversationRelay call begins.
   * Increments call_count and updates episode_stage for returning callers.
   */
  startCallSession({ sessionId, callSid, callerId: rawCallerId, aiMode = 'local' }) {
    const callerId = normalizeCallerId(rawCallerId);
    const now = new Date().toISOString();
    const existing = this.getCaller(callerId);

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO callers (
            caller_id, call_count, total_turns, trust_score, mood, episode_stage,
            interruption_count, window_open_cm, caller_name, items_logged, items_claimed,
            clues_unlocked, last_item_tag, last_summary, first_called_at, last_called_at
          ) VALUES (?, 1, 0, 12, 'dry', 1, 0, 5, '', '[]', '[]', '[]', '', '', ?, ?)`
        )
        .run(callerId, now, now);
    } else {
      const nextCalls = existing.callCount + 1;
      const nextTrust = Math.min(100, existing.trustScore + 14);
      let nextStage = existing.episodeStage;
      if (nextCalls >= 2 && nextStage < 2) nextStage = 2;
      if ((nextCalls >= 3 || nextTrust >= 45) && nextStage < 3) nextStage = 3;
      if ((nextCalls >= 4 || existing.cluesUnlocked.includes('unclaimed_drawer_3')) && nextStage < 4) {
        nextStage = 4;
      }
      const nextMood =
        nextStage >= 4
          ? 'confiding'
          : nextStage >= 3
            ? 'warm_reluctant'
            : existing.interruptionCount >= 3
              ? 'impatient'
              : 'guarded';

      this.db
        .prepare(
          `UPDATE callers
           SET call_count = ?, trust_score = ?, episode_stage = ?, mood = ?, last_called_at = ?
           WHERE caller_id = ?`
        )
        .run(nextCalls, nextTrust, nextStage, nextMood, now, callerId);
    }

    this.db
      .prepare(
        `INSERT OR REPLACE INTO call_sessions (
          session_id, call_sid, caller_id, started_at, ended_at,
          turns_in_call, interruptions_in_call, dtmf_events, ai_mode
        ) VALUES (?, ?, ?, ?, NULL, 0, 0, 0, ?)`
      )
      .run(sessionId, callSid, callerId, now, aiMode);

    return this.getCaller(callerId);
  }

  updateCaller(rawCallerId, patch = {}) {
    const callerId = normalizeCallerId(rawCallerId);
    const current = this.getCaller(callerId);
    if (!current) return null;

    const merged = {
      trustScore: Math.max(0, Math.min(100, patch.trustScore ?? current.trustScore)),
      mood: patch.mood ?? current.mood,
      episodeStage: Math.max(1, Math.min(4, patch.episodeStage ?? current.episodeStage)),
      interruptionCount: patch.interruptionCount ?? current.interruptionCount,
      windowOpenCm: patch.windowOpenCm ?? current.windowOpenCm,
      callerName: patch.callerName ?? current.callerName,
      itemsLogged: patch.itemsLogged ?? current.itemsLogged,
      itemsClaimed: patch.itemsClaimed ?? current.itemsClaimed,
      cluesUnlocked: patch.cluesUnlocked ?? current.cluesUnlocked,
      lastItemTag: patch.lastItemTag ?? current.lastItemTag,
      lastSummary: patch.lastSummary ?? current.lastSummary,
      totalTurns: patch.totalTurns ?? current.totalTurns,
    };

    this.db
      .prepare(
        `UPDATE callers
         SET trust_score = ?, mood = ?, episode_stage = ?, interruption_count = ?,
             window_open_cm = ?, caller_name = ?, items_logged = ?, items_claimed = ?,
             clues_unlocked = ?, last_item_tag = ?, last_summary = ?, total_turns = ?,
             last_called_at = ?
         WHERE caller_id = ?`
      )
      .run(
        merged.trustScore,
        merged.mood,
        merged.episodeStage,
        merged.interruptionCount,
        merged.windowOpenCm,
        merged.callerName,
        JSON.stringify(merged.itemsLogged),
        JSON.stringify(merged.itemsClaimed),
        JSON.stringify(merged.cluesUnlocked),
        merged.lastItemTag,
        merged.lastSummary,
        merged.totalTurns,
        new Date().toISOString(),
        callerId
      );

    return this.getCaller(callerId);
  }

  recordTurn({ sessionId, callerId: rawCallerId, role, content, wasInterrupted = false }) {
    const callerId = normalizeCallerId(rawCallerId);
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO turns (session_id, caller_id, role, content, was_interrupted, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(sessionId, callerId, role, content, wasInterrupted ? 1 : 0, now);

    if (role === 'user') {
      this.db
        .prepare('UPDATE callers SET total_turns = total_turns + 1, last_called_at = ? WHERE caller_id = ?')
        .run(now, callerId);
      this.db
        .prepare('UPDATE call_sessions SET turns_in_call = turns_in_call + 1 WHERE session_id = ?')
        .run(sessionId);
    }

    return Number(res.lastInsertRowid);
  }

  /**
   * Increments caller & session interruption counters without mutating any prior
   * SQLite turn row (used when an in-flight stream is aborted before its row is inserted).
   */
  recordInterruption({ sessionId, callerId: rawCallerId }) {
    const callerId = normalizeCallerId(rawCallerId);
    this.db
      .prepare(
        `UPDATE callers
         SET interruption_count = interruption_count + 1, last_called_at = ?
         WHERE caller_id = ?`
      )
      .run(new Date().toISOString(), callerId);

    this.db
      .prepare(
        `UPDATE call_sessions
         SET interruptions_in_call = interruptions_in_call + 1
         WHERE session_id = ?`
      )
      .run(sessionId);

    return this.getCaller(callerId);
  }

  /**
   * Truncates the latest assistant turn in SQLite to exact `utteranceUntilInterrupt`
   * when Twilio ConversationRelay reports a barge-in interruption AFTER streaming
   * already wrote the assistant turn row (e.g. while Twilio TTS was still playing).
   */
  truncateLastAssistantTurn({ sessionId, callerId: rawCallerId, utteranceUntilInterrupt }) {
    const callerId = normalizeCallerId(rawCallerId);
    const lastRow = this.db
      .prepare(
        `SELECT id, content FROM turns
         WHERE session_id = ? AND caller_id = ? AND role = 'assistant'
         ORDER BY id DESC LIMIT 1`
      )
      .get(sessionId, callerId);

    const truncated = String(utteranceUntilInterrupt || '').trim();
    if (lastRow) {
      const savedContent = truncated
        ? `${truncated} [interrupted]`
        : `${lastRow.content.slice(0, 48)} [interrupted]`;
      this.db
        .prepare('UPDATE turns SET content = ?, was_interrupted = 1 WHERE id = ?')
        .run(savedContent, lastRow.id);
    }

    return this.recordInterruption({ sessionId, callerId });
  }

  recordDtmf(sessionId) {
    this.db
      .prepare('UPDATE call_sessions SET dtmf_events = dtmf_events + 1 WHERE session_id = ?')
      .run(sessionId);
  }

  endCallSession(sessionId) {
    this.db
      .prepare('UPDATE call_sessions SET ended_at = ? WHERE session_id = ?')
      .run(new Date().toISOString(), sessionId);
  }

  getRecentTurns(rawCallerId, limit = 16) {
    const callerId = normalizeCallerId(rawCallerId);
    const rows = this.db
      .prepare(
        `SELECT id, session_id, role, content, was_interrupted, created_at
         FROM turns
         WHERE caller_id = ?
         ORDER BY id DESC LIMIT ?`
      )
      .all(callerId, limit);
    return rows.reverse().map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      role: r.role,
      content: r.content,
      wasInterrupted: Boolean(r.was_interrupted),
      createdAt: r.created_at,
    }));
  }
}
