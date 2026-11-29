import '../../Flowlockmodules/flowlock-protocol.js';
import { Marked } from '../../node_modules/marked/lib/marked.esm.js';
import { applyMarkdownPolicy } from './markdownPolicy.js';
import { createRenderTemplateCompiler, extractTopicRiverQuote, renderTopicRiverQuote } from './renderTemplateCompiler.js';
import { createContentProcessor } from './contentProcessor.js';
import { createEmoticonUrlFixer } from './emoticonUrlFixer.js';
import { splitToolBatchDomains } from './toolBatchDomains.js';
import { collectClosedToolResultRanges } from './toolResultRegions.js';
import { prepare, layout, clearCache } from './pretext.esm.js';

// This is the standard production parser, not a substitute for custom parsers.
export async function compileRenderJob(job) {
    const tools = [];
    const processor = createContentProcessor();
    const fixer = createEmoticonUrlFixer();
    await fixer.initialize({ getEmoticonLibrary: async () => job.emoticons || [] });
    const compiler = createRenderTemplateCompiler({
        mainRendererReferences: {
            markedInstance: applyMarkdownPolicy(new Marked(job.markdown)),
            globalSettingsRef: { get: () => job.settings || {} },
            flowlockProtocol: job.flowlock ? globalThis.flowlockProtocol : null,
        },
        contentProcessor: processor,
        registerLazyTool(entry) {
            const id = `template-${tools.length}-${compiler.hashStringFNV1a(entry.raw)}`;
            tools.push({ id, ...entry });
            return id;
        },
        fixEmoticonUrlsInMarkdown(text) {
            return text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g,
                (_match, alt, url) => `![${alt}](${fixer.fixEmoticonUrl(url)})`)
                .replace(/<img([^>]*?)src=["']([^"']+)["']([^>]*?)>/gi,
                    (_match, before, url, after) => `<img${before}src="${fixer.fixEmoticonUrl(url)}"${after}>`);
        },
    });
    function compileText(text) {
        let ordinal = 0;
        const quote = (job.role || 'assistant') === 'assistant' ? extractTopicRiverQuote(text) : null;
        const domains = splitToolBatchDomains(quote?.source ?? text);
        const parts = domains.map(domain => {
            const html = compiler.renderMarkdownToHtmlUncached(domain.source, {
                settings: job.settings, messageRole: job.role, depth: job.depth,
                batchDomain: true, resultOrdinal: ordinal,
            });
            ordinal += collectClosedToolResultRanges(domain.source).length;
            return html;
        });
        if (quote) parts.push(renderTopicRiverQuote(quote.rows));
        return { parts, isolatedDomains: parts.length > 1, quote };
    }
    if (job.hosted) {
        // The same bounded text payload carries only prepared prose/receipt slots.
        // Null slots represent host-owned FC cards; tool arguments stay on the host.
        const slots = JSON.parse(job.text).map(text => {
            if (text === null) return null;
            const { parts, isolatedDomains } = compileText(text);
            return { parts, isolatedDomains };
        });
        return { slots, tools };
    }
    const { parts, isolatedDomains, quote } = compileText(job.text);
    let estimatedHeight = null;
    if (!quote && job.measure && !/[<`~$\\]|!\[|\[\[|<<<|\|/.test(job.text)) {
        try {
            const { font, width, lineHeight } = job.measure;
            if (width > 0 && lineHeight > 0) {
                estimatedHeight = layout(prepare(job.text, font), width, lineHeight).height;
            }
        } catch { /* OffscreenCanvas/fonts are optional; never an exact DOM height. */ }
        finally { clearCache(); }
    }
    return { parts, tools, isolatedDomains, estimatedHeight };
}