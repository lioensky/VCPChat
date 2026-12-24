/** 增量解析出错、本条回复改用全文扫描时的唯一一条警告。错误文本可能带正文，只记类型和位置。 */
export function warnStreamFactsFallback(where, error) {
    const at = String(error?.stack ?? '').split('\n').filter(line => /^\s+at /.test(line)).slice(0, 3).map(line => line.trim());
    console.warn(`[StreamFacts] ${where}增量解析出错，本条回复改用全文扫描: ${error?.name || 'Error'}`, at.join(' | '));
}
