const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const LEGACY_SCALE = 1024;

function popplerCommand(linuxName, bundledName = linuxName) {
    const platform = os.platform();
    if (platform === 'linux') return linuxName;
    if (platform === 'win32' || platform === 'darwin') {
        // pdf-poppler exits at import time on all other platforms. Its path
        // resolves the unpacked binaries in packaged Electron builds.
        const poppler = require('pdf-poppler');
        return path.join(poppler.path, bundledName + (platform === 'win32' ? '.exe' : ''));
    }
    throw new Error(`当前平台不支持 PDF 转图：${platform}`);
}

async function runPoppler(binary, args, timeout) {
    try {
        return await execFileAsync(binary, args, { timeout, windowsHide: true, maxBuffer: 1024 * 1024 });
    } catch (error) {
        if (os.platform() === 'linux' && error.code === 'ENOENT') {
            throw new Error(`PDF 处理需要 ${binary}；请安装 poppler-utils。`, { cause: error });
        }
        throw error;
    }
}

async function readPdfPageCount(pdfPath) {
    const { stdout } = await runPoppler(popplerCommand('pdfinfo'), [path.resolve(pdfPath)], 15_000);
    const count = Number(/^Pages:[ \t]*(\d+)[ \t]*\r?$/m.exec(stdout)?.[1]);
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('无法读取 PDF 总页数');
    return count;
}

// The caller owns a fresh output directory and removes it after reading the pages.
async function rasterizePdf(pdfPath, outDir, prefix, { maxPages } = {}) {
    if (maxPages !== undefined && (!Number.isSafeInteger(maxPages) || maxPages < 1)) {
        throw new RangeError('maxPages must be a positive safe integer');
    }
    await runPoppler(popplerCommand('pdftoppm', 'pdftocairo'), [
        '-jpeg', '-scale-to', String(LEGACY_SCALE),
        ...(maxPages === undefined ? [] : ['-f', '1', '-l', String(maxPages)]),
        path.resolve(pdfPath), path.resolve(outDir, prefix),
    ], 120_000);

    return (await fs.readdir(outDir))
        .map(name => ({ name, page: name.match(/-(\d+)\.jpe?g$/i) }))
        .filter(({ name, page }) => page && name.slice(0, page.index) === prefix)
        .sort((a, b) => Number(a.page[1]) - Number(b.page[1]))
        .map(({ name }) => name);
}

module.exports = { rasterizePdf, readPdfPageCount };