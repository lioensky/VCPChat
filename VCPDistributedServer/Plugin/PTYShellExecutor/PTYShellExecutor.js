/**
 * PTYShellExecutor.entry.js (引导层)
 * 负责极简加载、错误捕获与完整接口转发透传
 */
"use strict";

const PluginErrorReporter = require("./PluginErrorReporter");
const reporter = new PluginErrorReporter("PTYShellExecutor");
reporter.installProcessHooks();

let impl = null;
try {
    impl = require("./PTYShellExecutor.impl");
} catch (err) {
    reporter.capture("load", err, {
        hint: "主体逻辑加载失败，可能是原生依赖(node-pty)缺失或版本不匹配",
        requirePath: "./PTYShellExecutor.impl"
    });
}

// 侧栏视图可以跨实现模块重载，关闭时须取消它在最新模块上的订阅。
const mirrors = new Set();
function attachMirror(sink) {
    const view = { sink, detach: impl.attachMirror(sink) };
    mirrors.add(view);
    return () => {
        if (mirrors.delete(view)) view.detach();
    };
}

async function processToolCall(args) {
    const isNewSession = args && (args.newSession === true || args.newSession === "true" || args.reload === true || args.reload === "true");
    if (isNewSession) {
        try {
            // 清理时才知道哪些按键未发出。只交接提示，不恢复旧输入队列。
            const warning = impl?.cleanup?.();
            delete require.cache[require.resolve("./commandCapture")];
            delete require.cache[require.resolve("./commandRunStore")];
            delete require.cache[require.resolve("./terminalKeyParser")];
            delete require.cache[require.resolve("./AdminConfirm")];
            delete require.cache[require.resolve("./PTYShellExecutor.impl")];
            impl = require("./PTYShellExecutor.impl");
            if (warning) impl.restoreInputWarning(warning);
            for (const view of mirrors) {
                view.detach();
                view.detach = impl.attachMirror(view.sink);
            }
        } catch (reloadErr) {
            console.warn("[PTYShellExecutor] Hot reload on newSession failed:", reloadErr.message);
        }
    }
    if (!impl) {
        return {
            status: "error",
            message: "插件加载失败，请检查本地诊断报告。",
        };
    }
    if (typeof impl.processToolCall !== "function") {
        reporter.capture("exportCheck", new Error("Missing processToolCall function"), {
            exports: Object.keys(impl)
        });
        return {
            status: "error",
            message: "插件接口异常：缺失 processToolCall"
        };
    }
    try {
        return await impl.processToolCall(args);
    } catch (err) {
        reporter.capture("processToolCall", err, { args });
        throw err;
    }
}

function cleanup() {
    if (impl && typeof impl.cleanup === "function") {
        try {
            impl.cleanup();
        } catch (err) {
            reporter.capture("cleanup", err);
        }
    }
}

module.exports = {
    processToolCall,
    cleanup,
    // 代理透传所有 impl 的底层控制和侧栏镜像方法
    openGuiTerminal: (...args) => impl?.openGuiTerminal(...args),
    attachMirror,
    listCommandRuns: (...args) => impl?.listCommandRuns(...args),
    getCommandRun: (...args) => impl?.getCommandRun(...args),
    subscribeCommandRuns: (...args) => impl?.subscribeCommandRuns(...args),
    _runCommandForTest: (...args) => impl?._runCommandForTest(...args),
    // 侧栏给的是终端编号，单会话执行器不能拿 user 当作 shell 程序名。
    ensureMirrorSession: () => impl?.ensureMirrorSession(),
    restartSession: () => impl?.restartSession(),
    getSessionState: (...args) => impl?.getSessionState(...args),
    writeSessionInput: (...args) => impl?.writeSessionInput(...args),
    // 目录命令也须等待编辑器判空。
    writeDirectoryCommand: (...args) => impl?.writeDirectoryCommand(...args),
    // 侧栏中断只发给前台程序。
    interruptTerminal: () => impl?.interruptTerminal() ?? { interrupted: false },
    clearSessionScreen: (...args) => impl?.clearSessionScreen(...args),
    resizeSession: (...args) => impl?.resizeSession(...args),
    parseInteractiveSequence: (...args) => impl?.parseInteractiveSequence(...args),
    parseWaitDuration: (...args) => impl?.parseWaitDuration(...args),
    parseTerminalKey: (...args) => impl?.parseTerminalKey(...args)
};
