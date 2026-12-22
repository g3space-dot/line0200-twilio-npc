/**
 * Line 0200 — Browser Phone Simulator & Twilio ConversationRelay Protocol Inspector.
 * Connects over WebSocket to `/ws?inspector=1` speaking the exact Twilio ConversationRelay
 * message schema (`setup`, `prompt`, `interrupt`, `dtmf` <-> streaming `text`, `end`).
 */

const $ = (id) => document.getElementById(id);

const state = {
  ws: null,
  connected: false,
  callStartedAt: 0,
  timerInterval: null,
  isClerkSpeaking: false,
  streamStartAt: 0,
  currentAssistantEl: null,
  currentAssistantBody: '',
  frameCount: 0,
  audioCtx: null,
  recognition: null,
  micActive: false,
};

const els = {
  lampDot: $('lampDot'),
  aiModeBadge: $('aiModeBadge'),
  callStateBadge: $('callStateBadge'),
  callerIdInput: $('callerIdInput'),
  btnDial: $('btnDial'),
  btnHangup: $('btnHangup'),
  btnResetCaller: $('btnResetCaller'),
  cadenceMeter: $('cadenceMeter'),
  soundCueLabel: $('soundCueLabel'),
  toggleTts: $('toggleTts'),
  toggleFoley: $('toggleFoley'),
  btnMic: $('btnMic'),
  transcript: $('transcript'),
  promptForm: $('promptForm'),
  promptInput: $('promptInput'),
  btnInterrupt: $('btnInterrupt'),
  btnSend: $('btnSend'),
  dtmfKeys: Array.from(document.querySelectorAll('.dtmf-key')),
  quickBtns: Array.from(document.querySelectorAll('.btn-quick')),
  presetBtns: Array.from(document.querySelectorAll('[data-preset]')),
  moodBadge: $('moodBadge'),
  kpiCalls: $('kpiCalls'),
  kpiStage: $('kpiStage'),
  kpiTrust: $('kpiTrust'),
  kpiInterrupts: $('kpiInterrupts'),
  itemsList: $('itemsList'),
  cluesList: $('cluesList'),
  metricTtft: $('metricTtft'),
  metricFrames: $('metricFrames'),
  wireLog: $('wireLog'),
  btnClearLog: $('btnClearLog'),
  btnTwimlModal: $('btnTwimlModal'),
  twimlModal: $('twimlModal'),
  btnCloseTwiml: $('btnCloseTwiml'),
  twimlXmlOutput: $('twimlXmlOutput'),
};

function nowStamp() {
  return new Date().toLocaleTimeString('en-US', { hour12: false });
}

function formatDuration(ms) {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(secs / 60)).padStart(2, '0');
  const s = String(secs % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function playFoley(cue) {
  if (!els.toggleFoley.checked) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!state.audioCtx) state.audioCtx = new AudioCtx();
    const ctx = state.audioCtx;
    const now = ctx.currentTime;

    if (cue === 'brass_bell') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(1320, now);
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.55);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.56);
    } else if (cue === 'drawer_unlock' || cue === 'drawer_locked') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(cue === 'drawer_unlock' ? 240 : 120, now);
      osc.frequency.exponentialRampToValueAtTime(90, now + 0.12);
      gain.gain.setValueAtTime(0.07, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.15);
    }
  } catch {
    // ignore Web Audio restriction
  }
}

function speakText(text) {
  if (!els.toggleTts.checked || !('speechSynthesis' in window)) return;
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 0.98;
    u.pitch = 0.92;
    window.speechSynthesis.speak(u);
  } catch {
    // ignore TTS errors
  }
}

function cancelSpeech() {
  if ('speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // ignore
    }
  }
}

function setSpeaking(active) {
  state.isClerkSpeaking = active;
  els.cadenceMeter.classList.toggle('active', active);
  els.btnInterrupt.disabled = !state.connected || !active;
  if (state.connected) {
    els.callStateBadge.className = active ? 'pill pill-speaking' : 'pill pill-live';
  }
}

function updateControls() {
  const on = state.connected;
  els.btnDial.disabled = on;
  els.btnHangup.disabled = !on;
  els.callerIdInput.disabled = on;
  els.promptInput.disabled = !on;
  els.btnSend.disabled = !on;
  els.btnInterrupt.disabled = !on || !state.isClerkSpeaking;
  els.lampDot.classList.toggle('live', on);
  for (const k of els.dtmfKeys) k.disabled = !on;
  for (const q of els.quickBtns) q.disabled = !on;
  if (state.recognition) {
    els.btnMic.disabled = !on;
  }
}

function clearEmptyTranscript() {
  const empty = els.transcript.querySelector('.empty-state');
  if (empty) empty.remove();
}

function appendTranscript(role, text, badge = '') {
  clearEmptyTranscript();
  const box = document.createElement('div');
  box.className = `msg msg-${role}`;

  if (role === 'system') {
    box.textContent = text;
  } else {
    const head = document.createElement('div');
    head.className = 'msg-head';
    head.innerHTML = `<span>${role === 'assistant' ? 'MIN · DESK 0200' : 'CALLER'}</span><span>${badge || nowStamp()}</span>`;
    const body = document.createElement('div');
    body.className = 'msg-body';
    body.textContent = text;
    box.appendChild(head);
    box.appendChild(body);
  }

  els.transcript.appendChild(box);
  els.transcript.scrollTop = els.transcript.scrollHeight;
  return box;
}

function logWire(direction, payload, extraClass = '') {
  const empty = els.wireLog.querySelector('.wire-empty');
  if (empty) empty.remove();

  state.frameCount += 1;
  els.metricFrames.textContent = `FRAMES: ${state.frameCount}`;

  const row = document.createElement('div');
  row.className = `wire-item ${direction === 'TX' ? 'wire-tx' : 'wire-rx'} ${extraClass}`.trim();

  const top = document.createElement('div');
  top.className = 'wire-top';
  top.innerHTML = `<span>${direction} · ${payload.type || 'frame'}</span><span>${nowStamp()}</span>`;

  const pre = document.createElement('div');
  pre.className = 'wire-json';
  pre.textContent = JSON.stringify(payload);

  row.appendChild(top);
  row.appendChild(pre);
  els.wireLog.appendChild(row);
  els.wireLog.scrollTop = els.wireLog.scrollHeight;
}

function renderDossier(caller) {
  if (!caller) {
    els.kpiCalls.textContent = '0';
    els.kpiStage.textContent = '1 / 4';
    els.kpiTrust.textContent = '12';
    els.kpiInterrupts.textContent = '0';
    els.moodBadge.textContent = 'MOOD: DRY';
    els.soundCueLabel.textContent = 'WINDOW: 5cm · WET ASPHALT';
    els.itemsList.innerHTML = '<span class="chip chip-muted">No items logged yet</span>';
    els.cluesList.innerHTML = '<span class="chip chip-muted">None discovered yet</span>';
    return;
  }

  els.kpiCalls.textContent = String(caller.callCount);
  els.kpiStage.textContent = `${caller.episodeStage} / 4`;
  els.kpiTrust.textContent = String(caller.trustScore);
  els.kpiInterrupts.textContent = String(caller.interruptionCount);
  els.moodBadge.textContent = `MOOD: ${String(caller.mood || 'dry').toUpperCase()}`;
  els.soundCueLabel.textContent = `WINDOW: ${caller.windowOpenCm || 5}cm · ${
    caller.windowOpenCm === 8 ? 'RAIN LOUDER' : 'WET ASPHALT'
  }`;

  if (caller.itemsLogged && caller.itemsLogged.length > 0) {
    els.itemsList.innerHTML = '';
    for (const item of caller.itemsLogged) {
      const span = document.createElement('span');
      span.className = 'chip';
      span.textContent = `${item.tag} · ${item.label} (${item.shelf})`;
      els.itemsList.appendChild(span);
    }
  } else {
    els.itemsList.innerHTML = '<span class="chip chip-muted">No items logged yet</span>';
  }

  if (caller.cluesUnlocked && caller.cluesUnlocked.length > 0) {
    els.cluesList.innerHTML = '';
    for (const clue of caller.cluesUnlocked) {
      const span = document.createElement('span');
      span.className = 'chip chip-clue';
      span.textContent = clue;
      els.cluesList.appendChild(span);
    }
  } else {
    els.cluesList.innerHTML = '<span class="chip chip-muted">None discovered yet</span>';
  }
}

async function refreshDossierFromApi() {
  const from = els.callerIdInput.value.trim() || '+14155550199';
  try {
    const res = await fetch(`/api/caller/${encodeURIComponent(from)}`);
    if (!res.ok) {
      renderDossier(null);
      return;
    }
    const data = await res.json();
    renderDossier(data.caller);
  } catch {
    // ignore
  }
}

function sendFrame(payload, extraClass = '') {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  state.ws.send(JSON.stringify(payload));
  logWire('TX', payload, extraClass);
}

function dialCall() {
  if (state.connected) return;
  const from = els.callerIdInput.value.trim() || '+14155550199';
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${location.host}/ws?inspector=1`;

  const ws = new WebSocket(wsUrl);
  state.ws = ws;

  ws.addEventListener('open', () => {
    state.connected = true;
    state.callStartedAt = Date.now();
    state.currentAssistantEl = null;
    state.currentAssistantBody = '';
    updateControls();

    els.callStateBadge.className = 'pill pill-live';
    els.callStateBadge.textContent = 'ON CALL · 00:00';
    state.timerInterval = setInterval(() => {
      const prefix = state.isClerkSpeaking ? 'MIN SPEAKING' : 'ON CALL';
      els.callStateBadge.textContent = `${prefix} · ${formatDuration(Date.now() - state.callStartedAt)}`;
    }, 500);

    appendTranscript('system', `Connected to Line 0200 as ${from}`);

    // Send Twilio ConversationRelay `setup` frame
    sendFrame({
      type: 'setup',
      sessionId: `VX-SIM-${Date.now().toString(36)}`,
      callSid: `CA-SIM-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
      from,
      to: '+14155550200',
      direction: 'inbound',
      callStatus: 'in-progress',
      customParameters: { streamWelcome: 'true' },
    });
  });

  ws.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }

    if (msg.type === 'text') {
      if (!state.currentAssistantEl) {
        state.streamStartAt = Date.now();
        state.currentAssistantBody = '';
        state.currentAssistantEl = appendTranscript('assistant', '');
        setSpeaking(true);
      }
      state.currentAssistantBody += msg.token || '';
      const bodyEl = state.currentAssistantEl.querySelector('.msg-body');
      if (bodyEl) bodyEl.textContent = state.currentAssistantBody;
      els.transcript.scrollTop = els.transcript.scrollHeight;

      logWire('RX', msg);

      if (msg.last) {
        const spoken = state.currentAssistantBody.trim();
        state.currentAssistantEl = null;
        setSpeaking(false);
        if (spoken) speakText(spoken);
      }
      return;
    }

    if (msg.type === 'end') {
      logWire('RX', msg);
      appendTranscript('system', 'Desk closed the line (Twilio `end` frame received).');
      hangupCall();
      return;
    }

    if (msg.type === 'meta') {
      logWire('RX', { type: 'meta', event: msg.event, firstTokenMs: msg.firstTokenMs, soundCue: msg.soundCue });
      if (msg.caller) renderDossier(msg.caller);
      if (msg.firstTokenMs !== undefined) {
        els.metricTtft.textContent = `TTFT: ${msg.firstTokenMs}ms`;
      }
      if (msg.soundCue) {
        playFoley(msg.soundCue);
      }
      return;
    }

    logWire('RX', msg);
  });

  ws.addEventListener('close', () => {
    cleanupCallState('Line disconnected.');
  });

  ws.addEventListener('error', () => {
    cleanupCallState('WebSocket connection error.');
  });
}

function cleanupCallState(note) {
  if (state.timerInterval) {
    clearInterval(state.timerInterval);
    state.timerInterval = null;
  }
  cancelSpeech();
  const wasConnected = state.connected;
  state.connected = false;
  state.ws = null;
  state.currentAssistantEl = null;
  setSpeaking(false);
  updateControls();
  els.callStateBadge.className = 'pill pill-standby';
  els.callStateBadge.textContent = 'STANDBY · 00:00';
  if (wasConnected && note) {
    appendTranscript('system', note);
  }
}

function hangupCall() {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.close(1000, 'Caller hung up');
  }
  cleanupCallState('Caller hung up. Dial again with the same number to test callback memory.');
}

function sendVoicePrompt(text) {
  const clean = String(text || '').trim();
  if (!clean || !state.connected) return;

  // If Min is still speaking, automatically fire a real ConversationRelay `interrupt` first!
  if (state.isClerkSpeaking) {
    triggerBargeIn();
  }

  appendTranscript('user', clean);
  sendFrame({
    type: 'prompt',
    voicePrompt: clean,
    lang: 'en-US',
    last: true,
  });
}

function triggerBargeIn() {
  if (!state.connected) return;
  const spokenSoFar = state.currentAssistantBody.trim();
  const durationMs = state.streamStartAt ? Date.now() - state.streamStartAt : 350;

  cancelSpeech();
  if (state.currentAssistantEl) {
    const tag = document.createElement('div');
    tag.className = 'interrupt-tag';
    tag.textContent = `INTERRUPTED MID-SENTENCE (${durationMs}ms)`;
    state.currentAssistantEl.appendChild(tag);
    state.currentAssistantEl = null;
  }
  setSpeaking(false);

  sendFrame(
    {
      type: 'interrupt',
      utteranceUntilInterrupt: spokenSoFar,
      durationUntilInterruptMs: durationMs,
    },
    'wire-int'
  );
  appendTranscript('system', `Barge-in sent — truncated at "${spokenSoFar.slice(0, 64)}${spokenSoFar.length > 64 ? '...' : ''}"`);
}

function sendDtmf(digit) {
  if (!state.connected) return;
  appendTranscript('user', `[Pressed DTMF ${digit}]`);
  sendFrame({
    type: 'dtmf',
    digit: String(digit),
  });
}

async function openTwimlModal() {
  const from = els.callerIdInput.value.trim() || '+14155550199';
  els.twimlModal.classList.remove('hidden');
  els.twimlXmlOutput.textContent = 'Fetching POST /twiml...';
  try {
    const res = await fetch('/twiml', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ From: from, To: '+14155550200', CallSid: 'CA-PREVIEW' }).toString(),
    });
    els.twimlXmlOutput.textContent = await res.text();
  } catch (err) {
    els.twimlXmlOutput.textContent = `Error fetching /twiml: ${err.message}`;
  }
}

function initSpeechRecognition() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    els.btnMic.textContent = 'Mic N/A';
    els.btnMic.disabled = true;
    return;
  }
  const rec = new SR();
  rec.lang = 'en-US';
  rec.interimResults = false;
  rec.continuous = false;
  rec.onresult = (ev) => {
    const spoken = ev.results?.[0]?.[0]?.transcript || '';
    if (spoken) sendVoicePrompt(spoken);
  };
  rec.onend = () => {
    state.micActive = false;
    els.btnMic.textContent = 'Mic Off';
  };
  state.recognition = rec;
  els.btnMic.addEventListener('click', () => {
    if (!state.connected || !state.recognition) return;
    if (state.micActive) {
      state.recognition.stop();
    } else {
      state.micActive = true;
      els.btnMic.textContent = 'Listening...';
      state.recognition.start();
    }
  });
}

async function bootstrap() {
  try {
    const res = await fetch('/health');
    if (res.ok) {
      const h = await res.json();
      els.aiModeBadge.textContent = `MODE: ${String(h.aiMode || 'local').toUpperCase()}`;
    }
  } catch {
    // ignore
  }
  await refreshDossierFromApi();
  initSpeechRecognition();
  updateControls();
}

// Event Listeners
els.btnDial.addEventListener('click', dialCall);
els.btnHangup.addEventListener('click', hangupCall);
els.btnInterrupt.addEventListener('click', triggerBargeIn);
els.btnClearLog.addEventListener('click', () => {
  state.frameCount = 0;
  els.metricFrames.textContent = 'FRAMES: 0';
  els.wireLog.innerHTML = '<div class="wire-empty">Protocol log cleared.</div>';
});

els.promptForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const val = els.promptInput.value;
  els.promptInput.value = '';
  sendVoicePrompt(val);
});

for (const q of els.quickBtns) {
  q.addEventListener('click', () => sendVoicePrompt(q.dataset.prompt));
}

for (const k of els.dtmfKeys) {
  k.addEventListener('click', () => sendDtmf(k.dataset.digit));
}

for (const p of els.presetBtns) {
  p.addEventListener('click', () => {
    if (state.connected) return;
    els.callerIdInput.value = p.dataset.preset;
    refreshDossierFromApi();
  });
}

els.callerIdInput.addEventListener('change', refreshDossierFromApi);

els.btnResetCaller.addEventListener('click', async () => {
  const from = els.callerIdInput.value.trim() || '+14155550199';
  if (state.connected) hangupCall();
  await fetch(`/api/caller/${encodeURIComponent(from)}`, { method: 'DELETE' });
  renderDossier(null);
  appendTranscript('system', `SQLite memory reset for ${from}. Next dial starts at Call #1.`);
});

els.btnTwimlModal.addEventListener('click', openTwimlModal);
els.btnCloseTwiml.addEventListener('click', () => els.twimlModal.classList.add('hidden'));
els.twimlModal.addEventListener('click', (ev) => {
  if (ev.target === els.twimlModal) els.twimlModal.classList.add('hidden');
});

bootstrap();
