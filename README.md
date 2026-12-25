# Line 0200 — The 5cm Window Lost & Found

**Track 2: The Voice-First NPC · Twilio Voice AI Hackathon**

A midnight rail-station Lost & Found desk built on **Twilio ConversationRelay**. Callers dial an underground kiosk that only answers after midnight and speak with **Min** — a dry, unhurried, sharply observant night clerk who keeps the side window cracked five centimeters for the smell of wet asphalt, remembers what you left behind across callbacks in SQLite, reacts naturally when you interrupt mid-sentence, and lets you work the physical desk through DTMF keypad presses.

Built to answer one question: **what makes a caller actually dial a voice agent back?**

---

## Key Capabilities

- **Native Twilio ConversationRelay Stack (`POST /twiml` + `WS /ws`)**
  - Returns valid `<Response><Connect><ConversationRelay ... /></Connect></Response>` XML with caller-aware `welcomeGreeting`, `interruptible="any"`, `dtmfDetection="true"`, configurable TTS/STT providers, and optional `X-Twilio-Signature` HMAC-SHA1 verification.
  - Speaks strict Twilio ConversationRelay JSON on `/ws` (`setup`, `prompt`, `interrupt`, `dtmf`, `error` incoming; streamed `text` token chunks ending in `last: true`, plus `end` with `handoffData` outgoing).
- **Real-Time Barge-In Interruption Truncation**
  - When Twilio emits `{ type: "interrupt", utteranceUntilInterrupt, durationUntilInterruptMs }`, the server aborts the active `AbortController` immediately, truncates the persisted assistant turn in SQLite to the exact spoken prefix, increments `interruption_count`, and adjusts Min's patience and next-turn phrasing without repeating cut-off lines.
- **Persistent Multi-Call Memory (`node:sqlite`)**
  - Keyed by normalized caller phone number (`From`). Tracks `call_count`, `trust_score`, `mood`, `episode_stage` (1–4), `items_logged` with shelf tags (`L0200-S1-05B`), `clues_unlocked`, `window_open_cm`, and `interruption_count`.
  - Hang up after logging an umbrella or brass lighter, dial back from the same number, and Min greets you by your item tag before you finish saying hello—opening Drawer 3 and the 02:14 ledger arc across callbacks.
- **Physical Desk DTMF Controls**
  - `0` Brass desk bell · `1` Shelf 1 (wet umbrellas & coats) · `2` Shelf 2 (small metal tray) · `3` Drawer 3 (locked for first-time strangers, opens on trust/callback) · `5` Adjust the 5cm side window (5cm ↔ 8cm) · `9` Spoken ledger readback · `#` Close the line (`end` frame).
- **Zero-Dependency Runtime & Dual AI Brain (`AI_MODE=local|byok`)**
  - Runs on **Node.js `>=22.5.0`** built-ins (`node:http`, `node:crypto`, `node:sqlite`, custom RFC 6455 `WSServer`) with **zero external npm packages required**.
  - `AI_MODE=local` (default): deterministic stateful narrative engine for zero-cost offline testing and judge inspection.
  - `AI_MODE=byok`: env-driven SSE streaming adapter for OpenAI, Anthropic, or Google Gemini with `AbortSignal` cancellation and automatic local fallback so live calls never hit dead air.
- **Browser Phone Simulator & ConversationRelay Wire Inspector (`public/`)**
  - Connects to `/ws?inspector=1` speaking the exact same ConversationRelay JSON frames, with caller-ID switching for callback testing, mid-stream **Interrupt (Barge-In)** button, DTMF keypad, optional browser Web Speech API mic/TTS, live SQLite dossier, and a raw `TX`/`RX` protocol wire log.

---

## Quick Start (Zero Cost, Zero `npm install`)

Requires **Node.js 22.5+** (for built-in `node:sqlite`).

```bash
git clone <your-repo-url>
cd line-0200-conversationrelay-npc
cp .env.example .env
npm start
```

Open **`http://127.0.0.1:3080`** in your browser:
1. Click **Dial Line 0200** as Caller A (`+14155550199`).
2. Say or click *"I left a black umbrella on the 1:40 train."* — watch streamed `text` chunks arrive and Shelf Tag `L0200-S1-...` persist to SQLite.
3. Ask *"Why do you keep the window open five centimeters?"* and click **Interrupt (Barge-In)** mid-stream — watch the `interrupt` frame cancel streaming and truncate the transcript.
4. Click **Hang Up**, then click **Dial Line 0200** again with the same number — Min immediately recognizes your number and recalls your umbrella tag.
5. Press **DTMF `3`** to unlatch Drawer 3 and uncover the 02:14 rail stub.

Run the automated test suite:

```bash
npm test
```

---

## Connect to a Real Twilio Phone Number (1-Click Tunnel Setup)

> **Honest Scope Note**: Out of the box, this repository runs completely locally with zero Twilio or LLM spend (`AI_MODE=local`). To take real PSTN phone calls over Twilio ConversationRelay, you need an upgraded Twilio account (the hackathon provides a $25 promo code for registered entrants; ConversationRelay is unavailable on free trial accounts) and a public HTTPS tunnel.

### Step 1: Expose your local server over HTTPS/WSS

Using **Cloudflare Tunnel** (no account required):
```bash
cloudflared tunnel --url http://127.0.0.1:3080
```
Or using **ngrok**:
```bash
ngrok http 3080
```

Copy the generated HTTPS URL (e.g. `https://random-name.trycloudflare.com`).

### Step 2: Configure `.env`

```env
PORT=3080
PUBLIC_BASE_URL=https://random-name.trycloudflare.com

# Optional: switch to your own LLM provider (defaults to local narrative brain)
AI_MODE=byok
LLM_PROVIDER=openai
OPENAI_API_KEY=your_key_here

# Production Twilio webhook & outbound endpoint security
TWILIO_ACCOUNT_SID=ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
TWILIO_AUTH_TOKEN=your_twilio_auth_token
TWILIO_PHONE_NUMBER=+1XXXXXXXXXX
TWILIO_VALIDATE_SIGNATURE=true
OUTBOUND_ACCESS_TOKEN=choose_a_strong_random_secret_for_public_deployments
OUTBOUND_MAX_PER_HOUR=5
```

Restart the server (`npm start`).

### Step 3: Wire the Twilio Console Webhook

1. Open **Twilio Console → Phone Numbers → Manage → Active numbers** and click your number.
2. Under **Voice Configuration → A call comes in**, choose **Webhook**.
3. Set URL to `https://random-name.trycloudflare.com/twiml` with method **HTTP POST**.
4. Save and dial your Twilio phone number from any real phone.

You can also inspect the exact TwiML XML locally at any time by clicking **Inspect TwiML XML** in the browser UI or running:
```bash
curl -X POST http://127.0.0.1:3080/twiml -d "From=+14155550199&To=+14155550200&CallSid=CA123"
```

---

## Project Structure

```text
├── LICENSE                    # MIT License (root-level for GitHub About)
├── package.json               # Zero external dependencies, Node >=22.5 ESM
├── .env.example               # Documented environment variables (no secrets)
├── ARCHITECTURE.md            # Component, sequence, and SQLite state architecture
├── src/
│   ├── server.mjs             # HTTP server, /twiml webhook, caller API, /ws router
│   ├── ws-server.mjs          # Pure Node RFC 6455 WebSocket server
│   ├── twilio-security.mjs    # TwiML XML builder + X-Twilio-Signature HMAC-SHA1 validator
│   ├── memory-store.mjs       # node:sqlite persistent caller & session memory
│   ├── npc-brain.mjs          # Line 0200 narrative brain (local + BYOK SSE streaming)
│   └── relay-session.mjs      # ConversationRelay protocol & barge-in session controller
├── public/
│   ├── index.html             # Browser Phone Simulator & Wire Inspector UI
│   ├── styles.css             # Monochrome nocturne station console styling
│   └── app.js                 # WebSocket ConversationRelay client + Web Speech API
└── test/
    └── server.test.mjs        # Automated tests (TwiML, HMAC, WS, barge-in, DTMF, callbacks)
```

---

## Cost Transparency

| Mode | Runtime Cost | What Is Metered |
| --- | --- | --- |
| **Local Browser Simulator (`AI_MODE=local`)** | **$0.00** | Runs 100% locally via Node.js built-ins (`node:sqlite` + local deterministic narrative engine + optional browser Web Speech API). Zero Twilio or LLM API charges. |
| **Live Twilio PSTN Calls (`POST /twiml` + `WS /ws`)** | **Metered Twilio usage** | Live calls incur standard **Twilio Programmable Voice**, **ConversationRelay**, **STT** (e.g., Deepgram), and **TTS** (e.g., Google Journey) per-minute/character charges against your upgraded Twilio balance (not `$0`). |
| **Optional BYOK LLM (`AI_MODE=byok`)** | **Metered LLM usage** | Calling OpenAI, Anthropic, or Gemini incurs your own provider token fees in addition to Twilio telephony costs. |

To protect promo credits on public judging deployments, `POST /api/outbound-call` supports optional `OUTBOUND_ACCESS_TOKEN` authentication (`Authorization: Bearer <token>` or `x-outbound-token`) and enforces an in-memory rolling cap of **`OUTBOUND_MAX_PER_HOUR` live calls/hour (default: `5`)**.

---

## Caller Privacy & Retention

- **Synthetic Test Scenarios Only**: Line 0200 is a fictional Lost & Found NPC prototype designed for synthetic test scenarios — callers should not share real personal, financial, or sensitive information.
- **Automatic Disclosure**: The Browser Phone UI and live call flow explicitly identify Line 0200 as an AI-powered hackathon voice NPC demo.
- **SQLite Retention & Immediate Purge**: Caller state (`call_count`, fictional shelf tags, clues, and turn transcripts) is stored locally in SQLite (`SQLITE_DB_PATH`, default `./data/line0200.sqlite`, gitignored) solely to demonstrate cross-call memory. Purge a single caller immediately via `DELETE /api/caller/<E.164>` or `POST /api/reset` (`{"callerId": "+1..."}`), or wipe all stored test records in one call via `POST /api/reset` (or the **Reset Caller** button in the simulator).

---

## License

MIT License — see [LICENSE](./LICENSE).
