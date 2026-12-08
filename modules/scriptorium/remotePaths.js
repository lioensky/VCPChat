'use strict';

const path = require('path');

const OFFLINE_MOUNT_ERROR_CODES = new Set([
    'ENODEV',
    'EIO',
    'EHOSTUNREACH',
    'ETIMEDOUT',
    'ENOTCONN',
]);

function isRemoteMountPath(targetPath) {
    const raw = String(targetPath || '').trim();
    if (!raw) return false;
    if (/^\\\\[^\\]+\\[^\\]+/.test(raw)) return true;
    const resolved = path.resolve(raw).replace(/\\/g, '/');
    return /^\/(?:mnt|media|run\/media)\//.test(resolved);
}

function isOfflineMountError(error) {
    return OFFLINE_MOUNT_ERROR_CODES.has(error?.code);
}

function formatOfflineMountError(error, targetPath) {
    const code = error?.code || 'OFFLINE';
    return `远端挂载目录暂时离线或不可达（${code}）：${targetPath}`;
}

module.exports = {
    OFFLINE_MOUNT_ERROR_CODES,
    isRemoteMountPath,
    isOfflineMountError,
    formatOfflineMountError,
};
