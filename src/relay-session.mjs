/**
 * Twilio ConversationRelay WebSocket Session Controller.
 *
 * Protocol compliance:
 *  Incoming frames from Twilio: `setup`, `prompt`, `interrupt`, `dtmf`, `error`
 *  Outgoing frames to Twilio:   `text` (streaming tokens + `last: true`), `end`
 *
 * When `inspectorMode === true` (Browser Phone Simulator connecting to `/ws?inspector=1`),
 * non-invasive `meta` sideband events are also emitted so the UI can inspect live SQLite
 * caller state, latency, acoustic foley cues, and barge-in truncation without polluting
 * real Twilio PSTN connections on `/ws`.
 */

import crypto from 'node:crypto';
import { buildWelcomeGreeting, generateNpcTurn } from './npc-brain.mjs';

export class RelaySession {
  constructor({ ws, memoryStore, config, inspectorMode = false }) {
    this.ws = ws;
    this.memoryStore = memoryStore;
    this.config = config;
    this.inspectorMode = inspectorMode;

    this.sessionId = `VX-${crypto.randomBytes(6).toString('hex')}`;
    this.callSid = '';
    this.callerId = '';
    this.caller = null;
    this.isSetup = false;

    this.activeAbort = null;
    this.activeTurnText = '';
    this.activeInterruptUtterance = null;
    this.pendingInterruption = null;
    this.turnQueue = Promise.resolve();

    ws.on('message', (raw) => this._onMessage(raw));
    ws.on('close', () => this._onClose());
  }

  _sendProtocol(payload) {
    this.ws.send(JSON.stringify(payload));
  }

  _sendMeta(event, data = {}) {
    if (!this.inspectorMode) return;
    this.ws.send(
      JSON.stringify({
        type: 'meta',
        event,
        timestamp: new Date().toISOString(),
        ...data,
      })
    );
  }

  _onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
    } catch {
      this._sendMeta('warning', { message: 'Ignored malformed JSON frame' });
      return;
    }

    switch (msg.type) {
      case 'setup':
        this._handleSetup(msg);
        break;
      case 'prompt':
        if (msg.last === false) return; // wait for final transcript fragment
        this._enqueueTurn(() => this._handlePrompt(msg));
        break;
      case 'interrupt':
        this._handleInterrupt(msg);
        break;
      case 'dtmf':
        this._enqueueTurn(() => this._handleDtmf(msg));
        break;
      case 'error':
        this._handleError(msg);
        break;
      default:
        this._sendMeta('unknown_frame', { receivedType: msg.type });
        break;
    }
  }

  _enqueueTurn(fn) {
    this.turnQueue = this.turnQueue.then(fn).catch((err) => {
      this._sendMeta('error', { message: err?.message || 'Turn handler error' });
    });
  }

  _handleSetup(msg) {
    this.sessionId = msg.sessionId || this.sessionId;
    this.callSid = msg.callSid || `CA-${crypto.randomBytes(6).toString('hex')}`;
    this.callerId = msg.from || msg.customParameters?.callerId || '+15550100200';
    this.isSetup = true;

    this.caller = this.memoryStore.startCallSession({
      sessionId: this.sessionId,
      callSid: this.callSid,
      callerId: this.callerId,
      aiMode: this.config.aiMode,
    });

    const welcomeGreeting = buildWelcomeGreeting(this.caller);

    this._sendMeta('setup_ack', {
      sessionId: this.sessionId,
      callSid: this.callSid,
      caller: this.caller,
      welcomeGreeting,
      soundCue: this.caller.windowOpenCm === 8 ? 'rain_8cm_louder' : 'rain_5cm_steady',
      recentTurns: this.memoryStore.getRecentTurns(this.callerId, 12),
    });

    // For real Twilio PSTN calls, welcomeGreeting is spoken by <ConversationRelay welcomeGreeting="..."/>.
    // For browser inspector sessions (or if client explicitly requests streamWelcome), stream it over WS
    // and record the turn once streaming finishes/aborts so barge-in never mutates a prior row.
    if (this.inspectorMode || msg.customParameters?.streamWelcome === 'true') {
      this._enqueueTurn(() => this._streamStaticText(welcomeGreeting));
    }
  }

  async _streamStaticText(text) {
    const controller = new AbortController();
    this.activeAbort = controller;
    this.activeTurnText = '';
    this.activeInterruptUtterance = null;

    const words = text.split(/\s+/).filter(Boolean);
    for (let i = 0; i < words.length; i += 3) {
      if (controller.signal.aborted) break;
      const isLast = i + 3 >= words.length;
      const token = words.slice(i, i + 3).join(' ') + (isLast ? '' : ' ');
      this.activeTurnText += token;
      this._sendProtocol({
        type: 'text',
        token,
        last: isLast,
        interruptible: true,
        preemptible: true,
      });
      if (!isLast && this.config.localChunkMs > 0) {
        await new Promise((r) => {
          const t = setTimeout(r, this.config.localChunkMs);
          controller.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              r();
            },
            { once: true }
          );
        });
      }
    }

    if (this.activeAbort === controller) {
      this.activeAbort = null;
    }

    const wasInterrupted = Boolean(controller.signal.aborted || this.activeInterruptUtterance !== null);
    const interruptedPrefix = this.activeInterruptUtterance;
    this.activeInterruptUtterance = null;

    if (this.isSetup) {
      const savedContent = wasInterrupted
        ? `${interruptedPrefix || this.activeTurnText.trim() || text.slice(0, 48)} [interrupted]`
        : text;
      this.memoryStore.recordTurn({
        sessionId: this.sessionId,
        callerId: this.callerId,
        role: 'assistant',
        content: savedContent,
        wasInterrupted,
      });
    }
  }

  _handleInterrupt(msg) {
    const utteranceUntilInterrupt =
      String(msg.utteranceUntilInterrupt ?? '').trim() || this.activeTurnText.trim();
    const durationMs = Number(msg.durationUntilInterruptMs || 0);

    // 1. Distinguish mid-stream barge-in (turn not yet written to SQLite) from
    //    post-stream barge-in (row already written while Twilio TTS was still playing).
    if (this.activeAbort) {
      this.activeInterruptUtterance = utteranceUntilInterrupt;
      this.activeAbort.abort();
      this.activeAbort = null;
      if (this.isSetup) {
        this.caller = this.memoryStore.recordInterruption({
          sessionId: this.sessionId,
          callerId: this.callerId,
        });
      }
    } else if (this.isSetup) {
      this.caller = this.memoryStore.truncateLastAssistantTurn({
        sessionId: this.sessionId,
        callerId: this.callerId,
        utteranceUntilInterrupt,
      });
    }

    this.pendingInterruption = {
      utteranceUntilInterrupt,
      durationUntilInterruptMs: durationMs,
      at: new Date().toISOString(),
    };

    this._sendMeta('interrupt_handled', {
      utteranceUntilInterrupt,
      durationUntilInterruptMs: durationMs,
      caller: this.caller,
    });
  }

  async _handlePrompt(msg) {
    if (!this.isSetup) {
      this._handleSetup({ from: '+15550100200' });
    }
    const voicePrompt = String(msg.voicePrompt || '').trim();
    if (!voicePrompt) return;

    const startedAt = Date.now();
    this.memoryStore.recordTurn({
      sessionId: this.sessionId,
      callerId: this.callerId,
      role: 'user',
      content: voicePrompt,
    });

    await this._runBrainAndStream({
      inputType: 'prompt',
      text: voicePrompt,
      startedAt,
    });
  }

  async _handleDtmf(msg) {
    if (!this.isSetup) {
      this._handleSetup({ from: '+15550100200' });
    }
    const digit = String(msg.digit || '').trim();
    if (!digit) return;

    const startedAt = Date.now();
    this.memoryStore.recordDtmf(this.sessionId);
    this.memoryStore.recordTurn({
      sessionId: this.sessionId,
      callerId: this.callerId,
      role: 'user',
      content: `[DTMF ${digit}]`,
    });

    await this._runBrainAndStream({
      inputType: 'dtmf',
      digit,
      startedAt,
    });
  }

  async _runBrainAndStream({ inputType, text = '', digit = '', startedAt }) {
    if (this.activeAbort) {
      this.activeAbort.abort();
    }
    const controller = new AbortController();
    this.activeAbort = controller;
    this.activeTurnText = '';
    this.activeInterruptUtterance = null;

    const interruptionCtx = this.pendingInterruption;
    this.pendingInterruption = null;

    const recentTurns = this.memoryStore.getRecentTurns(this.callerId, 14);
    let firstTokenMs = null;

    const result = await generateNpcTurn({
      aiMode: this.config.aiMode,
      llmProvider: this.config.llmProvider,
      llmModel: this.config.llmModel,
      localChunkMs: this.config.localChunkMs,
      caller: this.caller,
      recentTurns,
      inputType,
      text,
      digit,
      lastInterruption: interruptionCtx,
      signal: controller.signal,
      onToken: (token, isLast) => {
        if (firstTokenMs === null) {
          firstTokenMs = Date.now() - startedAt;
        }
        this.activeTurnText += token;
        this._sendProtocol({
          type: 'text',
          token,
          last: Boolean(isLast),
          interruptible: true,
          preemptible: true,
        });
      },
    });

    if (this.activeAbort === controller) {
      this.activeAbort = null;
    }

    const interruptedUtterance = this.activeInterruptUtterance;
    this.activeInterruptUtterance = null;
    const wasInterrupted = Boolean(result.aborted || interruptedUtterance !== null);
    const savedContent = wasInterrupted
      ? `${interruptedUtterance || result.fullText || this.activeTurnText.trim()} [interrupted]`
      : (result.fullText || this.activeTurnText.trim());

    this.caller = this.memoryStore.updateCaller(this.callerId, result.patch);
    this.memoryStore.recordTurn({
      sessionId: this.sessionId,
      callerId: this.callerId,
      role: 'assistant',
      content: savedContent,
      wasInterrupted,
    });

    this._sendMeta('turn_complete', {
      firstTokenMs: firstTokenMs ?? Date.now() - startedAt,
      totalMs: Date.now() - startedAt,
      usedMode: result.usedMode,
      soundCue: result.soundCue,
      aborted: result.aborted,
      caller: this.caller,
    });

    if (result.endCall && !result.aborted) {
      this._sendProtocol({
        type: 'end',
        handoffData: JSON.stringify({
          reason: 'npc_goodbye',
          callerId: this.callerId,
          callCount: this.caller.callCount,
          lastItemTag: this.caller.lastItemTag,
        }),
      });
    }
  }

  _handleError(msg) {
    const desc = String(msg.description || 'Unknown ConversationRelay error');
    this._sendMeta('relay_error', { description: desc });

    // Never leave the caller in silence on recoverable errors
    if (this.isSetup && !this.activeAbort) {
      this._sendProtocol({
        type: 'text',
        token: "Static on the line for a second—rain's hitting the relay box. Say that again?",
        last: true,
        interruptible: true,
      });
    }
  }

  _onClose() {
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    if (this.isSetup) {
      this.memoryStore.endCallSession(this.sessionId);
    }
  }
}
