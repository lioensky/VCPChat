import { createEmoticonUrlFixer } from './renderer/emoticonUrlFixer.js';
import { createDocumentContentSurface } from './renderer/documentContentSurface.js';
import { applyChatFontVariables } from './shared/chatFontPresets.js';
import { domToCanvas, domToBlob } from '../vendor/modern-screenshot.js';
import { reconcileEditedAssistantSegments } from './chat/hostedToolHistory.js';

const emoticonFixer = createEmoticonUrlFixer();

document.addEventListener('DOMContentLoaded', async () => {
    const viewerAPI = window.utilityAPI || window.electronAPI;

    // --- Start: Emoticon URL Fixer (Module) ---
    // The main logic is now imported from emoticonUrlFixer.js
    async function fixEmoticonImagesInContainer(container) {
        // Ensure the fixer is initialized before trying to fix URLs.
        // The initialize function is idempotent and returns a promise.
        if (viewerAPI) {
            await emoticonFixer.initialize(viewerAPI);
        }

        const images = container.querySelectorAll('img');
        images.forEach(img => {
            const originalSrc = img.getAttribute('src');
            if (originalSrc) {
                const fixedSrc = emoticonFixer.fixEmoticonUrl(originalSrc);
                if (originalSrc !== fixedSrc) {
                    img.src = fixedSrc;
                }
            }
        });
    }
    // --- End: Emoticon URL Fixer (Module) ---

    // Initialization is now handled on-demand inside fixEmoticonImagesInContainer.

    let originalRawContent = ''; // To store the raw, un-rendered content
    let assistantSegments;


    // --- Theme Management ---
    function applyTheme(theme) {
        const currentTheme = theme === 'light' ? 'light' : 'dark';

        /*
         * 保留阅读器原有的 light-theme 类，同时同步主消息渲染器使用的
         * data-vcp-theme 契约。工具块、工具结果和日记组件由此直接复用
         * messageRenderer.css 的同一套深浅主题样式，不再维护分叉皮肤。
         */
        document.body.classList.toggle('light-theme', currentTheme === 'light');
        document.body.dataset.vcpTheme = currentTheme;

        const highlightThemeStyle = document.getElementById('highlight-theme-style');
        if (highlightThemeStyle) {
            highlightThemeStyle.href = currentTheme === 'light'
                ? "../vendor/atom-one-light.min.css"
                : "../vendor/atom-one-dark.min.css";
        }
    }

    const params = new URLSearchParams(window.location.search);
    const isEmbedded = params.get('embedded') === '1';
    if (isEmbedded) {
        document.documentElement.classList.add('embedded-mode');
    }
    const initialTheme = params.get('theme') || 'dark';
    applyTheme(initialTheme);
    console.log(`[TextViewer] Initial theme set from URL: ${initialTheme}`);

    function applyViewerSettingsPayload(settings) {
        if (!settings || settings.error || typeof settings !== 'object') return;
        const profile = settings.appearanceProfile && typeof settings.appearanceProfile === 'object'
            ? { ...settings.appearanceProfile }
            : {};
        if (!profile.fontScale && settings.fontScale) {
            profile.fontScale = settings.fontScale;
        }
        window.VCPAppearance?.apply?.(profile, { uiMode: 'next', source: 'viewer-settings' });
        const appliedFonts = applyChatFontVariables(document.documentElement.style, settings);
        if (appliedFonts && window.pretextBridge && typeof window.pretextBridge.setChatFonts === 'function') {
            window.pretextBridge.setChatFonts(appliedFonts.chatFontFamily, appliedFonts.chatCodeFontFamily);
        }
    }

    async function applyViewerSettings() {
        try {
            if (typeof viewerAPI?.loadSettings !== 'function') return;
            const settings = await viewerAPI.loadSettings();
            applyViewerSettingsPayload(settings);
        } catch (err) {
            console.warn('[TextViewer] Failed to sync global settings:', err);
        }
    }
    const settingsReady = applyViewerSettings();

    if (viewerAPI) {
        viewerAPI.onThemeUpdated(applyTheme);
    } else {
        console.log('[TextViewer] viewer API not found. Theme updates will not be received.');
    }

    // Pele 无需初始化；图表在 enhanceRenderedContent 中同步、逐张渲染。

    if (window.marked) {

        marked.setOptions({
            gfm: true,
            tables: true,
            breaks: false,
            pedantic: false,
            sanitize: false,
            smartLists: true,
            smartypants: false
        });
    }

    // --- Dual-Mode Python Execution ---
    let pyodide = null;
    let isPyodideLoading = false;

    async function initializePyodide(statusElement) {
        if (pyodide) return pyodide;
        if (isPyodideLoading) {
            statusElement.textContent = 'Pyodide is already loading, please wait...';
            return null;
        }
        isPyodideLoading = true;
        try {
            statusElement.textContent = 'Loading Pyodide script...';
            if (!window.loadPyodide) {
                const script = document.createElement('script');
                script.src = '../vendor/pyodide.js';
                document.head.appendChild(script);
                await new Promise((resolve, reject) => {
                    script.onload = resolve;
                    script.onerror = reject;
                });
            }
            statusElement.textContent = 'Initializing Pyodide core... (this may take a moment)';
            pyodide = await window.loadPyodide({
                indexURL: "https://cdn.jsdelivr.net/pyodide/v0.25.1/full/"
            });
            console.log("Pyodide initialized successfully.");
            return pyodide;
        } catch (error) {
            console.error("Pyodide initialization failed:", error);
            statusElement.textContent = `Pyodide initialization failed: ${error}`;
            return null;
        } finally {
            isPyodideLoading = false;
        }
    }


    // --- Start: Python Executors as requested ---

    function displayPythonResult(outputContainer, result) {
        const trimmedResult = result.trim();
        // A simple check for HTML content. It looks for a string that starts with a tag.
        const isHtml = /^<[a-z][\s\S]*>/i.test(trimmedResult);
        if (isHtml) {
            outputContainer.innerHTML = trimmedResult;
        } else {
            outputContainer.textContent = trimmedResult || 'Execution finished with no output.';
        }
    }

    async function py_safe_executor(code, outputContainer) {
        outputContainer.textContent = 'Preparing Python sandbox environment...';
        const pyodideInstance = await initializePyodide(outputContainer);
        if (!pyodideInstance) return;

        try {
            // First, handle packages specified in comments
            const packageRegex = /^#\s*requires:\s*([a-zA-Z0-9_,\s-]+)/gm;
            const packages = new Set();
            let match;
            while ((match = packageRegex.exec(code)) !== null) {
                match[1].split(',').forEach(p => {
                    const pkg = p.trim();
                    if (pkg) packages.add(pkg);
                });
            }

            if (packages.size > 0) {
                const packageList = Array.from(packages);
                outputContainer.textContent = `Loading required packages: ${packageList.join(', ')}...`;
                await pyodideInstance.loadPackage(packageList);
                outputContainer.textContent = 'Packages loaded. Executing code...';
            } else {
                outputContainer.textContent = 'Executing code in sandbox...';
            }

            let stdout = '';
            let stderr = '';
            pyodideInstance.setStdout({ batched: (s) => { stdout += s + '\n'; } });
            pyodideInstance.setStderr({ batched: (s) => { stderr += s + '\n'; } });
            
            await pyodideInstance.runPythonAsync(code);

            let result = '';
            if (stdout) result += stdout;
            if (stderr) result += `\n--- ERRORS ---\n${stderr}`;
            
            displayPythonResult(outputContainer, result);

        } catch (error) {
            const errorMessage = error.toString();
            const packageMatch = errorMessage.match(/await pyodide\.loadPackage\("([^"]+)"\)/) || errorMessage.match(/await micropip\.install\("([^"]+)"\)/);

            if (packageMatch && packageMatch[1]) {
                const missingPackage = packageMatch[1];
                try {
                    outputContainer.textContent = `Detected missing package: ${missingPackage}. Attempting to install...`;
                    await pyodideInstance.loadPackage(missingPackage);
                    outputContainer.textContent = `Package ${missingPackage} installed. Retrying execution...`;
                    
                    let stdout = '';
                    let stderr = '';
                    pyodideInstance.setStdout({ batched: (s) => { stdout += s + '\n'; } });
                    pyodideInstance.setStderr({ batched: (s) => { stderr += s + '\n'; } });
                    
                    await pyodideInstance.runPythonAsync(code);

                    let result = '';
                    if (stdout) result += stdout;
                    if (stderr) result += `\n--- ERRORS ---\n${stderr}`;
                    
                    displayPythonResult(outputContainer, result);

                } catch (retryError) {
                    console.error(`Sandbox Python execution error on retry for ${missingPackage}:`, retryError);
                    outputContainer.textContent = `Sandbox Execution Error:\nFailed to install or run after installing '${missingPackage}'.\n${retryError.toString()}`;
                }
            } else {
                console.error("Sandbox Python execution error:", error);
                outputContainer.textContent = `Sandbox Execution Error:\n${error.toString()}`;
            }
        }
    }

    async function py_penetration_executor(code, outputContainer) {
        console.log('[text-viewer] Entering py_penetration_executor.');
        outputContainer.textContent = 'Executing with local Python...';
        if (viewerAPI && viewerAPI.executePythonCode) {
            try {
                console.log('[text-viewer] Calling viewerAPI.executePythonCode...');
                const { stdout, stderr } = await viewerAPI.executePythonCode(code);
                console.log('[text-viewer] viewerAPI.executePythonCode returned.');
                console.log('[text-viewer] Python stdout (from renderer):', stdout);
                console.log('[text-viewer] Python stderr (from renderer):', stderr);

                let result = '';
                // Strip ANSI escape codes before displaying
                const cleanedStdout = stripAnsi(stdout);
                const cleanedStderr = stripAnsi(stderr);

                if (cleanedStdout) result += `--- Output ---\n${cleanedStdout}`;
                if (cleanedStderr) result += `\n--- Errors ---\n${cleanedStderr}`;
                outputContainer.textContent = result.trim() || 'Execution finished with no output.';
            } catch (error) {
                console.error("[text-viewer] Local Python execution error (in renderer):", error);
                outputContainer.textContent = `Local Execution Error:\n${error.toString()}`;
            }
        } else {
            outputContainer.textContent = 'Error: viewerAPI.executePythonCode is not available.';
            console.error('[text-viewer] viewerAPI.executePythonCode is not available.');
        }
        console.log('[text-viewer] Exiting py_penetration_executor.');
    }

    // --- End: Python Executors as requested ---
    async function runPythonCode(code, outputContainer) {
        outputContainer.style.display = 'block';
        const isSandboxMode = document.getElementById('sandbox-toggle').checked;

        if (isSandboxMode) {
            await py_safe_executor(code, outputContainer);
        } else {
            await py_penetration_executor(code, outputContainer);
        }
    }
    // --- End Dual-Mode Python Execution ---

    // Function to strip ANSI escape codes
    function stripAnsi(str) {
        // eslint-disable-next-line no-control-regex
        return str.replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-PRZcf-nqry=><]/g, '');
    }

    const QUOTE_REGEX = /(?:"([^"]*)"|“([^”]*)”)/g;

    function highlightQuotedTextInRenderedContent(container) {
        if (!container) return;

        const className = document.body.classList.contains('light-theme') ? 'custom-quote-light' : 'custom-quote-dark';
        const walker = document.createTreeWalker(
            container,
            NodeFilter.SHOW_TEXT,
            {
                acceptNode: (node) => {
                    const parent = node.parentElement;
                    if (!parent) return NodeFilter.FILTER_REJECT;
                    if (parent.closest('pre, code, script, style, textarea, .mermaid, .custom-quote-light, .custom-quote-dark')) {
                        return NodeFilter.FILTER_REJECT;
                    }
                    QUOTE_REGEX.lastIndex = 0;
                    return node.nodeValue && QUOTE_REGEX.test(node.nodeValue)
                        ? NodeFilter.FILTER_ACCEPT
                        : NodeFilter.FILTER_SKIP;
                }
            },
            false
        );

        const nodesToProcess = [];
        while (walker.nextNode()) {
            nodesToProcess.push(walker.currentNode);
        }

        nodesToProcess.forEach(node => {
            QUOTE_REGEX.lastIndex = 0;
            const text = node.nodeValue || '';
            const fragment = document.createDocumentFragment();
            let lastIndex = 0;
            let match;

            while ((match = QUOTE_REGEX.exec(text)) !== null) {
                if (!(match[1] || match[2])) continue;

                if (match.index > lastIndex) {
                    fragment.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
                }

                const span = document.createElement('span');
                span.className = className;
                span.textContent = match[0];
                fragment.appendChild(span);
                lastIndex = match.index + match[0].length;
            }

            if (lastIndex < text.length) {
                fragment.appendChild(document.createTextNode(text.slice(lastIndex)));
            }

            if (fragment.childNodes.length > 0 && node.parentNode) {
                node.parentNode.replaceChild(fragment, node);
            }
        });

        QUOTE_REGEX.lastIndex = 0;
    }

    function decodeHtmlEntities(text) {
        const textarea = document.createElement('textarea');
        textarea.innerHTML = text;
        return textarea.value;
    }


    const textContent = params.get('text');
    const windowTitle = params.get('title') || '文本阅读模式';
    const encoding = params.get('encoding');
    const decodedTitle = windowTitle; // URLSearchParams has already decoded it.

    document.title = decodedTitle;
    document.getElementById('viewer-title-text').textContent = decodedTitle;
    const contentDiv = document.getElementById('textContent');
    const scopeId = 'text-viewer-document';
    const surface = createDocumentContentSurface({ root: contentDiv, parser: window.marked, animationIslands: true,
        sanitize: (html, options) => window.DOMPurify.sanitize(html, options) });
    const mountReadingContent = () => enhanceRenderedContent(contentDiv, surface.mount(originalRawContent, { assistantSegments }));
    window.addEventListener('pagehide', () => surface.dispose(), { once: true });

    const editAllButton = document.getElementById('editAllButton'); // Get the new button
    const shareToNotesButton = document.getElementById('shareToNotesButton');

    const TOOL_CARD_SELECTOR = '.vcp-tool-use-bubble, .vcp-tool-result-bubble, .vcp-tool-call-summary-bubble';

    function getToolCards() {
        return contentDiv ? Array.from(contentDiv.querySelectorAll(TOOL_CARD_SELECTOR)) : [];
    }

    // Global edit button logic
    if (editAllButton && contentDiv) {
        // Store references to the button's icon and text elements
        let currentEditAllButtonIcon = editAllButton.querySelector('svg');
        const editAllButtonText = editAllButton.querySelector('span');

        const globalEditIconSVGString = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>`;
        const globalDoneIconSVGString = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17z"/></svg>`;

        editAllButton.addEventListener('click', () => {
            const existingTextarea = document.querySelector('.global-edit-textarea');
            currentEditAllButtonIcon = editAllButton.querySelector('svg');

            if (existingTextarea) { // === Exiting edit mode ===
                originalRawContent = existingTextarea.value; // Get updated raw content

                assistantSegments = reconcileEditedAssistantSegments(assistantSegments, originalRawContent);
                void mountReadingContent().catch(error => console.error('[TextViewer] Preview update failed', error));

                // UI cleanup
                existingTextarea.remove();
                contentDiv.style.display = '';
                if (currentEditAllButtonIcon) currentEditAllButtonIcon.outerHTML = globalEditIconSVGString;
                if (editAllButtonText) editAllButtonText.textContent = '编辑全文';
                editAllButton.setAttribute('title', '编辑全文');

            } else { // === Entering edit mode ===
                contentDiv.style.display = 'none'; // Hide rendered content

                const textarea = document.createElement('textarea');
                textarea.className = 'global-edit-textarea';
                textarea.value = originalRawContent; // Put raw content in textarea

                // Basic styling for the textarea
                textarea.style.width = '100%';
                textarea.style.minHeight = '70vh';
                textarea.style.boxSizing = 'border-box';
                textarea.style.backgroundColor = 'var(--viewer-code-bg)';
                textarea.style.color = 'var(--viewer-primary-text)';
                textarea.style.border = '1px solid var(--viewer-code-bg-hover)';
                textarea.style.borderRadius = '8px';
                textarea.style.padding = '15px';
                textarea.style.fontFamily = 'var(--font-family-monospace, monospace)';
                textarea.style.lineHeight = '1.5';

                // Insert textarea and focus
                contentDiv.parentNode.insertBefore(textarea, contentDiv.nextSibling);
                textarea.focus();

                // Add keyboard shortcuts for exiting edit mode
                textarea.addEventListener('keydown', (e) => {
                    // Ctrl+Enter to save changes
                    if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        editAllButton.click(); // Trigger the save-and-exit logic
                    }
                    // Escape to cancel changes
                    else if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation(); // Prevent the global Escape handler from closing the window
                        // Manually revert the UI to its pre-edit state without saving
                        const currentIcon = editAllButton.querySelector('svg');
                        textarea.remove();
                        contentDiv.style.display = '';
                        if (currentIcon) currentIcon.outerHTML = globalEditIconSVGString;
                        if (editAllButtonText) editAllButtonText.textContent = '编辑全文';
                        editAllButton.setAttribute('title', '编辑全文');
                    }
                });

                // Update button state
                if (currentEditAllButtonIcon) currentEditAllButtonIcon.outerHTML = globalDoneIconSVGString;
                if (editAllButtonText) editAllButtonText.textContent = '完成编辑';
                editAllButton.setAttribute('title', '完成编辑');
            }
        });
    }

    if (shareToNotesButton && contentDiv) {
        shareToNotesButton.addEventListener('click', () => {
            const noteTitle = document.title || '来自阅读模式的分享'; // 使用页面标题或默认标题
            
            // 尝试通过 electronAPI 打开新窗口或通知主进程处理
            if (viewerAPI && viewerAPI.openNotesWithContent) {
                console.log('[text-viewer] Attempting to share via viewerAPI.openNotesWithContent');
                viewerAPI.openNotesWithContent({
                    title: noteTitle,
                    content: originalRawContent, // Use the raw source content
                }).catch(err => {
                    console.error('[text-viewer] Error calling viewerAPI.openNotesWithContent:', err);
                    // 如果API调用失败，可以在这里给用户一些提示
                    alert('分享到笔记失败，请检查控制台获取更多信息。');
                });
            } else {
                console.error('[text-viewer] viewerAPI.openNotesWithContent is not available.');
                alert('分享功能不可用，无法连接到主进程。');
            }
        });
    }

    async function enhanceRenderedContent(container, isCurrent) {
        // First, fix any broken emoticon URLs
        await fixEmoticonImagesInContainer(container);
        if (!isCurrent()) return;
        surface.renderDiagrams(isCurrent);

        // Style status bubbles based on content
        container.querySelectorAll('.vcp-tool-result-status').forEach(statusEl => {
            const statusText = statusEl.textContent.toUpperCase();
            if (statusText.includes('SUCCESS')) {
                statusEl.classList.add('status-success');
            } else if (statusText.includes('FAILURE') || statusText.includes('ERROR')) {
                statusEl.classList.add('status-failure');
            }
        });

        const codeBlocksToProcess = [];
        const mermaidBlocksToRender = [];
        const drawioBlocksToRender = [];

        // First pass: Separate Mermaid and Draw.io blocks from regular code blocks
        container.querySelectorAll('pre code').forEach((codeBlock) => {
            if (codeBlock.closest('[data-vcp-block-type="tool-batch"], .vcp-tool-result-bubble')) {
                window.hljs?.highlightElement(codeBlock);
                return;
            }
            const languageClass = Array.from(codeBlock.classList).find(c => c.startsWith('language-'));
            const language = languageClass ? languageClass.replace('language-', '') : '';
            const code = codeBlock.textContent || '';

            const isMermaid = ['mermaid', 'graph', 'flowchart'].includes(language);
            const isDrawio = language === 'drawio' || code.trim().startsWith('<mxfile');

            if (isMermaid) {
                mermaidBlocksToRender.push(codeBlock);
            } else if (isDrawio) {
                drawioBlocksToRender.push(codeBlock);
            } else {
                codeBlocksToProcess.push(codeBlock);
            }
        });

        for (const codeBlock of mermaidBlocksToRender) {
            const diagram = document.createElement('div');
            codeBlock.parentElement.replaceWith(diagram);
            surface.renderDiagram(diagram, codeBlock.textContent.trim());
        }
        // --- RENDER DRAW.IO ---
        if (window.GraphViewer && drawioBlocksToRender.length > 0) {
            drawioBlocksToRender.forEach(codeBlock => {
                const preElement = codeBlock.parentElement;
                const drawioContainer = document.createElement('div');
                // The viewer script looks for the 'mxgraph' class.
                drawioContainer.className = 'mxgraph';
                
                let xmlContent = codeBlock.textContent.trim();
                // Remove HTML comments from the XML content to prevent parsing issues.
                xmlContent = xmlContent.replace(/<!--[\s\S]*?-->/g, '');
                
                // The configuration is passed via a data-mxgraph attribute.
                const config = {
                    "highlight": "#0000ff",
                    "target": "blank",
                    "nav": true,
                    "resize": true,
                    "toolbar": "zoom layers lightbox",
                    "edit": "_blank",
                    "xml": xmlContent
                };
                drawioContainer.setAttribute('data-mxgraph', JSON.stringify(config));
                
                preElement.parentNode.replaceChild(drawioContainer, preElement);
            });
            
            // After creating the elements, we need to tell the viewer to render them.
            // This is a more robust method than relying on automatic rendering.
            try {
                window.GraphViewer.processElements();
            } catch (e) {
                console.error("Draw.io rendering error (processElements):", e);
            }
        }

        // --- PROCESS REGULAR CODE BLOCKS ---
        codeBlocksToProcess.forEach((block) => {
            const preElement = block.parentElement;
            if (!preElement || preElement.querySelector('.copy-button')) return; // Already enhanced or parent gone

            // Step 1: Clean language identifier
            let lines = block.textContent.split('\n');
            if (lines.length > 0) {
                const firstLine = lines[0].trim().toLowerCase();
                if (firstLine === 'python' || firstLine === 'html') {
                    lines.shift();
                    block.textContent = lines.join('\n');
                }
            }

            // Step 2: Apply syntax highlighting
            if (window.hljs) {
                hljs.highlightElement(block);
            }

            // Step 3: Add interactive buttons
            preElement.style.position = 'relative';
            const codeContent = decodeHtmlEntities(block.textContent);
            
            const isHtmlByClass = Array.from(block.classList).some(cls => /^language-html$/i.test(cls));
            const trimmedContent = codeContent.trim().toLowerCase();
            const isHtmlByContent = trimmedContent.startsWith('<!doctype html>') || trimmedContent.startsWith('<html>');
            const isHtml = isHtmlByClass || isHtmlByContent;

            const isPython = Array.from(block.classList).some(cls => /^language-python$/i.test(cls));

            // New check for three.js
            const isThreeJsByClass = Array.from(block.classList).some(cls => /^language-(javascript|js|threejs)$/i.test(cls));
            const isThreeJsByContent = codeContent.includes('THREE.');
            // To avoid conflict with regular HTML that might contain JS.
            // A dedicated threejs block should not be a full html document.
            const isThreeJs = (isThreeJsByClass && isThreeJsByContent) && !isHtml;

            if (isHtml) {
                const playButton = document.createElement('button');
                const playIconSVG = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
                const codeIconSVG = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z"/></svg>`;
                playButton.innerHTML = playIconSVG;
                playButton.className = 'play-button';
                playButton.setAttribute('title', '预览HTML');
                preElement.appendChild(playButton);

                playButton.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const existingPreview = preElement.nextElementSibling;
                    if (existingPreview && existingPreview.classList.contains('html-preview-container')) {
                        existingPreview.remove();
                        preElement.style.display = 'block';
                        return;
                    }
                    preElement.style.display = 'none';
                    const previewContainer = document.createElement('div');
                    previewContainer.className = 'html-preview-container';
                    const iframe = document.createElement('iframe');
                    iframe.sandbox = 'allow-scripts';
                    const exitButton = document.createElement('button');
                    exitButton.innerHTML = codeIconSVG + ' 返回代码';
                    exitButton.className = 'exit-preview-button';
                    exitButton.title = '返回代码视图';
                    exitButton.addEventListener('click', () => {
                        previewContainer.remove();
                        preElement.style.display = 'block';
                    });
                    previewContainer.appendChild(iframe);
                    previewContainer.appendChild(exitButton);
                    preElement.parentNode.insertBefore(previewContainer, preElement.nextSibling);
                    let finalHtml = codeContent;
                    const trimmedCode = codeContent.trim().toLowerCase();
                    if (!trimmedCode.startsWith('<!doctype') && !trimmedCode.startsWith('<html>')) {
                        const bodyStyles = document.body.classList.contains('light-theme')
                            ? 'color: #2c3e50; background-color: #ffffff;'
                            : 'color: #abb2bf; background-color: #282c34;';
                        finalHtml = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>HTML Preview</title><script src="../vendor/anime.min.js"><\/script><script src="../vendor/pixi.min.js"><\/script><script src="../vendor/pixi-unsafe-eval.min.js"><\/script><style>body { font-family: sans-serif; padding: 15px; margin: 0; ${bodyStyles} }</style></head><body>${codeContent}</body></html>`;
                    } else {
                        // Inject animation runtimes before user HTML executes.
                        finalHtml = finalHtml.replace('</head>', '<script src="../vendor/anime.min.js"><\/script><script src="../vendor/pixi.min.js"><\/script><script src="../vendor/pixi-unsafe-eval.min.js"><\/script></head>');
                    }
                    // Use srcdoc for better security and reliability
                    iframe.srcdoc = finalHtml;
                    setTimeout(() => iframe.contentWindow?.focus?.(), 80);
                });
            } else if (isPython) {
                const pyPlayButton = document.createElement('button');
                const playIconSVG = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
                pyPlayButton.innerHTML = playIconSVG;
                pyPlayButton.className = 'play-button';
                pyPlayButton.setAttribute('title', 'Run Python Code');
                preElement.appendChild(pyPlayButton);
                const outputContainer = document.createElement('div');
                outputContainer.className = 'python-output-container';
                preElement.parentNode.insertBefore(outputContainer, preElement.nextSibling);
                pyPlayButton.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (outputContainer.style.display === 'block') {
                        outputContainer.style.display = 'none';
                    } else {
                        const codeToRun = decodeHtmlEntities(block.innerText);
                        runPythonCode(codeToRun, outputContainer);
                    }
                });
            } else if (isThreeJs) {
                const playButton = document.createElement('button');
                const playIconSVG = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
                const codeIconSVG = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z"/></svg>`;
                playButton.innerHTML = playIconSVG;
                playButton.className = 'play-button';
                playButton.setAttribute('title', '预览 3D 动画');
                preElement.appendChild(playButton);

                playButton.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const existingPreview = preElement.nextElementSibling;
                    if (existingPreview && existingPreview.classList.contains('html-preview-container')) {
                        existingPreview.remove();
                        preElement.style.display = 'block';
                        return;
                    }
                    preElement.style.display = 'none';
                    const previewContainer = document.createElement('div');
                    previewContainer.className = 'html-preview-container';
                    const iframe = document.createElement('iframe');
                    iframe.sandbox = 'allow-scripts';
                    const exitButton = document.createElement('button');
                    exitButton.innerHTML = codeIconSVG + ' 返回代码';
                    exitButton.className = 'exit-preview-button';
                    exitButton.title = '返回代码视图';
                    exitButton.addEventListener('click', () => {
                        previewContainer.remove();
                        preElement.style.display = 'block';
                    });
                    previewContainer.appendChild(iframe);
                    previewContainer.appendChild(exitButton);
                    preElement.parentNode.insertBefore(previewContainer, preElement.nextSibling);
                    const threeJsHtml = `
                        <!DOCTYPE html>
                        <html>
                        <head>
                            <meta charset="UTF-8">
                            <title>Three.js Preview</title>
                            <style>
                                body { margin: 0; overflow: hidden; background-color: #000; }
                                canvas { display: block; }
                            </style>
                        </head>
                        <body>
                            <script src="../vendor/three.min.js"><\/script>
                            <script src="../vendor/pixi.min.js"><\/script>
                            <script src="../vendor/pixi-unsafe-eval.min.js"><\/script>
                            <script>
                                // Defer execution until three.js is loaded
                                window.addEventListener('load', () => {
                                    try {
${codeContent}
                                    } catch (e) {
                                        document.body.innerHTML = '<div style="color: #ff5555; font-family: sans-serif; padding: 20px;"><h3>An error occurred while running the script:</h3><pre>' + e.stack + '</pre></div>';
                                    }
                                });
                            <\/script>
                        </body>
                        </html>
                    `;
                    // Use srcdoc for better security and reliability
                    iframe.srcdoc = threeJsHtml;
                    setTimeout(() => iframe.contentWindow?.focus?.(), 80);
                });
            }

            const editButton = document.createElement('button');
            const editIconSVG = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>`;
            const doneIconSVG = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17z"/></svg>`;
            editButton.innerHTML = editIconSVG;
            editButton.className = 'edit-button';
            editButton.setAttribute('title', '编辑');
            editButton.addEventListener('click', (e) => {
                e.stopPropagation();
                const isEditing = block.isContentEditable;
                block.contentEditable = !isEditing;
                if (!isEditing) {
                    block.focus();
                    editButton.innerHTML = doneIconSVG;
                    editButton.setAttribute('title', '完成编辑');
                } else {
                    editButton.innerHTML = editIconSVG;
                    editButton.setAttribute('title', '编辑');
                    if (window.hljs) {
                        hljs.highlightElement(block);
                    }
                }
            });
            preElement.appendChild(editButton);

            const copyButton = document.createElement('button');
            copyButton.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>`;
            copyButton.className = 'copy-button';
            copyButton.setAttribute('title', '复制');
            copyButton.addEventListener('click', (e) => {
                e.stopPropagation();
                navigator.clipboard.writeText(block.innerText).catch(err => console.error('无法复制到剪贴板:', err));
            });
            preElement.appendChild(copyButton);
        });

        await surface.renderMath(isCurrent);
        if (!isCurrent()) return;
        // --- COLLAPSIBLE SPECIAL BLOCKS ---
        container.querySelectorAll('.vcp-tool-call-summary-bubble').forEach(card => {
            card.classList.add('expanded');
        });

        container.querySelectorAll('.vcp-tool-summary').forEach(header => {
            if (header.dataset.viewerToggleBound === 'true') return;
            header.dataset.viewerToggleBound = 'true';
            header.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const bubble = header.closest('.vcp-tool-use-bubble');
                if (bubble) {
                    bubble.classList.toggle('expanded');
                }
            });
        });

        container.querySelectorAll('.vcp-tool-result-header').forEach(header => {
            if (header.dataset.viewerToggleBound === 'true') return;
            header.dataset.viewerToggleBound = 'true';
            header.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const bubble = header.closest('.vcp-tool-result-bubble');
                if (bubble) {
                    bubble.classList.toggle('expanded');
                }
            });
        });

        container.querySelectorAll('.vcp-tool-call-summary-header').forEach(header => {
            if (header.dataset.viewerToggleBound === 'true') return;
            header.dataset.viewerToggleBound = 'true';
            header.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const bubble = header.closest('.vcp-tool-call-summary-bubble');
                if (bubble) {
                    bubble.classList.toggle('expanded');
                }
            });
        });

        container.querySelectorAll('.vcp-thought-chain-header').forEach(header => {
            if (header.dataset.viewerToggleBound === 'true') return;
            header.dataset.viewerToggleBound = 'true';
            header.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const bubble = header.closest('.vcp-thought-chain-bubble.collapsible');
                if (bubble) {
                    bubble.classList.toggle('expanded');
                }
            });
        });

        // --- Final formatting pass for quoted text ---
        highlightQuotedTextInRenderedContent(container);


    }

    /**
     * Waits for all images within a container to finish loading (or erroring).
     * @param {HTMLElement} container The container element to search for images.
     * @returns {Promise<void>} A promise that resolves when all images are settled.
     */
    function waitForImages(container) {
        const images = Array.from(container.querySelectorAll('img'));
        const promises = images.map(img => {
            return new Promise((resolve) => {
                if (img.complete) {
                    resolve();
                } else {
                    img.addEventListener('load', resolve, { once: true });
                    img.addEventListener('error', resolve, { once: true }); // Resolve on error too, so one broken image doesn't block everything.
                }
            });
        });
        return Promise.all(promises);
    }

    let isCanvasHtmlPreview = false;
    function mountCanvasHtmlPreview(source) {
        isCanvasHtmlPreview = true;
        document.querySelector('.global-actions-container').style.display = 'none';
        const preview = document.createElement('div');
        preview.className = 'html-preview-container';
        const frame = document.createElement('iframe');
        frame.title = 'Canvas HTML 预览';
        // Keep the original HTML out of the Markdown pipeline and the privileged viewer DOM.
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.referrerPolicy = 'no-referrer';
        const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob: http: https:; media-src data: blob: http: https:; font-src data: http: https:; form-action 'none'; base-uri 'none'">`;
        const doctype = source.match(/^\s*<!doctype\s+html\s*>/i)?.[0];
        frame.srcdoc = doctype
            ? doctype + policy + source.slice(doctype.length)
            : '<!doctype html>' + policy + source;
        preview.appendChild(frame);
        contentDiv.replaceChildren(preview);
    }

    async function renderDecodedContent(decodedText, nextSegments, options = {}) {
        const existingTextarea = document.querySelector('.global-edit-textarea');
        if (existingTextarea) existingTextarea.remove();
        contentDiv.style.display = '';
        originalRawContent = String(decodedText || '');
        assistantSegments = nextSegments;

        await Promise.race([settingsReady, new Promise((resolve) => setTimeout(resolve, 150))]);
        await mountReadingContent();
        await waitForImages(contentDiv);

        if (window.pretextBridge && window.pretextBridge.isReady()) {
            const containerWidth = contentDiv.clientWidth;
            window.pretextBridge.estimateHeight(scopeId, originalRawContent, 'viewer', containerWidth);
        }
        if (options.scrollToTop) {
            window.scrollTo(0, 0);
        }

        const originalOverflow = document.body.style.overflowY || 'auto';
        document.body.style.overflowY = 'hidden';
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                document.body.style.overflowY = originalOverflow;
            });
        });
    }

    // Wrap the main content rendering in an async IIFE to handle all async operations gracefully.
    (async () => {
        const usesPayload = params.get('payload') === 'ipc';
        if (usesPayload || textContent) {
            try {
                let decodedText;
                let nextSegments;
                if (usesPayload) {
                    const payload = await viewerAPI?.consumeTextViewerPayload?.();
                    if (typeof payload?.text !== 'string') throw new Error('阅读窗口未收到正文');
                    if (payload.mode === 'canvas-html') {
                        mountCanvasHtmlPreview(payload.text);
                        return;
                    }
                    decodedText = payload.text;
                    nextSegments = payload.assistantSegments;
                } else if (encoding === 'base64') {
                    try {
                        const binaryString = atob(textContent);
                        const bytes = new Uint8Array(binaryString.length);
                        for (let i = 0; i < binaryString.length; i++) {
                            bytes[i] = binaryString.charCodeAt(i);
                        }
                        decodedText = new TextDecoder('utf-8').decode(bytes);
                    } catch (e) {
                        console.error("Base64 decoding failed:", e);
                        decodedText = decodeURIComponent(escape(window.atob(textContent)));
                    }
                } else {
                    decodedText = decodeURIComponent(textContent);
                }
                await renderDecodedContent(decodedText, nextSegments);
            } catch (error) {
                console.error("Error rendering content:", error);
                contentDiv.textContent = `内容渲染失败：${error.message || String(error)}`;
            }
        } else if (!isEmbedded) {
            contentDiv.textContent = '没有提供文本内容。';
        }
    })();

    // Custom Context Menu Logic
    const contextMenu = document.getElementById('customContextMenu');
    const contextMenuCopyButton = document.getElementById('contextMenuCopy');
    const contextMenuCutButton = document.getElementById('contextMenuCut');
    const contextMenuDeleteButton = document.getElementById('contextMenuDelete');
    const contextMenuToggleToolsButton = document.getElementById('contextMenuToggleTools');
    const contextMenuEditAllButton = document.getElementById('contextMenuEditAll');
    const contextMenuCopyAllButton = document.getElementById('contextMenuCopyAll');
    const contextMenuShareScreenshotButton = document.getElementById('contextMenuShareScreenshot');
    const contextMenuShareNoteButton = document.getElementById('contextMenuShareNote');
    const mainContentDiv = contentDiv; // Use the existing reference to the content container
 
     if (contextMenu && contextMenuCopyButton && contextMenuCutButton && contextMenuDeleteButton && contextMenuEditAllButton && contextMenuCopyAllButton && contextMenuShareScreenshotButton && contextMenuShareNoteButton && mainContentDiv) {
        document.addEventListener('contextmenu', (event) => {
            if (isCanvasHtmlPreview) return;
            const selection = window.getSelection();
            const selectedText = selection.toString().trim();

            event.preventDefault(); // Always prevent default to show custom menu

            contextMenu.style.top = `${event.pageY}px`;
            contextMenu.style.left = `${event.pageX}px`;
            contextMenu.style.display = 'block';

            if (selectedText) {
                // Show standard copy, cut, delete if text is selected
                contextMenuCopyButton.style.display = 'block';
                contextMenuCutButton.style.display = 'block';
                contextMenuDeleteButton.style.display = 'block';
                if (contextMenuToggleToolsButton) contextMenuToggleToolsButton.style.display = 'none';
                contextMenuEditAllButton.style.display = 'none';
                contextMenuCopyAllButton.style.display = 'none';
                contextMenuShareScreenshotButton.style.display = 'none';
                contextMenuShareNoteButton.style.display = 'none';
            } else {
                // Show "Edit All" and "Copy All" if no text is selected
                contextMenuCopyButton.style.display = 'none';
                contextMenuCutButton.style.display = 'none';
                contextMenuDeleteButton.style.display = 'none';
                if (contextMenuToggleToolsButton) {
                    const inEdit = Boolean(document.querySelector('.global-edit-textarea'));
                    const cards = getToolCards();
                    if (!inEdit && cards.length > 0) {
                        const anyExpanded = cards.some((card) => card.classList.contains('expanded'));
                        contextMenuToggleToolsButton.textContent = anyExpanded ? '折叠全部工具' : '展开全部工具';
                        contextMenuToggleToolsButton.style.display = 'block';
                    } else {
                        contextMenuToggleToolsButton.style.display = 'none';
                    }
                }
                contextMenuEditAllButton.style.display = 'block';
                contextMenuCopyAllButton.style.display = 'block';
                contextMenuShareScreenshotButton.style.display = 'block';
                contextMenuShareNoteButton.style.display = 'block';
            }

            // Determine if Cut and Delete should be shown (based on editability)
            let isAnyEditableContext = mainContentDiv.isContentEditable; // Check global edit mode
            const targetElement = event.target;
            const closestCodeBlock = targetElement.closest('code.hljs');

            if (!isAnyEditableContext && closestCodeBlock && closestCodeBlock.isContentEditable) {
                isAnyEditableContext = true;
            }

            // If text is selected, adjust cut/delete visibility based on editability
            if (selectedText) {
                contextMenuCutButton.style.display = isAnyEditableContext ? 'block' : 'none';
                contextMenuDeleteButton.style.display = isAnyEditableContext ? 'block' : 'none';
            }
        });

        document.addEventListener('click', (event) => {
            if (contextMenu.style.display === 'block' && !contextMenu.contains(event.target)) {
                contextMenu.style.display = 'none';
            }
        });

        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                contextMenu.style.display = 'none';
            }
        });

        contextMenuCopyButton.addEventListener('click', () => {
            const selectedText = window.getSelection().toString();
            if (selectedText) {
                navigator.clipboard.writeText(selectedText).then(() => {
                    console.log('文本已复制到剪贴板');
                }).catch(err => {
                    console.error('无法复制文本: ', err);
                });
            }
            contextMenu.style.display = 'none';
        });

        contextMenuCutButton.addEventListener('click', () => {
            const selection = window.getSelection();
            const selectedText = selection.toString();
            
            let canPerformEdit = mainContentDiv.isContentEditable;
            const activeCodeBlock = document.activeElement && document.activeElement.closest('code.hljs') && document.activeElement.isContentEditable;
            if(!canPerformEdit && activeCodeBlock){
                canPerformEdit = true;
            }

            if (selectedText && canPerformEdit) {
                navigator.clipboard.writeText(selectedText).then(() => {
                    document.execCommand('delete', false, null);
                    console.log('文本已剪切到剪贴板');
                }).catch(err => {
                    console.error('无法剪切文本: ', err);
                });
            }
            contextMenu.style.display = 'none';
        });

        contextMenuDeleteButton.addEventListener('click', () => {
            const selection = window.getSelection();
            let canPerformEdit = mainContentDiv.isContentEditable;
            const activeCodeBlock = document.activeElement && document.activeElement.closest('code.hljs') && document.activeElement.isContentEditable;
             if(!canPerformEdit && activeCodeBlock){
                canPerformEdit = true;
            }

            if (selection.toString() && canPerformEdit) {
                document.execCommand('delete', false, null);
                console.log('选中文本已删除');
            }
            contextMenu.style.display = 'none';
        });
        if (contextMenuToggleToolsButton) {
            contextMenuToggleToolsButton.addEventListener('click', () => {
                const cards = getToolCards();
                if (cards.length > 0) {
                    const shouldExpand = !cards.some((card) => card.classList.contains('expanded'));
                    cards.forEach((card) => card.classList.toggle('expanded', shouldExpand));
                }
                contextMenu.style.display = 'none';
            });
        }

        contextMenuEditAllButton.addEventListener('click', () => {
            editAllButton.click(); // Trigger the global edit button's click event
            contextMenu.style.display = 'none';
        });

        contextMenuCopyAllButton.addEventListener('click', () => {
            const fullText = mainContentDiv.innerText;
            navigator.clipboard.writeText(fullText).then(() => {
                console.log('全文已复制到剪贴板');
            }).catch(err => {
                console.error('无法复制全文: ', err);
            });
            contextMenu.style.display = 'none';
        });
 
         contextMenuShareScreenshotButton.addEventListener('click', async () => {
            contextMenu.style.display = 'none';
            if (!mainContentDiv) {
                alert('截图功能不可用：找不到内容容器。');
                return;
            }

            try {
                console.log('[text-viewer] Screenshot start. Content size:',
                    mainContentDiv.scrollWidth, 'x', mainContentDiv.scrollHeight);

                // 使用 modern-screenshot (ESM) 取代已停止维护的 html2canvas。
                // 该库支持 color-mix / oklch 等现代 CSS 颜色函数，且通过 SVG <foreignObject>
                // 渲染，对 flex/text-node 等场景表现更稳定。
                const bodyBg = window.getComputedStyle(document.body).backgroundColor;
                const isLightTheme = document.body.classList.contains('light-theme');

                // 自适应缩放：避免长 Markdown 文档生成超大 canvas（Chromium 单边上限约 16384px）。
                // 同时为高 DPI 屏提供更清晰的输出。
                const dpr = window.devicePixelRatio > 1 ? window.devicePixelRatio : 2;
                const MAX_DIM = 14000; // 留点余量，避免触达 16384 上限
                const longestSide = Math.max(mainContentDiv.scrollWidth, mainContentDiv.scrollHeight) || 1;
                const adaptiveScale = Math.min(dpr, MAX_DIM / longestSide);
                const finalScale = Math.max(1, adaptiveScale); // 至少 1 倍
                console.log('[text-viewer] Screenshot scale (dpr→adaptive→final):', dpr, adaptiveScale, finalScale);

                const renderOptions = {
                    backgroundColor: bodyBg,
                    scale: finalScale,
                    // 在 cloned 子树根节点上同步主题类与背景，
                    // 防止某些主题变量在脱离 body 后无法解析。
                    onCloneNode: (clonedRoot) => {
                        try {
                            if (clonedRoot && clonedRoot.classList) {
                                if (isLightTheme) {
                                    clonedRoot.classList.add('light-theme');
                                }
                                clonedRoot.style.backgroundColor = bodyBg;
                            }
                        } catch (cloneErr) {
                            console.warn('[text-viewer] onCloneNode adjustment failed:', cloneErr);
                        }
                    }
                };

                // 优先用 domToBlob 直接拿到 PNG Blob，转换为 dataURL 时通过 FileReader 逐块流式读取，
                // 比 canvas.toDataURL 更省内存，能减少超长截图时的卡顿/失败。
                let imageDataUrl = null;
                try {
                    const blob = await domToBlob(mainContentDiv, { ...renderOptions, type: 'image/png' });
                    if (!blob) throw new Error('domToBlob returned empty.');
                    console.log('[text-viewer] Screenshot blob size:', blob.size, 'bytes');
                    imageDataUrl = await new Promise((resolve, reject) => {
                        const reader = new FileReader();
                        reader.onload = () => resolve(reader.result);
                        reader.onerror = () => reject(reader.error || new Error('FileReader failed.'));
                        reader.readAsDataURL(blob);
                    });
                } catch (blobErr) {
                    console.warn('[text-viewer] domToBlob failed, falling back to domToCanvas:', blobErr);
                    const canvas = await domToCanvas(mainContentDiv, renderOptions);
                    if (!canvas || !canvas.width || !canvas.height) {
                        throw new Error('Screenshot canvas is empty (0x0).');
                    }
                    console.log('[text-viewer] Screenshot canvas size:', canvas.width, 'x', canvas.height);
                    imageDataUrl = canvas.toDataURL('image/png');
                }

                if (!imageDataUrl || imageDataUrl === 'data:,' || !imageDataUrl.startsWith('data:image/')) {
                    throw new Error('Screenshot output is empty or invalid.');
                }

                console.log('[text-viewer] Screenshot dataURL length:', imageDataUrl.length);

                if (!viewerAPI) {
                    console.error('[text-viewer] viewerAPI is not available.');
                    alert('截图功能不可用：viewerAPI 未注入。');
                    return;
                }

                const imageTitle = `截图分享 - ${document.title}`;

                // 优先：把 dataURL 注册到主进程，拿 token 后只用 token 打开窗口，
                // 彻底绕开 BrowserWindow URL 长度限制（Chromium 对 file:// + query 有上限）。
                if (typeof viewerAPI.registerImageViewerPayload === 'function') {
                    try {
                        const token = await viewerAPI.registerImageViewerPayload({
                            src: imageDataUrl,
                            title: imageTitle,
                            theme: isLightTheme ? 'light' : 'dark',
                        });
                        console.log('[text-viewer] Registered screenshot payload, token:', token);
                        if (token && viewerAPI.openImageViewer) {
                            // 主进程 open-image-viewer 在收到 dataURL 时已会自动走 token，
                            // 但这里我们已显式注册过了，因此只把 token 当 src 传进去也能触发主进程的
                            // 大体积分支（src.startsWith('data:') || length>1500），保持兼容。
                            // 不过更干净的做法是直接让主进程走我们已注册的 token：
                            // 由于 open-image-viewer 不接 token 字段，这里改回直接传 src，
                            // 主进程会再注册一次（覆盖），多注册一次的代价仅是一段字符串拷贝。
                        }
                    } catch (regErr) {
                        console.warn('[text-viewer] registerImageViewerPayload failed (non-fatal):', regErr);
                    }
                }

                if (typeof viewerAPI.openImageViewer === 'function') {
                    // 主进程会自动检测 dataURL 并改走 token+payload 缓存，
                    // 因此这里仍可以直接把 dataURL 交给它。
                    viewerAPI.openImageViewer({
                        src: imageDataUrl,
                        title: imageTitle,
                    });
                    console.log('[text-viewer] openImageViewer dispatched.');
                } else {
                    console.error('[text-viewer] viewerAPI.openImageViewer is not available.');
                    alert('截图功能不可用：openImageViewer 未注入。');
                }
            } catch (err) {
                console.error('[text-viewer] Error generating screenshot:', err);
                alert(`生成截图失败：${err && err.message ? err.message : err}`);
            }
        });
 
         contextMenuShareNoteButton.addEventListener('click', () => {
            shareToNotesButton.click(); // Trigger the global share button's click event
            contextMenu.style.display = 'none';
        });
    }
    
    // Add keyboard listener for Escape key (and Ctrl+F inside embedded frame)
    document.addEventListener('keydown', (event) => {
        if (isEmbedded && (event.ctrlKey || event.metaKey) && String(event.key || '').toLowerCase() === 'f') {
            event.preventDefault();
            window.parent?.postMessage({ type: 'scriptorium-embedded-open-find' }, '*');
            return;
        }
        if (event.key === 'Escape') {
            if (isEmbedded) {
                if (contextMenu) contextMenu.style.display = 'none';
                return;
            }
            if (viewerAPI?.closeWindow) {
                viewerAPI.closeWindow();
            } else {
                window.close();
            }
        }
    });

    if (isEmbedded) {
        let renderSeq = 0;
        contentDiv?.addEventListener('click', (event) => {
            const anchor = event.target?.closest?.('a[href]');
            if (!anchor) return;
            const href = String(anchor.getAttribute('href') || '').trim();
            if (!href) return;
            if (href.startsWith('#')) {
                event.preventDefault();
                let rawHash = href.slice(1);
                try { rawHash = decodeURIComponent(rawHash); } catch { /* keep raw */ }
                const slug = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}_-]/gu, '');
                const byId = rawHash
                    ? (document.getElementById(rawHash) || document.querySelector(`[name="${CSS.escape(rawHash)}"]`))
                    : null;
                const byHeading = byId || Array.from(contentDiv.querySelectorAll('h1,h2,h3,h4,h5,h6')).find((h) => {
                    const text = String(h.textContent || '').trim();
                    return text === rawHash || slug(text) === slug(rawHash);
                });
                byHeading?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            window.parent?.postMessage({ type: 'scriptorium-embedded-link', href }, '*');
        });

        let wheelAccum = 0;
        let wheelTimer = 0;
        window.addEventListener('wheel', (event) => {
            if (!(event.ctrlKey || event.metaKey)) return;
            event.preventDefault();
            if (!event.deltaY) return;
            wheelAccum += event.deltaY;
            clearTimeout(wheelTimer);
            wheelTimer = setTimeout(() => { wheelAccum = 0; }, 180);
            if (Math.abs(wheelAccum) < 24) return;
            const delta = wheelAccum < 0 ? 5 : -5;
            wheelAccum = 0;
            window.parent?.postMessage({
                type: 'scriptorium-embedded-zoom-step',
                delta,
            }, '*');
        }, { passive: false });

        window.addEventListener('dragover', (event) => {
            if (Array.from(event.dataTransfer?.types || []).includes('Files')) {
                event.preventDefault();
            }
        });
        window.addEventListener('drop', (event) => {
            if (Array.from(event.dataTransfer?.types || []).includes('Files')) {
                event.preventDefault();
            }
        });

        window.addEventListener('message', (event) => {
            if (event.source !== window.parent) return;
            const data = event.data;
            if (!data || typeof data !== 'object') return;
            if (data.type === 'scriptorium-embedded-theme') {
                applyTheme(data.theme);
                return;
            }
            if (data.type === 'scriptorium-embedded-zoom') {
                const zoom = Math.max(0.5, Math.min(2.5, (Number(data.zoom) || 100) / 100));
                document.documentElement.style.setProperty('--scriptorium-embedded-zoom', String(zoom));
                return;
            }
            if (data.type === 'scriptorium-embedded-clear') {
                renderSeq += 1;
                surface.clear?.();
                originalRawContent = '';
                return;
            }
            if (data.type === 'scriptorium-embedded-find') {
                const query = String(data.query || '');
                if (!query) {
                    window.getSelection()?.removeAllRanges?.();
                    return;
                }
                window.find(query, false, Boolean(data.backward), true, false, false, false);
                return;
            }
            if (data.type === 'scriptorium-embedded-scroll-target') {
                const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim();
                const slug = (v) => norm(v).toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}_-]/gu, '');
                const want = norm(data.text);
                if (data.kind === 'heading') {
                    const headings = Array.from(contentDiv?.querySelectorAll?.('h1,h2,h3,h4,h5,h6') || []);
                    let matched = want ? headings.filter((h) => norm(h.textContent) === want) : [];
                    if (!matched.length && want) {
                        const wantSlug = slug(want);
                        matched = headings.filter((h) => slug(h.textContent) === wantSlug);
                    }
                    const target = matched[Number(data.sameTextIndex) || 0]
                        || matched[0]
                        || headings[Number(data.headingIndex)]
                        || null;
                    target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    return;
                }
                if (data.kind === 'paragraph') {
                    const blocks = Array.from(contentDiv?.querySelectorAll?.('p, li, blockquote, figcaption, td, th') || []);
                    const matched = want
                        ? blocks.filter((el) => {
                            const txt = norm(el.textContent);
                            return txt === want || txt.includes(want) || want.includes(txt);
                        })
                        : [];
                    const target = matched[Number(data.sameTextIndex) || 0] || matched[0] || null;
                    target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    return;
                }
            }
            if (data.type === 'scriptorium-embedded-render') {
                const token = ++renderSeq;
                if (data.theme) applyTheme(data.theme);
                if (data.settings) applyViewerSettingsPayload(data.settings);
                if (data.zoom !== undefined) {
                    const zoom = Math.max(0.5, Math.min(2.5, (Number(data.zoom) || 100) / 100));
                    document.documentElement.style.setProperty('--scriptorium-embedded-zoom', String(zoom));
                }
                void renderDecodedContent(data.text || '', undefined, { scrollToTop: true }).catch((error) => {
                    if (token !== renderSeq) return;
                    console.error('[TextViewer] Embedded render failed:', error);
                    if (contentDiv) contentDiv.textContent = `内容渲染失败：${error.message || String(error)}`;
                });
            }
        });

        window.parent?.postMessage({ type: 'scriptorium-embedded-ready' }, '*');
    }

    // --- Custom Title Bar Listeners ---
    const minimizeBtn = document.getElementById('minimize-viewer-btn');
    const maximizeBtn = document.getElementById('maximize-viewer-btn');
    const closeBtn = document.getElementById('close-viewer-btn');

    if (minimizeBtn && maximizeBtn && closeBtn) {
        minimizeBtn.addEventListener('click', () => {
            if (viewerAPI) viewerAPI.minimizeWindow();
        });

        maximizeBtn.addEventListener('click', () => {
            if (viewerAPI) viewerAPI.maximizeWindow();
        });

        closeBtn.addEventListener('click', () => {
            if (viewerAPI?.closeWindow) {
                viewerAPI.closeWindow();
            } else {
                window.close();
            }
        });
    }

    // --- Pretext Integration: 窗口缩放重算 ---
    window.addEventListener('resize', () => {
        if (window.pretextBridge && window.pretextBridge.isReady() && scopeId) {
            const containerWidth = contentDiv.clientWidth;
            const updates = window.pretextBridge.recalculateAll(containerWidth);
            if (updates.has(scopeId)) {
                console.log('[TextViewer] Pretext layout recalculated. New height:', updates.get(scopeId));
                // 这里可以根据需要手动调整容器高度，或者让浏览器自然重排（此时已避开了大量测量开销）
            }
        }
    });
});
