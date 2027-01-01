// modules/renderer/longPressAction.js

/**
 * 长按一个元素触发动作。鼠标、触控板和触摸屏都走 pointer 事件，
 * 所以没有中键的设备也能用。触发之后紧跟的 click 和触摸长按弹出的
 * contextmenu 会被吞掉，不会再当成普通点击或右键。
 *
 * @param {HTMLElement} element
 * @param {object} options
 * @param {() => boolean} [options.canStart] 按下时判断这次能不能算长按
 * @param {() => void} options.onLongPress
 * @param {number} [options.delay=500] 按住多久算长按（毫秒）
 * @param {number} [options.moveTolerance=10] 按住时允许移动的距离（像素）
 * @returns {{ consumeClick: () => boolean, dispose: () => void }}
 */
export function attachLongPress(element, {
    canStart = () => true,
    onLongPress,
    delay = 500,
    moveTolerance = 10,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = id => clearTimeout(id),
    now = () => Date.now(),
} = {}) {
    let timer = null;
    let origin = null;
    let firedAt = 0;

    const cancel = () => {
        if (timer !== null) clearTimer(timer);
        timer = null;
        origin = null;
    };

    const onPointerDown = (event) => {
        if (event.button !== 0 || !canStart()) return;
        cancel();
        origin = { x: event.clientX, y: event.clientY, id: event.pointerId };
        timer = setTimer(() => {
            timer = null;
            origin = null;
            firedAt = now();
            onLongPress();
        }, delay);
    };

    const onPointerMove = (event) => {
        if (!origin || event.pointerId !== origin.id) return;
        if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > moveTolerance) cancel();
    };

    // 长按刚触发过：吞掉随后的点击和触摸长按产生的右键菜单
    const justFired = () => firedAt > 0 && now() - firedAt < 1500;

    const onContextMenu = (event) => {
        if (timer !== null || justFired()) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
    };

    element.addEventListener('pointerdown', onPointerDown);
    element.addEventListener('pointermove', onPointerMove);
    element.addEventListener('pointerup', cancel);
    element.addEventListener('pointerleave', cancel);
    element.addEventListener('pointercancel', cancel);
    element.addEventListener('contextmenu', onContextMenu, true);

    return {
        /** click 处理器先调用它：返回 true 表示这次点击来自长按，应当忽略。 */
        consumeClick() {
            if (!justFired()) return false;
            firedAt = 0;
            return true;
        },
        dispose() {
            cancel();
            element.removeEventListener('pointerdown', onPointerDown);
            element.removeEventListener('pointermove', onPointerMove);
            element.removeEventListener('pointerup', cancel);
            element.removeEventListener('pointerleave', cancel);
            element.removeEventListener('pointercancel', cancel);
            element.removeEventListener('contextmenu', onContextMenu, true);
        },
    };
}
