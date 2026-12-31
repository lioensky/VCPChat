'use strict';

const Ajv = require('ajv');
const ajv = new Ajv({ allErrors: true, coerceTypes: false, useDefaults: false, removeAdditional: false });
const validators = new WeakMap();
const text = { type: 'string' };
const nonempty = { type: 'string', minLength: 1, pattern: '\\S' };
const boolean = { type: 'boolean' };
const positive = { type: 'integer', minimum: 1 };
const natural = { type: 'integer', minimum: 0 };
const enumeration = (...values) => ({ type: 'string', enum: values });
const list = { anyOf: [nonempty, { type: 'array', minItems: 1, items: nonempty }] };
const reference = { anyOf: [positive, nonempty] };
const edge = { anyOf: [natural, nonempty] };
const evalScalar = { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] };
const range = enumeration('full', 'body');
const scope = enumeration('project', 'workspace');
const project = { projectId: nonempty };
const signature = { maid: nonempty, valet: nonempty, agent: nonempty };
const operation = { operationId: { ...nonempty, maxLength: 128 } };
const sequence = { type: 'string', pattern: '^\\s*#?[1-9][0-9]*(?:\\s*[,\\n]\\s*#?[1-9][0-9]*)*\\s*$' };
const sequences = { anyOf: [sequence, { type: 'array', minItems: 1, items: { anyOf: [positive, { type: 'string', pattern: '^#?[1-9][0-9]*$' }] } }] };
const todo = { anyOf: [positive, ...sequences.anyOf] };
const write = { ...project, reason: nonempty, todo };
const syntax = { revertOnSyntaxError: boolean };
const object = (properties, required = [], constraints = {}) => ({
    type: 'object', properties, required, additionalProperties: false, ...constraints,
});
const block = {
    target: nonempty, start: positive, end: positive, lines: nonempty,
    symbol: nonempty, range, line: positive, pick: positive, expect: text,
};
const stepFields = {
    op: enumeration('replace', 'delete', 'symbol', 'insert', 'target'),
    start: positive, end: positive, lines: nonempty, after: edge, before: edge,
    content: text, target: nonempty, replace: text, expect: text, line: positive,
    pick: { anyOf: [positive, nonempty, { type: 'array', minItems: 1, items: positive }] },
    symbol: nonempty, range, drift: natural,
};
const step = object({ ...stepFields, reason: nonempty, todo }, []);
const fileEditEntry = object({
    path: nonempty,
    edits: { type: 'array', minItems: 1, items: step },
    ...stepFields,
    ...syntax,
    expectedHash: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' },
}, ['path']);
const relocation = {
    ...write, ...syntax, from: nonempty, to: nonempty, ...block,
    block: object(block), after: edge, before: edge,
    indent: { anyOf: [natural, nonempty] }, create: boolean,
};
const projectFilter = { workspace: nonempty, query: nonempty, limit: positive, includeDeleted: boolean };
const mountAlias = { type: 'string', minLength: 1, maxLength: 64, pattern: '^@?[A-Za-z0-9_-]+$' };
const draftStep = object({
    slot: positive,
    op: enumeration('replace', 'delete', 'insert', 'target'),
    start: positive, end: positive, lines: nonempty,
    after: edge, before: edge,
    target: nonempty, replace: text, content: text,
    expect: text, drift: natural,
});
const draftFixItem = object({
    index: positive,
    accept: boolean,
    value: text,
    op: enumeration('replace', 'delete', 'symbol', 'insert', 'target'),
    target: nonempty, replace: text, content: text,
    path: nonempty, symbol: nonempty, range,
    start: positive, end: positive, lines: nonempty,
    after: edge, before: edge,
    expect: text, line: positive, drift: natural,
}, ['index']);
const draftCalibrationFields = {
    capsuleId: nonempty,
    draftRevision: positive,
    slot: positive,
    draftEdits: { type: 'array', minItems: 1, maxItems: 200, items: draftStep },
    acceptFix: boolean,
    rename: list,
    fixes: { type: 'array', minItems: 1, maxItems: 64, items: draftFixItem },
};

function tool(command, description, properties = {}, required = [], readOnly = false, constraints = {}) {
    const name = `pf_${command.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()}`;
    return {
        name,
        command,
        description,
        inputSchema: object({ ...properties, ...signature, ...(!readOnly && command !== 'Bash' ? operation : {}) }, required, constraints),
        annotations: {
            readOnlyHint: readOnly,
            destructiveHint: !readOnly,
            idempotentHint: false,
            openWorldHint: command === 'EvalSymbol' || command === 'Bash',
        },
    };
}

// Capability filtering belongs to the server, not this complete command catalog.
const tools = [
    tool('CreateWorkspace', '登记中央工作区，需宿主授权。', { path: nonempty, alias: nonempty, createDir: boolean }, ['path']),
    tool('RegisterWorkTopic', '登记真实或虚拟施工话题。', { projectId: nonempty, topicId: nonempty }, ['projectId','topicId']),
    tool('ListWorkspaces', '列出工作区。', {}, [], true),
    tool('CreateProject', '创建工程；路径相对工程根。', {
        name: nonempty, workspace: nonempty, dir: text, todos: list,
    }, ['name']),
    tool('ListProjects', '列出工程，默认最新10个；workspace可为all。', projectFilter, [], true),
    tool('SearchProjects', '搜索指定工作区工程；workspace不能为all。', {
        ...projectFilter,
    }, ['workspace', 'query'], true),
    tool('GetProject', '读取工程、待办与最近脉络。', {
        ...project, timeline: positive, full: { ...boolean, description: '显示已存验收报告原文，不改变 timeline。' },
    }, ['projectId'], true),
    tool('UpdateTodos', '更新待办；列表为序号；seq配title/note。', {
        ...project, add: list, done: sequences, doing: sequences, pending: sequences,
        blocked: sequences, remove: sequences, seq: positive, title: nonempty, note: text,
    }, ['projectId']),
    tool('SubmitReport', '提交验收结论及遗留问题。', {
        ...project, conclusion: nonempty, issues: text, status: enumeration('review', 'accepted', 'active'),
        full: { ...boolean, description: '默认只回凭据，true 返回报告全文；存档始终完整。' },
    }, ['projectId', 'conclusion']),
    tool('DeleteProjects', '软删工程记录，不改磁盘。', { projectIds: list }, ['projectIds']),
    tool('RestoreProjects', '恢复软删工程。', { projectIds: list }, ['projectIds']),
    tool('PurgeProjects', '永久清除已软删工程及快照，不改磁盘。', {
        projectIds: list, confirm: { type: 'boolean', enum: [true] },
    }, ['projectIds', 'confirm']),
    tool('ReadCode', '读文件/多模态或查阅未落盘施工胶囊；单文件读取自动投影本地导入契约，支持 @alias/path 联邦跨仓只读。path 支持 :M-N 或 #符号；lines 支持 head:N/tail:N/M-N；find 搜索；或传 capsuleId（配可选 slot/lines/find）查阅草稿/预检胶囊。', {
        ...project, path: nonempty, paths: list, glob: nonempty, lines: nonempty,
        find: nonempty, showLine: boolean, symbol: nonempty, range,
        context: natural, pick: positive, line: positive,
        capsuleId: nonempty, slot: positive,
    }, [], true),
    tool('Outline', '列文件符号大纲（12语言AST与二进制节区，支持 @alias/path 联邦跨仓只读）；至少传 path/paths 其一。', {
        ...project, path: nonempty, paths: list, depth: positive, kind: list,
    }, ['projectId'], true),
    tool('FindSymbol', '按名称定位符号；工作区外结果只读。', {
        ...project, name: nonempty, kind: text, glob: nonempty, exact: boolean,
        limit: positive, scope,
    }, ['projectId', 'name'], true),
    tool('References', '查找符号声明与跨文件引用（按 import-bound / code-lexical / dispatch-key 置信度分层）。', {
        ...project, name: nonempty, path: nonempty, glob: nonempty, includeTests: boolean,
        limit: { ...positive, maximum: 500 }, budgetMs: { ...positive, maximum: 30000 },
        maxPerFile: { ...positive, maximum: 50 }, scope,
    }, ['projectId', 'name'], true),
    tool('Query', '在可信工程内组合查询与结构重构（13查询原语：q.files/search/read/outline/symbols/refs/graph/history/diff + q.unit/unitCallers/slice + q.solve({vars,constraints,timeoutMs?,cases?,core?,minimize?|maximize?}) 布尔与线性整数前缀约束含 ite；cases 分组增量，core 返回冲突索引，单目标整数优化；{expr,at} 挂原始节点供同轮 evidence 回查，仅判断给定模型，unknown 不排除候选；部分查询提供 .meta 覆盖率三态；暂存原语：q.stageEdit/stagedEdits）。format 支持 auto(默认)/md/json/compact；默认或 commit=false 只读预演（若调用 q.stageEdit 则预检签发 capsuleId 供 pf_edit_code 提交）；显式传 commit=true 与非空 reason 可一步原子直写。', {
        ...project, code: nonempty, timeoutMs: { ...positive, maximum: 30000 }, scope,
        format: enumeration('auto', 'md', 'json', 'compact'),
        commit: boolean, reason: nonempty, todo, ...operation,
    }, ['projectId', 'code'], true),
    tool('Bash', '在可信可写工程中运行非交互 Bash，用于构建、测试和诊断（测试运行自动附带 PASS/FAIL/FAKE_GREEN 真值收据）。workdir 是起点，不是沙箱；脚本可写盘或联网，不生成 Forge 回滚快照。', {
        ...project, script: nonempty, workdir: nonempty,
        full: { ...boolean, description: '不折叠本次 node --test 通过明细；不解除 maxBytes。' },
        probe: { ...nonempty, description: "须 observe。同步 JS 函数文本，收有界副本，函数模式只回非敏感短标签，选点模式可回 {key,label,trigger}，如 ({phase,argc})=>phase+\":\"+argc。留意 partial、跳过与探针错误。" }, query: { ...nonempty, description: "须 observe 或 experiment。同轮只读 JS 函数体，可用冻结 obs 和 q，不可暂存；如 return obs.status。analysis 与测试退出、观测状态分开判断。" },
        observe: { ...nonempty, description: '工程根 node --test，显式列 1..16 个不同的 .js/.cjs/.mjs 测试文件，禁管道、通配与链接。observe=lib.js#fn（目标 .js/.cjs，建议 Node 24）；核验 CJS 直接调用，最多 128 处/64 文件。调用点命中、引用身份、函数入口及同步结局分开看；插桩可能影响栈与时序，缺证不等于零，触达不等于断言有效。或传 JSON 文本 {target,version,points:[[start,end]],window?}，JS/CJS/MJS 函数内 1..16 个原始 UTF-8 字节区间，统计正常产值。' },
        experiment: { ...nonempty, description: '仅 script=#pf-experiment。JS 查询体用 q.stageEdit 原节点并 return {entry,files?:[{path,sha256}],args?:string[]}；独立副本直启 Node/Python 或 rustc 单文件，不提交。fd3（Rust: PF_RESULT_PATH 文件）回 JSON {complete,rows}；验退出和测量状态，非沙箱。' },
        timeoutMs: positive, maxBytes: { ...positive, maximum: 1024 * 1024 },
    }, ['projectId', 'script']),
    tool('Trace', 'JS/Electron 增量链路地图；target 为 ipc:/api:/global:/page:/file:；traceMode 支持 registry-assisted(默认) 或 static(纯静态AST)。', {
        ...project, target: nonempty, scope, glob: nonempty,
        traceMode: enumeration('registry-assisted', 'static'),
    }, ['projectId', 'target'], true),
    tool('EditCode', '原子代码编辑与施工胶囊提交（写后自动语法审查、导入/导出契约对账与波及提示）。支持单文件 edits 数组、path=file#symbol+target 符号窗口局部替换、跨文件 files 同批次原子事务；或传 capsuleId 提交预检胶囊，亦可用 capsuleId 配 draftEdits/fixes/acceptFix/顶层差量字段零搬运修补 cap_d_* 草稿胶囊。', {
        ...write, ...syntax,
        path: nonempty,
        edits: { type: 'array', minItems: 1, items: step },
        files: { type: 'array', minItems: 1, maxItems: 200, items: fileEditEntry },
        ...stepFields,
        mode: enumeration('atomic', 'bestEffort'),
        expectedHash: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' },
        drift: natural,
        ...draftCalibrationFields,
    }, ['reason']),
    tool('ConfirmEdit', '仅在核对交叉施工差异后确认 aw_ 票据，不重复提交原始正文。', {...project,ticketId:nonempty}, ['projectId','ticketId']),
    tool('ResolveEdit', '选择歧义票据；pick如2、1,3、all或2:1;5:3。', {
        ticketId: nonempty, pick: reference,
    }, ['ticketId', 'pick']),
    tool('CreateFile', '创建文件（覆盖须 overwrite=true，旧内容存快照）；或传 capsuleId 配 overwrite=true / draftEdits 零搬运续接 cap_d_* 草稿胶囊。', {
        ...write, ...syntax, path: nonempty, content: text, overwrite: boolean,
        capsuleId: nonempty, draftRevision: positive, slot: positive,
        draftEdits: { type: 'array', minItems: 1, maxItems: 200, items: draftStep },
        acceptFix: boolean, rename: list,
    }, ['reason']),
    tool('RemoveFile', '删除文件并保留快照，可回退；须传 path 或 paths。', {
        ...write, path: nonempty, paths: list,
    }, ['projectId', 'reason']),
    tool('MoveFile', '移动或重命名文件；目标须不存在。', {
        ...write, from: nonempty, to: nonempty,
    }, ['projectId', 'from', 'to', 'reason']),
    tool('MoveCode', '剪切代码块；from支持:M-N/#符号；to默认同文件；after/before定位。',
        relocation, ['projectId', 'from', 'reason']),
    tool('CopyCode', '复制代码块；from支持:M-N/#符号；to默认同文件；after/before定位。',
        relocation, ['projectId', 'from', 'reason']),
    tool('Rollback', '回退批次或节点（batch 与 toNode 二选一）；dryRun预演，force覆盖冲突并保留快照。', {
        ...project, batch: reference, toNode: reference, path: nonempty,
        reason: nonempty, dryRun: boolean, force: boolean,
    }, ['projectId']),
    tool('SearchHistory', '搜索改动历史；byMaid按署名过滤。', {
        ...project, file: nonempty, keyword: nonempty, content: nonempty, byMaid: nonempty,
        todo: reference, op: enumeration('create', 'edit', 'delete', 'move', 'rollback', 'external'),
        batch: reference, since: nonempty, until: nonempty, limit: positive,
    }, [], true),
    tool('GetNodeDiff', '查看节点或批次diff（node 与 batch 二选一）。', {
        ...project, node: reference, batch: reference, maxLines: positive,
    }, ['projectId'], true),
    tool('EvalSymbol', '执行可信工程代码或Lean4零写盘核验；支持JS/Python函数、Rust已有测试及Lean4定理三模态（默认三公理体检、args策略数组并发试跑、setup=#eval求值）。须提供symbol或path#symbol；args与setup互斥，kwargs仅Python；testPick为Rust测试消歧。', {
        ...project, path: nonempty, symbol: nonempty, pick: positive, line: positive,
        args: { anyOf: [nonempty, { type: 'array', items: evalScalar }] },
        kwargs: nonempty,
        setup: text, timeoutMs: positive,
        package: nonempty, features: list, target: nonempty, testPick: positive,
    }, ['projectId', 'path']),
    tool('MountRepo', '为当前工程挂载联邦子仓别名（如 tb），供 ReadCode/Outline 用 @alias/path 跨仓只读及 FederatedImpact 扫跨仓协议。可传 workspace（配可选子目录 dir）或白名单内绝对路径 root。', {
        ...project, alias: mountAlias, workspace: nonempty, dir: text, root: nonempty,
    }, ['projectId', 'alias']),
    tool('ListMounts', '列出当前工程的主仓 @self 与所有已挂载联邦子仓（alias、root、workspace）。', {
        ...project,
    }, ['projectId'], true),
    tool('RemoveMount', '解除当前工程的指定联邦子仓别名挂载（仅删挂载记录，不改磁盘文件）。', {
        ...project, alias: mountAlias,
    }, ['projectId', 'alias']),
    tool('FederatedImpact', '扫描主仓及已挂载联邦子仓间的跨界协议边（http / ws / vcp-tool），可选 changedPaths 聚焦特定改动文件的跨仓波及。', {
        ...project, changedPaths: list, maxHits: { ...positive, maximum: 200 },
    }, ['projectId'], true),
];

const fieldDependencies = {
    pf_bash: { probe: ['observe'] },
    pf_update_todos: { title: ['seq'], note: ['seq'] },
    pf_read_code: { symbol: ['path'] },
    pf_search_history: { todo: ['projectId'] },
};

const hasOwnArg = (args, key) => Object.prototype.hasOwnProperty.call(args, key) && args[key] !== undefined;

const hasAnyArg = (args, fields) => fields.some(field => hasOwnArg(args, field));
const stepLocatorFields = ['target', 'start', 'symbol', 'lines', 'after', 'before'];
const draftStepLocatorFields = ['target', 'start', 'lines', 'after', 'before'];
const draftOnlyEditKeys = ['draftRevision', 'slot', 'draftEdits', 'acceptFix', 'rename', 'fixes'];
const draftOnlyCreateKeys = ['draftRevision', 'slot', 'draftEdits', 'acceptFix', 'rename'];
const topLevelStepKeys = Object.keys(stepFields).filter(key => key !== 'drift');

function validateDraftEditsArray(toolName, draftEdits) {
    if (!Array.isArray(draftEdits)) return;
    draftEdits.forEach((item, index) => {
        if (!item || typeof item !== 'object' || !hasAnyArg(item, draftStepLocatorFields)) {
            throw new Error(`Invalid arguments for ${toolName}: /draftEdits/${index} must specify one of ${draftStepLocatorFields.join(', ')}`);
        }
    });
}

const customValidators = {
    pf_bash(args) {
        const trial = hasOwnArg(args, 'experiment');
        if (trial !== (args.script === '#pf-experiment') || (trial && (hasAnyArg(args, ['observe','probe']) || (args.workdir !== undefined && args.workdir !== '.')))) {
            throw new Error('Invalid arguments for pf_bash: experiment requires script=#pf-experiment at root without observe/probe');
        }
        if (hasOwnArg(args, 'query') && !trial && !hasOwnArg(args, 'observe')) {
            throw new Error('Invalid arguments for pf_bash: /query requires observe or experiment');
        }
    },
    pf_search_projects(args) {
        if (typeof args.workspace === 'string' && /^all$/i.test(args.workspace)) {
            throw new Error('Invalid arguments for pf_search_projects: /workspace must NOT be "all"');
        }
    },
    pf_update_todos(args) {
        const hasAction = hasAnyArg(args, ['add', 'done', 'doing', 'pending', 'blocked', 'remove'])
            || (hasOwnArg(args, 'seq') && hasAnyArg(args, ['title', 'note']));
        if (!hasAction) {
            throw new Error('Invalid arguments for pf_update_todos: must specify add/done/doing/pending/blocked/remove or seq with title/note');
        }
    },
    pf_read_code(args) {
        if (hasOwnArg(args, 'capsuleId')) {
            const forbidden = ['path', 'paths', 'glob', 'symbol', 'range', 'pick', 'line'].filter(key => hasOwnArg(args, key));
            if (forbidden.length) {
                throw new Error(`Invalid arguments for pf_read_code: cannot mix capsuleId with file locator fields (${forbidden.join(', ')})`);
            }
            return;
        }
        if (hasOwnArg(args, 'slot')) {
            throw new Error('Invalid arguments for pf_read_code: /slot requires capsuleId');
        }
        if (!hasOwnArg(args, 'projectId')) {
            throw new Error('Invalid arguments for pf_read_code: /projectId is required unless capsuleId is provided');
        }
        if (!hasAnyArg(args, ['path', 'paths', 'glob'])) {
            throw new Error('Invalid arguments for pf_read_code: must specify path, paths, or glob');
        }
    },
    pf_query(args) {
        if (args.commit === true) {
            if (!hasOwnArg(args, 'reason')) {
                throw new Error('Invalid arguments for pf_query: commit=true requires reason');
            }
            if (args.scope === 'workspace') {
                throw new Error('Invalid arguments for pf_query: commit=true only supports scope="project"');
            }
        }
    },
    pf_mount_repo(args) {
        const clean = String(args.alias || '').trim().replace(/^@/, '').toLowerCase();
        if (!clean || clean === 'self') {
            throw new Error('Invalid arguments for pf_mount_repo: /alias cannot be reserved alias "self"');
        }
    },
    pf_outline(args) {
        if (!hasAnyArg(args, ['path', 'paths'])) {
            throw new Error('Invalid arguments for pf_outline: must specify path or paths');
        }
    },
    pf_edit_code(args) {
        if (hasOwnArg(args, 'capsuleId')) {
            validateDraftEditsArray('pf_edit_code', args.draftEdits);
            return;
        }
        const strayDraft = draftOnlyEditKeys.filter(key => hasOwnArg(args, key));
        if (strayDraft.length) {
            throw new Error(`Invalid arguments for pf_edit_code: /${strayDraft[0]} requires capsuleId`);
        }
        if (!hasOwnArg(args, 'projectId')) {
            throw new Error('Invalid arguments for pf_edit_code: /projectId is required unless capsuleId is provided');
        }
        if (Array.isArray(args.files)) {
            const forbidden = ['path', 'edits', 'expectedHash', ...topLevelStepKeys].filter(key => hasOwnArg(args, key));
            if (forbidden.length) {
                throw new Error(`Invalid arguments for pf_edit_code: cannot mix files array with top-level single-file fields (${forbidden.join(', ')})`);
            }
            if (hasOwnArg(args, 'mode') && args.mode !== 'atomic') {
                throw new Error('Invalid arguments for pf_edit_code: multi-file files batch requires mode="atomic"');
            }
            args.files.forEach((entry, fileIdx) => {
                if (!entry || typeof entry !== 'object') {
                    throw new Error(`Invalid arguments for pf_edit_code: /files/${fileIdx} must be an object`);
                }
                if (Array.isArray(entry.edits)) {
                    const rawMixed = topLevelStepKeys.filter(key => hasOwnArg(entry, key));
                    const mixed = rawMixed.length === 1 && rawMixed[0] === 'symbol' ? [] : rawMixed;
                    if (mixed.length) {
                        throw new Error(`Invalid arguments for pf_edit_code: /files/${fileIdx} cannot mix edits array with step fields (${mixed.join(', ')})`);
                    }
                    entry.edits.forEach((item, index) => {
                        if (!item || typeof item !== 'object' || !hasAnyArg(item, stepLocatorFields)) {
                            throw new Error(`Invalid arguments for pf_edit_code: /files/${fileIdx}/edits/${index} must specify one of ${stepLocatorFields.join(', ')}`);
                        }
                    });
                    return;
                }
                const entryHasSymbol = typeof entry.path === 'string' && /#.+/.test(entry.path);
                const entryHasStep = hasAnyArg(entry, stepLocatorFields)
                    || (entryHasSymbol && (hasOwnArg(entry, 'content') || entry.op === 'delete'));
                if (!entryHasStep) {
                    throw new Error(`Invalid arguments for pf_edit_code: /files/${fileIdx} must specify edits or a valid single-step locator`);
                }
            });
            return;
        }
        if (typeof args.path !== 'string' || !args.path.trim()) {
            throw new Error('Invalid arguments for pf_edit_code: must specify path (single file) or files (multi-file atomic batch)');
        }
        if (Array.isArray(args.edits)) {
            const rawMixed = topLevelStepKeys.filter(key => hasOwnArg(args, key));
            const mixed = rawMixed.length === 1 && rawMixed[0] === 'symbol' ? [] : rawMixed;
            if (mixed.length) {
                throw new Error(`Invalid arguments for pf_edit_code: cannot mix edits array with top-level step fields (${mixed.join(', ')})`);
            }
            args.edits.forEach((item, index) => {
                if (!item || typeof item !== 'object' || !hasAnyArg(item, stepLocatorFields)) {
                    throw new Error(`Invalid arguments for pf_edit_code: /edits/${index} must specify one of ${stepLocatorFields.join(', ')}`);
                }
            });
            return;
        }
        const hasPathSymbol = typeof args.path === 'string' && /#.+/.test(args.path);
        const hasTopStep = hasAnyArg(args, stepLocatorFields)
            || (hasPathSymbol && (hasOwnArg(args, 'content') || args.op === 'delete'));
        if (!hasTopStep) {
            throw new Error('Invalid arguments for pf_edit_code: must specify edits or a valid single-step locator');
        }
    },
    pf_create_file(args) {
        if (hasOwnArg(args, 'capsuleId')) {
            validateDraftEditsArray('pf_create_file', args.draftEdits);
            return;
        }
        const strayDraft = draftOnlyCreateKeys.filter(key => hasOwnArg(args, key));
        if (strayDraft.length) {
            throw new Error(`Invalid arguments for pf_create_file: /${strayDraft[0]} requires capsuleId`);
        }
        const missing = ['projectId', 'path', 'content'].filter(key => !hasOwnArg(args, key));
        if (missing.length) {
            throw new Error(`Invalid arguments for pf_create_file: must specify ${missing.join(', ')}`);
        }
    },
    pf_remove_file(args) {
        if (!hasAnyArg(args, ['path', 'paths'])) {
            throw new Error('Invalid arguments for pf_remove_file: must specify path or paths');
        }
    },
    pf_rollback(args) {
        const count = ['batch', 'toNode'].filter(field => hasOwnArg(args, field)).length;
        if (count !== 1) {
            throw new Error('Invalid arguments for pf_rollback: must specify exactly one of batch or toNode');
        }
    },
    pf_get_node_diff(args) {
        const count = ['node', 'batch'].filter(field => hasOwnArg(args, field)).length;
        if (count !== 1) {
            throw new Error('Invalid arguments for pf_get_node_diff: must specify exactly one of node or batch');
        }
    },
    pf_eval_symbol(args) {
        const hasSymbol = hasOwnArg(args, 'symbol') || (typeof args.path === 'string' && /#.+/.test(args.path));
        if (!hasSymbol) {
            throw new Error('Invalid arguments for pf_eval_symbol: must specify symbol or path#symbol');
        }
        if (hasOwnArg(args, 'args') && hasOwnArg(args, 'setup')) {
            throw new Error('Invalid arguments for pf_eval_symbol: args and setup are mutually exclusive');
        }
        if (typeof args.args === 'string') {
            let parsed;
            try { parsed = JSON.parse(args.args); } catch { parsed = null; }
            if (!Array.isArray(parsed)) {
                throw new Error('Invalid arguments for pf_eval_symbol: /args JSON string must encode an array');
            }
        }
        if (hasOwnArg(args, 'kwargs')) {
            let parsed;
            try { parsed = JSON.parse(args.kwargs); } catch { parsed = null; }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw new Error('Invalid arguments for pf_eval_symbol: /kwargs must be a JSON object string');
            }
        }
    },
};

for (const entry of tools) {
    if (customValidators[entry.name]) entry.validate = customValidators[entry.name];
}

function validateArguments(tool, args) {
    const definition = typeof tool === 'string'
        ? tools.find(entry => entry.name === tool || entry.command === tool)
        : tool;
    if (!definition || !definition.inputSchema) throw new Error(`Unknown ProjectForge tool: ${String(tool)}`);
    let validate = validators.get(definition);
    if (!validate) {
        validate = ajv.compile(definition.inputSchema);
        validators.set(definition, validate);
    }
    if (!validate(args)) {
        const details = validate.errors.map(error => {
            const location = error.instancePath || error.dataPath || '/';
            return `${location}: ${error.message} (${JSON.stringify(error.params)})`;
        }).join('; ');
        throw new Error(`Invalid arguments for ${definition.name || definition.command}: ${details}`);
    }
    const deps = fieldDependencies[definition.name];
    if (deps && args && typeof args === 'object') {
        for (const [field, requiredFields] of Object.entries(deps)) {
            if (hasOwnArg(args, field)) {
                const missing = requiredFields.filter(req => !hasOwnArg(args, req));
                if (missing.length) {
                    throw new Error(`Invalid arguments for ${definition.name || definition.command}: /${field} requires ${missing.join(', ')}`);
                }
            }
        }
    }
    if (args && typeof args === 'object') {
        definition.validate?.(args);
    }
    return args;
}

module.exports = { tools, validateArguments };
