// 用户消息的附件图放在气泡上方：图少直接显示大图，图多排成小图，鼠标移上去在上方显示清晰的大图。
// 大图挂在 body 上、固定定位，不推动消息排版；上方放不下时放到下方。点击仍按原来打开查看器。

// 大图一个图片像素对一个屏幕像素（按缩放比换算），不放大以免发虚；最大占窗口七成宽、六成高。
const PEEK_MAX_W = 960;
const PEEK_MAX_H = 720;
const GAP = 8;

// 图片少就直接放大图，多了才排成小图：1 张大图、2～3 张中图、4 张以上小图。
function sizeClass(count) {
    if (count <= 1) return 'message-attachments--large';
    if (count <= 3) return 'message-attachments--medium';
    return 'message-attachments--small';
}

// 优先放在上方；上方放不下完整大图而下方更宽裕时放到下方。大图高度限制在所选一侧的空间内，不出窗口。
function placePeek(peek, img, thumb) {
    const view = thumb.ownerDocument.defaultView;
    const rect = thumb.getBoundingClientRect();
    const pad = 2 * GAP; // 不加外框，只留阴影
    const spaceAbove = rect.top - pad;
    const spaceBelow = view.innerHeight - rect.bottom - pad;
    const wanted = img.getBoundingClientRect().height;
    const above = spaceAbove >= wanted || spaceAbove >= spaceBelow;
    img.style.maxHeight = `min(${img.style.maxHeight || '100vh'}, ${Math.max(80, Math.floor(above ? spaceAbove : spaceBelow))}px)`;
    const { width, height } = peek.getBoundingClientRect();
    const left = Math.min(Math.max(GAP, rect.left + rect.width / 2 - width / 2), view.innerWidth - width - GAP);
    peek.style.left = `${Math.round(left)}px`;
    peek.style.top = `${Math.round(above ? rect.top - GAP - height : rect.bottom + GAP)}px`;
    peek.style.visibility = '';
}

export function attachAttachmentPeek(container) {
    const doc = container.ownerDocument;
    container.classList.add(sizeClass(container.querySelectorAll('img.message-attachment-image-thumbnail').length));
    let peek = null;
    const hide = () => {
        peek?.remove();
        peek = null;
    };
    const show = thumb => {
        hide();
        if (!thumb.currentSrc && !thumb.src) return;
        peek = doc.createElement('div');
        peek.className = 'vcp-attachment-peek';
        peek.setAttribute('aria-hidden', 'true');
        peek.style.visibility = 'hidden'; // 量好位置再显示，不在左上角闪一下
        const img = doc.createElement('img');
        img.alt = '';
        img.src = thumb.currentSrc || thumb.src;
        const ratio = doc.defaultView.devicePixelRatio || 1;
        const sharpW = thumb.naturalWidth ? thumb.naturalWidth / ratio : PEEK_MAX_W;
        const sharpH = thumb.naturalHeight ? thumb.naturalHeight / ratio : PEEK_MAX_H;
        img.style.maxWidth = `min(${PEEK_MAX_W}px, 70vw, ${Math.round(sharpW)}px)`;
        img.style.maxHeight = `min(${PEEK_MAX_H}px, 60vh, ${Math.round(sharpH)}px)`;
        peek.appendChild(img);
        doc.body.appendChild(peek);
        const shown = peek;
        const position = () => { if (peek === shown) placePeek(shown, img, thumb); };
        if (img.complete) position(); else img.addEventListener('load', position, { once: true });
    };
    const thumbOf = target => target?.closest?.('img.message-attachment-image-thumbnail');
    const onOver = event => {
        const thumb = thumbOf(event.target);
        if (!thumb || !container.contains(thumb) || container.classList.contains('is-attachment-sorting')) return;
        // 已经按原图大小显示的不用再放大
        const shownWidth = thumb.getBoundingClientRect().width;
        const ratio = doc.defaultView.devicePixelRatio || 1;
        if (thumb.naturalWidth && thumb.naturalWidth / ratio <= shownWidth * 1.25) return;
        show(thumb);
    };
    const onOut = event => {
        if (thumbOf(event.target) && !thumbOf(event.relatedTarget)) hide();
    };
    container.addEventListener('pointerover', onOver);
    container.addEventListener('pointerout', onOut);
    container.addEventListener('pointerdown', hide);
    doc.addEventListener('scroll', hide, { capture: true, passive: true });
    const previous = container._vcpAttachmentCleanup;
    container._vcpAttachmentCleanup = () => {
        previous?.();
        hide();
        container.removeEventListener('pointerover', onOver);
        container.removeEventListener('pointerout', onOut);
        container.removeEventListener('pointerdown', hide);
        doc.removeEventListener('scroll', hide, { capture: true });
    };
}
