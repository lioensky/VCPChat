'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const crypto = require('node:crypto');

const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const id = s => typeof s === 'string' && s && !/[\\/\0]/.test(s) && s !== '.' && s !== '..';
const validTarget = t => ['agent','group'].includes(t?.itemType) && id(t.itemId) && (t.topicId == null || id(t.topicId));
const types = { csv: 'text/csv', txt: 'text/plain', json: 'application/json', png: 'image/png', jpg: 'image/jpeg', pdf: 'application/pdf' };

async function profiles(file) {
  let data;
  try { data = JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw Error('Invalid jobs.profiles.json'); }
  if (data?.version !== 1 || !data.profiles || data.profiles.constructor !== Object) throw Error('Invalid profiles schema');
  for (const [name, p] of Object.entries(data.profiles)) {
    if (!/^[\w.-]+$/.test(name) || !id(p?.senderId) || !path.isAbsolute(p.program || '') ||
        !Array.isArray(p.args) || !p.args.every(a => typeof a === 'string' && !a.includes('\0')) ||
        !Array.isArray(p.allowedTargets) || !p.allowedTargets.length || !p.allowedTargets.every(validTarget) ||
        (p.channel && p.channel !== 'FileSignal') || (p.delivery && p.delivery !== 'direct') ||
        (p.summaryBytes != null && (!Number.isInteger(p.summaryBytes) || p.summaryBytes < 1 || p.summaryBytes > 8192)) ||
        !Array.isArray(p.outputs ?? []) || !(p.outputs ?? []).every(f => id(f) && /^[\p{L}\d_ .-]+\.(csv|txt|json|png|jpg|pdf)$/u.test(f)) ||
        (p.requireOrigin != null && typeof p.requireOrigin !== 'boolean') ||
        [p.concurrency, p.cancelGraceMs, p.timeoutMs, p.artifactRetries].some(n => n != null && (!Number.isSafeInteger(n) || n < 1)))
      throw Error('Invalid job profile: ' + name);
  }
  return data.profiles;
}

function target(profile, args, context) {
  const { topicId, itemType, itemId } = args;
  if (!id(topicId)) throw Error('StartJob requires topicId');
  const trusted = context.vcpContext?.scope;
  const choices = profile.allowedTargets.filter(t => (!t.topicId || t.topicId === topicId) &&
    (!itemType || t.itemType === itemType) && (!itemId || t.itemId === itemId) &&
    (!trusted || trusted.itemType === t.itemType && trusted.itemId === t.itemId && trusted.topicId === topicId));
  if (choices.length !== 1 || [args.senderId, context.vcpContext?.senderId].some(s => s && s !== profile.senderId))
    throw Error('Target not authorized or ambiguous');
  const t = choices[0];
  if (t.itemType === 'agent' && t.itemId !== profile.senderId) throw Error('Sender mismatch');
  if (profile.requireOrigin || (t.itemType === 'group' && !t.topicId)) {
    if (!trusted || context.vcpContext.senderId !== profile.senderId) throw Error('Trusted origin required');
  }
  return { scope: { itemType: t.itemType, itemId: t.itemId, topicId }, senderId: profile.senderId };
}

async function artifacts(root, job, profile) {
  const dir = path.join(root, job.run_id, 'output');
  return Promise.all((job.state === 'completed' ? profile.outputs || [] : []).map(async name => {
    const file = path.join(dir, name);
    const s = await fs.lstat(file);
    if (!s.isFile() || s.nlink !== 1 || path.relative(await fs.realpath(root), await fs.realpath(file)) !==
        path.join(job.run_id, 'output', name)) throw Error('Invalid output');
    await fs.access(file, fs.constants.R_OK);
    return { name, src: pathToFileURL(file).href, type: types[path.extname(name).slice(1)], size: s.size };
  }));
}

module.exports = { profiles, target, artifacts, digest };
