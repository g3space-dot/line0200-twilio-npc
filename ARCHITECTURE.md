# Architecture — Line 0200 (The 5cm Window Lost & Found)

This document explains how **Line 0200** connects Twilio PSTN telephony and **Twilio ConversationRelay** to a stateful Voice-First NPC backend with real-time barge-in truncation, DTMF desk actions, persistent SQLite caller memory, and a pluggable local/BYOK streaming brain.

---

## 1. High-Level System Topology

```mermaid
flowchart LR
    Caller["PSTN Caller / Browser Phone"] -->|"Voice + DTMF"| Twilio["Twilio Programmable Voice"]
    Twilio -->|"1. POST /twiml (X-Twilio-Signature)"| HTTP["src/server.mjs HTTP + Security"]
    HTTP -->|"2. TwiML <Connect><ConversationRelay url=wss://.../ws />"| Twilio
    Twilio <-->|"3. Full-Duplex WS /ws (setup, prompt, interrupt, dtmf <-> text, end)"| Relay["src/relay-session.mjs Session Controller"]
    Relay <-->|"4. Read/Write Caller Dossier & Truncated Turns"| DB["src/memory-store.mjs (node:sqlite)"]
    Relay -->|"5. Stream Tokens w/ AbortSignal"| Brain["src/npc-brain.mjs (local | byok)"]
    Brain -.->|"Optional SSE (AI_MODE=byok)"| LLM["OpenAI / Anthropic / Gemini API"]
    Browser["Browser Simulator (public/)"] <-->|"WS /ws?inspector=1 (Spec + Meta Sideband)"| Relay
```

### Strict Protocol Separation (`/ws` vs `/ws?inspector=1`)
- **`/ws`** (used by real Twilio ConversationRelay): emits **only** spec-defined Twilio ConversationRelay frames (`text` token chunks with `last: true` and `end` with `handoffData`). No non-standard telemetry frames are ever sent over a live Twilio PSTN socket.
- **`/ws?inspector=1`** (used by the local Browser Phone Simulator): speaks the exact same ConversationRelay request/response frames plus non-invasive `meta` sideband packets so judges can inspect TTFT latency, SQLite caller updates, and foley cues live.

---

## 2. Real-Time Barge-In Interruption Flow

Standard request/response voice bots break immersion when interrupted: either they keep streaming stale tokens or they corrupt conversation history with sentences the caller never heard. Line 0200 solves this end-to-end:

```mermaid
sequenceDiagram
    participant C as Caller (Twilio STT/TTS)
    participant R as RelaySession (/ws)
    participant B as NPC Brain (AbortController)
    participant S as SQLite MemoryStore

    C->>R: { type: "prompt", voicePrompt: "Why 5cm window?", last: true }
    R->>S: recordTurn(role="user")
    R->>B: generateNpcTurn(signal=AbortController.signal)
    B-->>R: token 1 ("Five centimeters is ")
    R-->>C: { type: "text", token: "Five centimeters is ", last: false, interruptible: true }
    B-->>R: token 2 ("the exact gap ")
    R-->>C: { type: "text", token: "the exact gap ", last: false, interruptible: true }
    Note over C: Caller starts speaking mid-sentence!
    C->>R: { type: "interrupt", utteranceUntilInterrupt: "Five centimeters is the exact gap", durationUntilInterruptMs: 640 }
    R->>B: activeAbort.abort() (cancels SSE or local stream immediately)
    R->>S: truncateLastAssistantTurn(utteranceUntilInterrupt) + interruption_count++
    C->>R: { type: "prompt", voicePrompt: "Never mind, open Drawer 3.", last: true }
    R->>B: generateNpcTurn(lastInterruption={ utteranceUntilInterrupt })
    B-->>R: Context-aware reaction ("Alright, you cut me off before the shelf line...")
    R-->>C: Streamed { type: "text", ..., last: true }
```

---

## 3. Persistent SQLite Caller Memory Schema (`node:sqlite`)

Line 0200 uses Node.js's built-in `DatabaseSync` (`node:sqlite`, WAL mode) with three normalized tables:

| Table | Purpose | Key Columns |
| --- | --- | --- |
| `callers` | Long-term relationship & narrative arc per caller phone number | `caller_id` (PK), `call_count`, `trust_score`, `mood`, `episode_stage` (1–4), `interruption_count`, `window_open_cm`, `items_logged` (JSON), `items_claimed` (JSON), `clues_unlocked` (JSON), `last_item_tag` |
| `call_sessions` | Per-call telemetry | `session_id` (PK), `call_sid`, `caller_id`, `started_at`, `ended_at`, `turns_in_call`, `interruptions_in_call`, `dtmf_events`, `ai_mode` |
| `turns` | Ground-truth dialogue log with interruption flags | `id`, `session_id`, `caller_id`, `role`, `content` (truncated on barge-in), `was_interrupted`, `created_at` |

### Multi-Call Progression State Machine
1. **Stage 1 (First Contact)**: Caller reports a lost item -> Min assigns a shelf tag (`L0200-S1-05B` or `L0200-S2-...`), logs it to SQLite, and mentions an unclaimed brown envelope in Drawer 3. Drawer 3 stays locked to brand-new strangers.
2. **Stage 2 (Callback Recognition)**: On Call #2 from the same `From` number, `POST /twiml` and `setup` generate a custom `welcomeGreeting` referencing their exact logged item and tag before they say a word.
3. **Stage 3 (Drawer 3 Opens)**: Reaching `call_count >= 2` or `trust_score >= 32` (or logging an item and asking / pressing DTMF `3`) unlatches Drawer 3, revealing the `02:14` rail stub and the penciled note about two paper cups three millimeters apart in height.
4. **Stage 4 (The 5cm Window Note)**: Asking Min to read the back of the envelope records the claim in `items_claimed`, shifts clerk mood to `confiding`, and concludes the midnight mystery without losing Min's dry voice.

---

## 4. Security & Reliability Guardrails

- **Webhook Authentication (`src/twilio-security.mjs`)**: Implements Twilio's official `X-Twilio-Signature` HMAC-SHA1 validation using `crypto.timingSafeEqual`. Enabled via `TWILIO_VALIDATE_SIGNATURE=true` + `TWILIO_AUTH_TOKEN`.
- **Zero Hardcoded Secrets**: All LLM and Twilio credentials come strictly from environment variables (`.env` excluded via `.gitignore`).
- **Fail-Safe Dead-Air Protection**:
  - In `AI_MODE=byok`, any missing key, HTTP error, or stream timeout falls back automatically to the deterministic local narrative engine.
  - On Twilio `error` WebSocket frames, `RelaySession` speaks a brief in-character line (*"Static on the line for a second—rain's hitting the relay box. Say that again?"*) instead of leaving the caller in silence.
- **Zero External Dependencies**: Pure Node.js ESM (`>=22.5.0`) with a tested RFC 6455 WebSocket server (`src/ws-server.mjs`), minimizing attack surface and guaranteeing instant `git clone` → `npm start` reproducibility.
