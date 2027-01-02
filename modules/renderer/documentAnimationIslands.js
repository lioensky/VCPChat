import { collectStrictAnimationIslands } from './strictAnimationIsland.js';
import { scopeCss } from './contentProcessor.js';

const serialize = value => JSON.stringify(value).replace(/</g, '\\u003c');
const THEME_VARS = [
    '--primary-text', '--secondary-text', '--placeholder-text', '--quoted-text',
    '--user-text', '--agent-text', '--text-on-accent',
    '--border-color', '--highlight-text',
    '--primary-bg', '--secondary-bg', '--tertiary-bg',
    '--panel-bg', '--accent-bg', '--input-bg',
    '--button-bg', '--button-hover-bg',
    '--danger-color', '--danger-hover-bg', '--success-color',
    '--user-bubble-bg', '--assistant-bubble-bg',
    '--tool-bubble-bg', '--tool-bubble-border',
    '--scrollbar-track', '--scrollbar-thumb', '--scrollbar-thumb-hover',
];

export function protectDocumentAnimationIslands(source, islands) {
    let cursor = 0;
    let output = '';
    for (const { start, end, hasScript } of collectStrictAnimationIslands(source, { includeStyleOnly: true })) {
        const key = globalThis.crypto.randomUUID();
        islands.set(key, { source: source.slice(start, end), hasScript });
        output += source.slice(cursor, start) + `\n\n<div data-vcp-document-island="${key}"></div>\n\n`;
        cursor = end;
    }
    return output + source.slice(cursor);
}

export function mountDocumentAnimationIsland(placeholder, source, sanitize) {
    const doc = placeholder.ownerDocument;
    const win = doc.defaultView;
    const original = doc.createElement('template');
    original.innerHTML = source;
    const root = original.content.firstElementChild;
    if (root?.localName !== 'div') return () => {};
    const code = [...root.querySelectorAll('script')].filter(node =>
        /^(?:|text\/javascript|application\/javascript)$/i.test(node.type)).flatMap(node => {
        if (!node.hasAttribute('src')) return [node.textContent];
        const src = node.getAttribute('src');
        const name = /^https:\/\/cdn\.jsdelivr\.net\/npm\/(animejs|pixi\.js|three)@[^/]+\/(?:lib|dist|build)\/[^/]+\.js$/.exec(src)?.[1];
        if (!name) return [];
        try {
            const api = win.utilityAPI || win.desktopAPI || win.electronAPI;
            const local = api?.readDocumentAnimationLibrary?.({ animejs: 'anime', 'pixi.js': 'pixi', three: 'three' }[name]);
            return local ? [local] : [];
        } catch (error) { console.warn('[VCP animation] Local library unavailable', error); return []; }
    });
    const css = [...root.querySelectorAll('style')].map(node => node.textContent).join('\n');
    const scopedCss = css.trim() ? scopeCss(css, 'vcp-island-body') : '';
    const fragment = sanitize(root.outerHTML, { RETURN_DOM_FRAGMENT: true,
        FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'link', 'base', 'form', 'meta', 'template'] });
    const markup = doc.createElement('template');
    markup.content.append(fragment);
    const isLightTheme = Boolean(
        doc.body?.classList?.contains('light-theme')
        || doc.documentElement?.classList?.contains('light-theme')
        || doc.body?.dataset?.vcpTheme === 'light'
        || doc.documentElement?.dataset?.vcpTheme === 'light'
    );
    const themeMode = isLightTheme ? 'light' : 'dark';
    const computed = win.getComputedStyle(placeholder);
    const bodyComputed = doc.body ? win.getComputedStyle(doc.body) : null;
    const rootComputed = doc.documentElement ? win.getComputedStyle(doc.documentElement) : null;
    const readColorScheme = styleObj => {
        const raw = (styleObj?.colorScheme || styleObj?.getPropertyValue?.('color-scheme') || '').trim().toLowerCase();
        return raw && raw !== 'normal' ? raw : '';
    };
    const hostColorScheme = readColorScheme(computed) || readColorScheme(bodyComputed) || readColorScheme(rootComputed);
    // Chromium 会对与宿主 color-scheme 不一致的 iframe 强制绘制不透明底色；未声明 color-scheme: dark 的旧深色皮肤沿用 light 以维持透明合成
    const frameColorScheme = !isLightTheme && hostColorScheme === 'dark' ? 'dark' : 'light';
    const theme = THEME_VARS
        .map(key => [
            key,
            computed.getPropertyValue(key).trim()
            || bodyComputed?.getPropertyValue(key).trim()
            || rootComputed?.getPropertyValue(key).trim()
            || '',
        ])
        .filter(([, value]) => Boolean(value));
    const frame = doc.createElement('iframe');
    frame.className = 'vcp-document-animation-frame';
    frame.title = 'VCP 动画岛';
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.style.cssText = `display:block;width:100%;height:1px;border:0;background-color:transparent;color-scheme:${frameColorScheme}`;
    const receive = event => {
        if (event.source !== frame.contentWindow || event.data?.type !== 'vcp-document-island-height') return;
        const height = event.data.height;
        if (typeof height === 'number' && Number.isFinite(height)) frame.style.height = `${Math.min(4096, Math.max(24, Math.ceil(height)))}px`;
    };
    win.addEventListener('message', receive);
    frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'"><style>html{overflow:hidden;color-scheme:${frameColorScheme}}html,body{margin:0;background:transparent;color:var(--primary-text)}#vcp-island-body{display:flow-root}</style><div id="vcp-island-body"></div><script>
        (async () => {
            const body = document.getElementById('vcp-island-body');
            const isLight = ${serialize(isLightTheme)};
            const themeMode = ${serialize(themeMode)};
            document.documentElement.classList.toggle('light-theme', isLight);
            document.documentElement.dataset.vcpTheme = themeMode;
            document.body.classList.toggle('light-theme', isLight);
            document.body.dataset.vcpTheme = themeMode;
            for (const [key, value] of ${serialize(theme)}) document.documentElement.style.setProperty(key, value);
            const style = document.createElement('style');
            style.textContent = ${serialize(scopedCss)};
            document.head.append(style);
            body.innerHTML = ${serialize(markup.innerHTML)};
            window.container = body;
            const report = () => parent.postMessage({ type: 'vcp-document-island-height', height: body.getBoundingClientRect().height }, '*');
            new ResizeObserver(report).observe(body);
            for (const script of ${serialize(code)}) {
                try {
                    const node = document.createElement('script');
                    node.textContent = script;
                    document.head.append(node);
                    node.remove();
                }
                catch (error) { console.error('[VCP animation island]', error); }
            }
            report();
        })();
    </script>`;
    placeholder.replaceChildren(frame);
    return () => {
        win.removeEventListener('message', receive);
        try { frame.contentWindow?.stop?.(); } catch {}
        try { frame.srcdoc = ''; } catch {}
        frame.remove();
    };
}
