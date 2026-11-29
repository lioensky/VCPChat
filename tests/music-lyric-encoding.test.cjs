// 歌词目录里自己放的 .lrc：GBK、带 BOM 的 UTF-8、UTF-16（记事本「Unicode」）都要读成正确的文字。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

function lyricHandler(dir) {
    const handlers = new Map();
    const electron = {
        ipcMain: { on() {}, handle: (n, fn) => handlers.set(n, fn), removeListener() {} },
        BrowserWindow: function () {}, app: { getPath: () => dir }, dialog: {}, shell: {}, nativeTheme: {}
    };
    const original = Module._load;
    const originalDataPath = process.env.VCP_DATA_PATH;
    process.env.VCP_DATA_PATH = dir;
    Module._load = function (request, ...rest) { return request === 'electron' ? electron : original.call(this, request, ...rest); };
    try {
        for (const file of ['../modules/webdavManager', '../modules/ipc/musicLyricsHandlers', '../modules/ipc/musicHandlers']) {
            delete require.cache[require.resolve(file)];
        }
        require('../modules/ipc/musicHandlers').initialize({ mainWindow: null, openChildWindows: [], startAudioEngine() {}, stopAudioEngine() {}, APP_DATA_ROOT_IN_PROJECT: dir });
    } finally {
        Module._load = original;
        if (originalDataPath === undefined) delete process.env.VCP_DATA_PATH;
        else process.env.VCP_DATA_PATH = originalDataPath;
    }
    return handlers.get('music-get-lyrics');
}

const LRC = '[00:01.00]你好世界\n[00:02.00]さよなら';
const gbk = Buffer.from([0x5b, 0x30, 0x30, 0x3a, 0x30, 0x31, 0x2e, 0x30, 0x30, 0x5d, 0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7]); // [00:01.00]你好世界

test('local .lrc files in GBK, UTF-8 with BOM and UTF-16 are decoded', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-lrc-'));
    const lyric = path.join(dir, 'lyric');
    fs.mkdirSync(lyric);
    fs.writeFileSync(path.join(lyric, '甲 - gbk.lrc'), gbk);
    fs.writeFileSync(path.join(lyric, '甲 - bom.lrc'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(LRC)]));
    fs.writeFileSync(path.join(lyric, '甲 - u16.lrc'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(LRC, 'utf16le')]));
    fs.writeFileSync(path.join(lyric, '甲 - plain.lrc'), LRC);
    const get = lyricHandler(dir);
    assert.equal(await get({}, { artist: '甲', title: 'gbk' }), '[00:01.00]你好世界');
    assert.equal(await get({}, { artist: '甲', title: 'bom' }), LRC);
    assert.equal(await get({}, { artist: '甲', title: 'u16' }), LRC);
    assert.equal(await get({}, { artist: '甲', title: 'plain' }), LRC);
});

test('WebDAV lyrics use authenticated same-name TTML, then LRC, then the existing cache', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-webdav-lyrics-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const files = new Map();
    const requests = [];
    const auth = 'Basic ' + Buffer.from('reader:pass').toString('base64');
    const server = http.createServer((req, res) => {
        const pathname = new URL(req.url, 'http://localhost').pathname;
        requests.push(pathname);
        if (pathname === '/download/line') {
            return res.writeHead(req.headers.authorization ? 403 : 200).end(gbk);
        }
        if (req.headers.authorization !== auth) return res.writeHead(401).end();
        if (pathname === '/dav/slow.ttml') {
            // Keep the request open past the client timeout. A client that waits receives the wrong lyrics.
            res.setTimeout(10000, () => res.end(ttml));
            return;
        }
        if (pathname === '/dav/redirect.lrc') return res.writeHead(302, { location: '/download/line' }).end();
        if (!files.has(pathname)) return res.writeHead(404).end();
        res.end(files.get(pathname));
    });
    await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve));
    t.after(() => server.listening && new Promise(resolve => server.close(resolve)));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const serverUrl = origin + '/dav';
    fs.writeFileSync(path.join(dir, 'webdav_servers.json'), JSON.stringify({ servers: [
        { id: 'webdav_1', url: serverUrl, username: 'other', password: 'account' },
        { id: 'webdav_2', url: serverUrl, username: 'reader', password: 'pass' },
        { id: 'webdav_3', url: serverUrl + '/legacy', username: 'reader', password: 'pass' }
    ] }));
    const cacheDir = path.join(dir, 'lyric');
    fs.mkdirSync(cacheDir);
    const cachedFile = path.join(cacheDir, '显示标题.lrc');
    const cached = '[00:01.00]本机缓存';
    fs.writeFileSync(cachedFile, cached);

    const stem = '/dav/Album/' + encodeURIComponent('01. 音乐 #1');
    const track = { title: '显示标题', path: origin + stem + '.flac', serverId: 'webdav_2' };
    const get = lyricHandler(dir);
    const ttml = '<tt><body><p begin="00:01.000" end="00:03.000">云端逐行</p></body></tt>';
    files.set(stem + '.ttml', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(ttml, 'utf16le')]));
    files.set(stem + '.lrc', gbk);
    const structured = await get({}, track);
    assert.equal(structured?.lines?.[0]?.fullText, '云端逐行');
    assert.deepEqual(requests, [stem + '.ttml'], 'valid TTML needs only one request');

    files.set(stem + '.ttml', '<tt></tt>');
    assert.equal(await get({}, track), '[00:01.00]你好世界');
    files.delete(stem + '.ttml');
    assert.equal(await get({}, track), '[00:01.00]你好世界');
    for (const unusable of ['无时间轴', '[00:01.00未闭合', '[00:01.00][00:02.00]  ']) {
        files.set(stem + '.lrc', unusable);
        assert.equal(await get({}, track), cached);
    }
    files.set(stem + '.lrc', Buffer.concat([gbk, Buffer.alloc(2 * 1024 * 1024)]));
    assert.equal(await get({}, track), cached);
    files.clear();
    assert.equal(await get({}, track), cached);
    assert.equal(await get({}, { ...track, title: '没有本机缓存' }), null);

    const requestCount = requests.length;
    const outside = origin + '/dav-other/track.flac';
    for (const serverId of [undefined, 'webdav_2']) {
        assert.equal(await get({}, { ...track, path: outside, serverId }), cached);
    }
    assert.equal(requests.length, requestCount, 'an unrelated URL never receives a lyric request');

    files.set('/dav/legacy/track.lrc', gbk);
    assert.equal(await get({}, { title: track.title, path: serverUrl + '/legacy/track.flac' }), '[00:01.00]你好世界');
    assert.equal(await get({}, { ...track, path: serverUrl + '/redirect.flac' }), '[00:01.00]你好世界');
    files.set('/dav/slow.lrc', gbk);
    assert.equal(await get({}, { ...track, path: serverUrl + '/slow.flac' }), '[00:01.00]你好世界');
    assert.deepEqual(requests.slice(-2), ['/dav/slow.ttml', '/dav/slow.lrc']);
    await new Promise(resolve => server.close(resolve));
    assert.equal(await get({}, track), cached, 'a connection error still falls through to the cache');
});

test('parserCore aligns translations with binary search, tie-breaks to first entry and respects 1.2s tolerance', () => {
    const { parseLRC, parseYRC, parseKRC, parseTTML } = require('../modules/lyrics/parserCore');
    const { stringSimilarity } = require('../modules/lyrics/matchScore');

    const trans = [
        '[00:01.00]第一条重复',
        '[00:01.00]第二条重复',
        '[00:04.00]左侧等距',
        '[00:06.00]右侧等距',
        '[00:10.00]刚好在容差内',
        '[00:20.00]超出容差'
    ].join('\n');

    const lrc = [
        '[00:01.00]第一句',
        '[00:05.00]中间句',
        '[00:11.19]容差内句',
        '[00:21.25]容差外句'
    ].join('\n');

    const parsed = parseLRC(lrc, trans);
    assert.equal(parsed.lines[0].translation, '第一条重复');
    assert.equal(parsed.lines[1].translation, '左侧等距');
    assert.equal(parsed.lines[2].translation, '刚好在容差内');
    assert.equal(parsed.lines[3].translation, undefined);

    const yrc = '[1000,2000](1000,1000,0)你(2000,1000,0)好\n[5000,2000](5000,2000,0)世界';
    const yrcParsed = parseYRC(yrc, trans);
    assert.equal(yrcParsed.lines[0].translation, '第一条重复');
    assert.equal(yrcParsed.lines[1].translation, '左侧等距');

    const krc = '[1000,2000]<0,1000,0>你<1000,1000,0>好\n[5000,2000]<0,2000,0>世界';
    const krcParsed = parseKRC(krc, trans);
    assert.equal(krcParsed.lines[0].translation, '第一条重复');
    assert.equal(krcParsed.lines[1].translation, '左侧等距');

    const ttml = '<tt><body><div><p begin="00:01.000" end="00:04.000"><span begin="00:01.000" end="00:02.000">Hello</span> <span begin="00:02.000" end="00:03.000">world</span><span ttm:role="x-bg"><span begin="00:03.000" end="00:04.000">oh</span></span><span ttm:role="x-translation">你好世界</span></p></div></body></tt>';
    const ttmlParsed = parseTTML(ttml);
    assert.equal(ttmlParsed.lines.length, 1);
    assert.equal(ttmlParsed.lines[0].fullText, 'Hello world (oh)');
    assert.equal(ttmlParsed.lines[0].translation, '你好世界');

    assert.equal(stringSimilarity('abc', 'abc'), 1);
    assert.equal(stringSimilarity('abc', 'abx'), 2 / 4);
    assert.equal(stringSimilarity('ab', 'abcd'), 0.5);
});

test('convertToLrcString clamps negative and NaN timestamps safely to [00:00.00]', () => {
    const { convertToLrcString } = require('../modules/lyrics/parserCore');
    const out = convertToLrcString({
        lines: [
            { startTime: -5.2, fullText: '负时间' },
            { startTime: NaN, fullText: '无效时间' },
            { startTime: 65.5, fullText: '正常时间', translation: 'Normal' }
        ]
    });
    assert.equal(out, '[00:00.00]负时间\n[00:00.00]无效时间\n[01:05.50]正常时间\n[01:05.50]Normal');
});

test('parseLRC expands multi-timestamp chorus lines, parses 1-digit minutes, and aligns multi-timestamp translations', () => {
    const { parseLRC } = require('../modules/lyrics/parserCore');
    const lrc = [
        '[0:05.50]开场',
        '[00:10.00][01:20.50]反复副歌',
        '[00:30.00]主歌'
    ].join('\n');
    const trans = '[00:10.00][01:20.50]Repeated Chorus\n[0:05.50]Opening';
    const parsed = parseLRC(lrc, trans);
    assert.deepEqual(
        parsed.lines.map((l) => [l.startTime, l.fullText, l.translation]),
        [
            [5.5, '开场', 'Opening'],
            [10, '反复副歌', 'Repeated Chorus'],
            [30, '主歌', undefined],
            [80.5, '反复副歌', 'Repeated Chorus']
        ]
    );
});

test('music-get-lyrics and music-fetch-lyrics handle missing payload safely without throwing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-lrc-empty-'));
    const handlers = new Map();
    const { registerMusicLyricsHandlers } = require('../modules/ipc/musicLyricsHandlers');
    registerMusicLyricsHandlers({
        ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
        lyricFetcher: { fetchAndSaveLyrics: async () => 'should-not-run' },
        getLyricDir: () => dir
    });
    assert.equal(await handlers.get('music-get-lyrics')({}, undefined), null);
    assert.equal(await handlers.get('music-fetch-lyrics')({}, undefined), null);
});
