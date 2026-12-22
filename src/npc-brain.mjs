/**
 * Line 0200 — The 5cm Window Lost & Found
 * Voice-First NPC Brain ("Min", the midnight rail-station Lost & Found clerk).
 *
 * Dual-mode architecture:
 *  - AI_MODE=local (default): deterministic, stateful narrative + memory + barge-in + DTMF engine
 *    for zero-cost offline testing and reliable local simulation.
 *  - AI_MODE=byok: streaming OpenAI / Anthropic / Gemini adapter with AbortSignal cancellation
 *    and automatic local fallback if no API key is configured or an upstream error occurs.
 */

const ITEM_PATTERNS = [
  { key: 'umbrella', shelf: 'Shelf 1', regex: /\b(umbrella|parasol)\b/i },
  { key: 'coat', shelf: 'Shelf 1', regex: /\b(coat|jacket|trench|overcoat|parka|raincoat)\b/i },
  { key: 'scarf', shelf: 'Shelf 1', regex: /\b(scarf|muffler|shawl|gloves?|hat|beanie)\b/i },
  { key: 'watch', shelf: 'Shelf 2', regex: /\b(watch|timepiece|wrist\s?watch)\b/i },
  { key: 'lighter', shelf: 'Shelf 2', regex: /\b(lighter|zippo|matches)\b/i },
  { key: 'keys', shelf: 'Shelf 2', regex: /\b(keys?|keychain|fob)\b/i },
  { key: 'glasses', shelf: 'Shelf 2', regex: /\b(glasses|spectacles|sunglasses|frames)\b/i },
  { key: 'ring', shelf: 'Shelf 2', regex: /\b(ring|bracelet|locket|necklace)\b/i },
  { key: 'notebook', shelf: 'Shelf 2', regex: /\b(notebook|journal|diary|sketchbook|book|novel)\b/i },
  { key: 'wallet', shelf: 'Shelf 2', regex: /\b(wallet|purse|cardholder|passport|id)\b/i },
  { key: 'bag', shelf: 'Shelf 1', regex: /\b(bag|backpack|satchel|briefcase|tote|suitcase)\b/i },
  { key: 'headphones', shelf: 'Shelf 2', regex: /\b(headphones?|earbuds?|airpods?|cassette|walkman|camera|film)\b/i },
  { key: 'envelope', shelf: 'Drawer 3', regex: /\b(envelope|letter|note|postcard|ticket\s?stub)\b/i },
];

const ADJECTIVE_REGEX =
  /\b(black|blue|red|green|grey|gray|brown|brass|silver|gold|worn|old|wet|leather|wool|navy|yellow|clear|plastic|vintage|small|heavy)\s+/i;

function makeTag(shelf, count) {
  const prefix = shelf === 'Shelf 1' ? 'S1' : shelf === 'Drawer 3' ? 'D3' : 'S2';
  const num = String((count + 4) % 99).padStart(2, '0');
  const suffix = ['A', 'B', 'C', 'D', 'K'][count % 5];
  return `L0200-${prefix}-${num}${suffix}`;
}

function addUnique(list, item) {
  if (!item) return list;
  return list.includes(item) ? list : [...list, item];
}

export function extractMentionedItem(text) {
  const input = String(text || '').trim();
  for (const spec of ITEM_PATTERNS) {
    const m = input.match(spec.regex);
    if (m) {
      const before = input.slice(Math.max(0, m.index - 22), m.index);
      const adj = before.match(ADJECTIVE_REGEX);
      const label = adj ? `${adj[1].toLowerCase()} ${m[1].toLowerCase()}` : m[1].toLowerCase();
      return { key: spec.key, label, shelf: spec.shelf };
    }
  }
  const fallback = input.match(/\b(?:lost|left|forgot|dropped|missing)\s+(?:my|a|an|the)\s+([a-z0-9\s-]{3,28})/i);
  if (fallback) {
    const raw = fallback[1].replace(/\b(on|in|at|near|by|yesterday|tonight|train|platform).*$/i, '').trim();
    if (raw.length >= 3) {
      return { key: raw.toLowerCase(), label: raw.toLowerCase(), shelf: 'Shelf 2' };
    }
  }
  return null;
}

export function extractCallerName(text) {
  const m = String(text || '').match(/\b(?:my name is|this is|call me|i'm|i am)\s+([A-Z][a-z]{1,18})\b/);
  if (!m) return '';
  const banned = new Set(['Calling', 'Looking', 'Sorry', 'Here', 'Trying', 'Checking', 'Lost', 'Not', 'Fine', 'Just']);
  return banned.has(m[1]) ? '' : m[1];
}

/**
 * Generates the initial ConversationRelay welcomeGreeting tailored to whether
 * this phone number has called Line 0200 before.
 */
export function buildWelcomeGreeting(caller) {
  if (!caller || caller.callCount <= 1) {
    return (
      "Station oh-two-hundred, Lost and Found. " +
      "Window's open five centimeters, so speak up if it's raining on your end. What did you leave on the train?"
    );
  }

  const lastItem = caller.itemsLogged[caller.itemsLogged.length - 1];
  const nameBit = caller.callerName ? `${caller.callerName}. ` : '';

  if (caller.callCount === 2) {
    if (lastItem) {
      return (
        `${nameBit}Same number. You called earlier about the ${lastItem.label}—still tagged ${lastItem.tag} on ${lastItem.shelf}. ` +
        "Before you ask, no, nobody else came for it. Did you remember something else?"
      );
    }
    return (
      `${nameBit}Same number again. Most people don't dial this desk twice unless they forgot the real thing they lost. ` +
      "Go ahead, I'm listening."
    );
  }

  if (caller.cluesUnlocked.includes('unclaimed_drawer_3')) {
    return (
      `${nameBit}Call number ${caller.callCount}. I poured two paper cups of barley tea—three millimeters different in height—and left Drawer Three unlatched. ` +
      "Are you finally claiming the envelope, or just checking if the rain stopped?"
    );
  }

  const itemRef = lastItem ? `your ${lastItem.label} is still dry on ${lastItem.shelf}` : 'the ledger is still open';
  return (
    `${nameBit}Call number ${caller.callCount}. Funny—${itemRef}, and the envelope in Drawer Three still has a note for a voice that sounds like yours. ` +
    "Press three on your keypad, or just ask me to open it."
  );
}

/**
 * Builds the system prompt used when AI_MODE=byok is enabled.
 */
export function buildByokSystemPrompt(caller, lastInterruption) {
  const itemsText = caller.itemsLogged.length
    ? caller.itemsLogged.map((i) => `${i.label} (${i.tag}, ${i.shelf}, claimed=${i.claimed ? 'yes' : 'no'})`).join('; ')
    : 'none yet';
  const cluesText = caller.cluesUnlocked.length ? caller.cluesUnlocked.join(', ') : 'none yet';
  const interruptNote = lastInterruption
    ? `IMPORTANT: On the previous turn, the caller barged in and interrupted you mid-sentence. You only managed to say: "${lastInterruption.utteranceUntilInterrupt}". React naturally to being cut off, do NOT repeat what you already said.`
    : 'No interruption on the previous turn.';

  return [
    'You are Min, the midnight clerk at "Line 0200 — The 5cm Window Lost & Found", an underground rail station kiosk that only answers after midnight.',
    'VOICE & STYLE RULES (STRICT):',
    '- Speak in crisp, natural spoken English suitable for live phone TTS: 1 to 3 short sentences max (under 48 words).',
    '- Never output markdown, asterisks, emojis, or bracketed stage directions.',
    '- Tone: dry, reluctant, sharply observant, subtly caring beneath an unhurried exterior (unkind kindness).',
    '- Anchor descriptions in concrete physical details: the 5cm cracked window, wet asphalt smell, cold barley tea, two cups with a 3mm height gap, damp shelf tags, the 02:14 last train.',
    '- NEVER use generic assistant phrases ("How can I help you today?", "I understand how you feel", "Great question", "Certainly") or buzzwords.',
    '',
    'PERSISTENT CALLER DOSSIER (SQLite):',
    `- Caller ID: ${caller.callerId} | Name: ${caller.callerName || 'unknown'} | Call #${caller.callCount} | Stage ${caller.episodeStage}/4`,
    `- Trust: ${caller.trustScore}/100 | Mood: ${caller.mood} | Interruptions so far: ${caller.interruptionCount} | Window gap: ${caller.windowOpenCm}cm`,
    `- Logged items: ${itemsText}`,
    `- Mystery clues unlocked: ${cluesText}`,
    `- ${interruptNote}`,
    '',
    'MYSTERY ARC:',
    '- Stage 1: Log what the caller lost with a shelf tag, hint there is an unclaimed envelope in Drawer 3 for a returning voice.',
    '- Stage 2: Recognize them from their earlier call, build reluctant rapport, nudge toward Drawer 3.',
    '- Stage 3: Unlock Drawer 3 (02:14 rail stub + unsigned note about two cups and a coat left before winter melted).',
    '- Stage 4: Let them claim the envelope or leave a short note for the next 02:00 caller.',
  ].join('\n');
}

/**
 * Deterministic local narrative & memory engine for Line 0200.
 * Computes exact state transitions + acoustic cue + spoken reply.
 */
export function runLocalBrain({ caller, inputType, text = '', digit = '', lastInterruption = null }) {
  const next = {
    trustScore: caller.trustScore,
    mood: caller.mood,
    episodeStage: caller.episodeStage,
    windowOpenCm: caller.windowOpenCm,
    callerName: caller.callerName,
    itemsLogged: [...caller.itemsLogged],
    itemsClaimed: [...caller.itemsClaimed],
    cluesUnlocked: [...caller.cluesUnlocked],
    lastItemTag: caller.lastItemTag,
    lastSummary: caller.lastSummary,
  };

  let soundCue = 'rain_5cm_steady';
  let endCall = false;
  let reply = '';

  // 1. DTMF Keypad physical desk interactions
  if (inputType === 'dtmf') {
    switch (String(digit)) {
      case '0':
        soundCue = 'brass_bell';
        next.mood = 'impatient';
        reply =
          "Don't hit the brass bell over the phone, I'm two feet from the handset. " +
          "My barley tea just went cold—tell me what you're actually looking for.";
        break;

      case '1':
        soundCue = 'coat_rack';
        next.trustScore = Math.min(100, next.trustScore + 4);
        reply =
          "Shelf One. Three black umbrellas dripping into a tin tray and one heavy wool coat from the zero-one-forty. " +
          "If you shake snow off a branch too hard you take the leaves with it—so I leave the coats alone until someone claims them. One of those yours?";
        break;

      case '2':
        soundCue = 'metal_tray';
        next.trustScore = Math.min(100, next.trustScore + 5);
        reply =
          "Shelf Two—the small metal tray. A scuffed brass lighter, two apartment keys on red twine, and a stopped pocket watch stuck at zero-two-fourteen. " +
          "Tell me which scratch belongs to you and I'll tag it.";
        break;

      case '3': {
        const canUnlock =
          next.trustScore >= 32 || caller.callCount >= 2 || next.itemsLogged.length >= 1;
        if (!canUnlock) {
          soundCue = 'drawer_locked';
          next.mood = 'guarded';
          reply =
            "Drawer Three stays locked for strangers. Tell me what you left on the train first, or call me back when you're ready to prove you've been on this platform before.";
        } else {
          soundCue = 'drawer_unlock';
          next.cluesUnlocked = addUnique(next.cluesUnlocked, 'unclaimed_drawer_3');
          next.cluesUnlocked = addUnique(next.cluesUnlocked, 'train_0214_stub');
          next.trustScore = Math.min(100, next.trustScore + 18);
          next.episodeStage = Math.max(next.episodeStage, 3);
          next.mood = 'warm_reluctant';
          const lastItem = next.itemsLogged[next.itemsLogged.length - 1];
          const itemLine = lastItem
            ? `Right beside the ledger slip for your ${lastItem.label}. `
            : '';
          reply =
            `Latch is open. Drawer Three only holds one brown envelope, stamped zero-two-fourteen. ${itemLine}` +
            "Inside is a torn rail stub and one line in pencil: 'Same coffee in two paper cups—check the three-millimeter difference in height.' Do you want me to read the back?";
        }
        break;
      }

      case '5':
        next.windowOpenCm = next.windowOpenCm === 5 ? 8 : 5;
        next.cluesUnlocked = addUnique(next.cluesUnlocked, 'wet_asphalt_5cm');
        next.trustScore = Math.min(100, next.trustScore + 8);
        soundCue = next.windowOpenCm === 8 ? 'rain_8cm_louder' : 'rain_5cm_steady';
        reply =
          next.windowOpenCm === 8
            ? "Opened the window to eight centimeters. Hear that? Rain hitting warm asphalt smells like winter finally melting—if the ledger gets wet, that's on you."
            : "Pulled it back to five centimeters. Just enough rain smell to keep me awake, not enough to curl the paper tags.";
        break;

      case '9': {
        soundCue = 'ledger_flip';
        const itemsDesc = next.itemsLogged.length
          ? next.itemsLogged.map((i) => `${i.label} under tag ${i.tag}`).join(', ')
          : 'no items logged yet';
        reply =
          `Ledger check for your number: call number ${caller.callCount}, ${itemsDesc}, ` +
          `${next.cluesUnlocked.length} clues on file, and you've cut me off ${caller.interruptionCount} times. ` +
          "Still awake down here if you need anything else.";
        break;
      }

      case '#':
        soundCue = 'phone_cradle';
        endCall = true;
        reply =
          "Alright. I'll keep the lamp on and the window at five centimeters. Call back after midnight if you remember the rest.";
        break;

      default:
        soundCue = 'dtmf_beep';
        reply =
          `Key ${digit} doesn't open anything behind this counter. ` +
          "One is coats, two is small metal, three is the locked drawer, five is the window, and nine reads your ledger.";
        break;
    }

    next.lastSummary = `DTMF ${digit}`;
    return { reply, patch: next, soundCue, endCall };
  }

  // 2. Spoken prompt handling
  const clean = String(text || '').trim();
  const lower = clean.toLowerCase();

  // Capture caller name if offered
  const maybeName = extractCallerName(clean);
  if (maybeName) {
    next.callerName = maybeName;
    next.trustScore = Math.min(100, next.trustScore + 6);
  }

  // Acknowledge recent barge-in interruption concisely without repeating truncated speech
  let bargePrefix = '';
  if (lastInterruption) {
    const cutCount = caller.interruptionCount;
    if (cutCount >= 3) {
      next.mood = 'impatient';
      bargePrefix = "Three times you've cut me off tonight—fine, skip my speech. ";
    } else if (lastInterruption.utteranceUntilInterrupt) {
      next.mood = 'dry';
      bargePrefix = "Alright, you cut me off before the shelf line—fair enough. ";
    } else {
      bargePrefix = "Easy, I stopped talking. ";
    }
  }

  // Goodbye / hang-up intent
  if (/\b(goodbye|bye|hang up|gotta go|see you|good\s?night|signing off)\b/i.test(lower)) {
    soundCue = 'phone_cradle';
    endCall = true;
    const lastItem = next.itemsLogged[next.itemsLogged.length - 1];
    const closing = lastItem
      ? `Your ${lastItem.label} stays dry under tag ${lastItem.tag}. `
      : '';
    reply = `${bargePrefix}${closing}Window stays at ${next.windowOpenCm} centimeters until the first train. Call back if it starts raining on your end.`;
    next.lastSummary = 'Caller said goodbye';
    return { reply, patch: next, soundCue, endCall };
  }

  // Ask about the back of the envelope / two cups / Stage 4 reveal
  if (
    /\b(read the back|back of|two cups|three millimeters|envelope|note|drawer\s*(?:3|three)|what does it say|open it|claim)\b/i.test(
      lower
    )
  ) {
    const canOpenDrawer =
      next.cluesUnlocked.includes('unclaimed_drawer_3') ||
      next.trustScore >= 26 ||
      caller.callCount >= 2 ||
      next.itemsLogged.length >= 1;

    if (!canOpenDrawer) {
      soundCue = 'drawer_locked';
      next.mood = 'guarded';
      next.trustScore = Math.min(100, next.trustScore + 6);
      reply =
        `${bargePrefix}Easy—Drawer Three doesn't open on a first hello. ` +
        "Tell me one real thing you lost on the line tonight, and maybe I'll slide the latch.";
    } else if (!next.cluesUnlocked.includes('unclaimed_drawer_3')) {
      soundCue = 'drawer_unlock';
      next.cluesUnlocked = addUnique(next.cluesUnlocked, 'unclaimed_drawer_3');
      next.cluesUnlocked = addUnique(next.cluesUnlocked, 'train_0214_stub');
      next.trustScore = Math.min(100, next.trustScore + 16);
      next.episodeStage = Math.max(next.episodeStage, 3);
      next.mood = 'warm_reluctant';
      reply =
        `${bargePrefix}Fine. Drawer Three's open. One brown envelope from the zero-two-fourteen, with a note about two paper cups three millimeters apart in height. ` +
        "There's a second line on the back—ask me to read it, or tell me to put it back.";
    } else {
      soundCue = 'paper_unfold';
      next.cluesUnlocked = addUnique(next.cluesUnlocked, 'envelope_back_line');
      next.cluesUnlocked = addUnique(next.cluesUnlocked, 'two_cups_height');
      next.trustScore = Math.min(100, next.trustScore + 20);
      next.episodeStage = 4;
      next.mood = 'confiding';
      if (!next.itemsClaimed.includes('Drawer 3 Envelope (02:14)')) {
        next.itemsClaimed = [...next.itemsClaimed, 'Drawer 3 Envelope (02:14)'];
      }
      reply =
        `${bargePrefix}On the back it says: 'Unkindness has a strange kind of care folded inside it—leave the window five centimeters open for whoever calls back after midnight.' ` +
        "I marked the envelope claimed under your number. Don't make a big speech about it—just pick it up before the first train.";
    }
    next.lastSummary = 'Drawer 3 / envelope progression';
    return { reply, patch: next, soundCue, endCall };
  }

  // Ask about the window / rain / weather / why open 5cm
  if (/\b(window|five centimeters|5\s?cm|rain|asphalt|weather|tea|barley)\b/i.test(lower)) {
    soundCue = 'rain_5cm_steady';
    next.cluesUnlocked = addUnique(next.cluesUnlocked, 'wet_asphalt_5cm');
    next.trustScore = Math.min(100, next.trustScore + 10);
    next.mood = 'warm_reluctant';
    reply =
      `${bargePrefix}Five centimeters is the exact gap where wet asphalt smells like the city finally exhaling, without soaking my ticket stubs. ` +
      "Everyone wants a grand reason. Mostly I just dislike stale air and lukewarm tea. Did you leave something on the train, or just call to check the weather?";
    next.lastSummary = 'Asked about the 5cm window';
    return { reply, patch: next, soundCue, endCall };
  }

  // Ask who Min is / why the desk is open / memory check
  if (/\b(who are you|your name|remember me|what did i|my ledger|previous call|last time)\b/i.test(lower)) {
    soundCue = 'ledger_flip';
    next.trustScore = Math.min(100, next.trustScore + 8);
    const lastItem = next.itemsLogged[next.itemsLogged.length - 1];
    if (caller.callCount > 1 || lastItem) {
      const itemPart = lastItem
        ? `You asked about a ${lastItem.label}—still tagged ${lastItem.tag} on ${lastItem.shelf}. `
        : 'You never actually logged an item yet. ';
      reply =
        `${bargePrefix}Min. Night clerk, Line oh-two-hundred. This is call number ${caller.callCount} from your number. ${itemPart}` +
        "I don't forget voices that dial after midnight.";
    } else {
      reply =
        `${bargePrefix}Min. I keep the Lost and Found shutter up until the first morning train. ` +
        "Call me back tomorrow from this same number and I'll still remember what you dropped—so tell me what's missing.";
    }
    next.lastSummary = 'Identity / memory check';
    return { reply, patch: next, soundCue, endCall };
  }

  // Extract a lost item from the caller's speech
  const mentioned = extractMentionedItem(clean);
  if (mentioned) {
    soundCue = mentioned.shelf === 'Shelf 1' ? 'coat_rack' : 'ledger_stamp';
    const existing = next.itemsLogged.find((i) => i.key === mentioned.key);
    if (existing) {
      next.trustScore = Math.min(100, next.trustScore + 10);
      next.mood = 'warm_reluctant';
      reply =
        `${bargePrefix}Still right where I set it—your ${existing.label}, tag ${existing.tag} on ${existing.shelf}. ` +
        "Kept it dry off the counter. Funny thing is, while I was checking that tag, I noticed an unclaimed envelope in Drawer Three with a voice note that fits yours. Want me to press the latch?";
    } else {
      const tag = makeTag(mentioned.shelf, next.itemsLogged.length + caller.callCount);
      const entry = {
        key: mentioned.key,
        label: mentioned.label,
        shelf: mentioned.shelf,
        tag,
        claimed: false,
        loggedAt: new Date().toISOString(),
      };
      next.itemsLogged = [...next.itemsLogged, entry];
      next.lastItemTag = tag;
      next.trustScore = Math.min(100, next.trustScore + 14);
      if (caller.callCount >= 2 && next.episodeStage < 2) next.episodeStage = 2;
      next.mood = 'dry';
      reply =
        `${bargePrefix}Got it—one ${entry.label}. Logged under tag ${tag} on ${entry.shelf}, right away from the damp edge of the counter. ` +
        "Most people think lost things stay gone, though someone also left an envelope in Drawer Three for a returning caller. Call me back, or hit three if you're brave enough to ask.";
    }
    next.lastSummary = `Logged/checked ${mentioned.label}`;
    return { reply, patch: next, soundCue, endCall };
  }

  // General conversational response with Daljim texture
  next.trustScore = Math.min(100, next.trustScore + 6);
  const lastItem = next.itemsLogged[next.itemsLogged.length - 1];
  if (lastItem && next.episodeStage >= 2) {
    soundCue = 'ledger_flip';
    reply =
      `${bargePrefix}People talk around what they actually want when it's past midnight. ` +
      `Your ${lastItem.label} is safe under ${lastItem.tag}, and Drawer Three is still sitting half-unlatched. Ask about the envelope, or press five if you want the rain louder.`;
  } else {
    soundCue = 'rain_5cm_steady';
    reply =
      `${bargePrefix}Everyone reaches the right answer easily enough; almost nobody actually walks down the stairs to pick it up. ` +
      "Tell me what you left on the train—coat, umbrella, brass lighter, watch—or press one, two, or five on your keypad.";
  }
  next.lastSummary = `Free turn: ${clean.slice(0, 48)}`;
  return { reply, patch: next, soundCue, endCall };
}

/**
 * Splits a full spoken reply into natural phrase/word chunks for Twilio ConversationRelay
 * streaming (`{ type: "text", token, last }`) so barge-in interrupts work mid-sentence.
 */
export function chunkForStreaming(text) {
  const words = String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return [];
  const chunks = [];
  for (let i = 0; i < words.length; i += 3) {
    const slice = words.slice(i, i + 3).join(' ');
    const isLast = i + 3 >= words.length;
    chunks.push(isLast ? slice : `${slice} `);
  }
  return chunks;
}

/**
 * Streams tokens from a BYOK LLM provider (OpenAI, Anthropic, or Gemini) using native fetch SSE.
 * Yields string tokens; aborts cleanly when `signal` is triggered by a Twilio `interrupt` event.
 */
async function* streamByokProvider({ provider, model, systemPrompt, messages, signal }) {
  if (provider === 'openai') {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error('OPENAI_API_KEY_MISSING');
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: model || 'gpt-4o-mini',
        stream: true,
        temperature: 0.75,
        max_tokens: 140,
        messages: [{ role: 'system', content: systemPrompt }, ...messages],
      }),
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`OPENAI_HTTP_${res.status}`);
    yield* parseSseStream(res.body, (json) => json.choices?.[0]?.delta?.content || '');
    return;
  }

  if (provider === 'anthropic') {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY_MISSING');
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: model || 'claude-3-5-haiku-latest',
        stream: true,
        max_tokens: 140,
        system: systemPrompt,
        messages,
      }),
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`ANTHROPIC_HTTP_${res.status}`);
    yield* parseSseStream(res.body, (json) => (json.type === 'content_block_delta' ? json.delta?.text || '' : ''));
    return;
  }

  if (provider === 'gemini') {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error('GEMINI_API_KEY_MISSING');
    const geminiModel = model || 'gemini-2.0-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;
    const contents = messages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: { maxOutputTokens: 140, temperature: 0.75 },
      }),
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`GEMINI_HTTP_${res.status}`);
    yield* parseSseStream(res.body, (json) => json.candidates?.[0]?.content?.parts?.[0]?.text || '');
    return;
  }

  throw new Error(`UNSUPPORTED_LLM_PROVIDER_${provider}`);
}

async function* parseSseStream(readableBody, extractToken) {
  const reader = readableBody.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const parsed = JSON.parse(payload);
          const token = extractToken(parsed);
          if (token) yield token;
        } catch {
          // ignore malformed SSE chunk
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('ABORTED'));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new Error('ABORTED'));
      },
      { once: true }
    );
  });
}

/**
 * Unified brain generator that updates deterministic narrative state and yields
 * live streaming text tokens (either from BYOK LLM or from the local narrative engine).
 */
export async function generateNpcTurn({
  aiMode = 'local',
  llmProvider = 'openai',
  llmModel = '',
  localChunkMs = 55,
  caller,
  recentTurns = [],
  inputType,
  text = '',
  digit = '',
  lastInterruption = null,
  signal,
  onToken,
}) {
  // Always compute deterministic state transitions & fallback script first
  const localResult = runLocalBrain({ caller, inputType, text, digit, lastInterruption });
  let usedMode = 'local';
  let fullText = '';

  const wantsByok = aiMode === 'byok' && inputType === 'prompt';
  if (wantsByok) {
    try {
      const systemPrompt = buildByokSystemPrompt(
        { ...caller, ...localResult.patch },
        lastInterruption
      );
      const history = recentTurns.slice(-8).map((t) => ({
        role: t.role === 'assistant' ? 'assistant' : 'user',
        content: t.content,
      }));
      history.push({ role: 'user', content: text });

      let streamedAny = false;
      for await (const token of streamByokProvider({
        provider: llmProvider,
        model: llmModel,
        systemPrompt,
        messages: history,
        signal,
      })) {
        if (signal?.aborted) break;
        streamedAny = true;
        fullText += token;
        onToken(token, false);
      }

      if (streamedAny) {
        usedMode = `byok:${llmProvider}`;
        if (!signal?.aborted) {
          onToken('', true);
        }
        return {
          fullText: fullText.trim(),
          patch: localResult.patch,
          soundCue: localResult.soundCue,
          endCall: localResult.endCall,
          usedMode,
          aborted: Boolean(signal?.aborted),
        };
      }
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError' || err?.message === 'ABORTED') {
        return {
          fullText: fullText.trim(),
          patch: localResult.patch,
          soundCue: localResult.soundCue,
          endCall: false,
          usedMode: `byok:${llmProvider}`,
          aborted: true,
        };
      }
      // Graceful fallback to local engine so caller never hits dead air
      usedMode = 'local-fallback';
    }
  }

  const chunks = chunkForStreaming(localResult.reply);
  for (let i = 0; i < chunks.length; i++) {
    if (signal?.aborted) {
      return {
        fullText: fullText.trim(),
        patch: localResult.patch,
        soundCue: localResult.soundCue,
        endCall: false,
        usedMode,
        aborted: true,
      };
    }
    const token = chunks[i];
    const isLast = i === chunks.length - 1;
    fullText += token;
    onToken(token, isLast);
    if (!isLast && localChunkMs > 0) {
      try {
        await sleep(localChunkMs, signal);
      } catch {
        return {
          fullText: fullText.trim(),
          patch: localResult.patch,
          soundCue: localResult.soundCue,
          endCall: false,
          usedMode,
          aborted: true,
        };
      }
    }
  }

  return {
    fullText: fullText.trim(),
    patch: localResult.patch,
    soundCue: localResult.soundCue,
    endCall: localResult.endCall,
    usedMode,
    aborted: false,
  };
}
