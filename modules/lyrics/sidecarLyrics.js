const path = require('node:path');
const fs = require('fs-extra');
const { decodeLyricText } = require('./decodeLyricText');
const { parseTTML } = require('./parserCore');

const EXTENSIONS = ['.ttml', '.lrc'];
const MAX_BYTES = 2 * 1024 * 1024;
const HTTP_URL = /^https?:\/\//i;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const LRC_TIME_TAGS = /\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/g;

function parseSidecar(ext, bytes) {
    const text = decodeLyricText(bytes);
    if (ext === '.ttml') {
        const parsed = parseTTML(text);
        return parsed?.lines.length ? { ...parsed, source: 'sidecar' } : null;
    }
    const hasTimedText = text.split(/\r?\n/).some(line => {
        const words = line.replace(LRC_TIME_TAGS, '');
        return words.length < line.length && words.trim().length > 0;
    });
    return hasTimedText ? text : null;
}

async function statSidecar(file) {
    try {
        const stat = await fs.stat(file);
        return stat.isFile() && stat.size <= MAX_BYTES ? file : null;
    } catch (err) {
        if (err.code !== 'ENOENT') console.warn(`[Music] Error reading lyrics next to the track ${file}:`, err.message);
        return null;
    }
}

async function readLocalLyrics(trackPath) {
    const audioExt = path.extname(trackPath);
    if (!audioExt || !path.isAbsolute(trackPath)) return null;
    const base = trackPath.slice(0, -audioExt.length);
    const hits = await Promise.all(EXTENSIONS.map(ext => statSidecar(base + ext)));
    for (const [i, file] of hits.entries()) {
        if (!file) continue;
        try {
            const lyrics = parseSidecar(EXTENSIONS[i], await fs.readFile(file));
            if (lyrics) return lyrics;
        } catch (err) {
            if (err.code !== 'ENOENT') console.warn(`[Music] Error reading lyrics next to the track ${file}:`, err.message);
        }
    }
    return null;
}

function inServerDirectory(url, base) {
    return url.origin === base.origin && url.pathname.startsWith(base.pathname)
        && !/%2f|%5c/i.test(url.pathname);
}

async function downloadSidecar(url, base, authorization, signal) {
    // node-fetch 的 size 同时限制分块传输和解压后的正文。
    const { default: fetch } = await import('node-fetch');
    for (let hop = 0; hop <= 4; hop++) {
        if (!HTTP_URL.test(url.href) || url.username || url.password) return null;
        const headers = authorization && inServerDirectory(url, base) ? { Authorization: authorization } : {};
        const res = await fetch(url, { headers, signal, size: MAX_BYTES, redirect: 'manual' });
        if (res.ok) return Buffer.from(await res.arrayBuffer());
        res.body.destroy();
        const location = res.headers.get('location');
        if (!REDIRECTS.has(res.status) || !location) return null;
        // 有些 NAS 将下载转到带签名的对象存储；下一跳只在原账号目录内才带认证。
        url = new URL(location, url);
    }
    return null;
}

async function readWebdavLyrics(trackPath, server) {
    if (!server?.url) return null;
    let track, base, stem;
    try {
        track = new URL(trackPath);
        base = new URL(HTTP_URL.test(server.url) ? server.url : 'http://' + server.url);
        base.pathname = base.pathname.replace(/\/*$/, '/');
        if (track.username || track.password || !inServerDirectory(track, base)) return null;
        const name = decodeURIComponent(path.posix.basename(track.pathname));
        const ext = path.posix.extname(name);
        if (!ext || track.pathname.endsWith('/')) return null;
        stem = encodeURIComponent(name.slice(0, -ext.length));
    } catch {
        return null;
    }
    const auth = server.username ? 'Basic ' + Buffer.from(server.username + ':' + (server.password || '')).toString('base64') : null;
    for (const ext of EXTENSIONS) {
        try {
            // 各自限时：即使 TTML 无响应，仍能读取同目录的 LRC。
            const bytes = await downloadSidecar(new URL(stem + ext, track), base, auth, AbortSignal.timeout(3500));
            if (bytes) {
                const lyrics = parseSidecar(ext, bytes);
                if (lyrics) return lyrics;
            }
        } catch {
            // 缺失、断流、超限或格式错误都允许尝试下一份歌词。
        }
    }
    return null;
}

function readSidecarLyrics(trackPath, serverId, credentialsForTrack) {
    if (typeof trackPath !== 'string' || !trackPath) return null;
    if (HTTP_URL.test(trackPath)) {
        return readWebdavLyrics(trackPath, credentialsForTrack?.({ path: trackPath, serverId }));
    }
    return readLocalLyrics(trackPath);
}

module.exports = { readSidecarLyrics };
