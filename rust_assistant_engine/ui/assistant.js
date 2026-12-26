// Assistantmodules/assistant.js
import { createChatHistoryMutationAuthority } from '../../modules/chat/chatHistoryMutationAuthority.js';
import { createChatRepository } from '../../modules/chat/chatRepository.js';
import { createAuxChatSession, mountAuxChatNotice } from '../../modules/renderer/auxChatSession.js';
import { createMessageRenderer } from '../../modules/messageRenderer.js';
import { createStreamProjection } from '../../modules/renderer/streamManager.js';
import { createStreamTransientHistory } from '../../modules/chat/streamTransientHistory.js';

const streamManager = createStreamProjection();
const messageRenderer = createMessageRenderer({ streamManager });

document.addEventListener('DOMContentLoaded', () => {
    const chatMessagesDiv = document.getElementById('chatMessages');
    const messageInput = document.getElementById('messageInput');
    const sendMessageBtn = document.getElementById('sendMessageBtn');
    const attachFileBtn = document.getElementById('attachFileBtn');
    const attachmentPreviewArea = document.getElementById('attachmentPreviewArea');
    const agentAvatarImg = document.getElementById('agentAvatar');
    const agentNameSpan = document.getElementById('currentChatAgentName');
    const closeBtn = document.getElementById('close-btn-assistant');

    let agentConfig = null;
    let agentId = null;
    let globalSettings = {};
    let currentChatHistory = [];
    let attachedFiles = [];
    // 会话：发送、停止、重新回复都交给聊天核心，这里只显示。每次划词是一个新话题，发送时才建。
    let session = null;
    let renderAuxNotice = null;
    let historyMutationAuthority = null;
    const markedInstance = new window.marked.Marked({ gfm: true, breaks: true });
    // 这个窗口一直按流式接收，不随 Agent 的流式设置。
    const ASSISTANT_SUBMIT_OPTIONS = Object.freeze({ stream: true });

    const scrollToBottom = () => {
        chatMessagesDiv.scrollTop = chatMessagesDiv.scrollHeight;
    };

    // --- Main Logic ---

    let isClosing = false;
    closeBtn.addEventListener('click', async () => {
        if (isClosing) return;
        isClosing = true;
        closeBtn.disabled = true;

        if (window.electronAPI.hideWindow) {
            window.electronAPI.hideWindow();
        } else {
            document.body.style.opacity = '0';
            document.body.style.pointerEvents = 'none';
        }

        try {
            // 历史已由聊天核心存好：这里只停下回复，并按内容给话题起名。
            await session?.close();
        } catch (error) {
            console.error('[Assistant] Error closing session:', error);
        } finally {
            await streamManager.dispose();
            await messageRenderer.disposeRootResources(chatMessagesDiv);
            messageRenderer.disposeRendererResources();
            await historyMutationAuthority?.dispose();
            window.close();
        }
    });

    // 划词会话用的是普通话题；还没发过消息时没有话题。
    function getAssistantTopicId() {
        return session?.topicId() || null;
    }

    let wasBusy = false;
    function applySessionState(state) {
        messageInput.disabled = state.busy;
        sendMessageBtn.disabled = state.busy;
        if (attachFileBtn) attachFileBtn.disabled = state.busy;
        renderAuxNotice?.(state);
        if (wasBusy && !state.busy && !isClosing) messageInput.focus();
        wasBusy = state.busy;
    }

    const notifyUser = (message, type = 'error') => {
        if (window.uiHelperFunctions?.showToastNotification) window.uiHelperFunctions.showToastNotification(message, type);
        else console.warn('[Assistant]', message);
    };

    // 消息里的附件换回输入框里的形状
    const toDraftAttachment = attachment => ({
        file: { name: attachment.name, type: attachment.type, size: attachment.size },
        localPath: attachment.src,
        originalName: attachment.name,
        _fileManagerData: attachment._fileManagerData || {},
    });
// --- Click Handler for Images and Links ---
chatMessagesDiv.addEventListener('click', (event) => {
    const target = event.target;

    // Handle image clicks
    if (target.tagName === 'IMG' && target.closest('.message-content')) {
        event.preventDefault();
        const imageUrl = target.src;
        const imageTitle = target.alt || '图片预览';
        const theme = document.body.classList.contains('light-theme') ? 'light' : 'dark';
        console.log(`[Assistant] Image clicked. Opening in new window. URL: ${imageUrl}`);
        window.electronAPI.openImageInNewWindow(imageUrl, imageTitle, theme);
        return;
    }

    // Handle link clicks
    if (target.tagName === 'A' && target.href) {
        event.preventDefault();
        const url = target.href;
        // Ensure it's a web link before opening
        if (url.startsWith('http:') || url.startsWith('https:')) {
            console.log(`[Assistant] Link clicked. Opening externally. URL: ${url}`);
            window.electronAPI.sendOpenExternalLink(url);
        }
        return;
    }
});

window.electronAPI.onAssistantData(async (data) => {
        console.log('Received assistant data:', data);
        const { selectedText, action, agentId: receivedAgentId, theme } = data;
        
        agentId = receivedAgentId;
        globalSettings = await window.electronAPI.loadSettings();
        agentConfig = await window.electronAPI.getAgentConfig(agentId);

        if (!agentConfig || agentConfig.error) {
            agentNameSpan.textContent = "错误";
            chatMessagesDiv.innerHTML = `<div class="message-item system"><p style="color: var(--danger-color);">加载助手配置失败: ${agentConfig?.error || '未知错误'}</p></div>`;
            return;
        }

        document.body.classList.toggle('light-theme', theme === 'light');
        document.body.classList.toggle('dark-theme', theme === 'dark');
        agentAvatarImg.src = agentConfig.avatarUrl || `../../${window.vcpDefaultAvatar?.forAgent(agentId) || 'assets/default_avatar.png'}`;
        agentNameSpan.textContent = agentConfig.name;

        // --- Initialize Shared Renderer ---
        // 窗口是复用的：渲染器与会话只建一次，之后每次划词换一个新话题。
        if (session) {
            // 旧话题的回复先停下；旧会话已由核心存好，留在话题列表里。
            await session.reset();
        } else if (messageRenderer) {
            const chatHistoryRef = {
                get: () => currentChatHistory,
                set: (newHistory) => { currentChatHistory = newHistory; }
            };
            const selectedItemRef = {
                get: () => ({
                    id: agentId,
                    type: 'agent',
                    name: agentConfig.name,
                    avatarUrl: agentConfig.avatarUrl,
                    config: agentConfig
                }),
                set: () => {} // Not needed in assistant
            };
            const globalSettingsRef = {
                get: () => globalSettings,
                set: (newSettings) => { globalSettings = newSettings; }
            };
            const topicIdRef = {
                get: () => getAssistantTopicId(),
                set: () => {}
            };
            // 停止交给聊天核心：已收到的部分照常保存，气泡由核心的视图收尾。
            const interruptHandler = {
                interrupt: async () => (session ? session.stop() : { success: false, error: '会话尚未就绪。' }),
            };

            const chatRepository = createChatRepository(window.electronAPI);
            const transientStreamHistory = createStreamTransientHistory({
                repository: chatRepository,
                currentHistory: { get: () => chatHistoryRef.get(), replace: history => chatHistoryRef.set(history) },
            });
            historyMutationAuthority = createChatHistoryMutationAuthority({ repository: chatRepository });
            messageRenderer.initializeMessageRenderer({
                chatRepository,
                historyMutationAuthority,
                currentChatHistoryRef: chatHistoryRef,
                currentSelectedItemRef: selectedItemRef,
                currentTopicIdRef: topicIdRef,
                transientStreamHistory,
                viewAuthority: { isCurrent: context => session?.isCurrent(context) === true },
                globalSettingsRef: globalSettingsRef,
                chatMessagesDiv: chatMessagesDiv,
                electronAPI: window.electronAPI,
                markedInstance: markedInstance,
                morphdom: window.morphdom,
                pretextBridge: window.pretextBridge,
                flowlockProtocol: window.flowlockProtocol,
                uiHelper: window.uiHelperFunctions,
                messageCommands: { handleSendMessage: text => sendMessage(text) },
                summarizeTopicFromMessages: window.summarizeTopicFromMessages || (async () => ""),
                handleCreateBranch: () => {}, // Stub
                interruptHandler: interruptHandler // Provide the interrupt handler
            });
            renderAuxNotice = mountAuxChatNotice({ root: chatMessagesDiv, getSession: () => session, api: window.electronAPI });
            session = createAuxChatSession({
                api: window.electronAPI,
                getAgent: () => (agentConfig ? {
                    id: agentId, name: agentConfig.name, avatarUrl: agentConfig.avatarUrl,
                    avatarColor: agentConfig.avatarCalculatedColor,
                } : null),
                topicTitle: () => `划词助手 ${new Date().toLocaleString()}`,
                submitOptions: () => ASSISTANT_SUBMIT_OPTIONS,
                stream: streamManager,
                view: {
                    getHistory: () => currentChatHistory,
                    setHistory: history => { currentChatHistory = history; },
                    render: message => messageRenderer.renderMessage(message, false),
                    remove: id => messageRenderer.removeMessageById(id, false),
                    async redraw(history) {
                        messageRenderer.clearChat();
                        currentChatHistory = history;
                        for (const message of history) await messageRenderer.renderMessage(message, true);
                        scrollToBottom();
                    },
                },
                composer: {
                    // 没能发出、被撤回的提问放回输入框，文字接在已有内容之前，附件一并放回。
                    restore: message => {
                        const text = typeof message?.content === 'string' ? message.content : '';
                        if (text) messageInput.value = messageInput.value ? `${text}\n${messageInput.value}` : text;
                        if (Array.isArray(message?.attachments) && message.attachments.length) {
                            attachedFiles = [...message.attachments.map(toDraftAttachment), ...attachedFiles];
                            updateAttachmentPreview();
                        }
                    },
                    // 放回的字与附件只在这个窗口里：用户发出去或清掉之后，会话才向核心签收。
                    isEmpty: () => !messageInput.value.trim() && attachedFiles.length === 0,
                },
                onState: applySessionState,
                summarize: window.summarizeTopicFromMessages || null,
            });
            messageRenderer.setContextMenuDependencies({ coreSubmitOptions: session.submitOptions });
            console.log('[Assistant] Shared messageRenderer initialized.');
        } else {
            console.error('[Assistant] shared message renderer provider is not available. Cannot initialize shared renderer.');
            agentNameSpan.textContent = "错误";
            chatMessagesDiv.innerHTML = `<div class="message-item system"><p style="color: var(--danger-color);">加载渲染模块失败，请重启应用。</p></div>`;
            return;
        }

        const prompts = {
            translate: '请将上方文本翻译为简体中文；若原文为中文，则翻译为英文。',
            summarize: '请提取上方文本的核心要点，若含有数据内容可以MD列表等形式呈现。',
            explain: '请通俗易懂地解释上方文本中的关键概念或术语。',
            search: '请从上方文本中获取相关核心关键词进行Tavily网络搜索，并返回最相关的结果摘要。',
            image:'请根据引用文本内容，调用已有生图工具生成一张配图。',
            table: '根据引用文本内容，构建摘要来生成一个MD表格'
        };
        // 只打开窗口时不发送，也就不建话题。
        if (action === 'open') {
            messageInput.focus();
            return;
        }

        const actionPrompt = prompts[action] || '';
        const initialPrompt = `[引用文本：${selectedText}]\n\n${actionPrompt}`;
        sendMessage(initialPrompt);
    });

    // 直接关系统窗口：没人看了，停下回复；已收到的部分由核心保存。
    window.addEventListener('pagehide', () => {
        if (!isClosing) session?.stop().catch(() => {});
    }, { once: true });

    window.electronAPI.onThemeUpdated((theme) => {
        console.log(`[Assistant Window] Theme updated to: ${theme}`);
        document.body.classList.toggle('light-theme', theme === 'light');
        document.body.classList.toggle('dark-theme', theme !== 'light'); // Ensure dark is set correctly
    });

    const updateAttachmentPreview = () => {
        if (!attachmentPreviewArea) return;
        attachmentPreviewArea.innerHTML = '';
        attachedFiles.forEach((fileObj, index) => {
            const item = document.createElement('div');
            item.className = 'attachment-preview-item';
            
            const isImage = fileObj.file.type.startsWith('image/');
            if (isImage) {
                const img = document.createElement('img');
                img.src = fileObj.localPath;
                item.appendChild(img);
            } else {
                const icon = document.createElement('div');
                icon.className = 'file-icon';
                icon.textContent = '📄';
                item.appendChild(icon);
            }

            const removeBtn = document.createElement('div');
            removeBtn.className = 'remove-attachment';
            removeBtn.textContent = '×';
            removeBtn.onclick = () => {
                attachedFiles.splice(index, 1);
                updateAttachmentPreview();
                session?.composerChanged();
            };
            item.appendChild(removeBtn);
            attachmentPreviewArea.appendChild(item);
        });
    };

    const sendMessage = async (messageContent) => {
        if (!messageContent.trim() && attachedFiles.length === 0) return;
        if (!agentConfig || !session) return;

        const uiAttachments = [];
        if (attachedFiles.length > 0) {
            attachedFiles.forEach(af => {
                const fileManagerData = af._fileManagerData || {};
                uiAttachments.push({
                    type: fileManagerData.type,
                    src: af.localPath,
                    name: af.originalName,
                    size: af.file.size,
                    _fileManagerData: fileManagerData
                });
            });
        }

        const sentAt = Date.now();
        const userMessage = {
            role: 'user',
            content: messageContent,
            timestamp: sentAt,
            id: `user_msg_${sentAt}_${Math.random().toString(36).slice(2, 8)}`,
            attachments: uiAttachments
        };
        const draft = { text: messageInput.value, files: attachedFiles };
        messageInput.value = '';
        attachedFiles = [];
        updateAttachmentPreview();

        // 提问交给聊天核心，回复气泡由核心的视图画出；没收下时气泡已撤掉，草稿放回输入框。
        try {
            await session.send(userMessage);
        } catch (error) {
            console.error('[Assistant] Message not sent:', error);
            if (!messageInput.value && !attachedFiles.length) {
                messageInput.value = draft.text || messageContent;
                attachedFiles = draft.files;
                updateAttachmentPreview();
            }
            notifyUser(`消息未能发出：${error.message}`);
        }
    };

    if (attachFileBtn) {
        attachFileBtn.addEventListener('click', async () => {
            if (!agentId) return;
            const result = await window.electronAPI.selectFilesToSend(agentId, 'assistant_chat');
            if (result && result.success && result.attachments) {
                result.attachments.forEach(att => {
                    if (!att.error) {
                        attachedFiles.push({
                            file: { name: att.name, type: att.type, size: att.size },
                            localPath: att.internalPath,
                            originalName: att.name,
                            _fileManagerData: att
                        });
                    }
                });
                updateAttachmentPreview();
                // 修复：附加文件后强制聚焦输入框，防止窗口丢失焦点
                messageInput.focus();
            }
        });
    }

    sendMessageBtn.addEventListener('click', () => sendMessage(messageInput.value));
    messageInput.addEventListener('input', () => session?.composerChanged());
    messageInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendMessage(messageInput.value);
        }
    });

    // --- Paste Handler ---
    messageInput.addEventListener('paste', async (event) => {
        const clipboardData = event.clipboardData || window.clipboardData;
        if (!clipboardData) return;

        const items = clipboardData.items;
        let hasFile = false;
        for (let i = 0; i < items.length; i++) {
            if (items[i].kind === 'file') {
                hasFile = true;
                break;
            }
        }

        if (hasFile) {
            event.preventDefault();
            if (!agentId) return;
            for (let i = 0; i < items.length; i++) {
                if (items[i].kind === 'file') {
                    const file = items[i].getAsFile();
                    if (file) {
                        await handlePastedFile(file);
                    }
                }
            }
        }
    });

    async function handlePastedFile(file) {
        const reader = new FileReader();
        reader.onload = async (e) => {
            const arrayBuffer = e.target.result;
            const fileBuffer = new Uint8Array(arrayBuffer);
            const results = await window.electronAPI.handleFileDrop(agentId, 'assistant_chat', [{
                name: file.name,
                type: file.type || 'application/octet-stream',
                data: fileBuffer,
                size: file.size
            }]);
            if (results && results.length > 0 && results[0].success && results[0].attachment) {
                const att = results[0].attachment;
                attachedFiles.push({
                    file: { name: att.name, type: att.type, size: att.size },
                    localPath: att.internalPath,
                    originalName: att.name,
                    _fileManagerData: att
                });
                updateAttachmentPreview();
                // 修复：粘贴文件后强制聚焦输入框，防止窗口丢失焦点
                messageInput.focus();
            }
        };
        reader.readAsArrayBuffer(file);
    }
});
