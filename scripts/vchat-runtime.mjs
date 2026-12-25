#!/usr/bin/env node
// 在命令行查看正在生成的回复，或停止其中一条。只连本机的 VChat，设计见 docs/VChat-Stream-Core-Pn-Runtime.md。
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const USAGE = `用法：node scripts/vchat-runtime.mjs <命令>

  authorize [--name 名称] [--tail] [--stop]  请求授权；在 VChat 弹出的窗口中允许后，令牌输出到标准输出
  status                                     列出正在生成的回复和上次中断的回复
  watch [--tail 消息ID]                      持续显示状态变化，可另带正文末尾一小段
  stop <操作号>                              停止一次回复；操作号见 status，已结束或已重试的会被拒绝
  revoke                                     撤销当前令牌

令牌从环境变量 VCHAT_RUNTIME_TOKEN 读取。需要先在 settings.json 中打开 streamRuntime.remote 并重新启动 VChat。
--app-data 目录：VChat 的数据目录，默认是项目下的 AppData。`;

const MESSAGES = {
    UNAUTHORIZED: '令牌无效或已撤销。', DENIED: '授权请求被拒绝。', AUTHORIZATION_PENDING: '已有授权请求在等待确认，或刚被拒绝，请稍后再试。',
    TOO_MANY_GRANTS: '授权数量已达上限，请先在托盘菜单中撤销不用的授权。', TAIL_NOT_GRANTED: '该令牌没有查看正文的权限。',
    STOP_NOT_GRANTED: '该令牌没有停止回复的权限。', STALE_OPERATION: '这次回复已经结束或已被新的一次取代，没有停止任何内容。',
    TOO_MANY_CONNECTIONS: '连接数已达上限。', TOO_MANY_SUBSCRIPTIONS: '订阅的正文过多。',
};
const STATES = { generating: '正在生成', tools: '正在执行工具', saving: '正在保存', unsaved: '尚未保存' };
// 名称和正文来自对话，去掉控制字符再写到终端
const clean = value => String(value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ');

function parse(argv) {
    const options = { command: argv[0], target: null, name: 'VChat CLI', tail: null, canTail: false, canStop: false,
        appData: path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'AppData') };
    for (let i = 1; i < argv.length; i++) {
        const value = () => { if (argv[i + 1] === undefined) throw new Error(`${argv[i]} 缺少参数。`); return argv[++i]; };
        if (argv[i] === '--name') options.name = value();
        else if (argv[i] === '--app-data') options.appData = path.resolve(value());
        else if (argv[i] === '--stop') options.canStop = true;
        else if (argv[i] === '--tail') { if (options.command === 'watch') options.tail = value(); else options.canTail = true; }
        else if (!options.target && !argv[i].startsWith('--')) options.target = argv[i];
        else throw new Error(`未知参数：${argv[i]}`);
    }
    return options;
}

function connect({ appData }, env, greetTimeoutMs) {
    const absent = '没有找到正在运行的 VChat，或没有打开外部连接。';
    let port, key;
    try { ({ port, key } = JSON.parse(fs.readFileSync(path.join(appData, 'stream-runtime', 'endpoint.json'), 'utf8'))); }
    catch { throw new Error(absent); }
    if (typeof key !== 'string') throw new Error(absent);
    const token = env.VCHAT_RUNTIME_TOKEN;
    const request = (method, route, body, { anonymous = false, signal } = {}) => new Promise((resolve, reject) => { // anonymous：不带令牌
        const call = http.request({ host: '127.0.0.1', port, method, path: route, signal,
            headers: { ...(token && !anonymous ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) } }, resolve);
        call.on('error', error => reject(error.code === 'ECONNREFUSED' ? new Error(absent) : error));
        call.end(body && JSON.stringify(body));
    });
    const read = async response => {
        const parts = [];
        for await (const part of response) parts.push(part);
        const value = JSON.parse(Buffer.concat(parts).toString('utf8'));
        if (response.statusCode >= 400) throw Object.assign(new Error(MESSAGES[value.code] ?? `请求失败：${value.code}`), { code: value.code });
        return value;
    };
    /** VChat 意外退出后端口可能已被别的程序占用：对方先证明自己写过那份连接信息，再把令牌交过去。 */
    const greet = async () => {
        const nonce = randomBytes(32).toString('hex');
        let proof;
        try { ({ proof } = await read(await request('GET', `/v1/hello?nonce=${nonce}`, null, { anonymous: true, signal: AbortSignal.timeout(greetTimeoutMs) }))); } catch { /* 见下 */ }
        if (proof !== createHmac('sha256', key).update(nonce).digest('hex')) throw new Error(absent);
    };
    return { greet, stream: request, json: async (...args) => read(await request(...args)), read };
}

const formatRuns = ({ runs, interrupted }) => [
    ...(runs.length ? runs.map(run => `${STATES[run.state] ?? run.state}  ${clean(run.name || run.itemId)}  ${Math.max(0, Math.round((Date.now() - run.startedAt) / 1000))} 秒
  消息 ${run.messageId}
  操作号 ${run.operationId}`) : ['当前没有正在生成的回复。']),
    ...interrupted.map(run => `已中断  ${run.itemId}  ${new Date(run.startedAt).toLocaleString('zh-CN')}\n  消息 ${run.messageId}`),
].join('\n');

export async function run(argv, { env = process.env, stdout = process.stdout, stderr = process.stderr, greetTimeoutMs = 5000 } = {}) {
    const options = parse(argv);
    if (!options.command || ['--help', '-h', 'help'].includes(options.command)) { stdout.write(`${USAGE}\n`); return 0; }
    const api = connect(options, env, greetTimeoutMs);
    await api.greet();
    if (options.command === 'authorize') {
        stderr.write('请在 VChat 弹出的窗口中确认。\n');
        const { token } = await api.json('POST', '/v1/grants', { name: options.name, tail: options.canTail, stop: options.canStop });
        stdout.write(`${token}\n`);
    } else if (options.command === 'status') {
        stdout.write(`${formatRuns(await api.json('GET', '/v1/runs'))}\n`);
    } else if (options.command === 'watch') {
        const response = await api.stream('GET', `/v1/events${options.tail ? `?tail=${encodeURIComponent(options.tail)}` : ''}`);
        if (response.statusCode !== 200) await api.read(response);
        let buffer = '';
        response.setEncoding('utf8');
        try {
            for await (const chunk of response) {
                const events = (buffer += chunk).split('\n\n');
                buffer = events.pop();
                for (const event of events) {
                    const [, type, data] = /^event: (\w+)\ndata: (.*)$/.exec(event) ?? [];
                    if (type === 'runs') stdout.write(`${formatRuns(JSON.parse(data))}\n`);
                    else if (type === 'tail') stdout.write(`  ${clean(JSON.parse(data).text)}\n`);
                }
            }
        } catch { /* 对方断开 */ }
        stderr.write('连接已断开。\n');
        return 1;
    } else if (options.command === 'stop') {
        if (!options.target) throw new Error('请给出操作号。');
        const found = (await api.json('GET', '/v1/runs')).runs.find(entry => entry.operationId === options.target);
        if (!found) throw new Error(MESSAGES.STALE_OPERATION);
        await api.json('POST', '/v1/stop', { messageId: found.messageId, operationId: found.operationId, generation: found.generation });
        stdout.write('已停止，收到的内容会照常保存。\n');
    } else if (options.command === 'revoke') {
        await api.json('DELETE', '/v1/grants');
        stdout.write('已撤销。\n');
    } else throw new Error(`未知命令：${options.command}\n\n${USAGE}`);
    return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    run(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
