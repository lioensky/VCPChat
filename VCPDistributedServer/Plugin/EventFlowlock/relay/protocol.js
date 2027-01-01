'use strict';

// The bridge may log both the tool arguments and the result. Only ephemeral
// public keys, single-use proofs and sealed reports cross it.
const crypto = require('node:crypto');
const validId = id => typeof id === 'string' && /^aa-delegation-\d{10,16}-[a-f0-9]{6,32}$/i.test(id);
const terminal = ['Succeed', 'Failed', 'Cancelled', 'Stopped'];
const validReport = (r, id) => r?.pluginName === 'AgentAssistant' && r.requestId === id &&
  terminal.includes(r.status) && typeof r.message === 'string' && !!r.message.trim();
function unwrap(value) {
  for (let i = 0; i < 5; i++) {
    if (value?.v === 1) return value;
    try {
      value = typeof value === 'string' ? JSON.parse(value) : value?.result ?? value?.content?.[0]?.text;
    } catch { break; }
  }
  return {};
}
function identity() {
  const pair = crypto.generateKeyPairSync('x25519');
  return {
    pub: pair.publicKey.export({ format: 'jwk' }).x,
    shared(x, attempt) {
      const publicKey = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x }, format: 'jwk' });
      const secret = crypto.diffieHellman({ privateKey: pair.privateKey, publicKey });
      return crypto.hkdfSync('sha256', secret, attempt, 'FlowlockRelay/v1', 32);
    }
  };
}
const proof = (key, id) => crypto.createHmac('sha256', key).update('lookup:' + id).digest('base64');
function seal(key, report) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(report)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}
function open(key, packet) {
  const b = Buffer.from(packet, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString());
}
module.exports = { validId, terminal, validReport, unwrap, identity, proof, seal, open };
