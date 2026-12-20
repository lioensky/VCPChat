'use strict';
// 共享代码校验：按扩展名选择校验器，返回统一格式的诊断列表。
// 诊断项：{ line, column, severity: 'error'|'warning', message, ruleId, fatal }
// fatal=true 表示语法级错误（文件无法被解析），可用于 revertOnSyntaxError。

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

let eslintInstances = null;
let stylelintModule = null;

function getEslint(sourceType) {
    if (!eslintInstances) {
        const { ESLint } = require('eslint');
        const js = require('@eslint/js');
        const globals = require('globals');
        const make = type => new ESLint({
            overrideConfigFile: true,
            overrideConfig: [
                js.configs.recommended,
                {
                    languageOptions: {
                        ecmaVersion: 'latest',
                        sourceType: type,
                        globals: { ...globals.node, ...globals.browser, ...globals.es2021 },
                    },
                },
            ],
        });
        eslintInstances = { module: make('module'), commonjs: make('commonjs') };
    }
    return eslintInstances[sourceType];
}

/** .mjs → module；.cjs → commonjs；.js 按是否出现顶层 import/export 判断。 */
function detectSourceType(ext, content) {
    if (ext === '.mjs') return 'module';
    if (ext === '.cjs') return 'commonjs';
    return /^\s*(import\s[\s\S]*?from\s|import\s*['"{*]|export\s)/m.test(content) ? 'module' : 'commonjs';
}

function validateJsNativeFallback(filePath, content, sourceType) {
    const vm = require('node:vm');
    if (sourceType !== 'module') {
        try {
            new vm.Script(content, { filename: filePath || 'input.js' });
            return Promise.resolve([]);
        } catch (err) {
            const stackLine = String(err?.stack || '').match(/:(\d+)(?::(\d+))?/);
            return Promise.resolve([{
                line: stackLine ? Number(stackLine[1]) : 1,
                column: stackLine && stackLine[2] ? Number(stackLine[2]) : 1,
                severity: 'error',
                message: err?.message || String(err),
                ruleId: 'syntax',
                fatal: true,
            }]);
        }
    }
    const { spawn } = require('node:child_process');
    return new Promise((resolve) => {
        let settled = false;
        const finish = (items) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(items);
        };
        const child = spawn(process.execPath, ['--input-type=module', '--check'], {
            stdio: ['pipe', 'ignore', 'pipe'],
            windowsHide: true,
        });
        let stderr = '';
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch {}
            finish([]);
        }, 15000);
        child.stderr.on('data', (chunk) => { stderr += String(chunk); });
        child.on('error', () => finish([]));
        child.on('close', (code) => {
            if (code === 0) return finish([]);
            const lineMatch = stderr.match(/:(\d+)\s*\n/);
            const msgMatch = stderr.match(/SyntaxError:\s*(.+)/);
            finish([{
                line: lineMatch ? Number(lineMatch[1]) : 1,
                column: 1,
                severity: 'error',
                message: msgMatch ? msgMatch[1].trim() : (stderr.trim().split(/\r?\n/).pop() || 'JS syntax error'),
                ruleId: 'syntax',
                fatal: true,
            }]);
        });
        child.stdin.on('error', () => {});
        child.stdin.end(content, 'utf8');
    });
}

async function validateJavaScript(filePath, content, ext) {
    const sourceType = detectSourceType(ext, content);
    let eslint;
    try {
        eslint = getEslint(sourceType);
    } catch (err) {
        if (err && err.code === 'MODULE_NOT_FOUND') {
            return validateJsNativeFallback(filePath, content, sourceType);
        }
        throw err;
    }
    const [result] = await eslint.lintText(content, { filePath });
    return (result?.messages || []).map(msg => ({
        line: msg.line || 1,
        column: msg.column || 1,
        severity: msg.severity === 2 ? 'error' : 'warning',
        message: msg.message,
        ruleId: msg.ruleId || (msg.fatal ? 'syntax' : null),
        fatal: Boolean(msg.fatal),
    }));
}

async function validateCss(content) {
    if (!stylelintModule) {
        try {
            stylelintModule = require('stylelint');
        } catch (err) {
            if (err && err.code === 'MODULE_NOT_FOUND') return [];
            throw err;
        }
    }
    const lintResult = await stylelintModule.lint({
        code: content,
        config: { extends: 'stylelint-config-standard', rules: {} },
        customSyntax: 'postcss-safe-parser',
    });
    return (lintResult?.results?.[0]?.warnings || []).map(w => ({
        line: w.line || 1,
        column: w.column || 1,
        severity: w.severity === 'error' ? 'error' : 'warning',
        message: w.text,
        ruleId: w.rule,
        fatal: w.rule === 'CssSyntaxError',
    }));
}

function validateJson(content) {
    if (content.trim() === '') return [];
    try {
        JSON.parse(content);
        return [];
    } catch (error) {
        // V8 错误信息形如 "... at position 123" 或 "(line 3 column 5)"
        let line = 1;
        let column = 1;
        const lc = error.message.match(/line (\d+) column (\d+)/);
        const pos = error.message.match(/position (\d+)/);
        if (lc) {
            line = Number(lc[1]);
            column = Number(lc[2]);
        } else if (pos) {
            const before = content.slice(0, Number(pos[1])).split('\n');
            line = before.length;
            column = before[before.length - 1].length + 1;
        }
        return [{ line, column, severity: 'error', message: error.message, ruleId: 'json-syntax', fatal: true }];
    }
}

// 异步执行 py_compile：同步调用最长阻塞 20s，且 reviewCode 前后各跑一次，
// 在常驻进程（ProjectForge）中会卡住整个事件循环。临时文件名加随机后缀，避免并发校验同毫秒撞名。
function execFileAsync(file, args, options) {
    return new Promise((resolve, reject) => {
        execFile(file, args, options, (error, stdout, stderr) => {
            if (error) {
                error.stdout = stdout;
                error.stderr = stderr;
                reject(error);
            } else {
                resolve({ stdout, stderr });
            }
        });
    });
}

async function validatePython(content, strict = false) {
    const tempFile = path.join(os.tmpdir(), `vcp_val_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.py`);
    await fs.promises.writeFile(tempFile, content);
    try {
        // 参数数组形式调用，不经过 shell，杜绝路径注入。
        await execFileAsync('python', ['-m', 'py_compile', tempFile], { windowsHide: true, timeout: 20000 });
        return [];
    } catch (error) {
        if (error.code === 'ENOENT' && !strict) return []; // 旧入口兼容；严格入口不得冒充通过
        if (strict && (error.code === 'ENOENT' || error.killed || error.signal)) throw error;
        const stderr = error.stderr ? error.stderr.toString() : error.message;
        const lineMatch = stderr.match(/line (\d+)/);
        const lastLine = stderr.trim().split(/\r?\n/).pop() || stderr;
        return [{
            line: lineMatch ? Number(lineMatch[1]) : 1,
            column: 1,
            severity: 'error',
            message: lastLine.replace(tempFile, path.basename(tempFile)),
            ruleId: 'python-syntax',
            fatal: true,
        }];
    } finally {
        await fs.promises.unlink(tempFile).catch(() => { /* 已删除 */ });
    }
}

const SUPPORTED = new Set(['.js', '.cjs', '.mjs', '.css', '.json', '.py']);

function isValidatable(filePath) {
    return SUPPORTED.has(path.extname(String(filePath || '')).toLowerCase());
}

/**
 * 校验代码内容。校验器自身异常时返回一条 ruleId=linter-error 的警告（非 fatal），
 * 不影响文件操作本身。
 */
async function validateCodeStrict(filePath, content) {
    const ext = path.extname(String(filePath || '')).toLowerCase();
    const text = String(content ?? '');
    switch (ext) {
        case '.js':
        case '.cjs':
        case '.mjs':
            return validateJavaScript(filePath, text, ext);
        case '.css':
            return validateCss(text);
        case '.json':
            return validateJson(text);
        case '.py':
            return validatePython(text, true);
        default:
            throw new Error(`Unsupported validator extension: ${ext}`);
    }
}

async function validateCode(filePath, content) {
    if (!isValidatable(filePath)) return [];
    try {
        // Python legacy entry retains its historical missing-interpreter behavior.
        if (path.extname(String(filePath || '')).toLowerCase() === '.py') {
            return await validatePython(String(content ?? ''));
        }
        return await validateCodeStrict(filePath, content);
    } catch (error) {
        return [{
            line: 1,
            column: 1,
            severity: 'warning',
            message: `Linter execution failed: ${error.message}`,
            ruleId: 'linter-error',
            fatal: false,
        }];
    }
}

/** 诊断签名：忽略行号，仅比较规则与信息，用于编辑前后取差集。 */
function diagnosticKey(d) {
    return `${d.severity}|${d.ruleId || ''}|${d.message}`;
}

/**
 * 仅返回编辑后新增的诊断（按签名计数做多重集差集），
 * 避免存量告警淹没本次编辑引入的问题。
 */
function diffDiagnostics(before = [], after = []) {
    const counts = new Map();
    for (const d of before) counts.set(diagnosticKey(d), (counts.get(diagnosticKey(d)) || 0) + 1);
    const introduced = [];
    for (const d of after) {
        const key = diagnosticKey(d);
        const left = counts.get(key) || 0;
        if (left > 0) counts.set(key, left - 1);
        else introduced.push(d);
    }
    return introduced;
}

module.exports = {
    validateCodeStrict,
    validateCode,
    diffDiagnostics,
    isValidatable,
    _test: { detectSourceType, validateJson, validateJsNativeFallback },
};