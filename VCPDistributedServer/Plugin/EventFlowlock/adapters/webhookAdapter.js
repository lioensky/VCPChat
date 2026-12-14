'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { normalizeStatus } = require('./agentAssistantAdapter');
const TERMINAL = new Set(['completed', 'failed', 'timeout', 'cancelled', 'interrupted', 'exhausted']);

class WebhookAdapter {
  constructor({ ledger, host = '127.0.0.1', port = 0, path = '/events', secret, token, maxBodyBytes = 65536 } = {}) {
    if (host !== '127.0.0.1') throw new TypeError('Webhook host must be 127.0.0.1');
    const credential = secret ?? token;
    if (typeof credential !== 'string' || !credential.length) throw new TypeError('non-empty secret or token required');
    if (!ledger) throw new TypeError('ledger is required');
    Object.assign(this, { ledger, host, port, path, secret: credential, maxBodyBytes: Math.max(1, Number(maxBodyBytes) || 65536) });
    this.handlers = new Set();
    this.requests = new Set();
    this.sockets = new Set();
    this.server = null;
    this.running = false;
  }

  onEvent(fn) {
    if (typeof fn !== 'function') throw new TypeError('fn must be a function');
    this.handlers.add(fn);
    return () => this.handlers.delete(fn);
  }

  _authorized(req) {
    const auth = req.headers.authorization || '';
    const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1];
    const supplied = bearer || req.headers['x-eventflowlock-token'];
    if (typeof supplied !== 'string') return false;
    const a = Buffer.from(supplied);
    const b = Buffer.from(this.secret);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  async _event(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 400 };
    if (!this.running) return { error: 503 };
    const id = String(data.id || data.delegationId || '');
    const topicId = data.topicId && String(data.topicId);
    const status = normalizeStatus(data.status);
    if (!id || !topicId || !TERMINAL.has(status)) return { error: 400 };
    const eventId = String(data.eventId || `${id}:${status}`);
    const old = this.ledger.item(id);
    if (old && (old.topicId !== topicId || old.source !== 'Webhook')) return { error: 400 };
    if (old?.eventId === eventId || (!old && this.ledger.hasTombstone(id, eventId))) return { ok: true, duplicate: true };
    const event = {
      lastError: status === 'failed' ? data.summary || null : null,
      eventId, source: 'Webhook', delegationId: id, topicId,
      agentName: data.agentName || old?.agentName || null, status,
      payload: data.payload ?? data.summary ?? null, timestamp: new Date().toISOString()
    };
    if (!this.running || !this.handlers.size) return { error: 503 };
    for (const fn of this.handlers) await fn(event);
    if (!this.ledger.shadowMode && this.ledger.item(id)?.eventId !== eventId) return { error: 400 };
    return { ok: true };
  }

  async start() {
    if (this.server) return this.address;
    this.running = true;
    const server = http.createServer((req, res) => {
      const send = (code, obj) => {
        if (res.writableEnded || res.destroyed) return;
        if (!res.headersSent) res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (!this.running) { send(503, { error: 'adapter stopped' }); return; }
      if (req.url !== this.path) { send(404, { error: 'not found' }); return; }
      if (req.method !== 'POST') { send(405, { error: 'method not allowed' }); return; }
      if (!this._authorized(req)) { send(401, { error: 'unauthorized' }); return; }
      let size = 0;
      let chunks = [];
      let oversized = false;
      req.on('data', chunk => {
        if (oversized) return;
        if (!this.running) { chunks = []; send(503, { error: 'adapter stopped' }); return; }
        size += chunk.length;
        if (size > this.maxBodyBytes) {
          oversized = true;
          chunks = [];
          send(413, { error: 'body too large' });
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', async () => {
        if (oversized) return;
        if (!this.running) { send(503, { error: 'adapter stopped' }); return; }
        if (res.writableEnded) return;
        let data;
        try {
          data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          send(400, { error: 'invalid json' });
          return;
        }
        try {
          const request = this._event(data);
          this.requests.add(request);
          const result = await request.finally(() => this.requests.delete(request));
          send(result.error || 200, result);
        } catch {
          send(500, { error: 'event persistence failed' });
        }
      });
    });
    server.on('connection', socket => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    this.server = server;
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.port, this.host, resolve);
      });
    } catch (error) {
      this.running = false;
      this.server = null;
      throw error;
    }
    if (!this.running) return;
    const address = server.address();
    this.address = { host: this.host, port: address.port, path: this.path };
    return this.address;
  }

  async stop() {
    this.running = false;
    const server = this.server;
    this.server = null;
    this.address = null;
    await Promise.allSettled([...this.requests]);
    this.handlers.clear();
    if (server) {
      await new Promise(resolve => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        for (const socket of this.sockets) socket.destroy();
      });
    }
    this.sockets.clear();
  }
}

module.exports = { WebhookAdapter, TERMINAL };
