// modules/shared/source-link-helper.js
// 渲染端源文件实时链路与 @{...} 路径展开协调器（UMD：主聊、群聊、副屏与测试共享）

(function installVCPSourceLinkHelper(root, factory) {
    'use strict';
    const api = factory(root);
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.VCPSourceLinkHelper = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function createVCPSourceLinkHelper(globalRoot) {
    'use strict';

    function toComposerAttachment(att) {
        return {
            file: { name: att.name, type: att.type, size: att.size },
            localPath: att.internalPath,
            originalName: att.name,
            isLiveReference: att.isLiveReference === true,
            _fileManagerData: att,
        };
    }

    async function resolveOversizeBatch({
        chatAPI,
        agentId,
        topicId,
        itemType = 'agent',
        candidates,
        defaultLinkMode = 'source',
        doc = null,
    }) {
        if (!Array.isArray(candidates) || candidates.length === 0) {
            return { cancelled: false, attachments: [], errors: [] };
        }
        const modalApi = globalRoot?.VCPOversizeFileModal;
        const confirmFn = modalApi?.confirmOversizeSourceFiles;
        const decision = typeof confirmFn === 'function'
            ? await confirmFn(candidates, { document: doc || globalRoot?.document })
            : { confirmed: true, selectedPaths: candidates.filter(c => !c.hardCapExceeded).map(c => c.path) };

        if (!decision.confirmed) {
            return { cancelled: true, attachments: [], errors: [] };
        }
        if (!Array.isArray(decision.selectedPaths) || decision.selectedPaths.length === 0) {
            return { cancelled: false, attachments: [], errors: [] };
        }
        if (typeof chatAPI?.resolveSourceLinks !== 'function') {
            return { cancelled: false, attachments: [], errors: [{ error: '当前环境缺少 resolveSourceLinks 接口' }] };
        }

        const modeByPath = new Map(candidates.map(c => [c.path, c.linkMode || defaultLinkMode]));
        const sourcePaths = decision.selectedPaths.filter(p => modeByPath.get(p) === 'source');
        const defaultPaths = decision.selectedPaths.filter(p => modeByPath.get(p) !== 'source');

        const attachments = [];
        const errors = [];

        if (sourcePaths.length > 0) {
            const res = await chatAPI.resolveSourceLinks(agentId, topicId, sourcePaths, {
                linkMode: 'source',
                itemType,
                allowOversize: true,
                interactiveOversize: false,
            });
            if (Array.isArray(res?.attachments)) attachments.push(...res.attachments);
            if (Array.isArray(res?.errors)) errors.push(...res.errors);
        }
        if (defaultPaths.length > 0) {
            const res = await chatAPI.resolveSourceLinks(agentId, topicId, defaultPaths, {
                linkMode: 'default',
                itemType,
                allowOversize: true,
                interactiveOversize: false,
            });
            if (Array.isArray(res?.attachments)) attachments.push(...res.attachments);
            if (Array.isArray(res?.errors)) errors.push(...res.errors);
        }

        return { cancelled: false, attachments, errors };
    }

    /**
     * 回形针按钮选文件统一流程：
     * - linkMode === 'default' 时保持双参数调用 selectFilesToSend(agentId, topicId)，无损兼容所有既有调用契约；
     * - linkMode === 'source' 时传入 { linkMode: 'source' } 开启源文件实时链路；
     * - 若返回 oversizeCandidates (>1MB)，弹出风尚勾选弹窗并将勾选文件建立实时引用。
     */
    async function pickFilesWithSourceSupport({
        chatAPI,
        agentId,
        topicId,
        itemType = 'agent',
        linkMode = 'default',
        doc = null,
        onItemError = null,
    }) {
        const result = linkMode === 'source'
            ? await chatAPI.selectFilesToSend(agentId, topicId, { linkMode: 'source' })
            : await chatAPI.selectFilesToSend(agentId, topicId);

        if (!result) {
            return { success: false, attachments: [] };
        }
        if (result.error) {
            return { success: false, error: result.error, attachments: [] };
        }

        const readyAttachments = [];
        if (Array.isArray(result.attachments)) {
            for (const att of result.attachments) {
                if (!att) continue;
                if (att.error) {
                    onItemError?.(att);
                } else {
                    readyAttachments.push(att);
                }
            }
        }

        if (Array.isArray(result.oversizeCandidates) && result.oversizeCandidates.length > 0) {
            const oversizeRes = await resolveOversizeBatch({
                chatAPI,
                agentId,
                topicId,
                itemType,
                candidates: result.oversizeCandidates,
                defaultLinkMode: linkMode,
                doc,
            });
            if (Array.isArray(oversizeRes.attachments)) {
                readyAttachments.push(...oversizeRes.attachments);
            }
            if (Array.isArray(oversizeRes.errors)) {
                for (const errItem of oversizeRes.errors) {
                    onItemError?.(errItem);
                }
            }
        }

        return {
            success: readyAttachments.length > 0 || Boolean(result.success),
            attachments: readyAttachments,
        };
    }

    /**
     * 发送前解析草稿中的 @{"path1" | "path2"} 语法：
     * - 语法错误（如未闭合引号）或路径不存在时：Toast 明确提示，返回 aborted: true，保留输入框原草稿；
     * - 命中 >1MB 文本文件时：弹出勾选确认窗（取消则 aborted: true 保留草稿；未勾选项跳过）；
     * - 无 @{...} 提及或仅含颜文字/代码块时：零 IPC 开销原样返回。
     */
    async function expandDraftBraceMentions({
        draftText,
        chatAPI,
        agentId,
        topicId,
        itemType = 'agent',
        doc = null,
        toast = null,
    }) {
        const parser = globalRoot?.VCPBracePathMentions;
        if (!parser || typeof draftText !== 'string' || !draftText.includes('@{')) {
            return { aborted: false, hasMentions: false, cleanedText: draftText, composerAttachments: [] };
        }

        const parsed = parser.parseBracePathMentions(draftText);
        if (parsed.errors && parsed.errors.length > 0) {
            toast?.(parsed.errors[0].message, 'warning');
            return { aborted: true, reason: 'syntax_error', error: parsed.errors[0].message };
        }
        if (!parsed.hasMentions || parsed.paths.length === 0) {
            return { aborted: false, hasMentions: false, cleanedText: draftText, composerAttachments: [] };
        }

        if (typeof chatAPI?.resolveSourceLinks !== 'function') {
            toast?.('当前环境暂不支持 @{路径} 源文件解析接口', 'error');
            return { aborted: true, reason: 'missing_api' };
        }

        const resolved = await chatAPI.resolveSourceLinks(agentId, topicId, parsed.paths, {
            linkMode: 'source',
            itemType,
            allowOversize: false,
            interactiveOversize: true,
        });

        if (resolved?.error) {
            toast?.(`解析源文件引用失败：${resolved.error}`, 'error');
            return { aborted: true, reason: 'ipc_error', error: resolved.error };
        }

        if (Array.isArray(resolved?.errors) && resolved.errors.length > 0) {
            const detail = resolved.errors.map(item => item.error || item.path).join('；');
            toast?.(`源文件引用未就绪（草稿已保留）：${detail}`, 'error');
            return { aborted: true, reason: 'path_error', error: detail };
        }

        const finalRawAttachments = Array.isArray(resolved?.attachments) ? [...resolved.attachments] : [];

        if (Array.isArray(resolved?.oversizeCandidates) && resolved.oversizeCandidates.length > 0) {
            const oversizeRes = await resolveOversizeBatch({
                chatAPI,
                agentId,
                topicId,
                itemType,
                candidates: resolved.oversizeCandidates,
                defaultLinkMode: 'source',
                doc,
            });
            if (oversizeRes.cancelled) {
                return { aborted: true, reason: 'user_cancelled_oversize' };
            }
            if (Array.isArray(oversizeRes.errors) && oversizeRes.errors.length > 0) {
                const detail = oversizeRes.errors.map(item => item.error || item.path).join('；');
                toast?.(`加载大体积源文件失败（草稿已保留）：${detail}`, 'error');
                return { aborted: true, reason: 'oversize_error', error: detail };
            }
            if (Array.isArray(oversizeRes.attachments)) {
                finalRawAttachments.push(...oversizeRes.attachments);
            }
        }

        return {
            aborted: false,
            hasMentions: true,
            cleanedText: parsed.cleanedText,
            composerAttachments: finalRawAttachments.map(toComposerAttachment),
        };
    }

    return Object.freeze({
        toComposerAttachment,
        resolveOversizeBatch,
        pickFilesWithSourceSupport,
        expandDraftBraceMentions,
    });
});