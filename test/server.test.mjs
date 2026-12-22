import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppServer } from '../src/server.mjs';
import { computeTwilioSignature } from '../src/twilio-security.mjs';

function tempDbPath(name) {
  return path.join(os.tmpdir(), `line0200-test-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
}

function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue = [];
    const waiters = [];

    ws.addEventListener('message', (ev) => {
      const parsed = JSON.parse(ev.data);
      if (waiters.length > 0) {
        const next = waiters.shift();
        next(parsed);
      } else {
        queue.push(parsed);
      }
    });

    const helper = {
      ws,
      send(obj) {
        ws.send(JSON.stringify(obj));
      },
      nextFrame(timeoutMs = 4000) {
        if (queue.length > 0) return Promise.resolve(queue.shift());
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error('WS_FRAME_TIMEOUT')), timeoutMs);
          waiters.push((msg) => {
            clearTimeout(timer);
            res(msg);
          });
        });
      },
      async collectTurnText(timeoutMs = 5000) {
        let text = '';
        let chunks = 0;
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const frame = await helper.nextFrame(Math.max(100, deadline - Date.now()));
          if (frame.type === 'text') {
            text += frame.token || '';
            chunks += 1;
            if (frame.last) {
              return { text: text.trim(), chunks };
            }
          }
        }
        throw new Error('TURN_TEXT_TIMEOUT');
      },
      close() {
        ws.close();
      },
    };

    ws.addEventListener('open', () => resolve(helper));
    ws.addEventListener('error', reject);
  });
}

test('POST /twiml returns valid ConversationRelay XML and enforces X-Twilio-Signature when enabled', async (t) => {
  const dbPath = tempDbPath('twiml');
  const authToken = 'test_twilio_auth_token_for_unit_test_only';
  const app = createAppServer({
    port: 0,
    sqliteDbPath: dbPath,
    twilioAuthToken: authToken,
    validateSignature: true,
    publicBaseUrl: 'https://line0200.example.test',
    localChunkMs: 5,
  });

  t.after(async () => {
    await app.close();
    for (const ext of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + ext)) fs.unlinkSync(dbPath + ext);
    }
  });

  const { baseUrl } = await app.listen();
  const params = { From: '+14155550199', To: '+14155550200', CallSid: 'CA123456' };
  const formBody = new URLSearchParams(params).toString();

  // 1. Missing/bad signature rejected with 403
  const badRes = await fetch(`${baseUrl}/twiml`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': 'invalid' },
    body: formBody,
  });
  assert.equal(badRes.status, 403);

  // 2. Valid HMAC-SHA1 signature accepted with valid ConversationRelay XML
  const sig = computeTwilioSignature(authToken, 'https://line0200.example.test/twiml', params);
  const okRes = await fetch(`${baseUrl}/twiml`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Twilio-Signature': sig,
    },
    body: formBody,
  });
  assert.equal(okRes.status, 200);
  assert.match(okRes.headers.get('content-type') || '', /text\/xml/);

  const xml = await okRes.text();
  assert.match(xml, /<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(xml, /<Response>/);
  assert.match(xml, /<Connect>/);
  assert.match(xml, /<ConversationRelay\b/);
  assert.match(xml, /url="wss:\/\/line0200\.example\.test\/ws"/);
  assert.match(xml, /interruptible="any"/);
  assert.match(xml, /dtmfDetection="true"/);
  assert.match(xml, /welcomeGreeting="[^"]*five centimeters[^"]*"/i);
});

test('ConversationRelay WS lifecycle: setup -> prompt -> streaming text -> barge-in interrupt -> DTMF', async (t) => {
  const dbPath = tempDbPath('ws-flow');
  const app = createAppServer({
    port: 0,
    sqliteDbPath: dbPath,
    localChunkMs: 25,
  });

  t.after(async () => {
    await app.close();
    for (const ext of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + ext)) fs.unlinkSync(dbPath + ext);
    }
  });

  const { baseUrl, wsUrl } = await app.listen();
  const caller = '+14155550199';

  // Strict Twilio endpoint (/ws without inspector=1) must emit ONLY spec frames (no meta)
  const client = await openWs(wsUrl);
  client.send({
    type: 'setup',
    sessionId: 'VX-TEST-1',
    callSid: 'CA-TEST-1',
    from: caller,
    to: '+14155550200',
  });

  // Prompt 1: log a lost black umbrella
  client.send({
    type: 'prompt',
    voicePrompt: 'I left a black umbrella on the 1:40 train.',
    lang: 'en-US',
    last: true,
  });

  const turn1 = await client.collectTurnText();
  assert.ok(turn1.chunks >= 3, `Expected multi-chunk streaming, got ${turn1.chunks}`);
  assert.match(turn1.text, /black umbrella/i);
  assert.match(turn1.text, /L0200-S1-/);

  // Prompt 2 + mid-stream barge-in interrupt!
  client.send({
    type: 'prompt',
    voicePrompt: 'Why do you keep the window open five centimeters?',
    lang: 'en-US',
    last: true,
  });

  // Read first 2 streamed chunks, then fire an `interrupt` frame mid-sentence
  const c1 = await client.nextFrame();
  const c2 = await client.nextFrame();
  assert.equal(c1.type, 'text');
  assert.equal(c2.type, 'text');
  const partialSpoken = `${c1.token}${c2.token}`.trim();

  client.send({
    type: 'interrupt',
    utteranceUntilInterrupt: partialSpoken,
    durationUntilInterruptMs: 640,
  });

  // Wait briefly so abort completes cleanly, then send follow-up prompt
  await new Promise((r) => setTimeout(r, 90));
  client.send({
    type: 'prompt',
    voicePrompt: 'Never mind the rain, open Drawer 3.',
    lang: 'en-US',
    last: true,
  });

  // Drain any stale pre-abort chunk if queued, then collect the post-interrupt reply
  let afterInterruptText = '';
  for (let i = 0; i < 40; i++) {
    const f = await client.nextFrame(3000);
    if (f.type === 'text') {
      afterInterruptText += f.token || '';
      if (f.last && /cut me off|Drawer Three/i.test(afterInterruptText)) {
        break;
      }
      if (f.last) afterInterruptText = '';
    }
  }
  assert.match(afterInterruptText, /cut me off/i);
  assert.match(afterInterruptText, /Drawer Three/i);

  // DTMF 5 toggles the 5cm window to 8cm
  client.send({ type: 'dtmf', digit: '5' });
  const dtmfTurn = await client.collectTurnText();
  assert.match(dtmfTurn.text, /eight centimeters/i);

  // Verify persisted SQLite state via REST API
  const dossierRes = await fetch(`${baseUrl}/api/caller/${encodeURIComponent(caller)}`);
  assert.equal(dossierRes.status, 200);
  const { caller: saved } = await dossierRes.json();
  assert.equal(saved.callCount, 1);
  assert.equal(saved.interruptionCount, 1);
  assert.equal(saved.windowOpenCm, 8);
  assert.ok(saved.itemsLogged.some((i) => i.key === 'umbrella'));
  assert.ok(saved.cluesUnlocked.includes('unclaimed_drawer_3'));
  assert.ok(saved.cluesUnlocked.includes('wet_asphalt_5cm'));

  client.close();
});

test('Multi-call SQLite callback persistence across reconnects + BYOK fallback safety', async (t) => {
  const dbPath = tempDbPath('callback');
  const app = createAppServer({
    port: 0,
    sqliteDbPath: dbPath,
    aiMode: 'byok', // deliberately enable byok with no API key to verify fail-safe local fallback
    llmProvider: 'openai',
    localChunkMs: 5,
  });

  t.after(async () => {
    await app.close();
    for (const ext of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + ext)) fs.unlinkSync(dbPath + ext);
    }
  });

  const { baseUrl, wsUrl } = await app.listen();
  const caller = '+12125550214';

  // Call #1: log a brass lighter and disconnect
  const call1 = await openWs(`${wsUrl}?inspector=1`);
  call1.send({ type: 'setup', sessionId: 'VX-CB-1', callSid: 'CA-CB-1', from: caller, to: '+14155550200' });
  await call1.collectTurnText(); // welcome greeting

  call1.send({ type: 'prompt', voicePrompt: 'I lost my brass lighter near platform two.', last: true });
  const c1Reply = await call1.collectTurnText();
  assert.match(c1Reply.text, /brass lighter/i);
  call1.close();
  await new Promise((r) => setTimeout(r, 80));

  // Call #2: dial back from the same number — Min must remember the brass lighter immediately in greeting!
  const call2 = await openWs(`${wsUrl}?inspector=1`);
  call2.send({ type: 'setup', sessionId: 'VX-CB-2', callSid: 'CA-CB-2', from: caller, to: '+14155550200' });
  const c2Greeting = await call2.collectTurnText();
  assert.match(c2Greeting.text, /Same number/i);
  assert.match(c2Greeting.text, /brass lighter/i);

  // Press DTMF 3 on Call #2 -> Drawer 3 unlocks and reveals 02:14 stub
  call2.send({ type: 'dtmf', digit: '3' });
  const c2Drawer = await call2.collectTurnText();
  assert.match(c2Drawer.text, /zero-two-fourteen/i);

  // Confirm /twiml preview reflects returning caller state
  const twimlRes = await fetch(`${baseUrl}/twiml?From=${encodeURIComponent(caller)}`);
  const twimlXml = await twimlRes.text();
  assert.match(twimlXml, /Call number 3/i);

  // Confirm dry-run outbound call endpoint behaves honestly without credentials
  const outRes = await fetch(`${baseUrl}/api/outbound-call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: '+14155550199' }),
  });
  assert.equal(outRes.status, 200);
  const outJson = await outRes.json();
  assert.equal(outJson.mode, 'dry-run');

  call2.close();
});

test('ConversationRelay error recovery, Drawer 3 lock gate, and DTMF # end frame', async (t) => {
  const dbPath = tempDbPath('edge');
  const app = createAppServer({
    port: 0,
    sqliteDbPath: dbPath,
    localChunkMs: 5,
  });

  t.after(async () => {
    await app.close();
    for (const ext of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + ext)) fs.unlinkSync(dbPath + ext);
    }
  });

  const { wsUrl } = await app.listen();
  const client = await openWs(wsUrl);

  client.send({
    type: 'setup',
    sessionId: 'VX-EDGE-1',
    callSid: 'CA-EDGE-1',
    from: '+13105550999',
    to: '+14155550200',
  });

  // 1. Drawer 3 must remain locked for a brand-new stranger with no logged item
  client.send({ type: 'dtmf', digit: '3' });
  const lockedReply = await client.collectTurnText();
  assert.match(lockedReply.text, /Drawer Three stays locked/i);

  // 2. Recoverable `error` frame from Twilio must speak a natural line instead of silence
  client.send({ type: 'error', description: 'Transient TTS stall' });
  const errFrame = await client.nextFrame();
  assert.equal(errFrame.type, 'text');
  assert.equal(errFrame.last, true);
  assert.match(errFrame.token, /Static on the line/i);

  // 3. DTMF `#` closes the call politely and emits Twilio `end` frame with handoffData
  client.send({ type: 'dtmf', digit: '#' });
  const byeReply = await client.collectTurnText();
  assert.match(byeReply.text, /five centimeters/i);
  const endFrame = await client.nextFrame();
  assert.equal(endFrame.type, 'end');
  assert.ok(endFrame.handoffData);
  const parsedHandoff = JSON.parse(endFrame.handoffData);
  assert.equal(parsedHandoff.reason, 'npc_goodbye');

  client.close();
});
