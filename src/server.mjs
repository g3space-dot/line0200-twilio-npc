/**
 * Line 0200 — The 5cm Window Lost & Found
 * Twilio ConversationRelay HTTP + WebSocket Server (Pure Node.js ESM).
 *
 * Endpoints:
 *  - POST /twiml (and GET /twiml): Returns valid Twilio <ConversationRelay> TwiML XML
 *    with optional X-Twilio-Signature HMAC-SHA1 verification.
 *  - WS   /ws: Strict Twilio ConversationRelay WebSocket protocol handler.
 *  - WS   /ws?inspector=1: Same ConversationRelay protocol + sideband telemetry for local UI.
 *  - GET  /health: Service status, AI mode, SQLite stats.
 *  - GET  /api/callers, GET /api/caller/:from, DELETE /api/caller/:from: Caller memory dossier API.
 *  - POST /api/outbound-call: Optional Twilio REST outbound call trigger (honest dry-run in local mode).
 *  - GET  /*: Browser Phone Simulator & ConversationRelay Inspector UI.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { WSServer } from './ws-server.mjs';
import { MemoryStore } from './memory-store.mjs';
import { buildWelcomeGreeting } from './npc-brain.mjs';
import { RelaySession } from './relay-session.mjs';
import {
  buildConversationRelayTwiml,
  resolveWebSocketUrl,
  validateTwilioSignature,
} from './twilio-security.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

export function readConfig(overrides = {}) {
  loadDotEnv(path.resolve(__dirname, '../.env'));
  return {
    port: Number(overrides.port ?? process.env.PORT ?? 3080),
    host: overrides.host ?? process.env.HOST ?? '127.0.0.1',
    publicBaseUrl: overrides.publicBaseUrl ?? process.env.PUBLIC_BASE_URL ?? '',
    sqliteDbPath: overrides.sqliteDbPath ?? process.env.SQLITE_DB_PATH ?? path.resolve(__dirname, '../data/line0200.sqlite'),
    aiMode: (overrides.aiMode ?? process.env.AI_MODE ?? 'local').toLowerCase(),
    llmProvider: (overrides.llmProvider ?? process.env.LLM_PROVIDER ?? 'openai').toLowerCase(),
    llmModel: overrides.llmModel ?? process.env.LLM_MODEL ?? '',
    localChunkMs: Number(overrides.localChunkMs ?? process.env.LOCAL_STREAM_CHUNK_MS ?? 55),
    twilioAccountSid: overrides.twilioAccountSid ?? process.env.TWILIO_ACCOUNT_SID ?? '',
    twilioAuthToken: overrides.twilioAuthToken ?? process.env.TWILIO_AUTH_TOKEN ?? '',
    twilioPhoneNumber: overrides.twilioPhoneNumber ?? process.env.TWILIO_PHONE_NUMBER ?? '',
    outboundAccessToken: overrides.outboundAccessToken ?? process.env.OUTBOUND_ACCESS_TOKEN ?? '',
    outboundMaxPerHour: Number(overrides.outboundMaxPerHour ?? process.env.OUTBOUND_MAX_PER_HOUR ?? 5),
    validateSignature:
      overrides.validateSignature !== undefined
        ? Boolean(overrides.validateSignature)
        : String(process.env.TWILIO_VALIDATE_SIGNATURE || 'false').toLowerCase() === 'true',
    ttsProvider: overrides.ttsProvider ?? process.env.TWILIO_TTS_PROVIDER ?? 'Google',
    voice: overrides.voice ?? process.env.TWILIO_VOICE ?? 'en-US-Journey-D',
    transcriptionProvider: overrides.transcriptionProvider ?? process.env.TWILIO_TRANSCRIPTION_PROVIDER ?? 'Deepgram',
    speechModel: overrides.speechModel ?? process.env.TWILIO_SPEECH_MODEL ?? 'nova-3-general',
    language: overrides.language ?? process.env.TWILIO_LANGUAGE ?? 'en-US',
  };
}

function readBody(req, limitBytes = 65536) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseParams(rawBody, contentType = '') {
  if (!rawBody) return {};
  if (contentType.includes('application/json')) {
    try {
      return JSON.parse(rawBody);
    } catch {
      return {};
    }
  }
  const sp = new URLSearchParams(rawBody);
  const out = {};
  for (const [k, v] of sp.entries()) {
    out[k] = v;
  }
  return out;
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function safeTokenEquals(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractOutboundToken(req) {
  const authHeader = String(req.headers.authorization || '').trim();
  if (/^Bearer\s+/i.test(authHeader)) {
    return authHeader.replace(/^Bearer\s+/i, '').trim();
  }
  return String(req.headers['x-outbound-token'] || '').trim();
}

export function createAppServer(overrides = {}) {
  const config = readConfig(overrides);
  const memoryStore = new MemoryStore(config.sqliteDbPath);
  const fetchImpl = overrides.fetchImpl || globalThis.fetch;
  const outboundCallTimestamps = [];
  const ONE_HOUR_MS = 60 * 60 * 1000;

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = urlObj.pathname;

      // 1. Health check
      if (req.method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, {
          ok: true,
          service: 'line-0200-conversationrelay-npc',
          aiMode: config.aiMode,
          llmProvider: config.llmProvider,
          signatureValidationEnabled: Boolean(config.validateSignature && config.twilioAuthToken),
          twilioOutboundReady: Boolean(
            config.twilioAccountSid && config.twilioAuthToken && config.twilioPhoneNumber && config.publicBaseUrl
          ),
          knownCallers: memoryStore.listCallers(100).length,
          wsPath: '/ws',
          twimlPath: '/twiml',
        });
      }

      // 2. Twilio TwiML Webhook (POST /twiml or GET /twiml preview)
      if ((req.method === 'POST' || req.method === 'GET') && pathname === '/twiml') {
        const rawBody = req.method === 'POST' ? await readBody(req) : '';
        const params =
          req.method === 'POST'
            ? parseParams(rawBody, req.headers['content-type'] || '')
            : Object.fromEntries(urlObj.searchParams.entries());

        if (config.validateSignature && config.twilioAuthToken) {
          const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
          const host = req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${config.port}`;
          const fullUrl = config.publicBaseUrl
            ? `${config.publicBaseUrl.replace(/\/+$/, '')}${req.url}`
            : `${proto}://${host}${req.url}`;

          const valid = validateTwilioSignature({
            authToken: config.twilioAuthToken,
            signature: req.headers['x-twilio-signature'],
            fullUrl,
            params: req.method === 'POST' ? params : {},
          });
          if (!valid) {
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Invalid X-Twilio-Signature');
            return;
          }
        }

        const from = params.From || params.from || '';
        const existingCaller = from ? memoryStore.getCaller(from) : null;
        // Preview what the next call's greeting will sound like
        const greetingCaller = existingCaller
          ? { ...existingCaller, callCount: existingCaller.callCount + 1 }
          : { callCount: 1, itemsLogged: [], cluesUnlocked: [], callerName: '' };

        const wsUrl = resolveWebSocketUrl(req, config.publicBaseUrl);
        const xml = buildConversationRelayTwiml({
          wsUrl,
          welcomeGreeting: buildWelcomeGreeting(greetingCaller),
          ttsProvider: config.ttsProvider,
          voice: config.voice,
          transcriptionProvider: config.transcriptionProvider,
          speechModel: config.speechModel,
          language: config.language,
          customParameters: from ? { callerId: from } : {},
        });

        res.writeHead(200, {
          'Content-Type': 'text/xml; charset=utf-8',
          'Content-Length': Buffer.byteLength(xml),
          'Cache-Control': 'no-store',
        });
        res.end(xml);
        return;
      }

      // 3. Caller Memory Inspection API
      if (req.method === 'GET' && pathname === '/api/callers') {
        return sendJson(res, 200, { callers: memoryStore.listCallers(30) });
      }

      if (pathname.startsWith('/api/caller/')) {
        const callerId = decodeURIComponent(pathname.slice('/api/caller/'.length));
        if (req.method === 'GET') {
          const caller = memoryStore.getCaller(callerId);
          if (!caller) return sendJson(res, 404, { error: 'Caller not found', callerId });
          return sendJson(res, 200, {
            caller,
            recentTurns: memoryStore.getRecentTurns(callerId, 20),
          });
        }
        if (req.method === 'DELETE') {
          const deleted = memoryStore.deleteCaller(callerId);
          return sendJson(res, 200, { deleted, callerId });
        }
      }

      // 3b. SQLite Privacy Reset / Purge Endpoint (`POST /api/reset`)
      if (req.method === 'POST' && pathname === '/api/reset') {
        const rawBody = await readBody(req);
        const body = parseParams(rawBody, req.headers['content-type'] || '');
        const callerId = String(body.callerId || urlObj.searchParams.get('callerId') || '').trim();
        if (callerId) {
          const deleted = memoryStore.deleteCaller(callerId);
          return sendJson(res, 200, { reset: true, scope: 'caller', callerId, deleted });
        }
        const purgedCallers = memoryStore.resetAll();
        return sendJson(res, 200, { reset: true, scope: 'all', purgedCallers });
      }

      // 4. Optional Outbound Call Trigger (protected by optional OUTBOUND_ACCESS_TOKEN + hourly rate limit)
      if (req.method === 'POST' && pathname === '/api/outbound-call') {
        if (config.outboundAccessToken) {
          const suppliedToken = extractOutboundToken(req);
          if (!safeTokenEquals(suppliedToken, config.outboundAccessToken)) {
            return sendJson(res, 401, {
              error: 'Unauthorized: provide a valid Authorization: Bearer <token> or x-outbound-token header.',
            });
          }
        }

        const rawBody = await readBody(req);
        const body = parseParams(rawBody, req.headers['content-type'] || '');
        const to = String(body.to || '').trim();
        if (!/^\+[1-9]\d{6,14}$/.test(to)) {
          return sendJson(res, 400, {
            error: 'Provide a valid E.164 phone number in `to` (e.g. +14155550199).',
          });
        }

        if (
          !config.twilioAccountSid ||
          !config.twilioAuthToken ||
          !config.twilioPhoneNumber ||
          !config.publicBaseUrl
        ) {
          return sendJson(res, 200, {
            mode: 'dry-run',
            message:
              'Twilio live outbound credentials (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER, PUBLIC_BASE_URL) are not configured. Use the Browser Phone Simulator for zero-cost local calls, or set env vars for live PSTN outbound dialing.',
            wouldDial: to,
            twimlEndpoint: '/twiml',
          });
        }

        // Enforce rolling per-hour cap on live PSTN outbound calls to protect promo credits
        const nowMs = Date.now();
        while (outboundCallTimestamps.length > 0 && nowMs - outboundCallTimestamps[0] >= ONE_HOUR_MS) {
          outboundCallTimestamps.shift();
        }
        const maxPerHour = Math.max(1, Number(config.outboundMaxPerHour || 5));
        if (outboundCallTimestamps.length >= maxPerHour) {
          const oldest = outboundCallTimestamps[0];
          const retryAfterSeconds = Math.max(1, Math.ceil((oldest + ONE_HOUR_MS - nowMs) / 1000));
          return sendJson(res, 429, {
            error: `Outbound PSTN rate limit exceeded (max ${maxPerHour} live calls/hour).`,
            limitPerHour: maxPerHour,
            retryAfterSeconds,
          });
        }
        outboundCallTimestamps.push(nowMs);

        const twimlUrl = `${config.publicBaseUrl.replace(/\/+$/, '')}/twiml`;
        const auth = Buffer.from(`${config.twilioAccountSid}:${config.twilioAuthToken}`).toString('base64');
        const form = new URLSearchParams({
          To: to,
          From: config.twilioPhoneNumber,
          Url: twimlUrl,
        });

        const twilioRes = await fetchImpl(
          `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(config.twilioAccountSid)}/Calls.json`,
          {
            method: 'POST',
            headers: {
              Authorization: `Basic ${auth}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: form.toString(),
          }
        );
        const data = await twilioRes.json();
        return sendJson(res, twilioRes.ok ? 201 : twilioRes.status, {
          mode: 'live',
          callSid: data.sid,
          status: data.status,
          error: data.message,
        });
      }

      // 5. Static frontend files (`public/`)
      if (req.method === 'GET') {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const safePath = path.resolve(PUBLIC_DIR, rel);
        if (!safePath.startsWith(PUBLIC_DIR) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }
        const ext = path.extname(safePath).toLowerCase();
        const content = fs.readFileSync(safePath);
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Content-Length': content.length,
        });
        res.end(content);
        return;
      }

      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
    } catch (err) {
      sendJson(res, 500, { error: err?.message || 'Internal Server Error' });
    }
  });

  const wsServer = new WSServer(server, { pathPrefix: '/ws' });
  const activeSessions = new Set();

  wsServer.on('connection', (ws, _req, parsedUrl) => {
    const inspectorMode = parsedUrl.searchParams.get('inspector') === '1';
    const session = new RelaySession({ ws, memoryStore, config, inspectorMode });
    activeSessions.add(session);
    ws.on('close', () => activeSessions.delete(session));
  });

  return {
    server,
    wsServer,
    memoryStore,
    config,
    async listen() {
      await new Promise((resolve) => server.listen(config.port, config.host, resolve));
      const addr = server.address();
      return {
        host: addr.address,
        port: addr.port,
        baseUrl: `http://${addr.address}:${addr.port}`,
        wsUrl: `ws://${addr.address}:${addr.port}/ws`,
      };
    },
    async close() {
      wsServer.closeAll();
      await new Promise((resolve) => server.close(() => resolve()));
      memoryStore.close();
    },
  };
}

// Run standalone if invoked directly
const isDirect = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirect) {
  const app = createAppServer();
  app.listen().then(({ baseUrl, wsUrl }) => {
    console.log(`[Line 0200] Listening on ${baseUrl}`);
    console.log(`[Line 0200] TwiML Webhook:   ${baseUrl}/twiml`);
    console.log(`[Line 0200] Relay WebSocket: ${wsUrl}`);
    console.log(`[Line 0200] AI Brain Mode:   ${app.config.aiMode} (${app.config.llmProvider})`);
  });

  const shutdown = () => {
    app.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
