// 启动时读开关：settings.json 损坏时与应用其余部分一样改用 .backup，两份都没有才按默认值。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fixture } from './helpers/chat-stream-host-fixture.mjs';

const require = createRequire(import.meta.url);
const { readStartupSettings } = require('../modules/utils/startupSettings.js');
const { readRuntimeSettings } = require('../modules/services/streamRuntime');
const OFF = { mainChatStreamHost: false, sideChatStreamHost: false, assistantStreamHost: false, voiceStreamHost: false, groupChatStreamHost: false, streamRuntime: false };

test('主文件损坏、不是对象或不见了都改读备份；两份都读不了为空', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-startup-')), file = path.join(root, 'settings.json');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    assert.deepEqual(readStartupSettings(file), {});
    fs.writeFileSync(`${file}.backup`, JSON.stringify(OFF));
    for (const broken of [null, '', '{"mainChat', 'null', '[]']) {
        if (broken !== null) fs.writeFileSync(file, broken);
        assert.deepEqual(readStartupSettings(file), OFF, String(broken));
        assert.deepEqual(readRuntimeSettings(file), { resident: false, monitor: false, recovery: false, monitorTail: false, remote: false, port: 0 });
    }
    fs.writeFileSync(file, '\uFEFF{"mainChatStreamHost":true}');
    assert.deepEqual(readStartupSettings(file), { mainChatStreamHost: true }, '主文件能读就只看它');
    fs.writeFileSync(file, '{');
    fs.writeFileSync(`${file}.backup`, '{');
    assert.deepEqual(readStartupSettings(file), {});
});

test('主聊、侧聊、助手、语音的归属按备份里写的关闭', async () => {
    const f = await fixture({ prepare: root => {
        fs.writeFileSync(path.join(root, 'settings.json'), '{"mainChat');
        fs.writeFileSync(path.join(root, 'settings.json.backup'), JSON.stringify(OFF));
    } });
    try { assert.deepEqual(await f.doc.api.getChatStreamHosts(), { main: false, side: false, assistant: false, voice: false }); } finally { await f.close(); }
});
