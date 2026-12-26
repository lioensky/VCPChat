// Voicechatmodules/voicechat.js
import { createChatHistoryMutationAuthority } from '../modules/chat/chatHistoryMutationAuthority.js';
import { createChatRepository } from '../modules/chat/chatRepository.js';
import { createAuxChatSession, mountAuxChatNotice } from '../modules/renderer/auxChatSession.js';
import { createMessageRenderer } from '../modules/messageRenderer.js';
import { createStreamProjection } from '../modules/renderer/streamManager.js';
import { createStreamTransientHistory } from '../modules/chat/streamTransientHistory.js';
import { createTtsSurfaceOwner } from '../modules/renderer/ttsSurfaceOwner.js';
import { createStreamSpeechOwner } from '../modules/renderer/streamSpeechOwner.js';

const streamManager = createStreamProjection();
const messageRenderer = createMessageRenderer({ streamManager });

document.addEventListener('DOMContentLoaded', () => {
    const chatMessagesDiv = document.getElementById('chatMessages');
    const messageInput = document.getElementById('messageInput');
    const sendMessageBtn = document.getElementById('sendMessageBtn');
    const agentAvatarImg = document.getElementById('agentAvatar');
    const agentNameSpan = document.getElementById('currentChatAgentName');
    const voiceInputShortcutStatus = document.getElementById('voiceInputShortcutStatus');
    const closeBtn = document.getElementById('close-btn-voicechat');
    const toggleInputModeBtn = document.getElementById('toggleInputModeBtn');
    const keyboardIcon = document.getElementById('keyboard-icon');
    const micIcon = document.getElementById('mic-icon');
    let historyMutationAuthority = null;
    let ttsSurfaceOwner = null;
    let closing = false;
    let sendStarting = false;

    // Detect user gestures to unlock the shared Web Audio playback surface.
    function detectUserGesture() {
        ttsSurfaceOwner?.ensureAudioContext();
        document.querySelectorAll('.audio-playback-hint, .audio-playback-error').forEach(el => el.remove());
    }

    // Add gesture listeners to enable audio
    document.addEventListener('click', detectUserGesture, { once: true });
    document.addEventListener('keydown', detectUserGesture, { once: true });
    chatMessagesDiv.addEventListener('click', detectUserGesture, { once: true });
    sendMessageBtn.addEventListener('click', detectUserGesture, { once: true });
    messageInput.addEventListener('keydown', detectUserGesture, { once: true });

    let agentConfig = null;
    let agentId = null;
    let globalSettings = {};
    let currentChatHistory = [];
    // 会话：发送、停止、重新回复都交给聊天核心，这里只显示。话题在第一次发送时才建。
    let session = null;
    let sessionBusy = false;
    let inputMode = 'text'; // 'text' or 'voice'
    const markedInstance = new window.marked.Marked({ gfm: true, breaks: true });
    // 语音模式的系统提示追加与强制流式：随每次提交交给请求组装方。
    const VOICE_SUBMIT_OPTIONS = Object.freeze({
        systemPromptAppend: '当前处于语音模式中，你的回复应当口语化，内容简短直白。由于用户输入同样是语音识别模型构成，注意自主判断、理解其中的同音错别字或者错误语义识别。',
        stream: true,
    });

    // Local UI Helper for this window
    const uiHelperFunctions = {
        scrollToBottom: () => {
            chatMessagesDiv.scrollTop = chatMessagesDiv.scrollHeight;
        },
        autoResizeTextarea: (textarea) => {
            textarea.style.height = 'auto';
            const scrollHeight = textarea.scrollHeight;
            const maxHeight = parseInt(getComputedStyle(textarea).maxHeight, 10) || Infinity;
            textarea.style.height = `${Math.min(scrollHeight, maxHeight)}px`;
        },
        // 右键菜单（重新回复、删除）要用的提示与确认；这个窗口没有通用的提示层，借用状态栏与系统确认框。
        showToastNotification: (message) => {
            if (!voiceInputShortcutStatus) return;
            voiceInputShortcutStatus.classList.remove('is-ready', 'is-active');
            voiceInputShortcutStatus.classList.add('is-error');
            voiceInputShortcutStatus.textContent = String(message);
        },
        showConfirmDialog: async (message) => window.confirm(String(message)),
    };

    // --- Event Listeners ---
    closeBtn.addEventListener('click', async () => {
        closeBtn.disabled = true;
        closing = true;
        window.electronAPI.voiceChatSessionReady?.(false);
        try {
            // 历史已由聊天核心存好：这里只停下回复，并按内容给话题起名。
            await session?.close();
        } finally {
            disposeLocalHold();
            speech?.dispose();
            await ttsSurfaceOwner?.dispose();
            ttsSurfaceOwner = null;
            await streamManager.dispose();
            await messageRenderer.disposeRootResources(chatMessagesDiv);
            messageRenderer.disposeRendererResources();
            await historyMutationAuthority?.dispose();
            window.close();
        }
    });

    // 语音会话用的是普通话题；还没发过消息时没有话题。
    function getVoiceTopicId() {
        return session?.topicId() || null;
    }

    let speech = null;
    let renderAuxNotice = null;
    function applySessionState(state) {
        const wasBusy = sessionBusy;
        sessionBusy = state.busy;
        messageInput.disabled = state.busy;
        sendMessageBtn.disabled = state.busy;
        renderAuxNotice?.(state);
        if (wasBusy && !state.busy && !closing) messageInput.focus();
    }
    // --- Click Handler for Images and Links ---
    chatMessagesDiv.addEventListener('click', (event) => {
        const target = event.target;

        // Handle image clicks
        if (target.tagName === 'IMG' && target.closest('.message-content')) {
            event.preventDefault();
            const imageUrl = target.src;
            const imageTitle = target.alt || '图片预览';
            const theme = document.body.classList.contains('light-theme') ? 'light' : 'dark';
            console.log(`[VoiceChat] Image clicked. Opening in new window. URL: ${imageUrl}`);
            window.electronAPI.openImageInNewWindow(imageUrl, imageTitle, theme);
            return;
        }

        // Handle link clicks
        if (target.tagName === 'A' && target.href) {
            event.preventDefault();
            const url = target.href;
            // Ensure it's a web link before opening
            if (url.startsWith('http:') || url.startsWith('https:')) {
                console.log(`[VoiceChat] Link clicked. Opening externally. URL: ${url}`);
                window.electronAPI.sendOpenExternalLink(url);
            }
            return;
        }
    });

    const sendComposer = () => {
        if (!messageInput.value.trim()) return;
        sendMessage(messageInput.value).catch(error => {
            console.warn('[VoiceChat]', error.message);
            uiHelperFunctions.showToastNotification(`消息未能发出：${error.message}`);
        });
    };
    sendMessageBtn.addEventListener('click', sendComposer);
    messageInput.addEventListener('input', () => session?.composerChanged());
    messageInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendComposer();
        }
    });
    toggleInputModeBtn.disabled = true;
    toggleInputModeBtn.title = '请使用全局按住说话快捷键';

    // --- Initialization ---
    // 等待 electronAPI 加载完成
    function waitForElectronAPI(callback, maxAttempts = 50) {
        let attempts = 0;

        function check() {
            attempts++;
            if (window.electronAPI) {
                console.log('[VoiceChat] electronAPI 已加载');
                callback();
            } else if (attempts < maxAttempts) {
                console.log(`[VoiceChat] 等待 electronAPI 加载... (${attempts}/${maxAttempts})`);
                setTimeout(check, 100);
            } else {
                console.error('[VoiceChat] electronAPI 加载超时');
                agentNameSpan.textContent = "错误";
                chatMessagesDiv.innerHTML = `<div class="message-item system"><p style="color: var(--danger-color);">electronAPI加载失败，请重启应用</p></div>`;
            }
        }

        check();
    }

    function getVoiceRuntimeSettings(settings = {}) {
        return {
            voiceMode: settings.voiceMode === 'network' ? 'network' : 'local',
            voiceInputMode: ['windows_voice_typing', 'right_alt_hold', 'local_sensevoice'].includes(settings.voiceInputMode)
                ? settings.voiceInputMode
                : 'windows_voice_typing',
            localSttLanguage: ['auto', 'zh', 'en', 'yue', 'ja', 'ko'].includes(settings.localSttLanguage)
                ? settings.localSttLanguage
                : 'auto',
            voiceInputShortcut: settings.voiceInputShortcut || 'F7',
            voiceNetworkSettings: settings.voiceNetworkSettings || { providerUrl: '', providerKey: '' },
            voiceLocalSettings: settings.voiceLocalSettings || { sovitsUrl: '', sovitsKey: '' }
        };
    }

    function getVoiceModeLabel(runtimeSettings) {
        return runtimeSettings.voiceMode === 'network' ? '网络语音模式' : '本地语音模式';
    }

    function isLocalSttMode() {
        return globalSettings.voiceInputMode === 'local_sensevoice';
    }

    function getIdlePlaceholder() {
        return isLocalSttMode()
            ? `按住 ${globalSettings.voiceInputShortcut || 'F7'} 说话，松开后本地识别并发送...`
            : '输入消息或使用全局语音快捷键...';
    }

    // 主界面切换语音输入模式后，主进程会重新配置快捷键并广播注册状态；这里据此重载设置
    async function refreshVoiceRuntimeSettings() {
        if (!agentId) return;
        try {
            const latest = await window.electronAPI.loadSettings();
            globalSettings = { ...latest, ...getVoiceRuntimeSettings(latest) };
            if (agentConfig) {
                agentNameSpan.textContent = `${agentConfig.name} - ${getVoiceModeLabel(globalSettings)}`;
            }
            if (inputMode === 'text') {
                messageInput.placeholder = getIdlePlaceholder();
            }
        } catch (error) {
            console.warn('[VoiceChat] Failed to refresh voice settings:', error);
        }
    }

    waitForElectronAPI(() => {
        window.electronAPI.onVoiceChatData(async (data) => {
        console.log('Received voice chat data:', data);
        const { agentId: receivedAgentId, theme } = data;

        agentId = receivedAgentId;
        globalSettings = await window.electronAPI.loadSettings();
        globalSettings = {
            ...globalSettings,
            ...getVoiceRuntimeSettings(globalSettings)
        };
        agentConfig = await window.electronAPI.getAgentConfig(agentId);

        if (!agentConfig || agentConfig.error) {
            agentNameSpan.textContent = "错误";
            chatMessagesDiv.innerHTML = `<div class="message-item system"><p style="color: var(--danger-color);">加载助手配置失败: ${agentConfig?.error || '未知错误'}</p></div>`;
            return;
        }

        document.body.classList.toggle('light-theme', theme === 'light');
        document.body.classList.toggle('dark-theme', theme === 'dark');
        const nativeStatus = await window.electronAPI.getNativeVoiceInputStatus?.();
        renderVoiceInputShortcutStatus(
            nativeStatus?.shortcut?.registered
                ? {
                    success: true,
                    registered: true,
                    shortcut: nativeStatus.shortcut.value || globalSettings.voiceInputShortcut,
                }
                : {
                    success: false,
                    registered: false,
                    error: `快捷键 ${globalSettings.voiceInputShortcut} 未注册`,
                }
        );
        if (nativeStatus?.shortcut?.registered && isLocalSttMode()) {
            renderLocalHoldReady();
        }
        agentAvatarImg.src = agentConfig.avatarUrl || `../${window.vcpDefaultAvatar?.forAgent(agentId) || 'assets/default_avatar.png'}`;
        agentNameSpan.textContent = `${agentConfig.name} - ${getVoiceModeLabel(globalSettings)}`;
        messageInput.placeholder = getIdlePlaceholder();

        if (closing) return;
        initializeRenderer();
        window.electronAPI.voiceChatSessionReady?.(true);
        });
    });

    // 停止交给聊天核心：已收到的部分照常保存，气泡由核心的视图收尾。
    async function interruptActiveVoiceRequest() {
        if (!session) return { success: false, error: '语音会话尚未就绪。' };
        return session.stop();
    }

    function initializeRenderer() {
        if (messageRenderer) {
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
                set: () => {}
            };
            const globalSettingsRef = {
                get: () => globalSettings,
                set: (newSettings) => { globalSettings = newSettings; }
            };
            const topicIdRef = {
                get: () => getVoiceTopicId(),
                set: () => {}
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
                uiHelper: uiHelperFunctions, // Pass the local helper
                messageCommands: { handleSendMessage: text => sendMessage(text) },
                summarizeTopicFromMessages: window.summarizeTopicFromMessages || (async () => ""),
                handleCreateBranch: () => {}, // Stub
                interruptHandler: {
                    interrupt: interruptActiveVoiceRequest,
                },
            });
            ttsSurfaceOwner = createTtsSurfaceOwner({
                subscribePlay: callback => window.electronAPI.onPlayTtsAudio(callback),
                subscribeStop: callback => window.electronAPI.onStopTtsAudio(callback),
                createAudioContext: () => new (window.AudioContext || window.webkitAudioContext)(),
                decodeBase64: value => Uint8Array.from(
                    atob(value),
                    character => character.charCodeAt(0)
                ).buffer,
                updateSpeakingIndicator: (messageId, active) => {
                    const messageItem = chatMessagesDiv.querySelector(
                        `.message-item[data-message-id="${messageId}"]`
                    );
                    if (!messageItem) return;
                    const avatar = messageItem.querySelector('.chat-avatar');
                    messageItem.classList.toggle('speaking-active', active);
                    avatar?.classList.toggle('speaking', active);
                    if (avatar) {
                        avatar.title = active ? '正在朗读，点击头像停止' : '';
                        avatar.setAttribute('aria-label', active ? '停止朗读' : 'Agent 头像');
                    }
                },
                showError: message => console.error(`[VoiceChat] ${message}`),
            });
            ttsSurfaceOwner.mount();

            speech = createStreamSpeechOwner({
                document,
                render: source => markedInstance.parse(source),
                speak: (text, messageId, options) => playTTS(text, messageId, options),
                stop: () => window.electronAPI.sovitsStop?.(),
                resetPlayback: () => ttsSurfaceOwner?.stopPlayback(),
                subscribeStop: callback => window.electronAPI.onStopTtsAudio(callback),
            });
            renderAuxNotice = mountAuxChatNotice({ root: chatMessagesDiv, getSession: () => session, api: window.electronAPI });
            session = createAuxChatSession({
                api: window.electronAPI,
                getAgent: () => (agentConfig ? {
                    id: agentId, name: agentConfig.name, avatarUrl: agentConfig.avatarUrl,
                    avatarColor: agentConfig.avatarCalculatedColor,
                } : null),
                topicTitle: () => `语音通话 ${new Date().toLocaleString()}`,
                submitOptions: () => VOICE_SUBMIT_OPTIONS,
                stream: streamManager,
                speech,
                view: {
                    getHistory: () => currentChatHistory,
                    setHistory: history => { currentChatHistory = history; },
                    render: message => messageRenderer.renderMessage(message),
                    remove: id => messageRenderer.removeMessageById(id, false),
                    async redraw(history) {
                        messageRenderer.clearChat();
                        currentChatHistory = history;
                        for (const message of history) await messageRenderer.renderMessage(message, true);
                        uiHelperFunctions.scrollToBottom();
                    },
                },
                composer: {
                    // 没能发出、被撤回的提问放回输入框，接在已有文字之前。
                    restore: message => {
                        const text = typeof message?.content === 'string' ? message.content : '';
                        if (text) messageInput.value = messageInput.value ? `${text} ${messageInput.value}` : text;
                    },
                    // 放回的字只在这个输入框里：用户发出去或清掉之后，会话才向核心签收。
                    isEmpty: () => !messageInput.value.trim(),
                },
                onState: applySessionState,
                // 桌宠据此认出哪个话题属于语音窗口
                onTopic: topicId => { if (topicId) window.electronAPI.voiceChatSessionTopic?.(topicId); },
                summarize: window.summarizeTopicFromMessages || null,
            });
            messageRenderer.setContextMenuDependencies({ coreSubmitOptions: session.submitOptions });
            console.log('[VoiceChat] Shared messageRenderer initialized.');
        } else {
            console.error('[VoiceChat] shared message renderer provider is not available.');
        }
    }

    function applyNativeCapturePresentation(active) {
        inputMode = active ? 'voice' : 'text';
        keyboardIcon.style.display = active ? 'none' : 'block';
        micIcon.style.display = active ? 'block' : 'none';
        toggleInputModeBtn.setAttribute('aria-pressed', String(active));
        let activePlaceholder;
        if (isLocalSttMode()) {
            activePlaceholder = '正在录音，松开快捷键后本地识别...';
        } else {
            const voiceInputModeLabel = globalSettings.voiceInputMode === 'right_alt_hold'
                ? '右 Alt'
                : 'Win+H';
            activePlaceholder = `正在使用 ${voiceInputModeLabel} 系统听写...`;
        }
        messageInput.placeholder = active ? activePlaceholder : getIdlePlaceholder();
    }

    function renderVoiceInputShortcutStatus(status, state = null) {
        if (!voiceInputShortcutStatus) return;
        voiceInputShortcutStatus.classList.remove('is-ready', 'is-active', 'is-error');

        if (state === 'active') {
            voiceInputShortcutStatus.classList.add('is-active');
            voiceInputShortcutStatus.textContent = `${status?.shortcut || globalSettings.voiceInputShortcut || '快捷键'} 已触发`;
            return;
        }

        if (status?.success && status?.registered !== false) {
            voiceInputShortcutStatus.classList.add('is-ready');
            voiceInputShortcutStatus.textContent = `${status.shortcut || globalSettings.voiceInputShortcut || '快捷键'} 已注册`;
            return;
        }

        const error = status?.error || '快捷键未注册';
        voiceInputShortcutStatus.classList.add('is-error');
        voiceInputShortcutStatus.textContent = error;
        voiceInputShortcutStatus.title = error;
    }

    // --- 本地 SenseVoice 按住说话 ---
    // 主进程在 local_sensevoice 模式下把快捷键的物理按下/松开原样转发过来；
    // 小窗自行录音，松开后交给本地识别子进程，结果直接发送。
    const LOCAL_HOLD_MIN_MS = 300;
    const LOCAL_HOLD_MAX_SECONDS = 180;
    const localHold = {
        recorder: null,
        startPromise: null,
        startedAt: 0,
        maxTimer: null,
        busy: false,
    };

    function isLocalHoldInProgress() {
        return Boolean(localHold.startPromise || localHold.busy);
    }

    function getLocalHoldRecorder() {
        if (!localHold.recorder) {
            const RecorderClass = window.VcpVoice?.AudioRecorder;
            if (RecorderClass) localHold.recorder = new RecorderClass();
        }
        return localHold.recorder;
    }

    function renderLocalHoldStatus(text, state) {
        if (!voiceInputShortcutStatus) return;
        voiceInputShortcutStatus.classList.remove('is-ready', 'is-active', 'is-error');
        voiceInputShortcutStatus.classList.add(`is-${state}`);
        voiceInputShortcutStatus.textContent = text;
        voiceInputShortcutStatus.title = text;
    }

    function renderLocalHoldReady() {
        renderLocalHoldStatus(`${globalSettings.voiceInputShortcut || 'F7'} 按住说话`, 'ready');
    }

    function submitVoiceText(text) {
        // 上一轮回复仍在进行：不并发发送，把识别结果留在输入框里
        if (sessionBusy) {
            messageInput.value = messageInput.value ? `${messageInput.value} ${text}` : text;
            return;
        }
        messageInput.value = text;
        sendMessage(text).catch(error => {
            console.error('[VoiceChat] Failed to send captured voice text:', error);
            messageInput.value = text;
        });
    }

    function beginLocalHold() {
        if (isLocalHoldInProgress() || !agentConfig) return;
        const recorder = getLocalHoldRecorder();
        if (!recorder) {
            renderLocalHoldStatus('录音组件不可用', 'error');
            return;
        }

        // 按住说话即打断正在播放的朗读，也避免把 TTS 录进去
        window.electronAPI.sovitsStop?.();
        localHold.startedAt = Date.now();
        applyNativeCapturePresentation(true);
        renderLocalHoldStatus('正在录音，松开结束', 'active');
        localHold.startPromise = recorder.start().then(() => true, error => {
            console.error('[VoiceChat] Local hold recording failed to start:', error);
            const isPermission = error?.name === 'NotAllowedError' || /permission/i.test(error?.message || '');
            renderLocalHoldStatus(isPermission ? '麦克风权限未开启' : '麦克风启动失败', 'error');
            return false;
        });
        clearTimeout(localHold.maxTimer);
        localHold.maxTimer = setTimeout(() => {
            endLocalHold().catch(() => {});
        }, LOCAL_HOLD_MAX_SECONDS * 1000);
    }

    async function endLocalHold() {
        const startPromise = localHold.startPromise;
        if (!startPromise) return;
        localHold.startPromise = null;
        clearTimeout(localHold.maxTimer);
        localHold.maxTimer = null;
        localHold.busy = true;

        try {
            // 松开可能早于麦克风就绪，先等启动完成再停止
            const started = await startPromise;
            if (!started) return;
            const heldMs = Date.now() - localHold.startedAt;
            const wavBlob = await localHold.recorder.stop({
                speech: true,
                maxSeconds: LOCAL_HOLD_MAX_SECONDS,
            });
            if (heldMs < LOCAL_HOLD_MIN_MS || !wavBlob) {
                renderLocalHoldStatus('按住时间太短', 'error');
                return;
            }

            renderLocalHoldStatus('正在本地识别...', 'active');
            messageInput.placeholder = '正在本地识别...';
            const sttStatus = await window.electronAPI.getLocalSttStatus?.();
            if (sttStatus?.phase !== 'ready') {
                renderLocalHoldStatus('本地语音资源包未安装', 'error');
                return;
            }
            const wav = new Uint8Array(await wavBlob.arrayBuffer());
            const result = await window.electronAPI.transcribeLocalStt({
                wav,
                language: globalSettings.localSttLanguage || 'auto',
            });
            if (!result?.success) {
                renderLocalHoldStatus(`识别失败：${result?.error || '未知错误'}`, 'error');
                return;
            }
            const text = String(result.text || '').trim();
            if (!text) {
                renderLocalHoldStatus('未识别到语音', 'error');
                return;
            }
            renderLocalHoldReady();
            submitVoiceText(text);
        } catch (error) {
            console.error('[VoiceChat] Local hold transcription failed:', error);
            renderLocalHoldStatus('本地识别失败，请重试', 'error');
        } finally {
            localHold.busy = false;
            applyNativeCapturePresentation(false);
        }
    }

    function disposeLocalHold() {
        clearTimeout(localHold.maxTimer);
        localHold.maxTimer = null;
        localHold.startPromise = null;
        try {
            localHold.recorder?.dispose();
        } catch (_) {}
        localHold.recorder = null;
    }

    window.electronAPI.onVoiceInputLocalHold?.((payload) => {
        if (payload?.phase === 'down') {
            beginLocalHold();
        } else if (payload?.phase === 'up') {
            endLocalHold().catch(() => {});
        }
    });

    window.electronAPI.onVoiceInputShortcutStatus?.((status) => {
        // 注册类状态（不带 active）意味着快捷键被重新配置，可能是主界面切换了语音输入模式
        if (status && !('active' in status)) {
            refreshVoiceRuntimeSettings().then(() => {
                if (status.success && isLocalSttMode() && !isLocalHoldInProgress()) {
                    renderLocalHoldReady();
                }
            });
        }
        if (isLocalHoldInProgress()) return;
        applyNativeCapturePresentation(status?.active === true);
        renderVoiceInputShortcutStatus(status, status?.active === true ? 'active' : null);
        if (status?.success) return;
        const error = status?.error || '语音输入快捷键注册失败';
        console.warn('[VoiceChat] Voice input shortcut unavailable:', error);
        if (inputMode === 'text') {
            messageInput.placeholder = `快捷键不可用：${error}`;
        }
    });

    window.electronAPI.onVoiceInputCapturedText?.((payload) => {
        const text = String(payload?.text || '').trim();
        applyNativeCapturePresentation(false);
        if (!text) return;
        submitVoiceText(text);
    });

    // 提问交给聊天核心；核心收下即算送达（桌宠据此回执），回复气泡由核心的视图画出。
    // 没收下时气泡已撤掉，文字留在输入框，由调用方决定怎么提示。
    const sendMessage = async (messageContent, { deadline, preserveDraft = false } = {}) => {
        if (closing || !session || !agentConfig) throw new Error('语音会话尚未就绪或正在关闭');
        if (sendStarting || sessionBusy) throw new Error('语音会话上一条还在回复中');
        if (!messageContent.trim()) throw new Error('没有内容');
        sendStarting = true;
        try {
            const sentAt = Date.now();
            const userMessage = {
                role: 'user', content: messageContent, timestamp: sentAt,
                id: `user_msg_${sentAt}_${Math.random().toString(36).slice(2, 8)}`,
            };
            const draft = messageInput.value;
            if (!preserveDraft) messageInput.value = '';
            try {
                return await session.send(userMessage, { deadline });
            } catch (error) {
                if (!preserveDraft && !messageInput.value) messageInput.value = draft;
                throw error;
            }
        } finally {
            sendStarting = false;
        }
    };

    const disposePetSend = window.electronAPI.onVoiceChatDeskPetSend?.(async (request = {}) => {
        const { requestId, text, deadline } = request;
        const reply = result => window.electronAPI.voiceChatDeskPetResult?.({ requestId, ...result });
        if (typeof requestId !== 'string' || typeof text !== 'string') return;
        if (!Number.isFinite(deadline) || Date.now() > deadline) {
            reply({ success: false, error: '消息投递已过期，请重新发送' });
            return;
        }
        try {
            await sendMessage(text, { deadline, preserveDraft: true });
            reply({ success: true });
        } catch (error) {
            reply({ success: false, error: error.message });
            console.error('[VoiceChat] 桌宠消息发送失败：', error);
        }
    });
    const disposePetInterrupt = window.electronAPI.onVoiceChatDeskPetInterrupt?.(() => {
        interruptActiveVoiceRequest().catch(error => console.warn('[VoiceChat]', error));
    });
    window.addEventListener('pagehide', () => {
        // 直接关系统窗口：没人听了，停下回复；已收到的部分由核心保存。
        if (!closing) session?.stop().catch(() => {});
        closing = true;
        window.electronAPI.voiceChatSessionReady?.(false);
        disposePetSend?.();
        disposePetInterrupt?.();
    }, { once: true });

    function playTTS(text, msgId, streamOptions = {}) {
        if (!text) return;

        if (!agentConfig.ttsVoicePrimary || agentConfig.ttsVoicePrimary === "") {
            console.warn(`[VoiceChat] TTS voice not configured for this agent. Skipping TTS for message ${msgId}`);
            return;
        }

        console.log(`[VoiceChat] Requesting TTS for message ${msgId}`, {
            voiceMode: globalSettings.voiceMode || 'local',
            networkProviderUrl: globalSettings.voiceNetworkSettings?.providerUrl || '',
            localSovitsUrl: globalSettings.voiceLocalSettings?.sovitsUrl || ''
        });
        window.electronAPI.sovitsSpeak({
            ...streamOptions,
            text: text,
            voice: agentConfig.ttsVoicePrimary,
            speed: agentConfig.ttsSpeed,
            msgId: msgId,
            ttsRegex: agentConfig.ttsRegexPrimary,
            directorPrompts: agentConfig.ttsDirectorPrompts,
            voiceSecondary: agentConfig.ttsVoiceSecondary,
            ttsRegexSecondary: agentConfig.ttsRegexSecondary
        });
    }

    // Listen for theme updates from the main process
    window.electronAPI.onThemeUpdated((theme) => {
        console.log(`[VoiceChat Window] Theme updated to: ${theme}`);
        document.body.classList.toggle('light-theme', theme === 'light');
        document.body.classList.toggle('dark-theme', theme !== 'light');
    });

});
