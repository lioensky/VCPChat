// modules/shared/close-confirm-modal.js
// 主窗口右上角关闭二次确认弹窗（复用 VCPModalShell 通用决策壳）

(function installVCPCloseConfirmModal(root, factory) {
    'use strict';
    const api = factory(root);
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.VCPCloseConfirmModal = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function createVCPCloseConfirmModal(globalRoot) {
    'use strict';

    function resolveModalShell() {
        if (globalRoot?.VCPModalShell?.openActionDialog) {
            return globalRoot.VCPModalShell;
        }
        if (typeof require === 'function') {
            try {
                return require('./modal-shell.js');
            } catch {
                return null;
            }
        }
        return null;
    }

    /**
     * 弹出活跃对话退出确认窗。
     * @param {object} [options]
     * @param {Document} [options.document]
     * @param {boolean} [options.allowMinimizeToTray=true]
     * @returns {Promise<'minimize-to-tray' | 'close' | null>}
     */
    function promptActiveChatCloseConfirm({
        document: docArg = null,
        allowMinimizeToTray = true,
    } = {}) {
        const shell = resolveModalShell();
        const doc = docArg || globalRoot?.document;
        if (!shell || !doc || !doc.body) {
            return Promise.reject(new Error('关闭确认窗尚未就绪。'));
        }

        const choices = [];
        if (allowMinimizeToTray) {
            choices.push({
                value: 'minimize-to-tray',
                icon: '🌙',
                title: '最小化到系统托盘（后台继续运行）',
                description: '隐藏主窗口，所有正在进行的回复、工具执行与上下文压缩将在后台完整跑完。',
                primary: true,
                dataset: { closeChoice: 'minimize-to-tray' },
            });
        }
        choices.push({
            value: 'close',
            icon: '⏻',
            title: '仍要关闭并退出 VCPChat',
            description: '立即关闭前端进程。正在生成的回复将停止，已生成的部分会保存到聊天记录；未完成的上下文压缩将被中断。',
            danger: true,
            primary: !allowMinimizeToTray,
            dataset: { closeChoice: 'close' },
        });

        return shell.openActionDialog({
            title: '当前仍有活跃对话进行中',
            badgeText: '防误关确认',
            badgeVariant: 'warning',
            description: '检测到单聊、群聊、辅助对话或上下文压缩仍在运行（思考中、流式/非流式输出或等待工具回执）。直接退出会停止正在生成的回复，已生成的部分会保存到聊天记录；非流式回复尚未返回内容，无法保存。请选择操作：',
            choices,
            cancelText: '取消并返回',
            cancelValue: null,
            singletonKey: 'vcp-main-window-close-confirm',
            overlayClass: 'vcp-close-guard-overlay',
            dialogClass: 'vcp-close-guard-dialog',
            cancelClass: 'vcp-close-guard-cancel',
            zIndex: 100020,
            maxWidth: 520,
            document: doc,
        });
    }

    return Object.freeze({
        promptActiveChatCloseConfirm,
    });
});
