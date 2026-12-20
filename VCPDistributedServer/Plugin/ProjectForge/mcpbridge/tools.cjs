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
        ...project, timeline: positive,
    }, ['projectId'], true),
    tool('UpdateTodos', '更新待办；列表为序号；seq配title/note。', {
        ...project, add: list, done: sequences, doing: sequences, pending: sequences,
        blocked: sequences, remove: sequences, seq: positive, title: nonempty, note: text,
    }, ['projectId']),
    tool('SubmitReport', '提交验收结论及遗留问题。', {
        ...project, conclusion: nonempty, issues: text, status: enumeration('review', 'accepted', 'active'),
    }, ['projectId', 'conclusion']),
    tool('DeleteProjects', '软删工程记录，不改磁盘。', { projectIds: list }, ['projectIds']),
    tool('RestoreProjects', '恢复软删工程。', { projectIds: list }, ['projectIds']),
    tool('PurgeProjects', '永久清除已软删工程及快照，不改磁盘。', {
        projectIds: list, confirm: { type: 'boolean', enum: [true] },
    }, ['projectIds', 'confirm']),
    tool('ReadCode', '读文件/多模态；path支持:M-N或#符号；find搜索；lines支持head:N/tail:N/M-N；至少传 path/paths/glob 其一。', {
        ...project, path: nonempty, paths: list, glob: nonempty, lines: nonempty,
        find: nonempty, showLine: boolean, symbol: nonempty, range,
        context: natural, pick: positive, line: positive,
    }, ['projectId'], true),
    tool('Outline', '列文件符号大纲；至少传 path/paths 其一。', {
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
    tool('Query', '在可信工程内组合只读查询（9原语：q.files/search/read/outline/symbols/refs/graph/history/diff）。q.read支持:M-N、:head:N、:tail:N、#symbol，越界返回空串、超字节按行安全截断。q.refs查跨文件引用分层；q.history与q.diff查账本历史/补丁或工作区git diff；q.graph复用增量缓存接受"glob"或{glob}；返回条目支持PathRecord字符串方法直调。scope=workspace在工作区根求值。', {
        ...project, code: nonempty, timeoutMs: { ...positive, maximum: 30000 }, scope,
    }, ['projectId', 'code'], true),
    tool('Bash', '在可信可写工程中运行非交互 Bash，用于构建、测试和诊断。workdir 是起点，不是沙箱；脚本可写盘或联网，不生成 Forge 回滚快照。', {
        ...project, script: nonempty, workdir: nonempty,
        timeoutMs: { ...positive, maximum: 110000 }, maxBytes: { ...positive, maximum: 1024 * 1024 },
    }, ['projectId', 'script']),
    tool('Trace', '链路地图；target为ipc:/api:/global:/page:/file:。', {
        ...project, target: nonempty, scope, glob: nonempty,
    }, ['projectId', 'target'], true),
    tool('EditCode', '支持单文件edits数组、单步平铺与跨文件files原子事务（全文件预检与语法校验通过才同批次落盘，任一失败零写入）；支持path=file#symbol+target（或edits项内{symbol,target,content}）符号窗口局部替换；range=body保留前注释；歧义用ResolveEdit。', {
        ...write, ...syntax,
        path: nonempty,
        edits: { type: 'array', minItems: 1, items: step },
        files: { type: 'array', minItems: 1, maxItems: 200, items: fileEditEntry },
        ...stepFields,
        mode: enumeration('atomic', 'bestEffort'),
        expectedHash: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' },
        drift: natural,
    }, ['projectId', 'reason']),
    tool('ResolveEdit', '选择歧义票据；pick如2、1,3、all或2:1;5:3。', {
        ticketId: nonempty, pick: reference,
    }, ['ticketId', 'pick']),
    tool('CreateFile', '创建文件；覆盖须overwrite=true，旧内容存快照。', {
        ...write, ...syntax, path: nonempty, content: text, overwrite: boolean,
    }, ['projectId', 'path', 'content', 'reason']),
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
    tool('EvalSymbol', '执行可信工程代码，非沙箱，可写盘联网；JS/Python函数或Rust已有测试。须提供symbol或path#symbol；args（标量数组或JSON数组字符串）与setup互斥，kwargs为JSON对象字符串（仅Python）；testPick为Rust测试消歧。', {
        ...project, path: nonempty, symbol: nonempty, pick: positive, line: positive,
        args: { anyOf: [nonempty, { type: 'array', items: evalScalar }] },
        kwargs: nonempty,
        setup: text, timeoutMs: { ...positive, maximum: 110000 },
        package: nonempty, features: list, target: nonempty, testPick: positive,
    }, ['projectId', 'path']),
];

const fieldDependencies = {
    pf_update_todos: { title: ['seq'], note: ['seq'] },
    pf_read_code: { symbol: ['path'] },
    pf_search_history: { todo: ['projectId'] },
};

const hasOwnArg = (args, key) => Object.prototype.hasOwnProperty.call(args, key) && args[key] !== undefined;

const hasAnyArg = (args, fields) => fields.some(field => hasOwnArg(args, field));
const stepLocatorFields = ['target', 'start', 'symbol', 'lines', 'after', 'before'];
const topLevelStepKeys = Object.keys(stepFields).filter(key => key !== 'drift');

const customValidators = {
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
        if (!hasAnyArg(args, ['path', 'paths', 'glob'])) {
            throw new Error('Invalid arguments for pf_read_code: must specify path, paths, or glob');
        }
    },
    pf_outline(args) {
        if (!hasAnyArg(args, ['path', 'paths'])) {
            throw new Error('Invalid arguments for pf_outline: must specify path or paths');
        }
    },
    pf_edit_code(args) {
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
