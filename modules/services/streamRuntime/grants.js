'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { renameOver } = require('../../utils/atomicReplace');

const MAX_GRANTS = 16;
const digest = token => createHash('sha256').update(String(token)).digest();

/** 外部连接的授权。令牌只在授权时交出一次，磁盘上只有摘要。 */
function createGrants({ file, onRevoke = () => {}, logger = console }) {
    let grants = [], tail = Promise.resolve();

    function save() {
        const text = JSON.stringify(grants, null, 2);
        tail = tail.then(async () => {
            await fs.mkdir(path.dirname(file), { recursive: true });
            await fs.writeFile(`${file}.tmp`, text);
            await renameOver(`${file}.tmp`, file);
        });
        return tail;
    }

    const describe = ({ id, name, tail: canTail, stop, createdAt }) => ({ id, name, tail: canTail, stop, createdAt });
    return Object.freeze({
        async load() {
            try {
                const saved = JSON.parse(await fs.readFile(file, 'utf8'));
                grants = saved.filter(grant => typeof grant?.id === 'string' && /^[0-9a-f]{64}$/.test(grant.hash)).slice(0, MAX_GRANTS);
            } catch (error) {
                grants = [];
                if (error.code !== 'ENOENT') logger.warn('[StreamRuntime] 授权记录读不了，需要重新授权:', error.message);
            }
        },
        get full() { return grants.length >= MAX_GRANTS; },
        async create({ name, tail: canTail = false, stop = false }) {
            const token = randomBytes(32).toString('base64url');
            const grant = { id: randomUUID(), name, tail: canTail, stop, createdAt: Date.now(), hash: digest(token).toString('hex') };
            grants.push(grant);
            try { await save(); }
            catch (error) { grants = grants.filter(entry => entry !== grant); tail = Promise.resolve(); throw error; }
            return { token, grant: describe(grant) };
        },
        /** 令牌对应的授权；撤销后立即为空。 */
        verify(token) {
            const hash = digest(token);
            const grant = grants.find(entry => timingSafeEqual(Buffer.from(entry.hash, 'hex'), hash));
            return grant ? describe(grant) : null;
        },
        has: id => grants.some(grant => grant.id === id),
        /** 先断开，再落盘；写不进去也不恢复连接，并把失败告诉调用方。 */
        async revoke(id) {
            if (!grants.some(grant => grant.id === id)) return false;
            grants = grants.filter(grant => grant.id !== id);
            onRevoke(id);
            try { await save(); } catch (error) { tail = Promise.resolve(); throw error; }
            return true;
        },
        list: () => grants.map(describe),
    });
}

module.exports = { createGrants, MAX_GRANTS };
