'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadToolManagerClass() {
    const filePath = path.join(__dirname, '..', 'VCPHumanToolBox', 'renderer_modules', 'tool-manager.js');
    const esmSource = fs.readFileSync(filePath, 'utf8');
    const cjsSource = esmSource
        .replace(/export\s+class\s+ToolManager\b/, 'class ToolManager')
        .replace(/export\s+class\s+ToolManagerUI\b/, 'class ToolManagerUI')
        + '\nmodule.exports = { ToolManager, ToolManagerUI };\n';
    const mod = { exports: {} };
    const ls = { getItem: () => null, setItem: () => {} };
    const factory = vm.runInThisContext(
        `((module, exports, localStorage) => {\n${cjsSource}\nreturn module.exports;\n})`,
        { filename: filePath }
    );
    return factory(mod, mod.exports, ls).ToolManager;
}

function loadWorkflowPluginManager() {
    const filePath = path.join(__dirname, '..', 'VCPHumanToolBox', 'WorkflowEditormodules', 'WorkflowEditor_PluginManager.js');
    const source = fs.readFileSync(filePath, 'utf8');
    const sandbox = {
        window: {},
        localStorage: { getItem: () => null, setItem: () => {} },
        console
    };
    sandbox.window = sandbox;
    vm.runInNewContext(source, sandbox, { filename: filePath });
    return sandbox.WorkflowEditor_PluginManager;
}

test('ToolManager.adaptPlugin normalizes JSON Schema, Array, cmd.args, action routeKey, and shell command business params', () => {
    const ToolManager = loadToolManagerClass();
    const tm = new ToolManager();

    // 1. JSON Schema object (BilibiliFetch style) -> no type/required/properties corruption
    const biliAdapted = tm.adaptPlugin({
        name: 'BilibiliFetch',
        manifest: {
            displayName: 'B站视频解析',
            capabilities: {
                invocationCommands: [{
                    commandIdentifier: 'FetchBilibiliVideo',
                    invocation: { routeKey: 'command', command: 'fetch_video', injectCommand: true },
                    parameters: {
                        type: 'object',
                        required: ['video'],
                        properties: {
                            video: { type: 'string', description: 'BV号或链接' },
                            mode: { type: 'string', enum: ['text', 'frames', 'hybrid'], default: 'text' },
                            max_frames: { type: 'integer', default: 12 }
                        }
                    }
                }]
            }
        }
    });
    assert.ok(biliAdapted.commands.FetchBilibiliVideo, 'single command with injectCommand:true exposes command selector');
    assert.equal(biliAdapted.commandParam, 'command');
    assert.equal(biliAdapted.commandValueMap.FetchBilibiliVideo, 'fetch_video');
    const biliParamNames = biliAdapted.commands.FetchBilibiliVideo.params.map(p => p.name);
    assert.deepEqual(biliParamNames, ['maid', 'video', 'mode', 'max_frames']);
    assert.ok(!biliParamNames.includes('properties') && !biliParamNames.includes('required'));

    // 2. Parameter array + injectCommand:false (SciCalculator style)
    const calcAdapted = tm.adaptPlugin({
        name: 'SciCalculator',
        manifest: {
            displayName: '科学计算器',
            capabilities: {
                invocationCommands: [{
                    command: 'Calculate',
                    invocation: { injectCommand: false },
                    parameters: [
                        { name: 'expression', type: 'string', required: true, description: '数学表达式' }
                    ]
                }]
            }
        }
    });
    assert.equal(calcAdapted.commands, undefined, 'direct single-command plugin omits command dropdown');
    assert.deepEqual(calcAdapted.params.map(p => p.name), ['maid', 'expression']);

    // 3. cmd.args string array (SynchroVision style)
    const syncAdapted = tm.adaptPlugin({
        name: 'SynchroVision',
        manifest: {
            displayName: '视界同步',
            capabilities: {
                invocationCommands: [{
                    command: 'get_history',
                    args: ['limit', 'days_back', 'browser'],
                    description: '- limit (整数): 条数\n- browser (可选):可选值: edge, chrome'
                }]
            }
        }
    });
    assert.deepEqual(syncAdapted.params.map(p => p.name), ['maid', 'limit', 'days_back', 'browser']);
    const browserField = syncAdapted.params.find(p => p.name === 'browser');
    assert.equal(browserField.type, 'select');
    assert.deepEqual(browserField.options, ['edge', 'chrome']);

    // 4. Non-standard routeKey: 'action' (TomatoNovel style)
    const tomatoAdapted = tm.adaptPlugin({
        name: 'TomatoNovel',
        manifest: {
            displayName: '番茄小说',
            capabilities: {
                invocationCommands: [
                    {
                        commandIdentifier: 'SearchNovel',
                        invocation: { routeKey: 'action', command: 'search', injectCommand: true },
                        parameters: {
                            type: 'object',
                            required: ['keyword'],
                            properties: { keyword: { type: 'string', description: '关键词' } }
                        }
                    },
                    {
                        commandIdentifier: 'ReadChapter',
                        invocation: { routeKey: 'action', command: 'chapter', injectCommand: true },
                        parameters: {
                            type: 'object',
                            required: ['item_id'],
                            properties: { item_id: { type: 'string', description: '章节ID' } }
                        }
                    }
                ]
            }
        }
    });
    assert.equal(tomatoAdapted.commandParam, 'action');
    assert.deepEqual(tomatoAdapted.commandValueMap, {
        SearchNovel: 'search',
        ReadChapter: 'chapter'
    });

    // 5. Shell executor with injectCommand:false and business parameter named 'command'
    const psAdapted = tm.adaptPlugin({
        name: 'ServerPowerShellExecutor',
        manifest: {
            displayName: 'PowerShell执行器',
            capabilities: {
                invocationCommands: [{
                    commandIdentifier: 'ExecutePowerShell',
                    invocation: { injectCommand: false },
                    parameters: {
                        type: 'object',
                        required: ['command'],
                        properties: {
                            command: { type: 'string', description: '要执行的PowerShell脚本' },
                            cwd: { type: 'string', description: '工作目录' }
                        }
                    }
                }]
            }
        }
    });
    assert.equal(psAdapted.commands, undefined);
    assert.deepEqual(psAdapted.params.map(p => p.name), ['maid', 'command', 'cwd']);
});

test('WorkflowEditor_PluginManager extracts structured parameters, preserves shell command param, and propagates dynamic routeKey', () => {
    const wfPm = loadWorkflowPluginManager();

    // 1. Action-routed plugin (TomatoNovel) without TOOL_REQUEST in description
    const tomatoCmds = wfPm.parseInvocationCommands({
        capabilities: {
            invocationCommands: [{
                commandIdentifier: 'SearchNovel',
                invocation: { routeKey: 'action', command: 'search', injectCommand: true },
                parameters: {
                    type: 'object',
                    required: ['keyword'],
                    properties: {
                        keyword: { type: 'string', description: '搜索词' },
                        page: { type: 'integer', default: 1 }
                    }
                }
            }]
        }
    });
    assert.equal(tomatoCmds.length, 1);
    assert.equal(tomatoCmds[0].needsCommand, true);
    assert.equal(tomatoCmds[0].routeKey, 'action');
    assert.equal(tomatoCmds[0].command, 'search');
    assert.deepEqual(Array.from(Object.keys(tomatoCmds[0].paramsSchema)), ['keyword', 'page']);

    // 2. Shell executor with injectCommand:false keeps business parameter 'command' even when example has command:「始」...「末」
    const psCmds = wfPm.parseInvocationCommands({
        capabilities: {
            invocationCommands: [{
                commandIdentifier: 'ExecutePowerShell',
                invocation: { injectCommand: false },
                parameters: {
                    type: 'object',
                    required: ['command'],
                    properties: {
                        command: { type: 'string', description: 'PowerShell命令' }
                    }
                },
                example: '<<<[TOOL_REQUEST]>>>\ntool_name:「始」ServerPowerShellExecutor「末」,\ncommand:「始」Get-Date「末」\n<<<[END_TOOL_REQUEST]>>>'
            }]
        }
    });
    assert.equal(psCmds.length, 1);
    assert.equal(psCmds[0].needsCommand, false);
    assert.equal(psCmds[0].routeKey, null);
    assert.ok(psCmds[0].paramsSchema.command, 'business parameter command is preserved');
    assert.equal(psCmds[0].paramsSchema.command.defaultValue, 'Get-Date');
});

test('WorkflowEditor_ExecutionEngine handles unmatched pluginInfo without ReferenceError and dispatches dynamic routeKey', async () => {
    const enginePath = path.join(__dirname, '..', 'VCPHumanToolBox', 'WorkflowEditormodules', 'WorkflowEditor_ExecutionEngine.js');
    const source = fs.readFileSync(enginePath, 'utf8');
    const calls = [];
    const windowObj = {
        electronAPI: {
            invoke: async (channel, payload) => {
                if (channel === 'vcp-ht-execute-tool-proxy') {
                    calls.push(payload);
                    return { success: true, data: { result: { content: 'done' } } };
                }
                return { vcpServerUrl: 'http://127.0.0.1:6005', userName: 'Tester' };
            }
        }
    };
    vm.runInNewContext(source, {
        window: windowObj,
        console: { log() {}, warn() {}, error() {} }
    }, { filename: enginePath });
    const engine = windowObj.WorkflowEditor_ExecutionEngine;
    engine.USER_NAME = 'Tester';

    // Case 1: pluginManager returns null (previously crashed with ReferenceError: matchedCommand is not defined)
    engine.pluginManager = { getPluginInfo: () => null };
    await engine.executePluginNode({
        id: 'n1',
        category: 'vcp',
        pluginId: 'UnknownDirectTool',
        config: { query: 'hello' }
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), {
        toolName: 'UnknownDirectTool',
        args: { maid: 'Tester', query: 'hello' }
    });

    // Case 2: Non-standard routeKey ('action') dispatches { action: 'search' } without { command }
    engine.pluginManager = {
        getPluginInfo: () => ({
            commands: [{
                id: 'YoutubeSearch',
                command: 'search',
                routeKey: 'action',
                needsCommand: true,
                paramsSchema: { keyword: { type: 'string', required: true } }
            }]
        })
    };
    await engine.executePluginNode({
        id: 'n2',
        category: 'vcp',
        pluginId: 'YoutubeFetch',
        selectedCommand: 'YoutubeSearch',
        config: { keyword: 'Rust AST' }
    });
    assert.equal(calls.length, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(calls[1])), {
        toolName: 'YoutubeFetch',
        args: { maid: 'Tester', action: 'search', keyword: 'Rust AST' }
    });

    // Case 3: Multi-card expanded plugin preserves card #0 commandIdentifier and resolves legacy workflow selectedCommand
    const wfPm = loadWorkflowPluginManager();
    const aiCodeCommands = wfPm.parseInvocationCommands({
        capabilities: {
            invocationCommands: [
                {
                    commandIdentifier: 'AICodeWorker',
                    command: 'run_and_wait',
                    invocation: { routeKey: 'command', command: 'run_and_wait', injectCommand: true },
                    parameters: {
                        type: 'object',
                        required: ['targetPath'],
                        properties: {
                            targetPath: { type: 'string', description: '目标文件路径' },
                            preset: { type: 'string', default: 'index' }
                        }
                    }
                },
                {
                    commandIdentifier: 'CancelTask',
                    invocation: { routeKey: 'command', command: 'cancel', injectCommand: true },
                    parameters: {
                        type: 'object',
                        required: ['taskId'],
                        properties: {
                            taskId: { type: 'string', description: '任务ID' }
                        }
                    }
                }
            ]
        }
    });
    assert.equal(aiCodeCommands[0].id, 'run_and_wait');
    assert.equal(aiCodeCommands[0].commandIdentifier, 'AICodeWorker');
    engine.pluginManager = { getPluginInfo: () => ({ commands: aiCodeCommands }) };
    await engine.executePluginNode({
        id: 'n3',
        category: 'vcp',
        pluginId: 'AICodeWorker',
        selectedCommand: 'AICodeWorker',
        config: { targetPath: 'src/app.js', preset: 'index' }
    });
    assert.equal(calls.length, 3);
    assert.deepEqual(JSON.parse(JSON.stringify(calls[2])), {
        toolName: 'AICodeWorker',
        args: { maid: 'Tester', command: 'run_and_wait', targetPath: 'src/app.js', preset: 'index' }
    });
});

