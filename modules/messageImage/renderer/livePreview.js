// 长图的实时预览：把消息快照放进不执行脚本的 iframe，用与离屏窗口相同的函数排版（../captureDocument.mjs）。
// 改字号、宽度、留白或取下卡片只重排这份副本，不生成 PNG；复制或保存时才由离屏窗口成图。
import { arrangeCapture, captureRects, mountCapture, settleCapture, snapCapture } from '../captureDocument.mjs';
import { withSettings } from './layout.js';

const VIEW_HEIGHT = 1200; // 与 captureEngine.js 的 VIEWPORT_HEIGHT 一致，按视口高度排的内容才相同
const ROOM = 64; // 副本四周的空间，不小于最大留白

function throwIfAborted(signal) {
    if (!signal?.aborted) return;
    const error = new Error('已取消生成消息图片');
    error.name = 'AbortError';
    throw error;
}

export async function mountLive(payload, stage, signal) {
    throwIfAborted(signal);
    const shell = document.createElement('div');
    shell.className = 'message-image-preview-live';
    shell.dataset.loading = '';
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-same-origin');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    const widest = Math.max(...payload.items.map((item) => Number(item.width) || 0));
    const viewport = Math.max(payload.viewportWidth, Math.ceil(widest) + 2 * ROOM);
    frame.style.cssText = `display:block;border:0;pointer-events:none;transform-origin:0 0;width:${viewport}px;height:${VIEW_HEIGHT}px`;
    shell.append(frame);
    stage.append(shell);
    try {
        const doc = frame.contentDocument;
        // 空 iframe 没有文档类型，会按怪异模式排版。
        doc.open();
        doc.write('<!DOCTYPE html><html><head></head><body></body></html>');
        doc.close();
        const { targets, links } = mountCapture(doc, { ...payload, headSig: 'live', bgCss: `rgb(${payload.background.join(',')})`, padCss: ROOM });
        if (!targets.length) throw new Error('没有内容可画。');
        await settleCapture(doc, targets, links);
        throwIfAborted(signal);
        // iframe 和外层的配色方案不同时，浏览器会给它垫一层不透明底色。
        frame.style.colorScheme = getComputedStyle(doc.documentElement).colorScheme;

        let arranged;
        let crop;
        return {
            // 按设置重排，返回成图的 CSS 宽高（含留白）。
            layout(settings) {
                const { items, layout, pad } = withSettings(payload, settings);
                frame.style.width = `${Math.max(viewport, Math.ceil(items[0].width) + 2 * ROOM)}px`;
                frame.style.height = `${VIEW_HEIGHT}px`;
                arranged = arrangeCapture(targets, {
                    ...layout, pad, widths: items.map((item) => item.width), background: payload.background,
                }, arranged);
                snapCapture(targets, payload.gap);
                const rects = captureRects(targets, items.map((item) => item.fit === true));
                const left = Math.floor(Math.min(...rects.map((rect) => rect.x)) - pad);
                const top = Math.floor(rects[0].y - pad);
                const last = rects[rects.length - 1];
                crop = {
                    left, top,
                    width: Math.ceil(Math.max(...rects.map((rect) => rect.x + rect.width)) + pad) - left,
                    height: Math.ceil(last.y + last.height + pad) - top,
                };
                frame.style.height = `${crop.top + crop.height}px`;
                shell.dataset.transparent = String(arranged.alpha < 1);
                return { width: crop.width, height: crop.height };
            },
            show(zoom) {
                shell.style.width = `${Math.ceil(crop.width * zoom)}px`;
                shell.style.height = `${Math.ceil(crop.height * zoom)}px`;
                frame.style.transform = `scale(${zoom}) translate(${-crop.left}px, ${-crop.top}px)`;
                delete shell.dataset.loading;
            },
            element: shell,
            // 各张卡片在画面里的位置；取下的没有。
            cards(zoom) {
                return [...doc.querySelectorAll('[data-message-image-card]')].map((node) => {
                    const rect = node.getBoundingClientRect();
                    return {
                        index: Number(node.dataset.messageImageCard),
                        top: (rect.top - crop.top) * zoom, bottom: (rect.bottom - crop.top) * zoom,
                        left: (rect.left - crop.left) * zoom, right: (rect.right - crop.left) * zoom,
                    };
                });
            },
            stop() { shell.remove(); },
        };
    } catch (error) {
        shell.remove();
        throw error;
    }
}
