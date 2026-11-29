// modules/ipc/musicLyricsHandlers.js
// 歌词的 IPC：读本地或 WebDAV 同目录的 .ttml/.lrc，其次读歌词目录的 JSON / LRC 缓存、联网抓词、
// 搜索候选、用选中的候选覆盖。抓词本身在 modules/lyricFetcher.js 和 modules/lyrics/。
// 由 musicHandlers.js 在注册 IPC 时调用；从那里搬出来，行为不变。
const path = require('path');
const fs = require('fs-extra');
const { decodeLyricText } = require('../lyrics/decodeLyricText');
const { readSidecarLyrics } = require('../lyrics/sidecarLyrics');

const SANITIZE_RE = /[\\/:"*?<>|]/g;
const sanitizeFilePart = (str) => String(str || '').replace(SANITIZE_RE, '_').trim();

function registerMusicLyricsHandlers({ ipcMain, lyricFetcher, getLyricDir, credentialsForTrack }) {
    const ensuredLyricDirs = new Set();

    ipcMain.handle('music-get-lyrics', async (event, { artist, title, path: trackPath, serverId } = {}) => {
        if (!title) return null;

        const sidecar = await readSidecarLyrics(trackPath, serverId, credentialsForTrack);
        if (sidecar) return sidecar;

        const sanitizedTitle = sanitizeFilePart(title);
        if (!sanitizedTitle) return null;
        const sanitizedArtist = artist ? sanitizeFilePart(artist) : '';
        const baseName = sanitizedArtist ? `${sanitizedArtist} - ${sanitizedTitle}` : sanitizedTitle;
        const lyricDir = getLyricDir();

        // Check JSON first if rawObject requested or available
        const jsonPath = path.join(lyricDir, `${baseName}.json`);
        try {
            return await fs.readJson(jsonPath);
        } catch (err) {
            if (!err || err.code !== 'ENOENT') {
                console.warn(`[Music] Error reading JSON lyric cache ${jsonPath}:`, err.message);
            }
        }

        // Fallback to LRC text cache
        const lrcPath = path.join(lyricDir, `${baseName}.lrc`);
        try {
            // 自己放进歌词目录的 .lrc 常是 GBK 或带 BOM 的 UTF-8/UTF-16
            return decodeLyricText(await fs.readFile(lrcPath));
        } catch (error) {
            if (!error || error.code !== 'ENOENT') {
                console.error(`[Music] Error reading lyric file ${lrcPath}:`, error);
            }
        }

        return null;
    });

    ipcMain.handle('music-fetch-lyrics', async (event, { artist, title, duration, durationMs, album, rawObject } = {}) => {
        if (!title) return null;
        console.log(`[Music] IPC: Received request to fetch lyrics for "${title}" by "${artist}"`);
        const lyricDir = getLyricDir();
        try {
            if (!ensuredLyricDirs.has(lyricDir)) {
                await fs.ensureDir(lyricDir);
                ensuredLyricDirs.add(lyricDir);
            }
            const result = await lyricFetcher.fetchAndSaveLyrics(artist, title, lyricDir, {
                duration,
                durationMs,
                album,
                rawObject: rawObject !== undefined ? rawObject : true
            });
            return result;
        } catch (error) {
            ensuredLyricDirs.delete(lyricDir);
            console.error(`[Music] Error fetching lyrics via IPC for "${title}":`, error);
            return null;
        }
    });

    ipcMain.handle('music-search-lyrics-candidates', async (event, options = {}) => {
        const title = typeof options.title === 'string' ? options.title.trim() : '';
        if (!title) return { success: false, message: '缺少歌曲标题', candidates: [] };

        try {
            const candidates = await lyricFetcher.searchLyricsCandidates({
                title,
                artist: typeof options.artist === 'string' ? options.artist.trim() : '',
                album: typeof options.album === 'string' ? options.album.trim() : '',
                durationMs: Number.isFinite(Number(options.durationMs))
                    ? Math.max(0, Number(options.durationMs))
                    : 0
            });
            return { success: true, candidates };
        } catch (error) {
            console.error(`[Music] Error searching lyric candidates for "${title}":`, error);
            return { success: false, message: error.message || '搜索歌词失败', candidates: [] };
        }
    });

    ipcMain.handle('music-apply-lyrics-candidate', async (event, options = {}) => {
        const title = typeof options.title === 'string' ? options.title.trim() : '';
        const candidateKey = typeof options.candidateKey === 'string' ? options.candidateKey : '';
        if (!title || !candidateKey) {
            return { success: false, message: '缺少歌曲或歌词候选信息' };
        }

        try {
            return await lyricFetcher.saveSelectedLyrics({
                candidateKey,
                title,
                artist: typeof options.artist === 'string' ? options.artist.trim() : '',
                lyricDir: getLyricDir()
            });
        } catch (error) {
            console.error(`[Music] Error applying lyric candidate for "${title}":`, error);
            return { success: false, message: error.message || '覆盖歌词失败' };
        }
    });
}

module.exports = { registerMusicLyricsHandlers };
