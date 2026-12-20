'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_PAIRS = Object.freeze([
    ['config.env', 'config.env.example'],
    ['.env', '.env.example'],
]);

function isReadonlyOrRaceError(error) {
    return Boolean(error && ['EEXIST', 'EROFS', 'EACCES', 'EPERM', 'ENOENT'].includes(error.code));
}

/**
 * 同步确保目录内的本地环境配置文件已从对应 *.example 模板物化。
 * - 若目标实文件已存在：绝不覆写，直接返回其实文件路径；
 * - 若目标实文件不存在但模板存在：以 COPYFILE_EXCL 原子拷贝物化；
 * - 若处于只读打包环境（如 app.asar）导致无法落盘：静默降级返回模板路径供内存只读解析。
 */
function ensureEnvFileSync(dir, options = {}) {
    if (!dir || typeof dir !== 'string') {
        return { activePath: null, targetPath: null, templatePath: null, bootstrapped: false };
    }
    const pairs = Array.isArray(options.pairs) && options.pairs.length ? options.pairs : DEFAULT_PAIRS;

    for (const [targetName, templateName] of pairs) {
        const targetPath = path.join(dir, targetName);
        if (fs.existsSync(targetPath)) {
            return {
                activePath: targetPath,
                targetPath,
                templatePath: path.join(dir, templateName),
                bootstrapped: false,
            };
        }
    }

    for (const [targetName, templateName] of pairs) {
        const targetPath = path.join(dir, targetName);
        const templatePath = path.join(dir, templateName);
        if (!fs.existsSync(templatePath)) continue;
        try {
            fs.copyFileSync(templatePath, targetPath, fs.constants.COPYFILE_EXCL);
            return { activePath: targetPath, targetPath, templatePath, bootstrapped: true };
        } catch (error) {
            if (error && error.code === 'EEXIST') {
                return { activePath: targetPath, targetPath, templatePath, bootstrapped: false };
            }
            if (!isReadonlyOrRaceError(error)) {
                throw error;
            }
            return { activePath: templatePath, targetPath, templatePath, bootstrapped: false };
        }
    }

    return { activePath: null, targetPath: null, templatePath: null, bootstrapped: false };
}

/**
 * 异步确保插件目录内的 config.env / .env 从 *.example 模板幂等物化。
 * 兼容仅实现了 readFile/readdir 的极简测试虚拟 fsPromises mock。
 */
async function ensureEnvFileAsync(dir, fsPromises = fs.promises, options = {}) {
    if (!dir || typeof dir !== 'string' || !fsPromises) {
        return { activePath: null, bootstrapped: false };
    }
    if (typeof fsPromises.copyFile !== 'function' || typeof fsPromises.access !== 'function') {
        return { activePath: path.join(dir, 'config.env'), bootstrapped: false };
    }
    const pairs = Array.isArray(options.pairs) && options.pairs.length ? options.pairs : DEFAULT_PAIRS;
    const existsAsync = async (filePath) => {
        try {
            await fsPromises.access(filePath);
            return true;
        } catch {
            return false;
        }
    };

    for (const [targetName] of pairs) {
        const targetPath = path.join(dir, targetName);
        if (await existsAsync(targetPath)) {
            return { activePath: targetPath, bootstrapped: false };
        }
    }

    const exclFlag = fs.constants?.COPYFILE_EXCL ?? 1;
    for (const [targetName, templateName] of pairs) {
        const targetPath = path.join(dir, targetName);
        const templatePath = path.join(dir, templateName);
        if (!await existsAsync(templatePath)) continue;
        try {
            await fsPromises.copyFile(templatePath, targetPath, exclFlag);
            return { activePath: targetPath, bootstrapped: true };
        } catch (error) {
            if (error && error.code === 'EEXIST') {
                return { activePath: targetPath, bootstrapped: false };
            }
            if (!isReadonlyOrRaceError(error)) {
                throw error;
            }
            return { activePath: templatePath, bootstrapped: false };
        }
    }

    return { activePath: null, bootstrapped: false };
}

/**
 * 为插件管理面板解析最合适的环境配置文件名（兼容 config.env 与 .env 插件）。
 */
function resolvePreferredEnvTargetNameSync(dir) {
    if (fs.existsSync(path.join(dir, 'config.env')) || fs.existsSync(path.join(dir, 'config.env.example'))) {
        return 'config.env';
    }
    if (fs.existsSync(path.join(dir, '.env')) || fs.existsSync(path.join(dir, '.env.example'))) {
        return '.env';
    }
    return 'config.env';
}

module.exports = {
    DEFAULT_PAIRS,
    ensureEnvFileSync,
    ensureEnvFileAsync,
    resolvePreferredEnvTargetNameSync,
};
