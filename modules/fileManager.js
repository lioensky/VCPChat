// modules/fileManager.js
// 实时引用上下文标签（主进程侧；单聊渲染进程在 singleChatRequestOrchestrator 中有同构实现）。
function describeLiveReference(data) {
    const ref = data?.workspaceRef;
    if (data?.liveSource === 'workspace' || ref) {
        const location = ref?.alias && ref?.relPath ? ` ${ref.alias}: ${ref.relPath}` : '';
        return `工作区${location}，实时文件，可直接修改`;
    }
    if (data?.liveSource === 'external') {
        return '外部源文件实时引用，可直接修改';
    }
    return '笔记区实时文件，可直接修改';
}

function describeLiveReferenceOrigin(data) {
    const ref = data?.workspaceRef;
    if (data?.liveSource === 'workspace' || ref) {
        const location = ref?.alias && ref?.relPath ? ` ${ref.alias}: ${ref.relPath}` : '';
        return `工作区${location}`;
    }
    if (data?.liveSource === 'external') {
        return '外部源文件引用';
    }
    return '笔记区实时文件';
}

function formatLiveReferenceContextBlock({ filePath, name, data, snapshot, fallbackText = '' }) {
    const displayPath = filePath || data?.internalPath || name || '未知文件';
    const displayName = name || data?.name || '未知文件';
    const status = snapshot?.status || (data?.binarySkipped ? 'binary_skipped' : (data?.oversizePathOnly ? 'oversize_path_only' : 'live'));

    if (status === 'binary_skipped' || data?.binarySkipped === true) {
        return `[附加文件: ${displayPath} (${describeLiveReferenceOrigin(data)} · 二进制文件数据已拦截未内联，可按需通过工具读取该路径)]`;
    }
    if (status === 'oversize_path_only' || data?.oversizePathOnly === true) {
        return `[附加文件: ${displayPath} (${describeLiveReferenceOrigin(data)} · 超大文件未内联全文，可按需通过工具分片读取该路径)]`;
    }
    if (status === 'missing') {
        if (typeof fallbackText === 'string' && fallbackText.length > 0) {
            return `[附加文件: ${displayPath} (${describeLiveReferenceOrigin(data)} · 源文件当前未在原路径找到，以下为附加时的历史快照)]\n${fallbackText}\n[/附加文件结束: ${displayName}]`;
        }
        return `[附加文件: ${displayPath} (${describeLiveReferenceOrigin(data)} · 源文件当前未在原路径找到，无可用文本快照)]`;
    }

    const bodyText = typeof snapshot?.text === 'string' ? snapshot.text : (fallbackText || '');
    return `[附加文件: ${displayPath} (${describeLiveReference(data)})]\n${bodyText}\n[/附加文件结束: ${displayName}]`;
}
const fs = require('fs-extra');
const path = require('path');
const os = require('os');
const { fileURLToPath } = require('url');
const crypto = require('crypto'); // 引入 crypto 模块
const iconv = require('iconv-lite');
const pdfAttachmentService = require('./services/pdfAttachmentService');
// const { exec } = require('child_process'); // For potential future use with textract or other CLI tools

// Base directory for all user-specific data, including attachments.
// This will be initialized by main.js
let USER_DATA_ROOT;
let AGENT_DATA_ROOT; // Might be needed if agent config influences storage
let ATTACHMENTS_DIR; // 新增：中心化附件存储目录

function initializeFileManager(userDataPath, agentDataPath) {
    USER_DATA_ROOT = userDataPath;
    AGENT_DATA_ROOT = agentDataPath;
    ATTACHMENTS_DIR = path.join(USER_DATA_ROOT, 'attachments'); // 定义中心化目录
    fs.ensureDirSync(ATTACHMENTS_DIR); // 确保目录存在
    console.log(`[FileManager] Initialized with USER_DATA_ROOT: ${USER_DATA_ROOT}`);
    console.log(`[FileManager] Central attachments directory ensured at: ${ATTACHMENTS_DIR}`);
}

/**
 * Stores a file (from a source path or buffer) into a centralized, content-addressed storage.
 * It calculates the file's SHA256 hash to ensure uniqueness and avoids storing duplicates.
 * Returns an object with details about the stored file, including its internal path and hash.
 */
async function storeFile(sourcePathOrBuffer, originalName, agentId, topicId, fileTypeHint = 'application/octet-stream') {
    if (!USER_DATA_ROOT || !ATTACHMENTS_DIR) {
        console.error('[FileManager] USER_DATA_ROOT or ATTACHMENTS_DIR not initialized.');
        throw new Error('File manager not properly initialized.');
    }
    
    // agentId and topicId are kept for logging/context but no longer determine the storage path.
    console.log(`[FileManager] storeFile called for original: "${originalName}", context: agent=${agentId}, topic=${topicId}`);

    // 1. Get file buffer
    let fileBuffer;
    if (typeof sourcePathOrBuffer === 'string') {
        fileBuffer = await fs.readFile(sourcePathOrBuffer);
    } else if (Buffer.isBuffer(sourcePathOrBuffer)) {
        fileBuffer = sourcePathOrBuffer;
    } else {
        throw new Error('Invalid file source. Must be a path string or a Buffer.');
    }

    // 2. Calculate hash
    const hash = crypto.createHash('sha256').update(fileBuffer).digest('hex');
    const fileExtension = path.extname(originalName);
    const internalFileName = `${hash}${fileExtension}`;
    const internalFilePath = path.join(ATTACHMENTS_DIR, internalFileName);

    // 3. Store file if it doesn't exist
    if (!await fs.pathExists(internalFilePath)) {
        console.log(`[FileManager] Storing new unique file: ${internalFileName}`);
        await fs.writeFile(internalFilePath, fileBuffer);
    } else {
        console.log(`[FileManager] File already exists, reusing: ${internalFileName}`);
    }

    const fileSize = fileBuffer.length;

    // 4. Determine MIME type (logic remains the same)
    let mimeType = fileTypeHint;
    if (!mimeType || mimeType === 'application/octet-stream') {
        const ext = path.extname(originalName).toLowerCase();
        switch (ext) {
            case '.txt': mimeType = 'text/plain'; break;
            case '.json': mimeType = 'application/json'; break;
            case '.xml': mimeType = 'application/xml'; break;
            case '.csv': mimeType = 'text/csv'; break;
            case '.html': mimeType = 'text/html'; break;
            case '.css': mimeType = 'text/css'; break;
            case '.pdf': mimeType = 'application/pdf'; break;
            case '.doc': mimeType = 'application/msword'; break;
            case '.docx': mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'; break;
            case '.xls': mimeType = 'application/vnd.ms-excel'; break;
            case '.xlsx': mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'; break;
            case '.ppt': mimeType = 'application/vnd.ms-powerpoint'; break;
            case '.pptx': mimeType = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'; break;
            case '.jpg': case '.jpeg': mimeType = 'image/jpeg'; break;
            case '.png': mimeType = 'image/png'; break;
            case '.gif': mimeType = 'image/gif'; break;
            case '.svg': mimeType = 'image/svg+xml'; break;
            case '.mp3': mimeType = 'audio/mpeg'; break;
            case '.wav': mimeType = 'audio/wav'; break;
            case '.ogg': mimeType = 'audio/ogg'; break;
            case '.flac': mimeType = 'audio/flac'; break;
            case '.aac': mimeType = 'audio/aac'; break;
            case '.aiff': mimeType = 'audio/aiff'; break;
            case '.mp4': mimeType = 'video/mp4'; break;
            case '.webm': mimeType = 'video/webm'; break;
            case '.js': case '.mjs': case '.bat': case '.sh': case '.py': case '.java': case '.c': case '.cpp': case '.h': case '.hpp': case '.cs': case '.go': case '.rb': case '.php': case '.swift': case '.kt': case '.kts': case '.ts': case '.tsx': case '.jsx': case '.vue': case '.yml': case '.yaml': case '.toml': case '.ini': case '.log': case '.sql': case '.jsonc': case '.rs': case '.dart': case '.lua': case '.r': case '.pl': case '.ex': case '.exs': case '.zig': case '.hs': case '.scala': case '.groovy': case '.d': case '.nim': case '.cr':
                mimeType = 'text/plain';
                break;
            default:
                mimeType = fileTypeHint || 'application/octet-stream';
        }
    }

    // 强制修正MP3的MIME类型，因为浏览器或系统有时会错误地报告为 audio/mpeg
    if (path.extname(originalName).toLowerCase() === '.mp3') {
        mimeType = 'audio/mpeg';
    }

    // 5. Construct the structured data object to return
    const attachmentData = {
        id: `attachment_${hash}`,
        name: originalName,
        internalFileName: internalFileName,
        internalPath: `file://${internalFilePath}`,
        type: mimeType,
        size: fileSize,
        hash: hash,
        createdAt: Date.now(),
        extractedText: null,
        imageFrames: null, // 新增：用于存储PDF转换后的图片
        pdfMeta: null,     // 新增：PDF 结构化元数据（扫描件判定、页数、文本统计等）
    };

    // 6. Attempt to extract text content or convert to images
    try {
        const textContentResult = await getTextContent(internalFilePath, attachmentData.type, originalName);
        if (textContentResult && textContentResult.text) {
            attachmentData.extractedText = textContentResult.text;
            console.log(`[FileManager] Successfully extracted text for ${attachmentData.name}, length: ${textContentResult.text.length}`);
        }
        if (textContentResult && Array.isArray(textContentResult.imageFrames) && textContentResult.imageFrames.length > 0) {
            attachmentData.imageFrames = textContentResult.imageFrames;
            console.log(`[FileManager] PDF ${attachmentData.name} was converted to ${textContentResult.imageFrames.length} images.`);
        }
        if (textContentResult && textContentResult.pdfMeta) {
            attachmentData.pdfMeta = textContentResult.pdfMeta;
        }
        if (!attachmentData.extractedText && !attachmentData.imageFrames) {
            console.log(`[FileManager] No text content extracted or supported for ${attachmentData.name} (type: ${attachmentData.type}).`);
        }
    } catch (error) {
        console.error(`[FileManager] Error during content extraction for ${attachmentData.name}:`, error);
    }

    console.log('[FileManager] File processed:', attachmentData);
    return attachmentData;
}

// 允许以"实时引用"方式附加的笔记扩展名（@笔记）。
const LIVE_REFERENCE_EXTENSIONS = new Set(['.md', '.txt']);

// 工作区实时引用允许的文本 / 代码扩展名。二进制文件（图片、PDF、Office 等）
// 仍走原有的复制附件逻辑，保证多模态内联与文本抽取行为不变。
const WORKSPACE_TEXT_EXTENSIONS = new Set([
    '.md', '.mdx', '.markdown', '.txt', '.rst', '.adoc', '.org', '.tex',
    '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.vue', '.svelte', '.astro',
    '.json', '.jsonc', '.json5', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf', '.properties', '.env.example',
    '.xml', '.html', '.htm', '.css', '.scss', '.sass', '.less', '.styl', '.svg',
    '.py', '.pyi', '.ipynb', '.rb', '.php', '.pl', '.pm', '.lua', '.r', '.jl',
    '.java', '.kt', '.kts', '.scala', '.groovy', '.gradle', '.clj',
    '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.cs', '.m', '.mm', '.swift',
    '.go', '.rs', '.zig', '.nim', '.d', '.dart', '.ex', '.exs', '.erl', '.hs', '.ml', '.fs', '.cr', '.v', '.sol',
    '.sh', '.bash', '.zsh', '.fish', '.ps1', '.psm1', '.bat', '.cmd', '.vbs',
    '.sql', '.graphql', '.gql', '.proto', '.prisma',
    '.csv', '.tsv', '.log', '.diff', '.patch', '.lock',
    '.gitignore', '.gitattributes', '.editorconfig', '.npmrc', '.nvmrc', '.dockerignore', '.eslintrc', '.prettierrc',
    '.env', '.cmake', '.glsl', '.hlsl', '.wgsl', '.bashrc', '.zshrc', '.bash_profile', '.zprofile', '.profile',
    '.clang-format', '.clang-tidy', '.htaccess', '.service', '.socket', '.timer', '.desktop', '.nix', '.typ',
]);
// 无扩展名但约定为文本的文件名。
const WORKSPACE_TEXT_FILENAMES = new Set([
    'makefile', 'dockerfile', 'containerfile', 'rakefile', 'gemfile', 'procfile', 'vagrantfile', 'justfile',
    'license', 'licence', 'readme', 'changelog', 'authors', 'codeowners', 'cmakelists.txt',
]);
// 维持既有 storeFile 多媒体与富文档管线的扩展名集合（即使在源文件链路模式下也不改走文本直链）。
const MANAGED_MEDIA_AND_OFFICE_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tiff', '.tif', '.avif',
    '.mp3', '.wav', '.ogg', '.flac', '.aac', '.aiff', '.m4a', '.opus',
    '.mp4', '.webm', '.mkv', '.mov', '.avi',
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
]);
// 实时引用常规确认阈值（1 MiB），超出时进入用户勾选确认弹窗。
const WORKSPACE_LIVE_MAX_BYTES = 1024 * 1024;
// 单文件内联文本硬性安全上限（32 MiB），防止极端超大文件撑爆渲染进程内存。
const MAX_OVERSIZE_LIVE_BYTES = 32 * 1024 * 1024;
const BINARY_SNIFF_SAMPLE_BYTES = 8192;

function isManagedMediaOrOfficeFile(filePath) {
    if (typeof filePath !== 'string' || !filePath) return false;
    return MANAGED_MEDIA_AND_OFFICE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function isWorkspaceTextFile(filePath) {
    if (typeof filePath !== 'string' || !filePath) return false;
    const baseName = path.basename(filePath).toLowerCase();
    if (WORKSPACE_TEXT_FILENAMES.has(baseName)) return true;
    if (baseName === '.env' || (baseName.startsWith('.env.') && !isManagedMediaOrOfficeFile(baseName))) return true;
    // 以点开头的配置文件（.gitignore 等）path.extname 返回空串，按全名判断。
    if (baseName.startsWith('.') && WORKSPACE_TEXT_EXTENSIONS.has(baseName)) return true;
    return WORKSPACE_TEXT_EXTENSIONS.has(path.extname(baseName));
}

/**
 * 嗅探前 8KB 字节流是否为可读文本（兼容 UTF-8 / UTF-16 BOM / 无 BOM UTF-16 / GB18030，拦截含 NUL 或高密控制符的二进制）。
 */
function inspectBufferTextuality(buffer) {
    if (!buffer || buffer.length === 0) return { isText: true, reason: 'empty' };
    if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
        return { isText: true, reason: 'utf8_bom' };
    }
    if (buffer.length >= 2 && ((buffer[0] === 0xFF && buffer[1] === 0xFE) || (buffer[0] === 0xFE && buffer[1] === 0xFF))) {
        return { isText: true, reason: 'utf16_bom' };
    }

    const sampleLength = Math.min(buffer.length, BINARY_SNIFF_SAMPLE_BYTES);
    let evenNulls = 0;
    let oddNulls = 0;
    let suspiciousControls = 0;

    for (let i = 0; i < sampleLength; i++) {
        const byte = buffer[i];
        if (byte === 0) {
            if (i % 2 === 0) evenNulls++;
            else oddNulls++;
        } else if (byte < 0x20 && byte !== 0x09 && byte !== 0x0A && byte !== 0x0D && byte !== 0x0C && byte !== 0x08 && byte !== 0x1B) {
            suspiciousControls++;
        }
    }

    const pairCount = Math.floor(sampleLength / 2);
    if (pairCount > 0 && oddNulls / pairCount > 0.3 && evenNulls / pairCount < 0.05) {
        return { isText: true, reason: 'utf16le_nobom' };
    }
    if (pairCount > 0 && evenNulls / pairCount > 0.3 && oddNulls / pairCount < 0.05) {
        return { isText: true, reason: 'utf16be_nobom' };
    }
    if (evenNulls + oddNulls > 0) {
        return { isText: false, reason: 'nul_byte' };
    }
    if (suspiciousControls / sampleLength > 0.1) {
        return { isText: false, reason: 'control_bytes' };
    }
    return { isText: true, reason: 'plain_text' };
}

async function readSampleBytes(filePath, maxBytes = BINARY_SNIFF_SAMPLE_BYTES) {
    const fd = await fs.open(filePath, 'r');
    try {
        const buf = Buffer.allocUnsafe(maxBytes);
        const { bytesRead } = await fs.read(fd, buf, 0, maxBytes, 0);
        return buf.subarray(0, bytesRead);
    } finally {
        await fs.close(fd).catch(() => {});
    }
}

/**
 * 判断路径能否以实时引用方式附加。
 * - 笔记（默认）：仅 .md / .txt；
 * - 工作区或外部显式源文件（options.workspace / options.external 为真）：文本 / 代码类文件。
 */
function isLiveReferenceCandidate(filePath, options = {}) {
    if (typeof filePath !== 'string') return false;
    if (options.workspace || options.external) return isWorkspaceTextFile(filePath);
    return LIVE_REFERENCE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function cleanFileSource(sourcePath, options = {}) {
    if (typeof sourcePath !== 'string') return '';
    let raw = sourcePath.trim();
    if (!raw) return '';

    if (raw.startsWith('file://')) {
        try {
            const converted = fileURLToPath(raw);
            if (converted) return path.resolve(converted);
        } catch {
            // 兼容形如 file://D:\a\b.js 的非标准本地拼接形式
            let cleanUrl = raw.substring(7);
            try { cleanUrl = decodeURIComponent(cleanUrl); } catch { /* 保留原值 */ }
            if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(cleanUrl)) {
                cleanUrl = cleanUrl.substring(1);
            }
            return path.resolve(cleanUrl);
        }
    }

    // 跨平台支持 ~ 与 ~/ 主目录展开（Linux / macOS / Windows PowerShell 通用习惯）
    if (raw === '~') {
        return path.resolve(os.homedir());
    }
    if (raw.startsWith('~/') || raw.startsWith('~\\')) {
        return path.resolve(os.homedir(), raw.slice(2));
    }

    if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(raw)) {
        raw = raw.substring(1);
    }
    if (options.baseDir && !path.isAbsolute(raw)) {
        return path.resolve(options.baseDir, raw);
    }
    return path.resolve(raw);
}

/**
 * 创建一个"实时引用"附件：不复制文件，直接指向真实文件（笔记区或已登记的工作区）。
 * - internalPath 为真实文件的 file:// 路径，AI 可以直接定位并修改该文件；
 * - extractedText 只是附加时的快照，发送 / 重建上下文时会按 sourcePath 重新读取，
 *   因此用户更新文件后，上下文也会同步更新。
 * - options.workspace = { workspaceId, alias, relPath } 时记录工作区归属，
 *   工作区被整体移动后可用 root + relPath 重新解析。
 * 注意：此类附件绝不能被当作可清理的内部副本删除。
 */
async function createLiveFileReference(sourcePath, originalName, fileTypeHint = 'text/plain', options = {}) {
    if (typeof sourcePath !== 'string' || !sourcePath) {
        throw new Error('实时引用需要有效的文件路径。');
    }
    const workspace = options.workspace && typeof options.workspace === 'object' ? options.workspace : null;
    const isExternal = !workspace && options.external === true;
    const allowOversize = options.allowOversize === true;
    const allowBinaryPathOnly = options.allowBinaryPathOnly === true;
    const allowSniffText = options.allowSniffText === true || isExternal;
    const resolvedPath = cleanFileSource(sourcePath, { baseDir: options.baseDir });

    const stat = await fs.stat(resolvedPath);
    if (!stat.isFile()) {
        throw new Error(`实时引用的路径不是普通文件: ${resolvedPath}`);
    }

    let isCandidate = isLiveReferenceCandidate(resolvedPath, {
        workspace: Boolean(workspace),
        external: isExternal,
    });
    let binarySkipped = false;

    if (!isCandidate && (allowSniffText || allowBinaryPathOnly) && !isManagedMediaOrOfficeFile(resolvedPath)) {
        const sample = await readSampleBytes(resolvedPath);
        const sniff = inspectBufferTextuality(sample);
        if (sniff.isText) {
            isCandidate = true;
        } else if (allowBinaryPathOnly) {
            binarySkipped = true;
        }
    } else if (isCandidate && (workspace || isExternal)) {
        // 即使扩展名形似文本（如 .dat/.log 混入二进制数据），仍用前 8KB 探针拦截真实二进制防乱码。
        const sample = await readSampleBytes(resolvedPath);
        const sniff = inspectBufferTextuality(sample);
        if (!sniff.isText) {
            if (allowBinaryPathOnly) {
                binarySkipped = true;
            } else {
                throw new Error(`文件内容包含二进制字节流，无法作为纯文本实时展开: ${resolvedPath}`);
            }
        }
    }

    if (!isCandidate && !binarySkipped) {
        throw new Error(workspace
            ? `该文件类型不支持工作区实时引用: ${resolvedPath}`
            : (isExternal
                ? `该文件类型不支持外部文本实时引用: ${resolvedPath}`
                : `仅支持实时引用 .md / .txt 笔记文件: ${resolvedPath}`));
    }

    if (!binarySkipped && (workspace || isExternal) && !allowOversize && stat.size > WORKSPACE_LIVE_MAX_BYTES) {
        const prefix = workspace ? '工作区文件' : '源文件';
        const err = new Error(`${prefix}超过 ${Math.round(WORKSPACE_LIVE_MAX_BYTES / 1024)}KB 实时引用上限: ${resolvedPath}`);
        err.code = 'LIVE_REFERENCE_OVERSIZE';
        err.fileSize = stat.size;
        err.filePath = resolvedPath;
        throw err;
    }

    const oversizePathOnly = !binarySkipped && stat.size > MAX_OVERSIZE_LIVE_BYTES;
    const name = originalName || path.basename(resolvedPath);
    const pathHash = crypto.createHash('sha256').update(resolvedPath).digest('hex');
    const liveSource = workspace ? 'workspace' : (isExternal ? 'external' : 'note');
    const idPrefix = workspace ? 'live_ws' : (isExternal ? 'live_ext' : 'live_note');
    const mimeType = binarySkipped
        ? (fileTypeHint && fileTypeHint !== 'text/plain' ? fileTypeHint : 'application/octet-stream')
        : ((fileTypeHint && fileTypeHint !== 'application/octet-stream' && fileTypeHint.startsWith('text/'))
            ? fileTypeHint
            : 'text/plain');

    const attachmentData = {
        id: `${idPrefix}_${pathHash}`,
        name,
        internalFileName: path.basename(resolvedPath),
        // 与 storeFile 保持相同的 file:// 格式，方便现有读取逻辑复用。
        internalPath: `file://${resolvedPath}`,
        sourcePath: resolvedPath,
        isLiveReference: true,
        liveSource,
        type: mimeType,
        size: stat.size,
        hash: null,
        createdAt: Date.now(),
        modifiedAt: stat.mtimeMs,
        extractedText: null,
        imageFrames: null,
        ...(binarySkipped ? { binarySkipped: true } : {}),
        ...(oversizePathOnly ? { oversizePathOnly: true } : {}),
    };
    if (workspace) {
        attachmentData.workspaceRef = {
            workspaceId: workspace.workspaceId || null,
            alias: workspace.alias || null,
            relPath: workspace.relPath || null,
        };
    }

    if (!binarySkipped && !oversizePathOnly) {
        const textContentResult = await getTextContent(resolvedPath, mimeType);
        if (textContentResult && typeof textContentResult.text === 'string') {
            attachmentData.extractedText = textContentResult.text;
        }
    }

    console.log(`[FileManager] Created live ${attachmentData.liveSource} reference: ${resolvedPath}${binarySkipped ? ' (binary-path-only)' : ''}${oversizePathOnly ? ' (oversize-path-only)' : ''}`);
    return attachmentData;
}

// 工作区路径重解析钩子：由主进程注入 WorkspaceIndex.resolveReference。
let workspaceReferenceResolver = null;

function setWorkspaceReferenceResolver(resolver) {
    workspaceReferenceResolver = typeof resolver === 'function' ? resolver : null;
}

/**
 * 解析实时引用当前应读取的真实路径：优先原路径；原路径不存在且记录了工作区归属时，
 * 用当前配置的工作区根目录 + relPath 重新定位。
 */
async function resolveLiveReferencePath(attachmentData) {
    const rawSource = attachmentData?.sourcePath
        || (typeof attachmentData?.internalPath === 'string' ? attachmentData.internalPath : null);
    const primary = rawSource ? cleanFileSource(rawSource) : null;
    if (primary && await fs.pathExists(primary)) return primary;
    if (attachmentData?.workspaceRef && workspaceReferenceResolver) {
        try {
            const relocated = workspaceReferenceResolver(attachmentData.workspaceRef);
            if (relocated && await fs.pathExists(relocated)) return relocated;
        } catch (error) {
            console.warn('[FileManager] Workspace reference re-resolution failed:', error.message);
        }
    }
    return primary;
}

/**
 * 读取实时引用的结构化状态快照：区分在线文本、源文件失踪、二进制拦截与超大仅路径模式。
 */
async function readLiveReferenceSnapshot(attachmentData) {
    if (!attachmentData?.isLiveReference) {
        return { status: 'not_live', text: null, resolvedPath: null };
    }
    const sourcePath = await resolveLiveReferencePath(attachmentData);
    if (attachmentData.binarySkipped === true) {
        const exists = sourcePath ? await fs.pathExists(sourcePath) : false;
        return {
            status: exists ? 'binary_skipped' : 'missing',
            text: null,
            resolvedPath: sourcePath,
        };
    }
    if (attachmentData.oversizePathOnly === true) {
        const exists = sourcePath ? await fs.pathExists(sourcePath) : false;
        return {
            status: exists ? 'oversize_path_only' : 'missing',
            text: null,
            resolvedPath: sourcePath,
        };
    }
    if (!sourcePath || !(await fs.pathExists(sourcePath))) {
        return { status: 'missing', text: null, resolvedPath: sourcePath };
    }
    try {
        const stat = await fs.stat(sourcePath);
        if (!stat.isFile()) {
            return { status: 'missing', text: null, resolvedPath: sourcePath };
        }
        if (stat.size > MAX_OVERSIZE_LIVE_BYTES) {
            return { status: 'oversize_path_only', text: null, resolvedPath: sourcePath };
        }
        const sample = await readSampleBytes(sourcePath);
        if (!inspectBufferTextuality(sample).isText) {
            return { status: 'binary_skipped', text: null, resolvedPath: sourcePath };
        }
        const result = await getTextContent(sourcePath, attachmentData.type || 'text/plain');
        return {
            status: result && typeof result.text === 'string' ? 'live' : 'missing',
            text: result && typeof result.text === 'string' ? result.text : null,
            resolvedPath: sourcePath,
        };
    } catch (error) {
        console.warn(`[FileManager] Failed to refresh live reference ${sourcePath}:`, error);
        return { status: 'missing', text: null, resolvedPath: sourcePath };
    }
}

/**
 * 读取实时引用附件的最新文本。失败时返回 null，由调用方回退到快照文本。
 */
async function readLiveReferenceText(attachmentData) {
    const snapshot = await readLiveReferenceSnapshot(attachmentData);
    return snapshot.status === 'live' && typeof snapshot.text === 'string' ? snapshot.text : null;
}

// Placeholder for future functions
async function getFileAsBase64(internalPath) {
    try {
        if (!internalPath || !internalPath.startsWith('file://')) {
            throw new Error('无效的内部路径格式。必须是 file:// URL。');
        }
        
        // 直接根据用户反馈和日志进行路径清理
        // 'file:///H:/...' -> 'H:/...'
        let cleanPath = decodeURIComponent(internalPath.replace(/^file:\/\//, ''));
        if (process.platform === 'win32' && cleanPath.startsWith('/')) {
            cleanPath = cleanPath.substring(1);
        }

        console.log(`[Main - get-file-as-base64] Received raw filePath: "${internalPath}"`);
        console.log(`[Main - get-file-as-base64] Cleaned path: "${cleanPath}"`);

        if (!await fs.pathExists(cleanPath)) {
            console.error(`[Main - get-file-as-base64] File not found at path: ${cleanPath}`);
            throw new Error(`文件未找到: ${cleanPath}`);
        }
        const { MAX_INLINE_NON_IMAGE_BYTES } = require('./services/attachmentFrames');
        const ext = path.extname(cleanPath).toLowerCase();
        const isImage = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tiff', '.svg'].includes(ext);
        if (!isImage) {
            const stat = await fs.stat(cleanPath);
            if (stat.size > MAX_INLINE_NON_IMAGE_BYTES) {
                console.warn(`[FileManager - get-file-as-base64] Non-image file exceeds inline limit (${stat.size} > ${MAX_INLINE_NON_IMAGE_BYTES} bytes): ${cleanPath}`);
                return {
                    success: false,
                    oversize: true,
                    error: `oversize_inline_media: File size (${stat.size} bytes) exceeds inline limit (${MAX_INLINE_NON_IMAGE_BYTES} bytes)`,
                    base64Frames: [],
                };
            }
        }
        const fileBuffer = await fs.readFile(cleanPath);
        const base64Data = fileBuffer.toString('base64');
        
        return {
            success: true,
            base64Frames: [base64Data]
        };
    } catch (error) {
        console.error(`[FileManager] getFileAsBase64 函数出错，路径: ${internalPath}:`, error);
        return { success: false, error: error.message, base64Frames: [] };
    }
}

function decodeTextBuffer(buffer) {
    if (!buffer || buffer.length === 0) {
        return '';
    }

    // Honor explicit Unicode byte-order marks first.
    if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
        return buffer.subarray(3).toString('utf8');
    }
    if (buffer.length >= 2 && buffer[0] === 0xFF && buffer[1] === 0xFE) {
        return iconv.decode(buffer.subarray(2), 'utf16-le');
    }
    if (buffer.length >= 2 && buffer[0] === 0xFE && buffer[1] === 0xFF) {
        return iconv.decode(buffer.subarray(2), 'utf16-be');
    }

    // Detect common BOM-less UTF-16 files by their alternating NUL bytes.
    const sampleLength = Math.min(buffer.length, 4096);
    let evenNulls = 0;
    let oddNulls = 0;
    for (let i = 0; i < sampleLength; i++) {
        if (buffer[i] === 0) {
            if (i % 2 === 0) {
                evenNulls++;
            } else {
                oddNulls++;
            }
        }
    }
    const pairCount = Math.floor(sampleLength / 2);
    if (pairCount > 0 && oddNulls / pairCount > 0.3 && evenNulls / pairCount < 0.05) {
        return iconv.decode(buffer, 'utf16-le');
    }
    if (pairCount > 0 && evenNulls / pairCount > 0.3 && oddNulls / pairCount < 0.05) {
        return iconv.decode(buffer, 'utf16-be');
    }

    // Do not guess from character appearance: valid UTF-8 is unambiguous.
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch (error) {
        // Windows Chinese "ANSI" normally means GBK/CP936. GB18030 is its
        // backward-compatible superset and also covers newer Chinese text.
        return iconv.decode(buffer, 'gb18030');
    }
}

async function getTextContent(internalFilePath, fileType, originalName = '') {
    let effectiveFileType = fileType;
    const cleanPath = internalFilePath.startsWith('file://') ? internalFilePath.substring(7) : internalFilePath;

    // Infer type from extension if needed
    if ((!effectiveFileType || effectiveFileType === 'application/octet-stream')) {
        const ext = path.extname(cleanPath).toLowerCase();
        switch (ext) {
            case '.txt': case '.md': case '.json': case '.xml': case '.csv': case '.html':
            case '.css': case '.js': case '.mjs': case '.bat': case '.sh': case '.py':
            case '.java': case '.c': case '.cpp': case '.h': case '.hpp': case '.cs':
            case '.go': case '.rb': case '.php': case '.swift': case '.kt': case '.ts':
            case '.tsx': case '.jsx': case '.vue': case '.yml': case '.yaml': case '.toml':
            case '.ini': case '.log': case '.sql': case '.jsonc': case '.rs': case '.dart': case '.lua': case '.r': case '.pl': case '.ex': case '.exs': case '.zig': case '.hs': case '.scala': case '.groovy': case '.d': case '.nim': case '.cr':
                effectiveFileType = 'text/plain';
                break;
            case '.pdf':
                effectiveFileType = 'application/pdf';
                break;
            case '.docx':
                effectiveFileType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
                break;
        }
    }

    // Process based on effective file type
    if (effectiveFileType && effectiveFileType.startsWith('text/')) {
        try {
            const fileBuffer = await fs.readFile(cleanPath);
            const text = decodeTextBuffer(fileBuffer);
            return { text };
        } catch (error) {
            console.error(`[FileManager] Error reading text content for ${cleanPath}:`, error);
            return { text: null };
        }
    } else if (effectiveFileType === 'application/pdf') {
        try {
            return await pdfAttachmentService.processPdfAttachment(cleanPath, originalName);
        } catch (pdfProcessError) {
            console.error(`[FileManager] pdfAttachmentService 处理 PDF 异常: ${cleanPath}`, pdfProcessError);
            return { text: null, imageFrames: null, pdfMeta: { error: pdfProcessError.message } };
        }
    } else if (effectiveFileType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
        try {
            const dataBuffer = await fs.readFile(cleanPath);
            const mammoth = require('mammoth'); // Lazy load
            const result = await mammoth.extractRawText({ buffer: dataBuffer });
            return { text: result.value };
        } catch (error) {
            console.error(`[FileManager] Error parsing DOCX content for ${cleanPath}:`, error);
            return { text: null };
        }
    }

    console.log(`[FileManager] getTextContent: File type '${effectiveFileType}' is not supported for text extraction.`);
    return { text: null };
}

/**
 * Converts each page of a PDF file into a JPEG image.
 * @param {string} pdfPath - The file system path to the PDF file.
 * @returns {Promise<Array<string>>} A promise that resolves to an array of Base64 encoded JPEG strings.
 */
async function _convertPdfToImages(pdfPath) {
    console.log(`[FileManager] Starting PDF to image conversion with Poppler for: ${pdfPath}`);
    const imageFrames = [];
    const tempDir = path.join(os.tmpdir(), `pdf-images-${crypto.randomBytes(16).toString('hex')}`);
    await fs.ensureDir(tempDir);

    try {
        const { rasterizePdf } = require('./services/pdfRasterizer');
        const files = await rasterizePdf(pdfPath, tempDir, 'page');

        for (const file of files) {
            const imageBuffer = await fs.readFile(path.join(tempDir, file));
            imageFrames.push(imageBuffer.toString('base64'));
            console.log(`[FileManager] Converted and encoded page: ${file}`);
        }
        console.log(`[FileManager] Finished converting ${imageFrames.length} pages to images.`);
    } catch (error) {
        console.error(`[FileManager] Poppler PDF to image conversion failed:`, error);
        // Re-throw the error to be caught by the calling function in getTextContent
        throw new Error(`Poppler conversion failed: ${error.message}`);
    } finally {
        await fs.remove(tempDir).catch(error => {
            console.warn(`[FileManager] Failed to clean up PDF images: ${tempDir}`, error.message);
        });
    }

    return imageFrames;
}


module.exports = {
    initializeFileManager,
    storeFile,
    createLiveFileReference,
    readLiveReferenceText,
    readLiveReferenceSnapshot,
    resolveLiveReferencePath,
    describeLiveReference,
    describeLiveReferenceOrigin,
    formatLiveReferenceContextBlock,
    isLiveReferenceCandidate,
    isWorkspaceTextFile,
    isManagedMediaOrOfficeFile,
    inspectBufferTextuality,
    cleanFileSource,
    setWorkspaceReferenceResolver,
    WORKSPACE_LIVE_MAX_BYTES,
    MAX_OVERSIZE_LIVE_BYTES,
    getFileAsBase64, // Exposing for now, might be internalized later
    getTextContent,   // Exposing for now
};