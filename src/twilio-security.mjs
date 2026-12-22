/**
 * Twilio TwiML ConversationRelay XML builder & X-Twilio-Signature HMAC-SHA1 validator.
 * Spec reference: https://www.twilio.com/docs/usage/security#validating-requests
 */

import crypto from 'node:crypto';

export function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Computes Twilio's X-Twilio-Signature (HMAC-SHA1 base64 of full URL + sorted POST params).
 */
export function computeTwilioSignature(authToken, fullUrl, params = {}) {
  const keys = Object.keys(params).sort();
  let data = fullUrl;
  for (const key of keys) {
    data += key + String(params[key] ?? '');
  }
  return crypto.createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

/**
 * Constant-time Twilio request signature validation.
 */
export function validateTwilioSignature({ authToken, signature, fullUrl, params = {} }) {
  if (!authToken || !signature || !fullUrl) return false;
  const expected = computeTwilioSignature(authToken, fullUrl, params);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Derives the public wss:// WebSocket URL for ConversationRelay from config or request headers.
 */
export function resolveWebSocketUrl(req, publicBaseUrl = '') {
  if (publicBaseUrl && publicBaseUrl.trim()) {
    const clean = publicBaseUrl.trim().replace(/\/+$/, '');
    if (clean.startsWith('https://')) return `wss://${clean.slice(8)}/ws`;
    if (clean.startsWith('http://')) return `ws://${clean.slice(7)}/ws`;
    if (clean.startsWith('wss://') || clean.startsWith('ws://')) return `${clean}/ws`;
    return `wss://${clean}/ws`;
  }
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1:3080';
  const wsProto = proto === 'https' ? 'wss' : 'ws';
  return `${wsProto}://${host}/ws`;
}

/**
 * Builds valid Twilio <Response><Connect><ConversationRelay ... /></Connect></Response> TwiML XML.
 */
export function buildConversationRelayTwiml({
  wsUrl,
  welcomeGreeting,
  ttsProvider = 'Google',
  voice = 'en-US-Journey-D',
  transcriptionProvider = 'Deepgram',
  speechModel = 'nova-3-general',
  language = 'en-US',
  interruptible = 'any',
  welcomeGreetingInterruptible = 'any',
  dtmfDetection = 'true',
  hints = 'Line 0200, Drawer 3, Shelf 2, umbrella, brass lighter, barley tea, watch, coat',
  customParameters = {},
}) {
  const paramTags = Object.entries(customParameters)
    .filter(([, v]) => v !== undefined && v !== null && String(v).length > 0)
    .map(([k, v]) => `      <Parameter name="${escapeXml(k)}" value="${escapeXml(v)}" />`)
    .join('\n');

  const attrs = [
    `url="${escapeXml(wsUrl)}"`,
    `welcomeGreeting="${escapeXml(welcomeGreeting)}"`,
    `welcomeGreetingInterruptible="${escapeXml(welcomeGreetingInterruptible)}"`,
    `interruptible="${escapeXml(interruptible)}"`,
    `dtmfDetection="${escapeXml(dtmfDetection)}"`,
    `language="${escapeXml(language)}"`,
    `transcriptionProvider="${escapeXml(transcriptionProvider)}"`,
    `speechModel="${escapeXml(speechModel)}"`,
    `ttsProvider="${escapeXml(ttsProvider)}"`,
    `voice="${escapeXml(voice)}"`,
    `hints="${escapeXml(hints)}"`,
  ];

  const inner = paramTags ? `\n${paramTags}\n    ` : '';
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Response>',
    '  <Connect>',
    `    <ConversationRelay ${attrs.join(' ')}>${inner}</ConversationRelay>`,
    '  </Connect>',
    '</Response>',
  ].join('\n');
}
