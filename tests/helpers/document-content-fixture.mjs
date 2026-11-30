import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import { createDocumentContentSurface } from '../../modules/renderer/documentContentSurface.js';

const require = createRequire(import.meta.url);
const { Marked } = require('marked');
const purify = readFileSync(new URL('../../vendor/purify.min.js', import.meta.url), 'utf8');

export function fixture() {
    const dom = new JSDOM('<main></main>', { runScripts: 'outside-only' });
    dom.window.eval(purify);
    const root = dom.window.document.querySelector('main');
    const parser = new Marked();
    dom.window.marked = parser;
    const surface = createDocumentContentSurface({ root, parser, sanitize: dom.window.DOMPurify.sanitize });
    return { root, surface, window: dom.window, close: () => { surface.dispose(); dom.window.close(); } };
}
