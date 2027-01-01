import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {

    sanitizeToolRecordForDisplay,
    createToolRecordReader
} = require('../modules/toolRecordReader.js');

async function makeTempEnv() {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'tcr-cache-test-'));
    const cacheDir = path.join(tmp, 'ToolRecordCache');
    const settingsFile = path.join(tmp, 'settings.json');
    const forumConfigFile = path.join(tmp, 'forum.config.json');
    return { tmp, cacheDir, settingsFile, forumConfigFile };
}

test('sanitizeToolRecordForDisplay strips data URI base64 and raw multimodal data without re-clipping text', () => {
    const hugeBase64 = 'A'.repeat(6000);
    const longText = 'X'.repeat(600_000);
    const cleaned = sanitizeToolRecordForDisplay({
        id: 'tcr-1',
        toolName: 'ImageTool',
        success: true,
        callContent: {
            inlineUri: `data:image/png;base64,${hugeBase64}`,
            embeddedMd: `截图如下: ![pic](data:image/webp;base64,${hugeBase64}) 完毕`,
            normal: 'ok'
        },
        returnContent: [
            { type: 'image', mimeType: 'image/jpeg', data: hugeBase64 },
            { b64_json: hugeBase64 },
            { longText }
        ]
    });

    assert.equal(cleaned.sanitized, true);
    assert.match(cleaned.callContent.inlineUri, /^\[已省略内联多媒体数据: image\/png/);
    assert.match(cleaned.callContent.embeddedMd, /^截图如下: !\[pic\]\(\[已省略内嵌多媒体数据: image\/webp/);
    assert.equal(cleaned.callContent.normal, 'ok');
    assert.match(cleaned.returnContent[0].data, /^\[已省略内联图片数据: image\/jpeg/);
    assert.match(cleaned.returnContent[1].b64_json, /^\[已省略二进制\/Base64载荷/);
    assert.equal(cleaned.returnContent[2].longText, longText);

    // 透传后端 sanitized: true 标识（即使前端未再次命中折叠规则）
    const backendSanitized = sanitizeToolRecordForDisplay({
        id: 'tcr-2',
        toolName: 'ImgTool',
        success: true,
        sanitized: true,
        callContent: { ok: true },
        returnContent: { img: '[已省略内联图片数据: image/png]' }
    });
    assert.equal(backendSanitized.sanitized, true);
    assert.equal(backendSanitized.truncated, false);

    // 后端未标 sanitized 且前端未折叠时保持 false
    const clean = sanitizeToolRecordForDisplay({
        id: 'tcr-3',
        toolName: 'PlainTool',
        success: true,
        callContent: { ok: true },
        returnContent: { text: 'hello' }
    });
    assert.equal(clean.sanitized, false);
    assert.equal(clean.truncated, false);
});

test('reader issues single-ID maxChars reads, joins in-flight, forgets results and breaks on auth failure', async t => {
    const env = await makeTempEnv();
    t.after(() => fsp.rm(env.tmp,{recursive:true,force:true}));
    const urls = [];
    let status = 200;
    const reader = createToolRecordReader({...env, fetchFn: async url => {
        urls.push(url);
        return {status,ok:status===200,json:async()=>({record:{id:'tcr-1',truncated:true}})};
    }});
    const read = (extra = {}) => reader.getRecords({ids:['tcr-1'], ...extra});
    assert.equal((await read()).authStatus,'no-server-url');
    await fsp.writeFile(env.settingsFile,JSON.stringify({vcpServerUrl:'http://localhost:3000'}));
    await fsp.writeFile(env.forumConfigFile,JSON.stringify({username:'test',password:'test'}));
    assert.equal(urls.length,0);
    const [a,b] = await Promise.all([read(),read()]);
    assert.equal(a,b);
    assert.equal(a.records['tcr-1'].truncated,true);
    assert.equal(urls.length,1);
    assert.ok(urls[0].endsWith('/tool-call-records/tcr-1?maxChars=500000'));
    await read({maxChars: 1200});
    assert.ok(urls[1].endsWith('/tool-call-records/tcr-1?maxChars=1200'));
    status=404;
    assert.deepEqual((await read()).missingIds,['tcr-1']);
    status=401;
    assert.equal((await read()).authStatus,'unauthorized');
    assert.equal((await read()).authStatus,'unauthorized');
    assert.equal(urls.length,4);
    // 更新凭据后自动解熔断
    status=200;
    await fsp.writeFile(env.forumConfigFile,JSON.stringify({username:'test',password:'test-new'}));
    assert.equal((await read()).authStatus,'ok');
    assert.equal(urls.length,5);
    // 单条与参数边界：空列表、缺参、多条、超长 ID、非法格式/路径穿越、非法 maxChars
    assert.deepEqual(await reader.getRecords({ids:[]}), {records:{}, missingIds:[], authStatus:'ok'});
    assert.deepEqual(await reader.getRecords(), {records:{}, missingIds:[], authStatus:'ok'});
    assert.throws(()=>reader.getRecords({ids:['tcr-1','tcr-2']}), /仅支持单条工具记录/);
    assert.throws(()=>reader.getRecords({ids:['tcr-'+'a'.repeat(125)]}), /格式无效/);
    assert.throws(()=>reader.getRecords({ids:['../etc/passwd']}), /格式无效/);
    assert.throws(()=>reader.getRecords({ids:['tcr-1'], maxChars: 0}), /截断长度参数无效/);
    assert.throws(()=>reader.getRecords({ids:['tcr-1'], maxChars: -1}), /截断长度参数无效/);
    assert.throws(()=>reader.getRecords({ids:['tcr-1'], maxChars: 1.5}), /截断长度参数无效/);
    assert.throws(()=>reader.getRecords({ids:'not-array'}), /列表参数无效/);
    await assert.rejects(fsp.stat(env.cacheDir),{code:'ENOENT'});
});
