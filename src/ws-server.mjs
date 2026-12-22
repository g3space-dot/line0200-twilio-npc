/**
 * Pure Node.js RFC 6455 WebSocket Server (zero external dependencies).
 * Implements client-to-server unmasking, multi-frame fragmentation,
 * 7-bit / 16-bit / 64-bit payload lengths, ping/pong keepalive, and clean close.
 */

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OPCODE_CONT = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BIN = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024; // 2 MiB guard

function buildFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf);
  const len = payload.length;
  let header;

  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

export class WSConnection extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    this.req = req;
    this.readyState = 1; // OPEN
    this._buffer = Buffer.alloc(0);
    this._fragOpcode = null;
    this._fragChunks = [];

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (err) => {
      if (this.readyState !== 3) {
        this.emit('error', err);
      }
    });
    socket.on('close', () => {
      if (this.readyState !== 3) {
        this.readyState = 3;
        this.emit('close', 1006, '');
      }
    });
  }

  send(data) {
    if (this.readyState !== 1) return false;
    const text = typeof data === 'string' ? data : JSON.stringify(data);
    this.socket.write(buildFrame(OPCODE_TEXT, Buffer.from(text, 'utf8')));
    return true;
  }

  ping(data = '') {
    if (this.readyState !== 1) return;
    this.socket.write(buildFrame(OPCODE_PING, Buffer.from(data)));
  }

  close(code = 1000, reason = '') {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    const reasonBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this.socket.write(buildFrame(OPCODE_CLOSE, payload));
      this.socket.end();
    } catch {
      // socket already torn down
    }
    this.readyState = 3;
    this.emit('close', code, reason);
  }

  _onData(chunk) {
    this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : chunk;

    while (this._buffer.length >= 2) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buffer.length < 4) return;
        payloadLen = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buffer.length < 10) return;
        const bigLen = this._buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_PAYLOAD_BYTES)) {
          this.close(1009, 'Payload too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_PAYLOAD_BYTES) {
        this.close(1009, 'Payload too large');
        return;
      }

      const maskLen = masked ? 4 : 0;
      const frameEnd = offset + maskLen + payloadLen;
      if (this._buffer.length < frameEnd) return;

      let payload;
      if (masked) {
        const mask = this._buffer.subarray(offset, offset + 4);
        const raw = this._buffer.subarray(offset + 4, frameEnd);
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = raw[i] ^ mask[i & 3];
        }
      } else {
        payload = Buffer.from(this._buffer.subarray(offset, frameEnd));
      }

      this._buffer = this._buffer.subarray(frameEnd);
      this._handleFrame(fin, opcode, payload);
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === OPCODE_PING) {
      if (this.readyState === 1) {
        this.socket.write(buildFrame(OPCODE_PONG, payload));
      }
      return;
    }

    if (opcode === OPCODE_PONG) {
      this.emit('pong', payload);
      return;
    }

    if (opcode === OPCODE_CLOSE) {
      let code = 1000;
      let reason = '';
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        reason = payload.subarray(2).toString('utf8');
      }
      this.close(code, reason);
      return;
    }

    if (opcode === OPCODE_TEXT || opcode === OPCODE_BIN) {
      if (fin) {
        this.emit('message', opcode === OPCODE_TEXT ? payload.toString('utf8') : payload);
      } else {
        this._fragOpcode = opcode;
        this._fragChunks = [payload];
      }
      return;
    }

    if (opcode === OPCODE_CONT && this._fragOpcode !== null) {
      this._fragChunks.push(payload);
      if (fin) {
        const merged = Buffer.concat(this._fragChunks);
        const origOpcode = this._fragOpcode;
        this._fragOpcode = null;
        this._fragChunks = [];
        this.emit('message', origOpcode === OPCODE_TEXT ? merged.toString('utf8') : merged);
      }
    }
  }
}

export class WSServer extends EventEmitter {
  constructor(httpServer, { pathPrefix = '/ws' } = {}) {
    super();
    this.pathPrefix = pathPrefix;
    this.clients = new Set();

    httpServer.on('upgrade', (req, socket, head) => {
      const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (parsedUrl.pathname !== this.pathPrefix) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      const key = req.headers['sec-websocket-key'];
      const upgrade = (req.headers.upgrade || '').toLowerCase();
      if (!key || upgrade !== 'websocket') {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
      const headers = [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ];
      socket.write(headers.join('\r\n'));

      const conn = new WSConnection(socket, req);
      this.clients.add(conn);
      conn.on('close', () => this.clients.delete(conn));

      if (head && head.length > 0) {
        conn._onData(head);
      }

      this.emit('connection', conn, req, parsedUrl);
    });
  }

  closeAll() {
    for (const client of this.clients) {
      client.close(1001, 'Server shutting down');
    }
    this.clients.clear();
  }
}
