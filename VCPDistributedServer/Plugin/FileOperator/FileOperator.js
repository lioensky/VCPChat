const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const glob = require('glob');
const { minimatch } = require('minimatch');
// 文档解析库仅在对应格式首次读取时加载，后续复用 CommonJS 模块缓存。
const axios = require('axios');
const { validateCode } = require('./CodeValidator');
const fileKit = require('../../shared/fileKit');

// Load environment variables with fallback chain: config.env → .env → defaults
// 本插件以 direct 方式运行在宿主进程内，与其他插件共用 process.env，
// 因此配置只解析给本插件读取，不写入 process.env。
// 与原 dotenv.config() 一致，进程环境中已有的同名变量优先于文件中的值。
const dotenv = require('dotenv');
const configEnvPath = path.join(__dirname, 'config.env');
const dotEnvPath = path.join(__dirname, '.env');
let fileConfig = {};
if (fsSync.existsSync(configEnvPath)) {
  fileConfig = dotenv.parse(fsSync.readFileSync(configEnvPath));
} else if (fsSync.existsSync(dotEnvPath)) {
  fileConfig = dotenv.parse(fsSync.readFileSync(dotEnvPath));
}
// If neither exists, all config falls back to code defaults below.

function getConfigValue(key) {
  return process.env[key] !== undefined ? process.env[key] : fileConfig[key];
}

// Configuration
const CANVAS_DIRECTORY = path.join(__dirname, '..', '..', '..', 'AppData', 'Canvas');
const ALLOWED_DIRECTORIES = (getConfigValue('ALLOWED_DIRECTORIES') || '')
  .split(',')
  .map(dir => dir.trim())
  .filter(dir => dir);

// Ensure the dedicated canvas directory is always allowed
if (!ALLOWED_DIRECTORIES.includes(CANVAS_DIRECTORY)) {
  ALLOWED_DIRECTORIES.push(CANVAS_DIRECTORY);
}
const MAX_FILE_SIZE = parseInt(getConfigValue('MAX_FILE_SIZE')) || 20971520; // 20MB default
const MAX_DIRECTORY_ITEMS = parseInt(getConfigValue('MAX_DIRECTORY_ITEMS')) || 1000;
const MAX_SEARCH_RESULTS = parseInt(getConfigValue('MAX_SEARCH_RESULTS')) || 100;
const DEFAULT_DOWNLOAD_DIR = (getConfigValue('DEFAULT_DOWNLOAD_DIR') || '').trim();
const DEBUG_MODE = getConfigValue('DEBUG_MODE') === 'true';
const ENABLE_RECURSIVE_OPERATIONS = getConfigValue('ENABLE_RECURSIVE_OPERATIONS') !== 'false';
const ENABLE_HIDDEN_FILES = getConfigValue('ENABLE_HIDDEN_FILES') === 'true';

// Utility functions
function debugLog(message, data = null) {
  if (DEBUG_MODE) {
    const timestamp = new Date().toISOString();
    console.error(`[DEBUG ${timestamp}] ${message}`);
    if (data) console.error(JSON.stringify(data, null, 2));
  }
}

/**
 * CRLF line ending detection and handling utility
 * @param {string} content - Original file content
 * @returns {Object} Object containing normalization and restoration methods
 */
function createLineEndingHelper(content) {
  const crlfCount = (content.match(/\r\n/g) || []).length;

  // Improved LF counting: [^\r]\n handles most cases, plus check file start
  let lfCount = (content.match(/[^\r]\n/g) || []).length;
  if (content.startsWith('\n')) {
    lfCount += 1;
  }

  const crCount = (content.match(/\r(?!\n)/g) || []).length;

  let lineEnding = '\n';
  if (crlfCount > lfCount && crlfCount > crCount) {
    lineEnding = '\r\n';
  } else if (crCount > lfCount && crCount > crlfCount) {
    lineEnding = '\r';
  }

  const hasCRLF = crlfCount > 0;

  if (DEBUG_MODE) {
    console.error(`[CRLF Detect] CRLF=${crlfCount}, LF=${lfCount}, CR=${crCount}, using=${JSON.stringify(lineEnding)}`);
  }

  return {
    normalize: (str) => str.replace(/\r\n/g, '\n').replace(/\r/g, '\n'),

    denormalize: (str) => {
      if (lineEnding === '\r\n') {
        return str.replace(/\n/g, '\r\n');
      } else if (lineEnding === '\r') {
        return str.replace(/\n/g, '\r');
      }
      return str;
    },

    includes: (cnt, search) => {
      const normContent = cnt.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const normSearch = search.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      return normContent.includes(normSearch);
    },

    safeReplace: (originalContent, searchStr, replaceStr) => {
      const normContent = originalContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const normSearch = searchStr.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const normReplace = replaceStr.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

      if (!normContent.includes(normSearch)) {
        return {
          success: false,
          error: 'Search string not found after CRLF normalization'
        };
      }

      // 使用函数替换，避免 replace 文本中的 $&、$$、$`、$' 被当作替换模式展开。
      const normResult = normContent.replace(normSearch, () => normReplace);

      let result = normResult;
      if (lineEnding === '\r\n') {
        result = normResult.replace(/\n/g, '\r\n');
      } else if (lineEnding === '\r') {
        result = normResult.replace(/\n/g, '\r');
      }

      return { success: true, result };
    },

    getDebugInfo: () => ({
      crlfCount,
      lfCount,
      crCount,
      chosen: lineEnding === '\r\n' ? 'CRLF' : (lineEnding === '\r' ? 'CR' : 'LF'),
      totalSize: content.length
    }),

    hasCRLF,
    lineEnding: JSON.stringify(lineEnding)
  };
}

// 白名单守卫：使用共享 fileKit，按路径层级判断包含关系，
// 修复了旧实现 startsWith 前缀比较导致 D:\VCP 误放行 D:\VCP2 的越权问题。
// 白名单外仅允许绝对路径的只读操作（ReadFile / FileInfo）。
const pathGuard = fileKit.paths.createPathGuard(ALLOWED_DIRECTORIES, {
  readOnlyBypassOps: ['ReadFile', 'FileInfo'],
});

let workspaceService = null;

function enabledWorkspaces() {
  try {
    const entries = workspaceService?.list() || [];
    return entries.filter(ws => ws?.enabled === true && typeof ws.path === 'string' &&
      path.isAbsolute(ws.path) && path.resolve(ws.path) !== path.parse(ws.path).root);
  } catch (error) {
    debugLog('Workspace service unavailable', { error: error.message });
    return [];
  }
}

// 登记时宿主保存真实路径。根被替换或子路径包含链接时不继承授权；允许新建尚不存在的后缀。
async function withinWorkspace(target, root) {
  if (!fileKit.paths.isPathInside(target, root)) return false;
  try {
    if (path.relative(root, await fs.realpath(root)) !== '' || !(await fs.lstat(root)).isDirectory()) return false;
    let current = root;
    for (const part of path.relative(root, target).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      try {
        if ((await fs.lstat(current)).isSymbolicLink()) return false;
      } catch (error) {
        return error.code === 'ENOENT';
      }
    }
    return true;
  } catch (error) {
    return false;
  }
}

async function isPathAllowed(targetPath, operationType = 'generic') {
  let allowed = pathGuard.isAllowed(targetPath, operationType);
  if (!allowed) {
    for (const ws of enabledWorkspaces()) {
      if (await withinWorkspace(targetPath, ws.path)) {
        allowed = true;
        break;
      }
    }
  }
  debugLog(allowed ? 'Access granted.' : 'Access denied.', { targetPath, operationType });
  return allowed;
}

function formatFileSize(bytes) {
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  if (bytes === 0) return '0 Bytes';
  const i = parseInt(Math.floor(Math.log(bytes) / Math.log(1024)));
  return Math.round((bytes / Math.pow(1024, i)) * 100) / 100 + ' ' + sizes[i];
}

function parseLineRange(linesSpec, totalLines) {
  if (linesSpec === undefined || linesSpec === null || linesSpec === '') {
    return null;
  }

  const requested = String(linesSpec).trim();
  if (!requested) {
    return null;
  }

  let start;
  let end;
  let match;

  if ((match = requested.match(/^head:(\d+)$/i))) {
    const count = parseInt(match[1], 10);
    start = 1;
    end = count;
  } else if ((match = requested.match(/^tail:(\d+)$/i))) {
    const count = parseInt(match[1], 10);
    start = Math.max(totalLines - count + 1, 1);
    end = totalLines;
  } else if ((match = requested.match(/^(\d+)\s*[-:]\s*(\d+)$/))) {
    start = parseInt(match[1], 10);
    end = parseInt(match[2], 10);
  } else if ((match = requested.match(/^(\d+)$/))) {
    start = parseInt(match[1], 10);
    end = start;
  } else {
    throw new Error(`Invalid lines range: "${requested}". Supported formats: head:N, tail:N, M-N, M:N, N.`);
  }

  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < 1) {
    throw new Error(`Invalid lines range: "${requested}". Line numbers must be positive integers.`);
  }

  if (start > end) {
    throw new Error(`Invalid lines range: "${requested}". Start line must be less than or equal to end line.`);
  }

  const actualStart = totalLines === 0 ? 0 : Math.min(start, totalLines);
  const actualEnd = totalLines === 0 ? 0 : Math.min(end, totalLines);
  const selectedCount = actualStart === 0 || actualEnd < actualStart ? 0 : actualEnd - actualStart + 1;

  return {
    requested,
    start,
    end,
    actualStart,
    actualEnd,
    totalLines,
    selectedCount
  };
}

function applyLineRangeToContent(content, linesSpec) {
  const normalizedContent = String(content).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const allLines = normalizedContent.split('\n');
  const range = parseLineRange(linesSpec, allLines.length);

  if (!range) {
    return {
      content,
      lines: null
    };
  }

  const selectedLines = range.selectedCount > 0
    ? allLines.slice(range.actualStart - 1, range.actualEnd)
    : [];

  return {
    content: selectedLines.join('\n'),
    lines: range
  };
}

async function getUniqueFilePath(filePath) {
  if (!fsSync.existsSync(filePath)) {
    return { newPath: filePath, renamed: false };
  }

  let counter = 1;
  const dir = path.dirname(filePath);
  const ext = path.extname(filePath);
  const baseName = path.basename(filePath, ext);
  let newPath;

  while (true) {
    newPath = path.join(dir, `${baseName}(${counter})${ext}`);
    if (!fsSync.existsSync(newPath)) {
      if (!await isPathAllowed(newPath)) throw new Error('Access denied: generated destination outside allowed directories');
      return { newPath: newPath, renamed: true };
    }
    counter++;
  }
}

function applyDiffLogic(originalContent, diffContent) {
  const helper = createLineEndingHelper(originalContent);
  const diffBlocks = diffContent.split('<<<<<<< SEARCH').slice(1);
  if (diffBlocks.length === 0) {
    throw new Error('Invalid diff format: No SEARCH blocks found.');
  }

  // Per user feedback, only process the first SEARCH block.
  const block = diffBlocks[0];
  const parts = block.split('=======');
  if (parts.length !== 2) {
    throw new Error('Invalid diff format: Missing ======= separator.');
  }

  const searchPart = parts[0];
  const replacePart = parts[1].split('>>>>>>> REPLACE')[0];

  // This logic correctly ignores line numbers and only takes content after '-------'
  const searchContent = searchPart.substring(searchPart.indexOf('-------') + '-------'.length).trim();
  const replaceContent = replacePart.trim();

  const replaceResult = helper.safeReplace(originalContent, searchContent, replaceContent);
  if (!replaceResult.success) {
    throw new Error(`Diff application failed: ${replaceResult.error}. Content not found: "${searchContent}"`);
  }

  return replaceResult.result;
}

/**
 * Detect file encoding from raw buffer.
 * Progressive: BOM detection (zero-dep) → chardet (if installed) → fallback utf-8.
 */
function detectEncoding(buffer) {
  // 1. BOM detection (zero dependency)
  if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
    return { encoding: 'utf-8', bom: true, confidence: 'bom' };
  }
  if (buffer.length >= 2 && buffer[0] === 0xFF && buffer[1] === 0xFE) {
    return { encoding: 'utf-16le', bom: true, confidence: 'bom' };
  }
  if (buffer.length >= 2 && buffer[0] === 0xFE && buffer[1] === 0xFF) {
    return { encoding: 'utf-16be', bom: true, confidence: 'bom' };
  }

  // 2. Try chardet if available (progressive upgrade)
  try {
    const chardet = require('chardet');
    const sample = buffer.slice(0, 4096);
    const detected = chardet.detect(sample);
    return { encoding: detected || 'utf-8', bom: false, confidence: 'chardet' };
  } catch (_e) {
    // chardet not installed — fallback
  }

  // 3. Fallback: assume utf-8
  return { encoding: 'utf-8', bom: false, confidence: 'fallback' };
}

// Normalize user-provided paths (including local file:// URLs) via shared fileKit.paths,
// keeping relative roots, virtual root "/xxx", and KeyedLockQueue lock keys strictly consistent.
function resolveAndNormalizePath(inputPath) {
  const basePath = getConfigValue('BASE_PATH')
    ? path.resolve(getConfigValue('BASE_PATH'))
    : path.resolve(__dirname, '..', '..');
  return fileKit.paths.resolveAndNormalizePath(inputPath, {
    basePath,
    relativeRoot: __dirname,
    virtualRoot: __dirname,
  });
}

function getParameterValue(parameters, ...candidateNames) {
  if (!parameters || typeof parameters !== 'object') {
    return undefined;
  }

  for (const name of candidateNames) {
    if (Object.prototype.hasOwnProperty.call(parameters, name) && parameters[name] !== undefined) {
      return parameters[name];
    }
  }

  const normalizedCandidateNames = candidateNames.map(name => String(name).toLowerCase());
  for (const [key, value] of Object.entries(parameters)) {
    if (value !== undefined && normalizedCandidateNames.includes(key.toLowerCase())) {
      return value;
    }
  }

  return undefined;
}

function getPathParameter(parameters, ...legacyNames) {
  return getParameterValue(parameters, 'path', 'filePath', 'directoryPath', 'searchPath', ...legacyNames);
}

function getSourcePathParameter(parameters) {
  return getParameterValue(parameters, 'source', 'sourcePath');
}

function getDestinationPathParameter(parameters) {
  return getParameterValue(parameters, 'destination', 'destinationPath');
}

/**
 * 单文件异步可重入互斥队列 (Per-File Async Reentrant Mutex Queue)
 * 彻底解决大模型或多 Agent 并发分发针对同一文件的操作导致的竞态条件 (Race Condition)。
 */
class KeyedLockQueue {
  constructor() {
    this.chains = new Map();
    this.als = new AsyncLocalStorage();
  }

  normalizeKey(filePath) {
    if (!filePath || typeof filePath !== 'string') return null;
    try {
      const resolved = resolveAndNormalizePath(filePath);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    } catch (_e) {
      return null;
    }
  }

  async runExclusive(filePaths, task) {
    const rawPaths = Array.isArray(filePaths) ? filePaths : [filePaths];
    const keys = Array.from(new Set(rawPaths.map(p => this.normalizeKey(p)).filter(Boolean)));

    if (keys.length === 0) {
      return await task();
    }

    // 字典序排序，保证多路径加锁顺序一致，彻底杜绝 AB-BA 哲学家死锁
    keys.sort();

    const heldLocks = this.als.getStore() || new Set();

    // 过滤出当前异步调用栈中尚未持有的锁
    const neededKeys = keys.filter(k => !heldLocks.has(k));

    if (neededKeys.length === 0) {
      // 当前上下文已持有所有涉及的锁，安全重入
      return await task();
    }

    // 递归获取所有需要的锁节点
    const acquireChain = async (index, newHeld) => {
      if (index >= neededKeys.length) {
        return await this.als.run(newHeld, task);
      }
      const lockKey = neededKeys[index];
      const prev = this.chains.get(lockKey);

      let release;
      const gate = new Promise(resolve => { release = resolve; });

      const next = (prev ? prev : Promise.resolve())
        .then(async () => {
          newHeld.add(lockKey);
          return await acquireChain(index + 1, newHeld);
        })
        .finally(() => {
          release();
        });

      // 保证异常不打断等待链条
      const safeTail = next.catch(() => {});
      this.chains.set(lockKey, safeTail);

      // 当队列全部执行完毕后自动从 Map 中清理，避免内存泄漏
      safeTail.finally(() => {
        if (this.chains.get(lockKey) === safeTail) {
          this.chains.delete(lockKey);
        }
      });

      return await next;
    };

    return await acquireChain(0, new Set(heldLocks));
  }
}

const fileLockQueue = new KeyedLockQueue();

function extractLockPaths(action, parameters) {
  if (!parameters) return [];
  switch (action) {
    case 'ReadFile':
    case 'WriteFile':
    case 'AppendFile':
    case 'EditFile':
    case 'ApplyDiff':
    case 'UpdateHistory':
    case 'DeleteFile':
    case 'FileInfo': {
      const p = getPathParameter(parameters);
      return p ? [p] : [];
    }
    case 'CopyFile':
    case 'MoveFile':
    case 'RenameFile': {
      const s = getSourcePathParameter(parameters);
      const d = getDestinationPathParameter(parameters);
      const paths = [];
      if (s) paths.push(s);
      if (d) paths.push(d);
      return paths;
    }
    default:
      return [];
  }
}

// Helper function to run validation and attach results
async function runValidationAndAttachResults(result, filePath, fileContent) {
  if (result.success && fileContent) {
    try {
      const validationResults = await validateCode(filePath, fileContent);
      if (validationResults && validationResults.length > 0) {
        result.data.validation = validationResults;
        result.data.message += ' (with validation)';
      }
    } catch (error) {
      debugLog('Code validation failed', { filePath, error: error.message });
      // Validation diagnostics should not make the file operation itself fail.
    }
  }
  return result;
}

// File operation functions
async function webReadFile(fileUrl, lines) {
  try {
    const fileDir = path.join(__dirname, '..', '..', '..', 'AppData', 'file');
    await fs.mkdir(fileDir, { recursive: true }); // Ensure directory exists

    // Extract filename from URL, handling potential query strings
    const url = new URL(fileUrl);
    const fileName = path.basename(url.pathname);
    const localFilePath = path.join(fileDir, fileName);

    debugLog('Downloading file from web', { fileUrl, localFilePath });

    const response = await axios({
      method: 'get',
      url: fileUrl,
      responseType: 'stream'
    });

    const writer = fsSync.createWriteStream(localFilePath);
    response.data.pipe(writer);

    await new Promise((resolve, reject) => {
      writer.on('finish', resolve);
      writer.on('error', reject);
    });

    debugLog('File downloaded successfully. Reading local file.', { localFilePath, lines });
    const result = await readFile(localFilePath, 'utf8', lines);

    if (result.success) {
      result.data.localPath = localFilePath;
      result.data.originalUrl = fileUrl;
      // Prepend a message to reflect the web origin
      if (Array.isArray(result.data.content)) {
        result.data.content.unshift({ type: 'text', text: `已从网络地址读取文件 '${result.data.fileName}' 并保存到本地。` });
      }
    }

    return result;

  } catch (error) {
    debugLog('Error reading web file', { fileUrl, error: error.message });
    return {
      success: false,
      error: `Failed to read or download file from URL: ${error.message}`,
    };
  }
}

async function readFile(filePath, encoding = 'utf8', lines) {
  try {
    filePath = resolveAndNormalizePath(filePath);
    debugLog('Reading file', { filePath, encoding, lines });

    if (!await isPathAllowed(filePath, 'ReadFile')) {
      throw new Error(`Access denied: Path '${filePath}' is not in allowed directories`);
    }

    const stats = await fs.stat(filePath);
    if (stats.size > MAX_FILE_SIZE) {
      throw new Error(
        `File too large: ${formatFileSize(stats.size)} exceeds limit of ${formatFileSize(MAX_FILE_SIZE)}`,
      );
    }

    const extension = path.extname(filePath).toLowerCase();
    let content;
    let isExtracted = false;

    // Read file as buffer for parsers
    const fileBuffer = await fs.readFile(filePath);

    const imageExtensions = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
    const audioExtensions = ['.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a'];
    const videoExtensions = ['.mp4', '.webm', '.mov'];

    if (extension === '.pdf') {
      const pdf = require('pdf-parse');
      const data = await pdf(fileBuffer);
      content = data.text;
      isExtracted = true;
    } else if (extension === '.docx') {
      const mammoth = require('mammoth');
      const { value } = await mammoth.extractRawText({ buffer: fileBuffer });
      content = value;
      isExtracted = true;
    } else if (['.xlsx', '.xls', '.csv'].includes(extension)) {
      const ExcelJS = require('exceljs');
      const workbook = new ExcelJS.Workbook();
      if (extension === '.csv') {
        const worksheet = await workbook.csv.read(new (require('stream').Readable)({
          read() { this.push(fileBuffer); this.push(null); }
        }));
      } else {
        await workbook.xlsx.load(fileBuffer);
      }
      let sheetContent = '';
      workbook.eachSheet((worksheet, sheetId) => {
        sheetContent += `--- Sheet: ${worksheet.name} ---\n`;
        worksheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
          sheetContent += row.values.slice(1).join('\t') + '\n';
        });
      });
      content = sheetContent;
      isExtracted = true;
    } else if (imageExtensions.includes(extension)) {
      const fallbackMime = `image/${extension.slice(1).replace('jpg', 'jpeg')}`;
      const mimeType = fileKit.reader.sniffImageMime(fileBuffer, fallbackMime);
      content = `data:${mimeType};base64,${fileBuffer.toString('base64')}`;
      isExtracted = true;
    } else if (audioExtensions.includes(extension)) {
      const mimeType = `audio/${extension.slice(1).replace('mp3', 'mpeg')}`;
      content = `data:${mimeType};base64,${fileBuffer.toString('base64')}`;
      isExtracted = true;
    } else if (videoExtensions.includes(extension)) {
      const mimeType = `video/${extension.slice(1)}`;
      content = `data:${mimeType};base64,${fileBuffer.toString('base64')}`;
      isExtracted = true;
    } else {
      // Fallback for plain text files
      content = fileBuffer.toString(encoding);
    }

    // Detect encoding for text files (non-extracted, non-binary)
    const isDataContent = typeof content === 'string' && content.startsWith('data:');
    const encodingInfo = (!isExtracted && !isDataContent) ? detectEncoding(fileBuffer) : null;

    const returnData = {
      size: stats.size,
      sizeFormatted: formatFileSize(stats.size),
      lastModified: stats.mtime.toISOString(),
      encoding: isExtracted ? 'utf8' : encoding,
      isExtracted: isExtracted,
      fileName: path.basename(filePath),
      detectedEncoding: encodingInfo
    };

    let headerText = `已读取文件 '${returnData.fileName}' (${returnData.sizeFormatted})。`;

    if (lines !== undefined && lines !== null && lines !== '') {
      const isDataContent = typeof content === 'string' && content.startsWith('data:');
      if (isDataContent) {
        returnData.lines = {
          requested: String(lines),
          skipped: true,
          reason: 'lines is only supported for text content; data: content such as images, audio, and video is returned unchanged.'
        };
        headerText += ` 已请求行范围 '${lines}'，但该文件为 data: 内容，已跳过行切片。`;
      } else {
        const lineResult = applyLineRangeToContent(content, lines);
        content = lineResult.content;
        returnData.lines = lineResult.lines;
        if (lineResult.lines) {
          headerText += ` 行范围: 请求 ${lineResult.lines.requested}，实际 ${lineResult.lines.actualStart}-${lineResult.lines.actualEnd}/${lineResult.lines.totalLines}，选中 ${lineResult.lines.selectedCount} 行。`;
        }
      }
    }

    if (isExtracted && content.startsWith('data:image')) {
      returnData.content = [
        { type: 'text', text: headerText },
        { type: 'image_url', image_url: { url: content } }
      ];
    } else if (isExtracted && (content.startsWith('data:audio') || content.startsWith('data:video'))) {
      returnData.content = [
        { type: 'text', text: headerText },
        { type: 'image_url', image_url: { url: content } }
      ];
    } else {
      // For text-based files
      returnData.content = [
        { type: 'text', text: headerText },
        { type: 'text', text: content }
      ];
    }

    return {
      success: true,
      data: returnData,
    };
  } catch (error) {
    debugLog('Error reading file', { filePath, error: error.message });
    return {
      success: false,
      error: `Failed to read or process file: ${error.message}`,
    };
  }
}

async function writeFile(filePath, content, encoding = 'utf8') {
  try {
    filePath = resolveAndNormalizePath(filePath);
    debugLog('Writing file', { filePath, contentLength: content.length, encoding });

    if (!await isPathAllowed(filePath, 'WriteFile')) {
      throw new Error(`Access denied: Path '${filePath}' is not in allowed directories`);
    }

    if (Buffer.byteLength(content, encoding) > MAX_FILE_SIZE) {
      throw new Error(`Content too large: exceeds limit of ${formatFileSize(MAX_FILE_SIZE)}`);
    }

    const { newPath, renamed } = await getUniqueFilePath(filePath);

    await fs.writeFile(newPath, content, encoding);
    const stats = await fs.stat(newPath);

    const message = renamed
      ? `已存在同名文件 "${path.basename(filePath)}"，已为您创建为 "${path.basename(newPath)}"`
      : '文件写入成功';

    let result = {
      success: true,
      data: {
        message: message,
        path: newPath,
        originalPath: filePath,
        renamed: renamed,
        size: stats.size,
        sizeFormatted: formatFileSize(stats.size),
        lastModified: stats.mtime.toISOString(),
      },
    };

    return await runValidationAndAttachResults(result, newPath, content);
  } catch (error) {
    debugLog('Error writing file', { filePath, error: error.message });
    return {
      success: false,
      error: error.message,
    };
  }
}

async function appendFile(filePath, content, encoding = 'utf8') {
  try {
    filePath = resolveAndNormalizePath(filePath);
    debugLog('Appending to file', { filePath, contentLength: content.length, encoding });

    if (!await isPathAllowed(filePath, 'AppendFile')) {
      throw new Error(`Access denied: Path '${filePath}' is not in allowed directories`);
    }

    // Check total size after append
    let existingSize = 0;
    try {
      const stats = await fs.stat(filePath);
      existingSize = stats.size;
    } catch (e) {
      // File doesn't exist, which is fine
    }

    const newContentSize = Buffer.byteLength(content, encoding);
    if (existingSize + newContentSize > MAX_FILE_SIZE) {
      throw new Error(`File would be too large after append: exceeds limit of ${formatFileSize(MAX_FILE_SIZE)}`);
    }

    await fs.appendFile(filePath, content, encoding);
    const stats = await fs.stat(filePath);

    let result = {
      success: true,
      data: {
        message: 'Content appended successfully',
        size: stats.size,
        sizeFormatted: formatFileSize(stats.size),
        lastModified: stats.mtime.toISOString(),
      },
    };

    // For append, we need to read the whole file to validate
    const updatedContent = await fs.readFile(filePath, encoding);
    return await runValidationAndAttachResults(result, filePath, updatedContent);
  } catch (error) {
    debugLog('Error appending to file', { filePath, error: error.message });
    return {
      success: false,
      error: error.message,
    };
  }
}

async function editFile(filePath, content, encoding = 'utf8') {
  try {
    filePath = resolveAndNormalizePath(filePath);
    debugLog('Editing file', { filePath, contentLength: content.length, encoding });

    if (!await isPathAllowed(filePath, 'EditFile')) {
      throw new Error(`Access denied: Path '${filePath}' is not in allowed directories`);
    }

    // Ensure the file exists before attempting to edit it.
    try {
      const stats = await fs.stat(filePath);
      if (stats.isDirectory()) {
        throw new Error(`Path points to a directory, not a file. Cannot edit.`);
      }
    } catch (e) {
      if (e.code === 'ENOENT') {
        throw new Error(`File not found at '${filePath}'. Use WriteFile to create a new file.`);
      }
      throw e; // Re-throw other errors
    }

    if (Buffer.byteLength(content, encoding) > MAX_FILE_SIZE) {
      throw new Error(`Content too large: exceeds limit of ${formatFileSize(MAX_FILE_SIZE)}`);
    }

    // Preserve original file's line ending style
    let finalContent = content;
    try {
      const originalContent = await fs.readFile(filePath, encoding);
      const helper = createLineEndingHelper(originalContent);
      finalContent = helper.denormalize(helper.normalize(content));
    } catch (_e) {
      // If read fails for any reason, write content as-is
    }

    await fs.writeFile(filePath, finalContent, encoding);
    const stats = await fs.stat(filePath);

    let result = {
      success: true,
      data: {
        message: 'File edited successfully',
        path: filePath,
        size: stats.size,
        sizeFormatted: formatFileSize(stats.size),
        lastModified: stats.mtime.toISOString(),
      },
    };

    return await runValidationAndAttachResults(result, filePath, content);
  } catch (error) {
    debugLog('Error editing file', { filePath, error: error.message });
    return {
      success: false,
      error: error.message,
    };
  }
}

async function listDirectory(dirPath, showHidden = ENABLE_HIDDEN_FILES) {
  try {
    dirPath = resolveAndNormalizePath(dirPath);
    debugLog('Listing directory', { dirPath, showHidden });

    if (!await isPathAllowed(dirPath, 'ListDirectory')) {
      throw new Error(`Access denied: Path '${dirPath}' is not in allowed directories`);
    }

    const items = await fs.readdir(dirPath);
    const result = [];

    for (const item of items.slice(0, MAX_DIRECTORY_ITEMS)) {
      if (!showHidden && item.startsWith('.')) {
        continue;
      }

      const itemPath = path.join(dirPath, item);
      try {
        const stats = await fs.lstat(itemPath);
        if (stats.isSymbolicLink()) continue;
        result.push({
          name: item,
          path: itemPath,
          type: stats.isDirectory() ? 'directory' : 'file',
          size: stats.isFile() ? stats.size : null,
          sizeFormatted: stats.isFile() ? formatFileSize(stats.size) : null,
          lastModified: stats.mtime.toISOString(),
          permissions: stats.mode,
          isHidden: item.startsWith('.'),
        });
      } catch (itemError) {
        debugLog('Error getting item stats', { itemPath, error: itemError.message });
        // Skip items we can't stat
      }
    }

    // Convert result to Markdown table
    let mdTable = `| 文件名称 | 类型 | 大小 | 修改时间 | 隐藏文件 |\n|---|---|---|---|---|\n`;
    for (const item of result) {
      mdTable += `| ${item.name} | ${item.type === 'directory' ? '📁 目录' : '📄 文件'} | ${item.sizeFormatted || '-'} | ${item.lastModified} | ${item.isHidden ? '是' : '否'} |\n`;
    }

    const message = `目录内容: \`${dirPath}\` (${result.length} 个项目${items.length > MAX_DIRECTORY_ITEMS ? '，已截断显示' : ''})`;
    return {
      success: true,
      data: {
        path: dirPath,
        items: result,
        totalItems: result.length,
        truncated: items.length > MAX_DIRECTORY_ITEMS,
        message: message,
        content: [
          { type: 'text', text: `### ${message}\n\n---\n${mdTable}---` }
        ]
      },
    };
  } catch (error) {
    debugLog('Error listing directory', { dirPath, error: error.message });
    return {
      success: false,
      error: error.message,
    };
  }
}

async function getFileInfo(filePath) {
  try {
    filePath = resolveAndNormalizePath(filePath);
    debugLog('Getting file info', { filePath });

    if (!await isPathAllowed(filePath, 'FileInfo')) {
      throw new Error(`Access denied: Path '${filePath}' is not in allowed directories`);
    }

    const stats = await fs.stat(filePath);

    const fileData = {
      path: filePath,
      name: path.basename(filePath),
      directory: path.dirname(filePath),
      extension: path.extname(filePath),
      type: stats.isDirectory() ? 'directory' : 'file',
      size: stats.size,
      sizeFormatted: formatFileSize(stats.size),
      lastModified: stats.mtime.toISOString(),
      lastAccessed: stats.atime.toISOString(),
      created: stats.birthtime.toISOString(),
      permissions: stats.mode,
      isDirectory: stats.isDirectory(),
      isFile: stats.isFile(),
      isSymbolicLink: stats.isSymbolicLink(),
    };

    // Convert to Markdown list
    const mdList = `### 文件详细信息: \`${fileData.name}\`\n
- **完整路径**: \`${fileData.path}\`
- **所在目录**: \`${fileData.directory}\`
- **类型**: ${fileData.isFile ? '📄 文件' : fileData.isDirectory ? '📁 目录' : '🔗 符号链接'}
- **扩展名**: ${fileData.extension || '(无)'}
- **大小**: ${fileData.sizeFormatted} (${fileData.size} 字节)
- **创建时间**: ${fileData.created}
- **修改时间**: ${fileData.lastModified}
- **访问时间**: ${fileData.lastAccessed}
- **权限掩码**: ${fileData.permissions}`;

    return {
      success: true,
      data: {
        ...fileData,
        message: `获取 ${filePath} 的信息成功。`,
        content: [
          { type: 'text', text: mdList }
        ]
      },
    };
  } catch (error) {
    debugLog('Error getting file info', { filePath, error: error.message });
    return {
      success: false,
      error: error.message,
    };
  }
}

async function copyFile(sourcePath, destinationPath) {
  try {
    sourcePath = resolveAndNormalizePath(sourcePath);
    destinationPath = resolveAndNormalizePath(destinationPath);
    debugLog('Copying file', { sourcePath, destinationPath });

    if (!await isPathAllowed(sourcePath, 'CopyFile') || !await isPathAllowed(destinationPath, 'CopyFile')) {
      throw new Error('Access denied: One or both paths are not in allowed directories');
    }

    const stats = await fs.stat(sourcePath);
    if (stats.size > MAX_FILE_SIZE) {
      throw new Error(
        `File too large to copy: ${formatFileSize(stats.size)} exceeds limit of ${formatFileSize(MAX_FILE_SIZE)}`,
      );
    }

    const { newPath, renamed } = await getUniqueFilePath(destinationPath);

    await fs.copyFile(sourcePath, newPath);
    const destStats = await fs.stat(newPath);

    const message = renamed
      ? `已存在同名文件 "${path.basename(destinationPath)}"，已为您复制为 "${path.basename(newPath)}"`
      : '文件复制成功';

    return {
      success: true,
      data: {
        message: message,
        source: sourcePath,
        destination: newPath,
        originalDestination: destinationPath,
        renamed: renamed,
        size: destStats.size,
        sizeFormatted: formatFileSize(destStats.size),
      },
    };
  } catch (error) {
    debugLog('Error copying file', { sourcePath, destinationPath, error: error.message });
    return {
      success: false,
      error: error.message,
    };
  }
}

async function moveFile(sourcePath, destinationPath) {
  try {
    sourcePath = resolveAndNormalizePath(sourcePath);
    destinationPath = resolveAndNormalizePath(destinationPath);
    debugLog('Moving file', { sourcePath, destinationPath });

    if (!await isPathAllowed(sourcePath, 'MoveFile') || !await isPathAllowed(destinationPath, 'MoveFile')) {
      throw new Error('Access denied: One or both paths are not in allowed directories');
    }

    const { newPath, renamed } = await getUniqueFilePath(destinationPath);

    await fs.rename(sourcePath, newPath);
    const stats = await fs.stat(newPath);

    const message = renamed
      ? `移动目标位置已存在同名文件 "${path.basename(destinationPath)}"，已为您移动并重命名为 "${path.basename(newPath)}"`
      : '文件移动成功';

    return {
      success: true,
      data: {
        message: message,
        source: sourcePath,
        destination: newPath,
        originalDestination: destinationPath,
        renamed: renamed,
        size: stats.size,
        sizeFormatted: formatFileSize(stats.size),
      },
    };
  } catch (error) {
    debugLog('Error moving file', { sourcePath, destinationPath, error: error.message });
    return {
      success: false,
      error: error.message,
    };
  }
}

async function renameFile(sourcePath, destinationPath) {
  try {
    sourcePath = resolveAndNormalizePath(sourcePath);
    destinationPath = resolveAndNormalizePath(destinationPath);
    debugLog('Renaming file', { sourcePath, destinationPath });

    if (!await isPathAllowed(sourcePath, 'RenameFile') || !await isPathAllowed(destinationPath, 'RenameFile')) {
      throw new Error('Access denied: One or both paths are not in allowed directories');
    }

    // Check if source file exists
    try {
      await fs.stat(sourcePath);
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new Error(`Source file not found: '${sourcePath}'`);
      }
      throw error;
    }

    // Check if destination file already exists
    if (fsSync.existsSync(destinationPath)) {
      throw new Error(`Destination file already exists: '${destinationPath}'. Please choose a different name.`);
    }

    await fs.rename(sourcePath, destinationPath);
    const stats = await fs.stat(destinationPath);

    return {
      success: true,
      data: {
        message: 'File renamed successfully',
        source: sourcePath,
        destination: destinationPath,
        size: stats.size,
        sizeFormatted: formatFileSize(stats.size),
      },
    };
  } catch (error) {
    debugLog('Error renaming file', { sourcePath, destinationPath, error: error.message });
    return {
      success: false,
      error: error.message,
    };
  }
}

async function deleteFile(filePath) {
  try {
    filePath = resolveAndNormalizePath(filePath);
    debugLog('Deleting file', { filePath });

    if (!await isPathAllowed(filePath, 'DeleteFile')) {
      throw new Error(`Access denied: Path '${filePath}' is not in allowed directories`);
    }

    const stats = await fs.stat(filePath);
    const fileInfo = {
      path: filePath,
      size: stats.size,
      sizeFormatted: formatFileSize(stats.size),
      type: stats.isDirectory() ? 'directory' : 'file',
    };

    // trash is now an ESM-only package, so we must use dynamic import().
    const { default: trash } = await import('trash');
    await trash(filePath);

    return {
      success: true,
      data: {
        message: `${fileInfo.type} moved to trash successfully`,
        deletedItem: fileInfo,
      },
    };
  } catch (error) {
    debugLog('Error deleting file', { filePath, error: error.message });
    return {
      success: false,
      error: error.message,
    };
  }
}

async function createDirectory(dirPath) {
  try {
    dirPath = resolveAndNormalizePath(dirPath);
    debugLog('Creating directory', { dirPath });

    if (!await isPathAllowed(dirPath, 'CreateDirectory')) {
      throw new Error(`Access denied: Path '${dirPath}' is not in allowed directories`);
    }

    await fs.mkdir(dirPath, { recursive: true });
    const stats = await fs.stat(dirPath);

    return {
      success: true,
      data: {
        message: 'Directory created successfully',
        path: dirPath,
        created: stats.birthtime.toISOString(),
      },
    };
  } catch (error) {
    debugLog('Error creating directory', { dirPath, error: error.message });
    return {
      success: false,
      error: error.message,
    };
  }
}

async function searchFiles(searchPath, pattern, options = {}) {
  try {
    searchPath = resolveAndNormalizePath(searchPath);
    debugLog('Searching files', { searchPath, pattern, options });

    if (!await isPathAllowed(searchPath, 'SearchFiles')) {
      throw new Error(`Access denied: Path '${searchPath}' is not in allowed directories`);
    }

    const {
      caseSensitive = false,
      includeHidden = ENABLE_HIDDEN_FILES,
      fileType = 'all', // 'file', 'directory', 'all'
    } = options;

    const globPattern = '**/' + pattern;
    const globOptions = {
      cwd: searchPath,
      absolute: true,
      ignore: { childrenIgnored: entry => entry.isSymbolicLink() },
      dot: includeHidden,
      nocase: !caseSensitive,
      maxDepth: ENABLE_RECURSIVE_OPERATIONS ? undefined : 1,
    };

    const files = glob.sync(globPattern, globOptions).slice(0, MAX_SEARCH_RESULTS);
    const results = [];

    for (const file of files) {
      try {
        if (!fileKit.paths.isPathInside(file, searchPath)) continue;
        const stats = await fs.lstat(file);
        if (stats.isSymbolicLink()) continue;
        const isDirectory = stats.isDirectory();

        if (fileType === 'file' && isDirectory) continue;
        if (fileType === 'directory' && !isDirectory) continue;

        results.push({
          path: file,
          name: path.basename(file),
          directory: path.dirname(file),
          type: isDirectory ? 'directory' : 'file',
          size: isDirectory ? null : stats.size,
          sizeFormatted: isDirectory ? null : formatFileSize(stats.size),
          lastModified: stats.mtime.toISOString(),
          relativePath: path.relative(searchPath, file),
        });
      } catch (statError) {
        debugLog('Error getting stats for search result', { file, error: statError.message });
      }
    }

    let mdTable = `| 相对路径 | 类型 | 大小 | 修改时间 |\n|---|---|---|---|\n`;
    for (const item of results) {
      mdTable += `| ${item.relativePath} | ${item.type === 'directory' ? '📁' : '📄'} | ${item.sizeFormatted || '-'} | ${item.lastModified} |\n`;
    }

    const message = `搜索结果: \`${pattern}\` 在 \`${searchPath}\` 中 (${results.length} 个结果${files.length >= MAX_SEARCH_RESULTS ? '，已截断' : ''})`;
    return {
      success: true,
      data: {
        searchPath: searchPath,
        pattern: pattern,
        results: results,
        totalResults: results.length,
        truncated: files.length >= MAX_SEARCH_RESULTS,
        options: options,
        message: message,
        content: [
          { type: 'text', text: `### ${message}\n\n---\n${mdTable}---` }
        ]
      },
    };
  } catch (error) {
    debugLog('Error searching files', { searchPath, pattern, error: error.message });
    return {
      success: false,
      error: error.message,
    };
  }
}

async function downloadFile(url, downloadDir, customFileName) {
  try {
    // Automatically parse filename from URL
    const parsedUrl = new URL(url);
    const urlFileName = path.basename(parsedUrl.pathname);

    // Determine the actual file name: use customFileName if provided, otherwise use URL-derived name
    const fileName = customFileName ? customFileName : urlFileName;

    // Determine the base directory with priority:
    // 1. Caller-specified downloadDir parameter
    // 2. DEFAULT_DOWNLOAD_DIR from .env configuration
    // 3. Fallback to AppData/file directory
    let baseDir;
    if (downloadDir && downloadDir.trim()) {
      baseDir = resolveAndNormalizePath(downloadDir.trim());
    } else if (DEFAULT_DOWNLOAD_DIR) {
      baseDir = resolveAndNormalizePath(DEFAULT_DOWNLOAD_DIR);
    } else {
      baseDir = path.join(__dirname, '..', '..', '..', 'AppData', 'file');
    }

    const destinationPath = path.join(baseDir, fileName);

    debugLog('Initiating asynchronous file download', { url, destinationPath, downloadDir, customFileName });

    if (!await isPathAllowed(destinationPath, 'WriteFile')) {
      throw new Error(`Access denied: Path '${destinationPath}' is not in allowed directories`);
    }

    // Synchronously ensure the destination directory exists to safely predict the final path
    const destDir = path.dirname(destinationPath);
    fsSync.mkdirSync(destDir, { recursive: true });

    // Determine the final, non-conflicting path before starting the download
    const { newPath, renamed } = await getUniqueFilePath(destinationPath);

    // Fire-and-forget the download process. Do not await.
    axios({
      method: 'get',
      url: url,
      responseType: 'stream'
    }).then(response => {
      const writer = fsSync.createWriteStream(newPath);
      response.data.pipe(writer);

      writer.on('finish', () => {
        debugLog('Background download completed successfully.', { sourceUrl: url, destination: newPath });
      });
      writer.on('error', (err) => {
        debugLog('Background download failed.', { sourceUrl: url, destination: newPath, error: err.message });
        // Attempt to clean up the partially downloaded file
        fs.unlink(newPath).catch(e => debugLog('Failed to clean up partial download.', { path: newPath }));
      });
    }).catch(err => {
      debugLog('Failed to initiate download stream.', { url, error: err.message });
    });

    // Immediately return a success message to the AI
    const message = customFileName
      ? `文件下载任务已在后台启动。使用自定义文件名 "${fileName}"，保存到: ${newPath}`
      : `文件下载任务已在后台启动。将从URL自动解析文件名并保存到: ${newPath}`;
    return {
      success: true,
      data: {
        message: message,
        path: newPath,
        originalPath: destinationPath,
        renamed: renamed,
        sourceUrl: url,
      },
    };

  } catch (error) {
    debugLog('Error initiating file download', { url, error: error.message });
    return {
      success: false,
      error: `Failed to initiate download: ${error.message}`,
    };
  }
}

async function listAllowedDirectories() {
  debugLog('Listing allowed directories content');
  try {
    const allProjects = {};
    const roots = new Map();
    function addRoot(dir, source, alias) {
      const resolved = path.resolve(dir);
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      if (!roots.has(key)) roots.set(key, { path: dir, source, alias });
    }
    for (const dir of ALLOWED_DIRECTORIES) addRoot(dir, dir === CANVAS_DIRECTORY ? 'canvas' : 'env');
    for (const ws of enabledWorkspaces()) {
      if (await withinWorkspace(ws.path, ws.path)) addRoot(ws.path, 'workspace', ws.alias);
    }
    let mdStr = `### 允许访问的目录白名单\n\n`;
    for (const { path: dir, source, alias } of roots.values()) {
      mdStr += `#### \`${dir}\` (${source}${alias ? ': ' + alias : ''})\n`;
      let items;
      try {
        items = await fs.readdir(dir);
      } catch (error) {
        mdStr += `*(不可用：${error.code})*\n\n`;
        continue;
      }
      const subItems = [];
      for (const item of items.slice(0, MAX_DIRECTORY_ITEMS)) {
        try {
          const itemPath = path.join(dir, item);
          const stats = await fs.lstat(itemPath);
          if (stats.isSymbolicLink()) continue;
          subItems.push({
            name: item,
            type: stats.isDirectory() ? 'directory' : 'file',
          });
        } catch (e) {
          // Ignore items that can't be stat'd
        }
      }
      allProjects[dir] = subItems;
      if (subItems.length === 0) {
        mdStr += `*(空目录)*\n\n`;
      } else {
        mdStr += `---\n| 名称 | 类型 |\n|---|---|\n`;
        for (const item of subItems) {
          mdStr += `| ${item.name} | ${item.type === 'directory' ? '📁 目录' : '📄 文件'} |\n`;
        }
        mdStr += `---\n\n`;
      }
    }

    return {
      success: true,
      data: {
        allowedRoots: allProjects,
        roots: Array.from(roots.values()),
        message: '获取允许访问的目录列表成功',
        content: [
          { type: 'text', text: mdStr }
        ]
      }
    };
  } catch (error) {
    debugLog('Error listing allowed directories', { error: error.message });
    return { success: false, error: error.message };
  }
}

async function createCanvas(fileName, content, encoding = 'utf8') {
  try {
    debugLog('Creating canvas file', { fileName });

    // Ensure the canvas directory exists before writing to it.
    await fs.mkdir(CANVAS_DIRECTORY, { recursive: true });

    const filePath = path.join(CANVAS_DIRECTORY, fileName);

    // Use the existing writeFile function which handles unique filenames and permissions
    const writeResult = await writeFile(filePath, content, encoding);

    if (!writeResult.success) {
      throw new Error(`Failed to write file: ${writeResult.error}`);
    }

    // This is the special object that will be caught by VCPDistributedServer.js
    return {
      success: true,
      data: {
        // This is a special action key that VCPDistributedServer will look for
        _specialAction: 'create_canvas',
        // Payload for the main process handler
        payload: {
          filePath: writeResult.data.path,
        },
        // This message is for the AI
        message: `Canvas file '${path.basename(writeResult.data.path)}' created successfully. The user has been notified to view it.`
      }
    };

  } catch (error) {
    debugLog('Error creating canvas file', { fileName, error: error.message });
    return {
      success: false,
      error: error.message,
    };
  }
}

async function editCanvas(target, replacement, encoding = 'utf8') {
  try {
    if (typeof target !== 'string' || target.length === 0) {
      throw new Error('EditCanvas requires a non-empty "target" string.');
    }
    if (typeof replacement !== 'string') {
      throw new Error('EditCanvas requires a "replace" string.');
    }
    if (Buffer.byteLength(target, encoding) > MAX_FILE_SIZE
      || Buffer.byteLength(replacement, encoding) > MAX_FILE_SIZE) {
      throw new Error(`Canvas edit proposal exceeds the limit of ${formatFileSize(MAX_FILE_SIZE)}.`);
    }

    return {
      success: true,
      data: {
        _specialAction: 'edit_canvas',
        payload: {
          target,
          replace: replacement,
          encoding,
        },
        message: 'Canvas edit proposal submitted. Waiting for the user to review and approve or reject it.'
      }
    };
  } catch (error) {
    debugLog('Error creating canvas edit proposal', { error: error.message });
    return {
      success: false,
      error: error.message,
    };
  }
}

async function updateHistory(filePath, searchString, replaceString, encoding = 'utf8') {
  try {
    filePath = resolveAndNormalizePath(filePath);
    debugLog('Updating history file', { filePath, searchString, replaceString });

    if (!await isPathAllowed(filePath, 'UpdateHistory')) {
      throw new Error(`Access denied: Path '${filePath}' is not in allowed directories`);
    }

    // 1. Read the file content
    const fileContent = await fs.readFile(filePath, encoding);

    // 2. Parse the JSON content
    const history = JSON.parse(fileContent);

    if (!Array.isArray(history)) {
      throw new Error('Invalid history format: root is not an array.');
    }

    let updateApplied = false;

    // 3. Iterate through the history to find and replace the content
    for (let i = 0; i < history.length; i++) {
      const entry = history[i];
      if (entry.role === 'assistant' && typeof entry.content === 'string') {
        const helper = createLineEndingHelper(entry.content);
        if (helper.includes(entry.content, searchString)) {
          const replaceResult = helper.safeReplace(entry.content, searchString, replaceString);
          if (replaceResult.success) {
            entry.content = replaceResult.result;
            updateApplied = true;
            debugLog(`Found and replaced content in message at index ${i}.`);
            break; // Stop after the first successful replacement
          }
        }
      }
    }

    if (!updateApplied) {
      throw new Error(`Content to replace was not found in any assistant message. Search string: "${searchString}"`);
    }

    // 4. Stringify the modified history and write it back to the file
    const updatedContent = JSON.stringify(history, null, 2); // Pretty print JSON
    await fs.writeFile(filePath, updatedContent, encoding);

    return {
      success: true,
      data: {
        message: 'History file updated successfully.',
        path: filePath,
      },
    };

  } catch (error) {
    debugLog('Error updating history file', { filePath, error: error.message });
    return {
      success: false,
      error: `Failed to update history: ${error.message}`,
    };
  }
}

async function applyDiff(parameters) {
  try {
    const filePath = getPathParameter(parameters);
    const diffContent = getParameterValue(parameters, 'diffContent');
    // Official mutation parameter names are target/replace. Keep the legacy
    // searchString/replaceString aliases for backwards compatibility.
    // getParameterValue() also makes both naming styles case-insensitive.
    const target = getParameterValue(parameters, 'target', 'searchString');
    const replacement = getParameterValue(parameters, 'replace', 'replaceString');
    const encoding = getParameterValue(parameters, 'encoding') || 'utf8';

    // Read raw file content directly instead of going through readFile(),
    // because readFile() returns display-oriented multimodal content with headers.
    // Matching against those wrappers can make otherwise-valid diffs fail.
    const resolvedPath = resolveAndNormalizePath(filePath);

    if (!await isPathAllowed(resolvedPath, 'ApplyDiff')) {
      throw new Error(`Access denied: Path '${resolvedPath}' is not in allowed directories`);
    }

    const stats = await fs.stat(resolvedPath);
    if (stats.isDirectory()) {
      throw new Error('Cannot apply diff to a directory.');
    }
    if (stats.size > MAX_FILE_SIZE) {
      throw new Error(`File too large: ${formatFileSize(stats.size)} exceeds limit of ${formatFileSize(MAX_FILE_SIZE)}`);
    }

    const originalContent = await fs.readFile(resolvedPath, encoding);
    const helper = createLineEndingHelper(originalContent);

    debugLog('ApplyDiff line ending', {
      hasCRLF: helper.hasCRLF,
      lineEnding: helper.lineEnding
    });

    let newContent;

    if (diffContent) {
      const normOriginal = helper.normalize(originalContent);
      const normDiff = helper.normalize(diffContent);
      const normResult = applyDiffLogic(normOriginal, normDiff);

      newContent = helper.denormalize(normResult);
    } else if (target !== undefined && replacement !== undefined) {
      const replaceResult = helper.safeReplace(originalContent, target, replacement);
      if (!replaceResult.success) {
        throw new Error(
          `Diff application failed: target not found after CRLF normalization. ` +
          `Target: "${String(target).substring(0, 80)}..."`
        );
      }

      newContent = replaceResult.result;
      debugLog('ApplyDiff CRLF-safe replacement applied', {
        originalLength: originalContent.length,
        newLength: newContent.length
      });
    } else {
      throw new Error('ApplyDiff requires either "diffContent" or both "target" and "replace" parameters (legacy "searchString"/"replaceString" are also supported).');
    }

    const editResult = await editFile(resolvedPath, newContent, encoding);
    if (editResult.success) {
      editResult.data.message = '文件编辑成功';
      if (DEBUG_MODE) {
        editResult.data.crlfInfo = helper.getDebugInfo();
      }
    }

    // editFile() 内部已执行过一次校验，这里不再重复校验，避免结果重复附加。
    return editResult;
  } catch (error) {
    debugLog('Error in applyDiff', { error: error.message });
    return { success: false, error: `Failed to apply diff: ${error.message}` };
  }
}

// Batch processing for legacy format with robust content and action aggregation
async function processBatchRequest(request) {
  debugLog('Processing legacy batch request with robust aggregation', { request });

  const aggregatedContent = [];
  const summaryMessages = [];
  let i = 1;
  let successCount = 0;
  let failureCount = 0;

  while (request[`command${i}`]) {
    const command = request[`command${i}`];
    const parameters = {};
    Object.keys(request).forEach(key => {
      if (key.endsWith(i.toString()) && key !== `command${i}`) {
        const paramName = key.slice(0, -i.toString().length);
        parameters[paramName] = request[key];
      }
    });

    let result;
    try {
      switch (command) {
        case 'ReadFile':
        case 'WebReadFile':
          const filePath = getPathParameter(parameters, 'url') || getParameterValue(parameters, 'url');
          result = command === 'ReadFile' ? await readFile(filePath, parameters.encoding, parameters.lines) : await webReadFile(filePath, parameters.lines);
          if (result.success) {
            // Add a text header for the file content
            aggregatedContent.push({ type: 'text', text: `--- Content of ${result.data.fileName || filePath} ---` });
            if (Array.isArray(result.data.content)) {
              aggregatedContent.push(...result.data.content);
            } else if (typeof result.data.content === 'string') {
              aggregatedContent.push({ type: 'text', text: result.data.content });
            }
          }
          break;
        case 'WriteFile':
          result = await writeFile(getPathParameter(parameters), parameters.content, parameters.encoding);
          break;
        case 'AppendFile':
          result = await appendFile(getPathParameter(parameters), parameters.content, parameters.encoding);
          break;
        case 'EditFile':
          result = await editFile(getPathParameter(parameters), parameters.content, parameters.encoding);
          break;
        case 'ListDirectory':
          result = await listDirectory(getPathParameter(parameters), parameters.showHidden);
          if (result.success && result.data.content) {
            aggregatedContent.push({ type: 'text', text: `--- Directory listing of ${parameters.directoryPath} ---` });
            aggregatedContent.push(...result.data.content);
          }
          break;
        case 'FileInfo':
          result = await getFileInfo(getPathParameter(parameters));
          if (result.success && result.data.content) {
            aggregatedContent.push({ type: 'text', text: `--- File info of ${parameters.filePath} ---` });
            aggregatedContent.push(...result.data.content);
          }
          break;
        case 'CopyFile':
          result = await copyFile(getSourcePathParameter(parameters), getDestinationPathParameter(parameters));
          break;
        case 'MoveFile':
          result = await moveFile(getSourcePathParameter(parameters), getDestinationPathParameter(parameters));
          break;
        case 'RenameFile':
          result = await renameFile(getSourcePathParameter(parameters), getDestinationPathParameter(parameters));
          break;
        case 'DeleteFile':
          result = await deleteFile(getPathParameter(parameters));
          break;
        case 'CreateDirectory':
          result = await createDirectory(getPathParameter(parameters));
          break;
        case 'SearchFiles':
          result = await searchFiles(getPathParameter(parameters), parameters.pattern, parameters.options);
          if (result.success && result.data.content) {
            aggregatedContent.push({ type: 'text', text: `--- Search results for "${parameters.pattern}" in ${parameters.searchPath} ---` });
            aggregatedContent.push(...result.data.content);
          }
          break;
        case 'DownloadFile':
          result = await downloadFile(parameters.url, parameters.downloadDir, parameters.fileName);
          break;
        case 'CreateCanvas':
          result = await createCanvas(parameters.fileName, parameters.content, parameters.encoding);
          break;
        case 'EditCanvas':
          result = await editCanvas(
            getParameterValue(parameters, 'target'),
            getParameterValue(parameters, 'replace'),
            getParameterValue(parameters, 'encoding') || 'utf8'
          );
          break;
        case 'UpdateHistory':
          result = await updateHistory(
            getPathParameter(parameters),
            getParameterValue(parameters, 'target', 'searchString'),
            getParameterValue(parameters, 'replace', 'replaceString'),
            getParameterValue(parameters, 'encoding')
          );
          break;
        case 'ApplyDiff':
          result = await applyDiff(parameters);
          break;
        case 'ListAllowedDirectories':
          result = await listAllowedDirectories();
          if (result.success && result.data.content) {
            aggregatedContent.push({ type: 'text', text: `--- Allowed Directories ---` });
            aggregatedContent.push(...result.data.content);
          }
          break;
        default:
          result = { success: false, error: `Unsupported batch command: ${command}` };
      }
    } catch (error) {
      result = { success: false, error: error.message };
    }

    if (result.success) {
      successCount++;
      // For non-read operations, generate a summary message instead of pushing to content
      const contentCommands = ['ReadFile', 'WebReadFile', 'ListDirectory', 'FileInfo', 'SearchFiles', 'ListAllowedDirectories'];
      if (!contentCommands.includes(command)) {
        summaryMessages.push(result.data.message);
      }
    } else {
      failureCount++;
      // Add error messages to the summary as well
      summaryMessages.push(`Error executing ${command}: ${result.error}`);
    }
    i++;
  }

  // Prepend summary of all non-read operations to the aggregated content
  if (summaryMessages.length > 0) {
    const summaryText = `Batch Operations Summary:\n- ${summaryMessages.join('\n- ')}`;
    aggregatedContent.unshift({ type: 'text', text: summaryText });
  }

  // If there's any content (from reads or summaries), return the aggregated multimodal response.
  if (aggregatedContent.length > 0) {
    return {
      success: true,
      data: {
        message: `Batch processing complete. Succeeded: ${successCount}, Failed: ${failureCount}.`,
        content: aggregatedContent,
      },
    };
  }

  // Fallback for batches with no read operations and no successful write operations
  return {
    success: true,
    data: {
      message: `Batch processing complete. Succeeded: ${successCount}, Failed: ${failureCount}.`,
      details: summaryMessages.join('\n'),
    },
  };
}

// Main execution function
async function processRequest(request) {
  // Legacy batch request detection
  if (request.command1) {
    return await processBatchRequest(request);
  }

  // Standard VCP request processing
  const { command, ...parameters } = request;
  const action = command;

  const targetPaths = extractLockPaths(action, parameters);

  return await fileLockQueue.runExclusive(targetPaths, async () => {
    debugLog('Processing request', { action, parameters });

    switch (action) {
    case 'ListAllowedDirectories':
      return await listAllowedDirectories();
    case 'ReadFile':
      return await readFile(getPathParameter(parameters), parameters.encoding, parameters.lines);
    case 'WebReadFile':
      return await webReadFile(getParameterValue(parameters, 'url') || getPathParameter(parameters), parameters.lines);
    case 'WriteFile':
      return await writeFile(getPathParameter(parameters), parameters.content, parameters.encoding);
    case 'AppendFile':
      return await appendFile(getPathParameter(parameters), parameters.content, parameters.encoding);
    case 'EditFile':
      return await editFile(getPathParameter(parameters), parameters.content, parameters.encoding);
    case 'ListDirectory':
      return await listDirectory(getPathParameter(parameters), parameters.showHidden);
    case 'FileInfo':
      return await getFileInfo(getPathParameter(parameters));
    case 'CopyFile':
      return await copyFile(getSourcePathParameter(parameters), getDestinationPathParameter(parameters));
    case 'MoveFile':
      return await moveFile(getSourcePathParameter(parameters), getDestinationPathParameter(parameters));
    case 'RenameFile':
      return await renameFile(getSourcePathParameter(parameters), getDestinationPathParameter(parameters));
    case 'DeleteFile':
      return await deleteFile(getPathParameter(parameters));
    case 'CreateDirectory':
      return await createDirectory(getPathParameter(parameters));
    case 'SearchFiles':
      return await searchFiles(getPathParameter(parameters), parameters.pattern, parameters.options);
    case 'DownloadFile':
      return await downloadFile(parameters.url, parameters.downloadDir, parameters.fileName);
    case 'CreateCanvas':
      return await createCanvas(parameters.fileName, parameters.content, parameters.encoding);
    case 'EditCanvas':
      return await editCanvas(
        getParameterValue(parameters, 'target'),
        getParameterValue(parameters, 'replace'),
        getParameterValue(parameters, 'encoding') || 'utf8'
      );
    case 'UpdateHistory':
      return await updateHistory(
        getPathParameter(parameters),
        getParameterValue(parameters, 'target', 'searchString'),
        getParameterValue(parameters, 'replace', 'replaceString'),
        getParameterValue(parameters, 'encoding')
      );
    case 'ApplyDiff':
      return await applyDiff(parameters);
    default:
      return {
        success: false,
        error: `Unknown action: ${action}`,
      };
    }
  });
}

// Convert internal response format to VCP protocol format
function convertToVCPFormat(response) {
  if (response.success) {
    const data = response.data || {};

    // Special action handling
    if (data._specialAction) {
      debugLog('Converting response with special action', {
        action: data._specialAction,
        payload: data.payload
      });

      return {
        status: 'success',
        _specialAction: data._specialAction,
        payload: data.payload,
        result: {
          content: [{ type: 'text', text: data.message || 'Operation completed successfully' }],
          details: data.payload
        },
      };
    }

    let contentArray = [];

    // 1. Handle content if present
    if (data.content) {
      if (Array.isArray(data.content)) {
        contentArray.push(...data.content);
      } else {
        contentArray.push({ type: 'text', text: data.content });
      }
    }

    // 2. Handle message if present
    if (data.message) {
      // Check if message is already represented in content
      const alreadyHasMessage = contentArray.some(part => part.type === 'text' && part.text.includes(data.message));
      if (!alreadyHasMessage) {
        contentArray.unshift({ type: 'text', text: data.message });
      }
    }

    // 3. Handle details/items/results if content is still empty
    if (contentArray.length === 0) {
      if (data.items) {
        // If items somehow slipped through without content wrapper
        contentArray.push({ type: 'text', text: `### 发现的项目 (${data.totalItems || data.items.length}):\n${data.items.map(i => `- ${i.name} (${i.type})`).join('\n')}` });
      } else if (data.results) {
        contentArray.push({ type: 'text', text: `### 搜索结果 (${data.totalResults || data.results.length}):\n${data.results.map(r => `- ${r.relativePath}`).join('\n')}` });
      } else if (data.details) {
        contentArray.push({ type: 'text', text: typeof data.details === 'string' ? data.details : JSON.stringify(data.details, null, 2) });
      }
    }

    // 4. Add validation results if present
    if (data.validation && Array.isArray(data.validation)) {
      contentArray.push({ type: 'text', text: `### 代码验证结果:\n${data.validation.map(v => `- [行 ${v.line || '?'}:列 ${v.column || '?'}] **${v.ruleId || '错误'}**: ${v.message}`).join('\n')}` });
    }

    // 5. Fallback for other structured data
    if (contentArray.length === 0) {
      const { content, message, details, validation, _specialAction, payload, items, results, ...rest } = data;
      let mdDetails = '';
      if (Object.keys(rest).length > 0) {
        mdDetails = '\n\n**详细信息:**\n' + Object.keys(rest).map(k => `- **${k}**: ${rest[k]}`).join('\n');
      }
      contentArray.push({ type: 'text', text: (data.message || '操作成功完成') + mdDetails });
    }

    // 避免 data.content（如多模态图片 Base64）在 result.content 与 result.details.content 中双份重复造成 200% 载荷膨胀
    let sanitizedDetails = data;
    if (data && typeof data === 'object' && !Array.isArray(data) && Object.prototype.hasOwnProperty.call(data, 'content')) {
      sanitizedDetails = { ...data };
      delete sanitizedDetails.content;
    }

    return {
      status: 'success',
      result: {
        content: contentArray,
        details: sanitizedDetails
      },
    };
  } else {
    return {
      status: 'error',
      error: response.error || 'Unknown error occurred',
    };
  }
}

/**
 * hybridservice direct 协议接口：服务初始化
 */
async function initialize(context = {}) {
  const inherit = getConfigValue('INHERIT_WORKSPACE_DIRECTORIES') ?? context.config?.INHERIT_WORKSPACE_DIRECTORIES ?? true;
  workspaceService = String(inherit).trim().toLowerCase() === 'true' ? context.services?.workspaceService : null;
  debugLog('FileOperator hybridservice initialized', {
    hasServices: Boolean(context.services),
    projectBasePath: context.projectBasePath
  });
}

/**
 * hybridservice direct 协议接口：直接处理工具调用，常驻内存无需 spawn
 */
async function processToolCall(toolArgs, executionContext = {}) {
  let request = toolArgs;
  if (typeof request === 'string') {
    try {
      request = JSON.parse(request);
    } catch (e) {
      throw new Error(`Invalid request format: ${e.message}`);
    }
  }
  if (!request || typeof request !== 'object') {
    throw new Error('Invalid request: expected an object or JSON string');
  }

  const response = await processRequest(request);
  const vcpResponse = convertToVCPFormat(response);

  if (vcpResponse.status === 'success') {
    const finalResult = vcpResponse.result || {};
    if (vcpResponse._specialAction) {
      finalResult._specialAction = vcpResponse._specialAction;
      finalResult.payload = vcpResponse.payload;
    }
    return finalResult;
  } else {
    throw new Error(vcpResponse.error || response.error || 'Unknown error occurred in FileOperator');
  }
}

// 仅在作为独立脚本直接执行时监听 stdio（保持 CLI 兼容性）
if (require.main === module) {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async data => {
    try {
      const lines = data.toString().trim().split('\n');

      for (const line of lines) {
        if (!line.trim()) continue;

        const request = JSON.parse(line);
        const response = await processRequest(request);

        const vcpResponse = convertToVCPFormat(response);
        console.log(JSON.stringify(vcpResponse));
      }
    } catch (error) {
      const errorResponse = {
        status: 'error',
        error: `Invalid request format: ${error.message}`,
      };
      console.log(JSON.stringify(errorResponse));
    }
  });

  process.on('SIGTERM', () => {
    debugLog('Received SIGTERM, shutting down gracefully');
    process.exit(0);
  });

  process.on('SIGINT', () => {
    debugLog('Received SIGINT, shutting down gracefully');
    process.exit(0);
  });

  debugLog('FileOperator plugin started and listening for requests');
}

module.exports = {
  initialize,
  processToolCall,
  processRequest,
  convertToVCPFormat,
  fileLockQueue,
  readFile,
  writeFile,
  appendFile,
  editFile,
  listDirectory,
  getFileInfo,
  copyFile,
  moveFile,
  renameFile,
  deleteFile,
  createDirectory,
  searchFiles,
  downloadFile,
  createCanvas,
  editCanvas,
  updateHistory,
  applyDiff,
  listAllowedDirectories,
};
