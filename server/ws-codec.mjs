// ws-codec.mjs: Zero-dependency RFC 6455 WebSocket server connection wrapper
// Supports fragmented frames, Ping/Pong keepalive, payload bounds, and send backpressure.

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_PAYLOAD = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_MAX_BUFFER_BACKPRESSURE = 4 * 1024 * 1024; // 4 MiB

export function computeAcceptKey(secWebSocketKey) {
  return crypto.createHash('sha1').update(`${String(secWebSocketKey).trim()}${WS_MAGIC}`).digest('base64');
}

export function upgradeToWebSocket(req, socket, head, options = {}) {
  const key = req.headers['sec-websocket-key'];
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  if (!key || upgrade !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = computeAcceptKey(key);
  const responseHeaders = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n',
  ].join('\r\n');

  socket.setNoDelay(true);
  socket.write(responseHeaders);
  return new WebSocketClient(socket, head, options);
}

export class WebSocketClient extends EventEmitter {
  constructor(socket, head, { maxPayload = DEFAULT_MAX_PAYLOAD, pingIntervalMs = 25_000 } = {}) {
    super();
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.readyState = 1; // 1 = OPEN, 2 = CLOSING, 3 = CLOSED
    this.buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.fragmentOpcode = 0;
    this.alive = true;

    this.pingTimer =
      pingIntervalMs > 0
        ? setInterval(() => {
            if (this.readyState !== 1) return;
            if (!this.alive) {
              this.terminate();
              return;
            }
            this.alive = false;
            this.ping();
          }, pingIntervalMs)
        : null;
    if (this.pingTimer?.unref) this.pingTimer.unref();

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._cleanup(1006, 'socket_closed'));
    socket.on('error', (err) => {
      this.emit('ws-error', err);
      this._cleanup(1006, 'socket_error');
    });

    if (this.buffer.length > 0) {
      queueMicrotask(() => this._drainFrames());
    }
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  sendText(text) {
    if (this.readyState !== 1) return false;
    if (this.socket.writableLength > DEFAULT_MAX_BUFFER_BACKPRESSURE) {
      this.close(1009, 'Backpressure limit exceeded');
      return false;
    }
    const payload = Buffer.from(String(text), 'utf8');
    return this._writeFrame(0x1, payload);
  }

  ping(data = Buffer.alloc(0)) {
    if (this.readyState !== 1) return false;
    return this._writeFrame(0x9, Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
  }

  pong(data = Buffer.alloc(0)) {
    if (this.readyState !== 1) return false;
    return this._writeFrame(0xa, data.subarray(0, 125));
  }

  close(code = 1000, reason = '') {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    const reasonBuf = Buffer.from(String(reason).slice(0, 120), 'utf8');
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this._writeFrame(0x8, payload);
    setTimeout(() => this.terminate(), 500).unref?.();
  }

  terminate() {
    try {
      if (!this.socket.destroyed) this.socket.destroy();
    } catch {}
    if (this.readyState === 3) return;
    this._cleanup(1006, 'terminated');
  }

  _writeFrame(opcode, payload) {
    try {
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
      return this.socket.write(Buffer.concat([header, payload]));
    } catch {
      this.terminate();
      return false;
    }
  }

  _onData(chunk) {
    if (this.readyState === 3) return;
    this.alive = true;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > this.maxPayload + 65536) {
      this.close(1009, 'Message too big');
      this.terminate();
      return;
    }
    this._drainFrames();
  }

  _drainFrames() {
    while (this.readyState === 1 && this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this.close(1002, 'RSV bits unsupported');
        this.terminate();
        return;
      }

      if (!masked) {
        this.close(1002, 'Protocol error: client frame must be masked');
        try {
          this.socket.end();
        } catch {}
        setTimeout(() => this.terminate(), 100).unref?.();
        return;
      }

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayload)) {
          this.close(1009, 'Frame too large');
          this.terminate();
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxPayload) {
        this.close(1009, 'Frame too large');
        this.terminate();
        return;
      }

      const maskBytes = masked ? 4 : 0;
      if (this.buffer.length < offset + maskBytes + payloadLen) return;

      let payload = Buffer.from(
        this.buffer.subarray(offset + maskBytes, offset + maskBytes + payloadLen)
      );
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= mask[i & 3];
        }
      }

      this.buffer = this.buffer.subarray(offset + maskBytes + payloadLen);

      // Control frames (0x8..0xA)
      if (opcode >= 0x8) {
        if (!fin || payload.length > 125) {
          this.close(1002, 'Invalid control frame');
          this.terminate();
          return;
        }
        if (opcode === 0x8) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
          this.close(1000, 'bye');
          try {
            this.socket.end();
          } catch {}
          this._cleanup(code, reason);
          return;
        }
        if (opcode === 0x9) {
          this.pong(payload);
        } else if (opcode === 0xa) {
          this.alive = true;
          this.emit('pong');
        }
        continue;
      }

      // Data frames (0x0 continuation, 0x1 text, 0x2 binary)
      if (opcode === 0x0) {
        if (this.fragmentOpcode === 0) {
          this.close(1002, 'Unexpected continuation');
          this.terminate();
          return;
        }
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > this.maxPayload) {
          this.close(1009, 'Fragmented message too large');
          this.terminate();
          return;
        }
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments, this.fragmentBytes);
          const kind = this.fragmentOpcode;
          this.fragments = [];
          this.fragmentBytes = 0;
          this.fragmentOpcode = 0;
          this._deliverData(kind, full);
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragmentOpcode !== 0) {
          this.close(1002, 'Unfinished fragmented frame');
          this.terminate();
          return;
        }
        if (fin) {
          this._deliverData(opcode, payload);
        } else {
          this.fragmentOpcode = opcode;
          this.fragments = [payload];
          this.fragmentBytes = payload.length;
        }
      } else {
        this.close(1003, 'Unsupported opcode');
        this.terminate();
        return;
      }
    }
  }

  _deliverData(opcode, payload) {
    if (opcode === 0x1) {
      this.emit('message', payload.toString('utf8'), false);
    } else {
      this.emit('message', payload, true);
    }
  }

  _cleanup(code, reason) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.fragments = [];
    this.buffer = Buffer.alloc(0);
    this.emit('close', code, reason);
  }
}
