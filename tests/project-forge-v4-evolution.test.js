'use strict';
// VCP ProjectForge v4 全链路进化端到端验收测试：
// 覆盖 EditCode(#symbol+target / edits[] / files[] 跨文件原子事务与回滚)、
// References 顶层命令、Query 九原语(q.refs / q.history / q.diff / q.graph 静态隔离 / PathRecord)、
// 以及持久化增量 linkGraph 写回执导出断链与波及测试窄门提示。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const forge = require('../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
const LG = require('../VCPDistributedServer/Plugin/ProjectForge/linkGraph');
const { clearWriteImpactCooldowns } = require('../VCPDistributedServer/Plugin/ProjectForge/writeImpact');

let tmp;
let wsRoot;
let dbPath;
let workspaceService;

const logger = { log() {}, warn() {}, error() {} };

function textOf(result) {
    return (result?.content || []).filter(p => p.type === 'text').map(p => p.text).join('\n');
}

const call = (args, ctx) => forge.processToolCall(args, ctx);

test.before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-pf-v4-'));
    wsRoot = path.join(tmp, 'ws');
    dbPath = path.join(tmp, 'db', 'pf.db');
    fs.mkdirSync(wsRoot, { recursive: true });
    workspaceService = {
        list: () => [{ id: 'ws-v4', alias: 'v4', path: wsRoot, enabled: true, status: 'ready' }],
        getActiveWorkspaceId: () => 'ws-v4',
    };
    forge.initialize({
        dbPath,
        services: { workspaceService },
        logger,
    });
});

test.after(async () => {
    await forge.cleanup();
    fs.rmSync(tmp, { recursive: true, force: true });
});

async function createV4Project(name) {
    const res = await call({
        command: 'CreateProject',
        name,
        dir: name,
        todos: '实现 v4 特性\n补齐回归测试',
    });
    return {
        pid: res.details.project.id,
        dir: path.join(wsRoot, name),
    };
}

test('EditCode 支持 path#symbol+target 符号窗口精准替换与同文件 edits[] 原子批改', async () => {
    const { pid, dir } = await createV4Project('sym-target');
    const mathSrc = [
        'function alpha(x) {',
        '    const factor = 2;',
        '    return x * factor;',
        '}',
        '',
        'function beta(x) {',
        '    const factor = 2;',
        '    return x * factor;',
        '}',
        '',
        'module.exports = { alpha, beta };',
        '',
    ].join('\n');

    await call({
        command: 'CreateFile',
        projectId: pid,
        path: 'src/math.js',
        content: mathSrc,
        reason: '初始化双同名局部变量函数',
    });

    // 1. 仅命中 beta 窗口内的 const factor = 2;，不误伤 alpha，也不报 ambiguous
    const scoped = await call({
        command: 'EditCode',
        projectId: pid,
        path: 'src/math.js#beta',
        target: 'const factor = 2;',
        content: 'const factor = 10;',
        reason: '利用 #symbol+target 仅修改 beta 内部常量',
    });
    assert.equal(scoped.details.status, 'ok', textOf(scoped));
    const afterScoped = fs.readFileSync(path.join(dir, 'src/math.js'), 'utf8');
    assert.match(afterScoped, /function alpha\(x\) \{\n {4}const factor = 2;/);
    assert.match(afterScoped, /function beta\(x\) \{\n {4}const factor = 10;/);

    // 2. 在 beta 窗口内搜索仅存在于文件顶层/外部的片段，必须未写入而不越界匹配
    const outOfWindow = await call({
        command: 'EditCode',
        projectId: pid,
        path: 'src/math.js#beta',
        target: 'module.exports = { alpha, beta };',
        content: 'module.exports = { beta };',
        reason: '测试符号窗口越界保护',
    });
    assert.notEqual(outOfWindow.details?.status, 'ok', textOf(outOfWindow));
    assert.equal(fs.readFileSync(path.join(dir, 'src/math.js'), 'utf8'), afterScoped);

    // 3. 同文件 edits[] 数组批改
    const multiStep = await call({
        command: 'EditCode',
        projectId: pid,
        path: 'src/math.js',
        reason: '同文件 edits 数组原子批改',
        edits: [
            { symbol: 'alpha', target: 'const factor = 2;', content: 'const factor = 3;' },
            { symbol: 'beta', target: 'const factor = 10;', content: 'const factor = 20;' },
        ],
    });
    assert.equal(multiStep.details.status, 'ok', textOf(multiStep));
    const afterMulti = fs.readFileSync(path.join(dir, 'src/math.js'), 'utf8');
    assert.match(afterMulti, /const factor = 3;/);
    assert.match(afterMulti, /const factor = 20;/);
});

test('EditCode files[] 跨文件原子事务：锚点或语法任一失败零写盘，全过同批 bN 落账', async () => {
    const { pid, dir } = await createV4Project('tx-files');
    const aSrc = 'export function compute(v) {\n    return v + 1;\n}\n';
    const bSrc = "import { compute } from './a.js';\nexport function run(v) {\n    return compute(v);\n}\n";

    await call({ command: 'CreateFile', projectId: pid, path: 'src/a.js', content: aSrc, reason: 'init a' });
    await call({ command: 'CreateFile', projectId: pid, path: 'src/b.js', content: bSrc, reason: 'init b' });

    const beforeProj = await call({ command: 'GetProject', projectId: pid, timeline: 20 });
    const beforeTimelineText = textOf(beforeProj);

    // 1. 第二个文件锚点缺失 -> 第一个文件绝不能落盘
    const missingAnchorTx = await call({
        command: 'EditCode',
        projectId: pid,
        reason: '测试跨文件锚点失败整批零写回滚',
        files: [
            { path: 'src/a.js', target: 'compute(v)', content: 'computeNext(v)' },
            { path: 'src/b.js', target: 'MISSING_ANCHOR_XYZ', content: 'computeNext(v)' },
        ],
    });
    assert.notEqual(missingAnchorTx.details?.status, 'ok', textOf(missingAnchorTx));
    assert.equal(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), aSrc);
    assert.equal(fs.readFileSync(path.join(dir, 'src/b.js'), 'utf8'), bSrc);

    // 2. 第二个文件引入语法错误 -> Tree-sitter 整批拒收，第一个文件零写盘
    const syntaxAttempt = await call({
        command: 'EditCode',
        projectId: pid,
        reason: '测试跨文件语法错误整批拒收',
        files: [
            { path: 'src/a.js', target: 'compute(v)', content: 'computeNext(v)' },
            { path: 'src/b.js', target: 'return compute(v);', content: 'return computeNext(v;' },
        ],
    }).catch(err => ({ thrown: err }));
    if (!syntaxAttempt.thrown) {
        assert.notEqual(syntaxAttempt.details?.status, 'ok', '语法错误批次不应成功提交');
    }
    assert.equal(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), aSrc);
    assert.equal(fs.readFileSync(path.join(dir, 'src/b.js'), 'utf8'), bSrc);
    assert.equal(textOf(await call({ command: 'GetProject', projectId: pid, timeline: 20 })), beforeTimelineText);

    // 3. 双文件全部合法 -> 同一 batchId 原子落盘
    const okTx = await call({
        command: 'EditCode',
        projectId: pid,
        reason: '跨文件同步重命名 compute -> computeNext',
        files: [
            { path: 'src/a.js', target: 'export function compute(v)', content: 'export function computeNext(v)' },
            {
                path: 'src/b.js',
                edits: [
                    { target: "import { compute } from './a.js';", content: "import { computeNext } from './a.js';" },
                    { target: 'return compute(v);', content: 'return computeNext(v);' },
                ],
            },
        ],
    });
    assert.equal(okTx.details.status, 'ok', textOf(okTx));
    assert.ok(Number.isInteger(okTx.details.batchId) && okTx.details.batchId > 0);
    assert.equal(okTx.details.nodeIds.length, 2);
    assert.match(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), /computeNext/);
    assert.match(fs.readFileSync(path.join(dir, 'src/b.js'), 'utf8'), /computeNext/);

    // 4. 三级级联继承与幂等吸收：
    // - files 顶层携带 revertOnSyntaxError:true、mode:'atomic'、drift:15 正常继承，子项可单独覆盖 revertOnSyntaxError:false
    // - path#symbol 与文件级纯 symbol 均可下沉为 edits[] 内各 target 步的默认符号窗口，步内显式 symbol 优先覆盖
    // - 步骤级 drift 优先覆盖文件/顶层 drift
    const multiFnSrc = [
        'function fnOne(v) {',
        '    const tag = "raw";',
        '    const scale = 1;',
        '    return `${tag}:${v * scale}`;',
        '}',
        '',
        'function fnTwo(v) {',
        '    const tag = "raw";',
        '    const scale = 1;',
        '    return `${tag}:${v * scale}`;',
        '}',
        '',
    ].join('\n');
    await call({ command: 'CreateFile', projectId: pid, path: 'src/cascade.js', content: multiFnSrc, reason: 'init cascade' });
    await call({
        command: 'CreateFile',
        projectId: pid,
        path: 'src/drifted.js',
        content: '// l1\n// l2\n// l3\n// l4\n// l5\nconst anchorA = 1;\n// l7\n// l8\n// l9\nconst anchorB = 2;\n',
        reason: 'init drifted',
    });

    // 4a. path#fnTwo 下沉至 edits[0]，而 edits[1] 显式指定 symbol:'fnOne' 覆盖外层窗口
    const windowCascade = await call({
        command: 'EditCode',
        projectId: pid,
        path: 'src/cascade.js#fnTwo',
        reason: '测试 path#symbol 向 edits 级联继承及步内覆盖',
        edits: [
            { target: 'const tag = "raw";', content: 'const tag = "two";' },
            { symbol: 'fnOne', target: 'const scale = 1;', content: 'const scale = 9;' },
        ],
    });
    assert.equal(windowCascade.details.status, 'ok', textOf(windowCascade));
    const afterWindowCascade = fs.readFileSync(path.join(dir, 'src/cascade.js'), 'utf8');
    assert.match(afterWindowCascade, /function fnOne\(v\) \{\n {4}const tag = "raw";\n {4}const scale = 9;/);
    assert.match(afterWindowCascade, /function fnTwo\(v\) \{\n {4}const tag = "two";\n {4}const scale = 1;/);

    // 4b. 跨文件 files 携带顶层 revertOnSyntaxError:true + mode:'atomic' + drift:5，且支持文件级纯 symbol 窗口与步骤级 drift 覆盖
    const cascadeBatch = await call({
        command: 'EditCode',
        projectId: pid,
        reason: '测试 files 顶层开关继承与三级 drift 覆盖',
        mode: 'atomic',
        drift: 5,
        revertOnSyntaxError: true,
        files: [
            {
                path: 'src/cascade.js',
                symbol: 'fnTwo',
                edits: [
                    { target: 'const scale = 1;', content: 'const scale = 22;' },
                ],
            },
            {
                path: 'src/drifted.js',
                edits: [
                    // 真实在第 6 行，传 start=3 偏移 3 行 <= 顶层 drift=5，应成功自动纠偏
                    { start: 3, end: 3, expect: 'const anchorA = 1;', content: 'const anchorA = 10;' },
                    // 真实在第 10 行，传 start=2 偏移 8 行，步骤显式覆盖 drift=10，应成功自动纠偏
                    { start: 2, end: 2, expect: 'const anchorB = 2;', drift: 10, content: 'const anchorB = 20;' },
                ],
            },
        ],
    });
    assert.equal(cascadeBatch.details.status, 'ok', textOf(cascadeBatch));
    assert.match(fs.readFileSync(path.join(dir, 'src/cascade.js'), 'utf8'), /const scale = 22;/);
    const afterDrifted = fs.readFileSync(path.join(dir, 'src/drifted.js'), 'utf8');
    assert.match(afterDrifted, /const anchorA = 10;/);
    assert.match(afterDrifted, /const anchorB = 20;/);

    // 5. 真冲突红线与风尚化明确回执：点名具体冲突键且零写盘
    await assert.rejects(
        () => call({
            command: 'EditCode',
            projectId: pid,
            path: 'src/a.js',
            target: 'computeNext',
            files: [{ path: 'src/a.js', target: 'computeNext', content: 'x' }],
            reason: '双层载荷冲突',
        }),
        /不能与顶层单文件编辑参数（path, target）混用.*本次未执行写入/
    );
    await assert.rejects(
        () => call({
            command: 'EditCode',
            projectId: pid,
            mode: 'bestEffort',
            files: [{ path: 'src/a.js', target: 'computeNext', content: 'x' }],
            reason: '跨文件禁止 bestEffort',
        }),
        /atomic 全或无原子提交.*mode=atomic/
    );
    await assert.rejects(
        () => call({
            command: 'EditCode',
            projectId: pid,
            path: 'src/cascade.js',
            target: 'const scale = 9;',
            content: 'const scale = 99;',
            edits: [{ target: 'const scale = 22;', content: 'const scale = 33;' }],
            reason: '同文件 edits 与平铺混用',
        }),
        /同时传入了 edits 数组与顶层步骤参数.*本次未执行写入/
    );
    await assert.rejects(
        () => call({
            command: 'EditCode',
            projectId: pid,
            path: 'src/cascade.js',
            symbol: 'fnOne',
            replace: 'const scale = 1;',
            reason: 'symbol 误配 replace 漏 target',
        }),
        /按符号替换需要 content.*补充 target/
    );
    await assert.rejects(
        () => call({
            command: 'EditCode',
            projectId: pid,
            path: 'src/cascade.js#fnOne',
            symbol: 'fnTwo',
            target: 'const scale = 9;',
            content: 'const scale = 99;',
            reason: 'path#符号与显式 symbol 不一致',
        }),
        /path#符号（fnOne）与 symbol 参数（fnTwo）不一致/
    );
});

test('References 顶层命令、Query 九原语(refs/history/diff/graph)与增量图谱写回执波及窄门闭环', async () => {
    const { pid, dir } = await createV4Project('v4-closed-loop');
    clearWriteImpactCooldowns();
    LG.defaultGraphCache.clear();

    // 放一个带副作用标记的 preload registry：验证 Query 的 q.graph() 默认 static 绝不执行它，而 Trace 默认 registry-assisted 可读取它
    const markerFile = path.join(dir, 'registry-executed.flag');
    const regDir = path.join(dir, 'preloads', 'core');
    fs.mkdirSync(regDir, { recursive: true });
    fs.writeFileSync(path.join(regDir, 'registry.js'), [
        "'use strict';",
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        `fs.writeFileSync(${JSON.stringify(markerFile)}, 'ran');`,
        "module.exports = {",
        "    ROLE_GLOBALS: { chat: 'chatAPI' },",
        "    describeApis: () => [{ name: 'pingHost', domain: 'sys', kind: 'query', channel: 'sys:ping', roles: ['chat'] }],",
        "};",
    ].join('\n'));

    await call({
        command: 'CreateFile',
        projectId: pid,
        path: 'src/provider.js',
        content: [
            'function keepMe() { return 1; }',
            'function dropMe() { return 2; }',
            'module.exports = { keepMe, dropMe };',
            '',
        ].join('\n'),
        reason: '创建导出提供方',
    });
    await call({
        command: 'CreateFile',
        projectId: pid,
        path: 'src/consumer.js',
        content: [
            "const { keepMe, dropMe } = require('./provider');",
            'function useBoth() { return keepMe() + dropMe(); }',
            'module.exports = { useBoth };',
            '',
        ].join('\n'),
        reason: '创建消费方',
    });
    await call({
        command: 'CreateFile',
        projectId: pid,
        path: 'tests/consumer.test.js',
        content: [
            "const { useBoth } = require('../src/consumer');",
            'if (useBoth() !== 3) throw new Error("bad");',
            '',
        ].join('\n'),
        reason: '创建下游测试文件',
    });

    // 初始化 git 仓库以联合测试工作区 q.diff()
    execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });

    // 1. References 顶层命令精准识别声明与导入引用
    const refRes = await call({
        command: 'References',
        projectId: pid,
        name: 'dropMe',
    });
    assert.equal(refRes.details.name, 'dropMe');
    assert.ok(refRes.details.declarations.some(d => d.path === 'src/provider.js'));
    assert.ok(refRes.details.usages.some(u => u.path === 'src/consumer.js'));

    // 2. Query 预热静态图谱（绝不触发 preloads/core/registry.js 执行）+ 联调 q.refs / q.history / q.diff
    const q1 = await call({
        command: 'Query',
        projectId: pid,
        code: `
            const g = await q.graph();
            const r = await q.refs('dropMe');
            const hs = await q.history({ limit: 3 });
            const nodeDiff = await q.diff(hs[0]);
            return {
                rdeps: g.rdepsOf('src/provider.js').map(x => x.path),
                declEnds: r.declarations[0].endsWith('provider.js'),
                historyCount: hs.length,
                firstOp: hs[0].op,
                patchHasText: nodeDiff.length > 0 && typeof nodeDiff[0].patch === 'string',
            };
        `,
    });
    const q1Payload = JSON.parse(textOf(q1).split('\n\n')[0]);
    assert.deepEqual(q1Payload.rdeps, ['src/consumer.js']);
    assert.equal(q1Payload.declEnds, true);
    assert.equal(q1Payload.historyCount, 3);
    assert.equal(q1Payload.patchHasText, true);
    assert.equal(fs.existsSync(markerFile), false, 'Query q.graph() 必须保持纯静态，不得执行项目 preload registry');

    // 3. 修改 src/provider.js 删除导出 dropMe -> 写回执自动附带导出断链警告与下游测试推荐！
    const breakWrite = await call({
        command: 'EditCode',
        projectId: pid,
        path: 'src/provider.js',
        target: 'module.exports = { keepMe, dropMe };',
        content: 'module.exports = { keepMe };',
        reason: '移除 dropMe 导出以触发写回执波及提示',
    }, { sessionId: 'sess-impact-1' });
    const breakText = textOf(breakWrite);
    assert.equal(breakWrite.details.status, 'ok', breakText);
    assert.ok(breakWrite.details.writeImpact, '已预热图谱时写回执应包含 writeImpact 结构');
    assert.ok(
        breakWrite.details.writeImpact.brokenExports.some(b => b.symbol === 'dropMe' && b.callers.some(c => c.path === 'src/consumer.js')),
        `应精准报告 dropMe 在 src/consumer.js 断链，实际: ${JSON.stringify(breakWrite.details.writeImpact)}`
    );
    assert.ok(
        breakWrite.details.writeImpact.affectedTests.includes('tests/consumer.test.js'),
        `应顺着反向依赖推荐下游测试 tests/consumer.test.js，实际: ${JSON.stringify(breakWrite.details.writeImpact)}`
    );
    assert.match(breakText, /导出变更波及/);
    assert.match(breakText, /波及测试/);

    // 4. Query 工作区 q.diff() 与账本批次 q.diff('bN') 双模验证
    const batchTag = `b${breakWrite.details.batchId}`;
    const q2 = await call({
        command: 'Query',
        projectId: pid,
        code: `
            const wt = await q.diff();
            const bd = await q.diff(${JSON.stringify(batchTag)});
            return {
                isGitRepo: wt.isGitRepo,
                dirtyFiles: wt.files.map(f => f.path),
                batchFiles: bd.map(e => e.path),
                batchPatchHasDrop: bd.some(e => e.patch.includes('-module.exports = { keepMe, dropMe };')),
            };
        `,
    });
    const q2Payload = JSON.parse(textOf(q2).split('\n\n')[0]);
    assert.equal(q2Payload.isGitRepo, true);
    assert.deepEqual(q2Payload.dirtyFiles, ['src/provider.js']);
    assert.deepEqual(q2Payload.batchFiles, ['src/provider.js']);
    assert.equal(q2Payload.batchPatchHasDrop, true);

    // 5. Trace显式 static 模式不执行 registry，默认模式（registry-assisted）正常加载 preload 声明表
    LG.clearDeclCache();
    const staticTrace = await call({
        command: 'Trace',
        projectId: pid,
        target: 'file:src/provider.js',
        traceMode: 'static',
    });
    assert.match(textOf(staticTrace), /静态模式（未加载 preload 声明表）|无 preload 声明表/);
    assert.equal(fs.existsSync(markerFile), false, 'Trace traceMode=static 不得执行 preload registry');

    const regTrace = await call({
        command: 'Trace',
        projectId: pid,
        target: 'file:src/provider.js',
    });
    assert.match(textOf(regTrace), /preload 声明表 1 个 API/);
    assert.equal(fs.existsSync(markerFile), true, 'Trace 默认 registry-assisted 应加载 preload 声明表');
});

test('奥卡姆剃刀三项内部瘦身：单文件 .rs 进程内原生语法门禁、linkGraph O(度数) 差量等价与侧车二进制平滑热重拉', async () => {
    const { IndexerClient, resolveDefaultBinaryPath } = require('../VCPDistributedServer/Plugin/ProjectForge/indexerClient');
    const created = await call({ command: 'CreateProject', name: 'v4-slim', dir: 'v4-slim' });
    const pid = created.details.project.id;
    const projRoot = path.join(wsRoot, 'v4-slim');

    // 1. 单文件 .rs EditCode 进程内原生 Tree-sitter 语法门禁（无需外部 Node linter 支持）
    await call({
        command: 'CreateFile',
        projectId: pid,
        path: 'src/lib.rs',
        content: 'pub fn compute(x: i32) -> i32 {\n    x + 1\n}\n',
        reason: 'init rust lib',
    });
    const badRs = await call({
        command: 'EditCode',
        projectId: pid,
        path: 'src/lib.rs',
        target: 'x + 1',
        content: 'x + (',
        revertOnSyntaxError: true,
        reason: 'introduce broken rust syntax',
    });
    assert.notEqual(badRs.details.status, 'ok', '单文件 .rs 语法损坏应被进程内 Tree-sitter 拦截');
    assert.match(fs.readFileSync(path.join(projRoot, 'src/lib.rs'), 'utf8'), /x \+ 1/);

    const goodRs = await call({
        command: 'EditCode',
        projectId: pid,
        path: 'src/lib.rs#compute',
        target: 'x + 1',
        content: 'x + 42',
        reason: 'valid rust scoped target edit',
    });
    assert.equal(goodRs.details.status, 'ok', textOf(goodRs));
    assert.equal(goodRs.details.review?.supported, true, '.rs 单文件审查应标记 supported=true');

    // 2. linkGraph patchGraphInPlace O(度数) 差量改边与全量冷建图结构等价性
    await call({ command: 'CreateFile', projectId: pid, path: 'src/depA.js', content: 'exports.a = () => 1;\n', reason: 'depA' });
    await call({ command: 'CreateFile', projectId: pid, path: 'src/depB.js', content: 'exports.b = () => 2;\n', reason: 'depB' });
    await call({
        command: 'CreateFile',
        projectId: pid,
        path: 'src/hub.js',
        content: [
            "const { ipcMain } = require('electron');",
            "const { a } = require('./depA');",
            "ipcMain.handle('chan:old', () => a());",
            "module.exports = { runHub: a };",
            '',
        ].join('\n'),
        reason: 'hub init',
    });
    const indexer = new IndexerClient({ binaryCheckIntervalMs: 0 });
    try {
        const incCache = LG.createGraphCache();
        await incCache.getGraph(projRoot, { indexer, traceMode: 'static' });

        fs.writeFileSync(path.join(projRoot, 'src/hub.js'), [
            "const { ipcMain } = require('electron');",
            "const { b } = require('./depB');",
            "const missing = require('./not-found');",
            "ipcMain.handle('chan:new', () => b());",
            "module.exports = { runHubV2: b, extra: missing };",
            '',
        ].join('\n'));
        incCache.invalidateFiles(projRoot, ['src/hub.js']);
        const { graph: patched } = await incCache.getGraph(projRoot, { indexer, traceMode: 'static' });
        const { graph: fresh } = await LG.createGraphCache().getGraph(projRoot, { indexer, traceMode: 'static' });

        const normMap = m => Object.fromEntries([...m.entries()].sort(([a], [b]) => a.localeCompare(b)));
        assert.deepEqual(normMap(patched.deps), normMap(fresh.deps));
        assert.deepEqual(normMap(patched.rdeps), normMap(fresh.rdeps));
        assert.deepEqual(normMap(patched.registers), normMap(fresh.registers));
        assert.deepEqual(patched.unresolvedModules, fresh.unresolvedModules);
    } finally {
        await indexer.stop();
    }

    // 3. 侧车二进制磁盘指纹变更（mtime 更新）自动零熔断平滑热重拉
    const realBin = resolveDefaultBinaryPath();
    const binCopy = path.join(tmp, process.platform === 'win32' ? 'hot-indexer.exe' : 'hot-indexer');
    fs.copyFileSync(realBin, binCopy);
    const hotClient = new IndexerClient({ binaryPath: binCopy, binaryCheckIntervalMs: 0 });
    try {
        const firstOutline = await hotClient.outline('function alpha() { return 1; }\n', 'alpha.js');
        assert.equal(firstOutline?.symbols?.[0]?.name, 'alpha');
        const firstPid = hotClient.child?.pid;
        assert.ok(firstPid > 0);

        const future = new Date(Date.now() + 10_000);
        fs.utimesSync(binCopy, future, future);

        const secondOutline = await hotClient.outline('function beta() { return 2; }\n', 'beta.js');
        assert.equal(secondOutline?.symbols?.[0]?.name, 'beta');
        const secondPid = hotClient.child?.pid;
        assert.ok(secondPid > 0);
        assert.notEqual(secondPid, firstPid, '二进制指纹变化后应自动切换至新侧车进程 PID');
        assert.equal(hotClient.status().restarts, 0, '主动热重拉不得计入异常崩溃重启次数');
        assert.equal(hotClient.status().circuit, null, '主动热重拉不得触发熔断');
    } finally {
        await hotClient.stop();
    }
});

test('graph cache shares snapshot and invalidation across root aliases', async () => {
    const root = fs.mkdtempSync(path.join(tmp, 'graph-real-'));
    const alias = root + '-alias';
    fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const cache = LG.createGraphCache();
    const indexer = { facts: async () => ({ files: [], binaryFiles: [] }) };
    const first = await cache.getGraph(root, { indexer });
    assert.equal(cache.peek(alias)?.graph, first.graph);
    assert.equal((await cache.getGraph(alias, { indexer })).cacheHit, true);
    cache.invalidateFiles(alias, [path.join(alias, 'deleted.js')]);
    assert.equal(cache.peek(root), null);
    await cache.getGraph(alias, { indexer });
    assert.ok(cache.peek(root));
    cache.invalidateRoot(alias);
    assert.equal(cache.peek(root), null);
});
