// modules/renderer/imageHandler.js
import { prepareChatMediaHtml, cleanupChatMedia } from './mediaLifecycle.js';

const MAX_GALLERY_IMAGES = 200;
const MIN_GALLERY_EDGE = 48;
const MAX_DIMENSION_CACHE_ENTRIES = 1000;
const DIMENSION_STORAGE_KEY = 'vcp_img_dims_v1';
const MAX_PERSISTED_DIMENSION_ENTRIES = 250;
const imageDimensionCache = new Map();
let dimensionCacheHydrated = false;
let dimensionPersistTimer = null;

function getSafeDimensionStorage() {
    try {
        return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
    } catch {
        return null;
    }
}

function cacheableDimensionKey(key) {
    return typeof key === 'string' && key.length > 0 && key.length <= 512 && !/^\s*(?:data|blob):/i.test(key);
}

function hydratePersistedDimensions() {
    if (dimensionCacheHydrated) return;
    dimensionCacheHydrated = true;
    const storage = getSafeDimensionStorage();
    if (!storage) return;
    try {
        const raw = storage.getItem(DIMENSION_STORAGE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return;
        for (const item of parsed) {
            if (!Array.isArray(item) || item.length !== 3) continue;
            const [key, w, h] = item;
            if (cacheableDimensionKey(key) && Number(w) > 0 && Number(h) > 0) {
                imageDimensionCache.set(key, { width: Number(w), height: Number(h) });
            }
        }
    } catch {
        // Ignore corrupt persisted image dimension hints.
    }
}

function schedulePersistDimensions() {
    const storage = getSafeDimensionStorage();
    if (!storage || dimensionPersistTimer) return;
    const setTimer = typeof window !== 'undefined' && typeof window.setTimeout === 'function'
        ? window.setTimeout.bind(window)
        : setTimeout;
    dimensionPersistTimer = setTimer(() => {
        dimensionPersistTimer = null;
        try {
            const entries = [...imageDimensionCache.entries()]
                .slice(-MAX_PERSISTED_DIMENSION_ENTRIES);
            const compact = entries.map(([key, dims]) => [key, dims.width, dims.height]);
            storage.setItem(DIMENSION_STORAGE_KEY, JSON.stringify(compact));
        } catch {
            // Ignore quota or storage unavailability.
        }
    }, 800);
}

function rememberImageDimensions(src, img) {
    if (!cacheableDimensionKey(src) || !img || !(img.naturalWidth > 0) || !(img.naturalHeight > 0)) return;
    hydratePersistedDimensions();
    const prev = imageDimensionCache.get(src);
    const changed = !prev || prev.width !== img.naturalWidth || prev.height !== img.naturalHeight;
    if (prev) {
        imageDimensionCache.delete(src);
    }
    imageDimensionCache.set(src, { width: img.naturalWidth, height: img.naturalHeight });
    while (imageDimensionCache.size > MAX_DIMENSION_CACHE_ENTRIES) {
        const oldestKey = imageDimensionCache.keys().next().value;
        if (oldestKey === undefined) break;
        imageDimensionCache.delete(oldestKey);
    }
    if (changed) schedulePersistDimensions();
}

function applyReservedImageDimensions(img, src) {
    if (!img || !cacheableDimensionKey(src)) return;
    hydratePersistedDimensions();
    const cached = imageDimensionCache.get(src);
    if (!cached) return;
    imageDimensionCache.delete(src);
    imageDimensionCache.set(src, cached);

    const { width: nw, height: nh } = cached;
    if (!img.style.aspectRatio) {
        img.style.aspectRatio = `${nw} / ${nh}`;
        img.dataset.vcpReservedAspect = `${nw}x${nh}`;
    }
    const widthAttr = img.getAttribute('width');
    if (widthAttr && !img.hasAttribute('height')) {
        const parsedWidth = Number.parseFloat(widthAttr);
        if (Number.isFinite(parsedWidth) && parsedWidth > 0) {
            img.setAttribute('height', String(Math.max(1, Math.round(parsedWidth * (nh / nw)))));
            img.dataset.vcpReservedDims = 'height';
        }
    } else if (img.classList?.contains('message-attachment-image-thumbnail')
        && !img.hasAttribute('width') && !img.hasAttribute('height')) {
        const scale = Math.min(1, 150 / nw, 150 / nh);
        img.setAttribute('width', String(Math.max(1, Math.round(nw * scale))));
        img.setAttribute('height', String(Math.max(1, Math.round(nh * scale))));
        img.dataset.vcpReservedDims = 'thumb';
    }
}

function syncReservedImageDimensions(img) {
    if (!img || !(img.naturalWidth > 0) || !(img.naturalHeight > 0)) return;
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    const actualKey = `${nw}x${nh}`;
    if (img.dataset?.vcpReservedAspect && img.dataset.vcpReservedAspect !== actualKey) {
        img.style.aspectRatio = `${nw} / ${nh}`;
        img.dataset.vcpReservedAspect = actualKey;
    }
    if (img.dataset?.vcpReservedDims === 'height' && img.hasAttribute('width')) {
        const parsedWidth = Number.parseFloat(img.getAttribute('width'));
        if (Number.isFinite(parsedWidth) && parsedWidth > 0) {
            img.setAttribute('height', String(Math.max(1, Math.round(parsedWidth * (nh / nw)))));
        }
    } else if (img.dataset?.vcpReservedDims === 'thumb') {
        const scale = Math.min(1, 150 / nw, 150 / nh);
        img.setAttribute('width', String(Math.max(1, Math.round(nw * scale))));
        img.setAttribute('height', String(Math.max(1, Math.round(nh * scale))));
    }
}

function bindDimensionObserver(img, keys, listenerDisposers) {
    if (!img) return;
    if (!img.decoding) img.decoding = 'async';
    if (!img.hasAttribute('loading') && !img.closest?.('.chat-avatar, .message-avatar, .avatar')) {
        img.loading = 'lazy';
    }
    for (const key of keys) {
        if (key) applyReservedImageDimensions(img, key);
    }
    if (img.complete && img.naturalWidth > 0) {
        syncReservedImageDimensions(img);
        for (const key of keys) rememberImageDimensions(key, img);
        return;
    }
    const onLoad = () => {
        const current = img.currentSrc || img.src;
        syncReservedImageDimensions(img);
        for (const key of keys) rememberImageDimensions(key, img);
        if (current) rememberImageDimensions(current, img);
    };
    img.addEventListener('load', onLoad, { once: true });
    if (Array.isArray(listenerDisposers)) {
        listenerDisposers.push(() => img.removeEventListener('load', onLoad));
    }
}

function describeImage(image, src) {
    const fileName = /^data:/i.test(src) ? '' : src.split(/[?#]/, 1)[0].split('/').pop();
    const alt = image.alt.trim();
    return { src, title: (!/^data:/i.test(alt) && alt) || fileName || 'AI 图片' };
}

function isEmoticonSource(src) {
    return src.includes('表情包') || /%E8%A1%A8%E6%83%85%E5%8C%85/i.test(src);
}

function collectGallery(root, selectedImage) {
    if (!root.contains(selectedImage)) return {};
    const gallery = [];
    let index = -1;
    for (const image of root.querySelectorAll('.message-item .md-content img')) {
        const src = image.currentSrc || image.src;
        if (!src || isEmoticonSource(src) || isEmoticonSource(image.src)
            || image.closest('.chat-avatar, .message-avatar, .avatar')
            || image.naturalWidth < MIN_GALLERY_EDGE || image.naturalHeight < MIN_GALLERY_EDGE) continue;
        if (image === selectedImage) index = gallery.length;
        gallery.push(describeImage(image, src));
        if (gallery.length === MAX_GALLERY_IMAGES) break;
    }
    return index >= 0 && gallery.length > 1 ? { gallery, index } : {};
}
/** Creates one image interaction owner for one MessageRenderer instance. */
export function createImageHandler({ fixUrl = value => value } = {}) {
    let imageHandlerRefs = null;
    const ownedContentListeners = new Map();

    function cleanupContent(contentDiv) {
        const disposers = ownedContentListeners.get(contentDiv);
        if (!disposers) return;
        ownedContentListeners.delete(contentDiv);
        disposers.splice(0).reverse().forEach(dispose => dispose());
    }

    function initialize(refs) {
        if (!refs?.electronAPI || !refs?.chatMessagesDiv) {
            throw new TypeError('ImageHandler requires Electron transport and a Surface root');
        }
        hydratePersistedDimensions();
        imageHandlerRefs = Object.freeze({
            electronAPI: refs.electronAPI,
            uiHelper: refs.uiHelper || null,
            chatMessagesDiv: refs.chatMessagesDiv,
        });
    }

/**
 * 将内容设置到DOM元素，并处理其中的图片。
 * 此函数现在管理一个持久化的图片加载状态，以防止在流式渲染中重复加载和闪烁。
 * @param {HTMLElement} contentDiv - 要设置内容的DOM元素。
 * @param {string} rawHtml - 经过marked.parse()处理的原始HTML。
 * @param {string} messageId - 消息ID。
 */
    function setContentAndProcessImages(contentDiv, rawHtml, messageId) {
    if (!imageHandlerRefs) throw new Error('ImageHandler is not initialized');
    cleanupContent(contentDiv);
    cleanupChatMedia(contentDiv);
    // Parse in an inert template before any autoplay attribute reaches live DOM.
    contentDiv.innerHTML = prepareChatMediaHtml(rawHtml, contentDiv.ownerDocument);
    const { electronAPI: transport, chatMessagesDiv } = imageHandlerRefs;
    const listenerDisposers = [];

    // 🟢 然后对所有 <img> 添加事件监听
    const images = contentDiv.querySelectorAll('img');
    images.forEach((img, index) => {
        const rawSrc = img.getAttribute('src') || img.src;
        let src = img.src;
        
        // 修复表情包 URL
        if (fixUrl && src.includes('表情包')) {
            const fixedSrc = fixUrl(src);
            if (fixedSrc !== src) {
                img.src = fixedSrc;
                src = fixedSrc;
            }
        }

        bindDimensionObserver(img, [src, rawSrc], listenerDisposers);
        
        // 添加交互事件
        img.style.cursor = 'pointer';
        img.title = `点击在新窗口预览\n右键可复制图片`;
        
        const onClick = (e) => {
            e.preventDefault(); // The viewer handles this click, including images inside anchors.
            e.stopPropagation();
            const currentTheme = contentDiv.ownerDocument.body.classList.contains('light-theme') ? 'light' : 'dark';
            transport.openImageViewer({
                ...describeImage(img, img.currentSrc || img.src || src),
                theme: currentTheme,
                ...collectGallery(chatMessagesDiv, img),
            });
        };

        const onContextMenu = (e) => {
            e.preventDefault();
            e.stopPropagation();
            transport.showImageContextMenu(src);
        };
        img.addEventListener('click', onClick);
        img.addEventListener('contextmenu', onContextMenu);
        listenerDisposers.push(() => img.removeEventListener('click', onClick));
        listenerDisposers.push(() => img.removeEventListener('contextmenu', onContextMenu));
    });
    if (listenerDisposers.length > 0) ownedContentListeners.set(contentDiv, listenerDisposers);
}

    function prepareAttachmentImage(img, src) {
        const disposers = [];
        bindDimensionObserver(img, [src, img?.getAttribute?.('src')], disposers);
        return () => disposers.splice(0).forEach(fn => fn());
    }

    function dispose() {
        [...ownedContentListeners.keys()].forEach(cleanupContent);
        if (dimensionPersistTimer) {
            const clearTimer = typeof window !== 'undefined' && typeof window.clearTimeout === 'function'
                ? window.clearTimeout.bind(window)
                : clearTimeout;
            clearTimer(dimensionPersistTimer);
            dimensionPersistTimer = null;
        }
        imageDimensionCache.clear();
        dimensionCacheHydrated = false;
        imageHandlerRefs = null;
    }

    return Object.freeze({ initialize, setContentAndProcessImages, prepareAttachmentImage, cleanupContent, dispose });
}
