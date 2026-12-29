import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const read = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const exists = file => fs.existsSync(new URL(`../${file}`, import.meta.url));
const canonicalTextDigest = source => crypto.createHash('sha256')
    .update(source.replace(/\r\n/g, '\n'))
    .digest('hex');
const document = new JSDOM(read('main.html')).window.document;

assert.equal(canonicalTextDigest('line one\nline two\n'), canonicalTextDigest('line one\r\nline two\r\n'),
    'reviewed text baselines must be independent from the checkout line-ending policy');

for (const retiredFile of [
    'modules/uiModeManager.js',
    'modules/ui-system/settings-settlement.js',
    'modules/ui-system/ui-mode-controller.js',
    'modules/ui-system/vcp-page-rebuild.js',
    'modules/ui-system/vcp-ui-runtime-bootstrap.js',
    'styles/ui-system/runtime.css',
]) {
    assert.equal(exists(retiredFile), false, `${retiredFile} must not return without a production consumer`);
}
assert.equal(document.documentElement.dataset.uiMode, 'next', 'main.html must declare the canonical presentation');
const { describeApis } = createRequire(import.meta.url)('../preloads/core/registry.js');
for (const api of describeApis()) {
    assert.notEqual(api.name, 'onUiModeUpdated',
        'preload must not expose the retired presentation subscription');
    assert.notEqual(api.channel, 'ui-mode-updated',
        'preload must not expose a presentation subscription without a sender and consumer');
}
assert.doesNotMatch(read('modules/renderer/streamManager.js'), /\binitStreamManager\b/,
    'StreamProjection must not retain the retired initStreamManager compatibility facade');

const canonicalIds = [
    'nextUiTopbar', 'nextUiAddTabBtn', 'nextUiCreateItemBtn',
    'nextUiAccountMenuTrigger', 'nextUiNotificationMenuBtn',
    'chatMessages', 'messageInput', 'sendMessageBtn', 'agentList',
    'tabContentTopics', 'tabContentSettings', 'notificationsList',
];
for (const id of canonicalIds) {
    assert.equal(document.querySelectorAll(`#${id}`).length, 1,
        `canonical/upstream shared element #${id} must exist exactly once`);
}

const retiredMainIds = [
    'createNewAgentBtn', 'createNewGroupBtn', 'openForumBtn',
    'themeToggleBtn', 'clearNotificationsBtn', 'doNotDisturbBtn',
    'minimize-to-tray-btn', 'minimize-btn', 'maximize-btn', 'restore-btn',
    'close-btn', 'settings-btn', 'title-bar-seam-fixer',
];
for (const id of retiredMainIds) {
    assert.equal(document.getElementById(id), null, `retired main control #${id} must not return`);
}

const mainRuntimeFiles = [
    'renderer.js',
    'modules/event-listeners.js',
    'modules/uiManager.js',
    'modules/filterManager.js',
    'modules/ui-helpers.js',
    'Groupmodules/grouprenderer.js',
];
for (const file of mainRuntimeFiles) {
    const source = read(file);
    for (const id of retiredMainIds) {
        assert.equal(source.includes(id), false,
            `${file} must not silently wire the retired main control #${id}`);
    }
}

const rendererSource = read('renderer.js');
assert.match(rendererSource, /createMainChatDomBindings\(document\)/,
    'renderer composition must resolve its fixed main-window DOM through one explicit adapter');
assert.match(rendererSource, /createTopicSelectionReadiness\(\)/,
    'renderer composition must own the topic-selection readiness capability');
assert.doesNotMatch(rendererSource, /__vcpRendererReady|__vcpPendingTopicSelection/,
    'renderer must not publish topic readiness through ambient window fields');
assert.doesNotMatch(rendererSource, /const chatMessagesDiv = document\.getElementById|const messageInput = document\.getElementById|const sendMessageBtn = document\.getElementById/,
    'renderer must not recreate canonical chat DOM bindings outside the composition adapter');
assert.match(read('modules/renderer/mainChatDomBindings.js'), /export function createMainChatDomBindings\(document\)[\s\S]*Object\.freeze\(bindings\)/,
    'MainChatDomBindings must expose an immutable, document-owned capability closure');
const middleClickSource = read('modules/renderer/middleClickHandler.js');
assert.doesNotMatch(middleClickSource, /window\.(?:showForwardModal|ensureAudioContext)/,
    'middle-click actions must use Surface-injected forward/audio capabilities');
assert.doesNotMatch(read('modules/renderer/messageContextMenu.js'), /ownerWindow\.ensureAudioContext/,
    'context-menu audio activation must use its Surface capability');
assert.match(read('modules/renderer/streamProjectionRuntime.js'), /export function createStreamProjectionRuntime\(\)[\s\S]*return \{[\s\S]*messageRuntimeKeys/,
    'StreamProjection mutable maps must be created by an explicit Surface-owned runtime provider');
assert.doesNotMatch(read('modules/renderer/streamProjectionRuntime.js'), /\b(?:window|document|electronAPI)\b/,
    'StreamProjectionRuntime must remain independent from DOM and Electron');
for (const file of ['renderer.js', 'Flowlockmodules/flowlock-integration.js', 'Flowlockmodules/flowlock.js', 'VCPDistributedServer/Plugin/VChatAutoTTS/plugin.js']) {
    assert.doesNotMatch(read(file), /window\.(?:currentSelectedItem|currentTopicId)\b/,
        `${file} must consume the read-only VCPMainChatState capability instead of mutable selection globals`);
}
assert.match(rendererSource, /Object\.defineProperty\(window, ['"]VCPMainChatState['"], \{[\s\S]*value: Object\.freeze\(mainChatStateAuthority\.consumer\)[\s\S]*writable: false,[\s\S]*configurable: false/,
    'the composition root must expose a frozen, non-replaceable read-only main-chat state consumer');
assert.doesNotMatch(read('modules/chat/mainChatStateAuthority.js'), /\b(?:window|document|electronAPI)\b/,
    'main chat state authority must remain independent from DOM and Electron');
assert.match(read('modules/topicListManager.js'), /topicSelectionReadiness\.isReady\(\)[\s\S]*topicSelectionReadiness\.defer/,
    'TopicListManager must consume the injected readiness capability');
assert.doesNotMatch(read('modules/topicListManager.js'), /__vcpRendererReady|__vcpPendingTopicSelection/,
    'TopicListManager must not read or write ambient renderer readiness fields');
const globalSettingsSource = read('modules/global-settings-manager.js');
const appearanceStudioSource = read('modules/ui-system/appearance-studio.js');
for (const [file, source] of [
    ['renderer.js', rendererSource],
    ['modules/global-settings-manager.js', globalSettingsSource],
    ['modules/ui-system/appearance-studio.js', appearanceStudioSource],
]) {
    assert.doesNotMatch(source, /(?:globalSettings|newSettings|draft|snapshot)\.uiMode|uiModeManager\.(?:apply|applyAsync)/,
        `${file} must not treat the retired main-window mode as live state`);
}
assert.doesNotMatch(appearanceStudioSource, /appearanceUiMode|enableNextUi|ui-mode-changed/,
    'Appearance Studio must only edit appearance, not a retired presentation switch');

const embeddedSource = read('modules/services/embeddedAppSessionManager.js');
assert.match(embeddedSource, /const uiMode = 'classic'/,
    'unmigrated child applications must keep an explicit upstream presentation policy');
assert.doesNotMatch(embeddedSource, /settings-updated|ui-mode-updated|subscribeSettings/,
    'main settings must not override the presentation policy of live child applications');

const vcpUiSource = read('modules/ui-system/vcp-ui.js');
assert.match(vcpUiSource, /_listen\(wa, 'wa-hide',[\s\S]*?event\.preventDefault\(\)[\s\S]*?finalize\(null\)/,
    'Web Awesome Modal dismissal must honor dismissibility and finalize the shared close contract');
assert.match(vcpUiSource, /_listen\(wa, 'wa-hide', event => \{[\s\S]*?event\.target !== wa[\s\S]*?_listen\(wa, 'wa-after-hide', event => \{[\s\S]*?event\.target !== wa/,
    'Web Awesome Modal must reject lifecycle events bubbled by nested components');
assert.match(vcpUiSource, /_listen\(wa, 'wa-after-hide',[\s\S]*?finalize\(null\)[\s\S]*?controller\.destroy\(\)/,
    'Web Awesome Modal teardown must defensively finalize before destroying resources');

const creationSource = read('modules/ui-system/next-shell/creation-controller.js');
assert.doesNotMatch(creationSource, /getSnapshot|whenSettled|pendingOperations|listeners|\brevision\b|\boperationId\b/,
    'creation must not expose test-only settlement state');
assert.match(creationSource, /await webAwesome\.loadComponents\(\)[\s\S]*?REQUIRED_WEB_AWESOME_COMPONENTS\.filter\(tag => !webAwesome\.isDefined\(tag\)\)/,
    'creation must await its own Web Awesome dependency before choosing a Surface kernel');
assert.doesNotMatch(creationSource, /SurfaceController \?|buildControls\(\(name, options\) => ui\.create/,
    'creation must not retain a direct no-Surface construction path');
assert.match(creationSource, /kernelPreference:\s*webAwesomeReady \? 'web-awesome' : 'native'/,
    'canonical creation must choose one explicit kernel before mounting');
assert.match(creationSource, /Web Awesome creation kernel unavailable; using native kernel/,
    'canonical creation must retain a native fallback when Web Awesome fails');
assert.match(creationSource, /modal\.update\(\{ dismissible: false, closeOnBackdrop: false \}\)/,
    'durable Agent/group creation must lock user dismissal at its commit boundary');
assert.match(creationSource, /modal\.update\(\{ dismissible: true, closeOnBackdrop: true \}\)/,
    'failed creation must restore user dismissal controls');

const surfaceSource = read('modules/ui-system/surface-controller.js');
assert.match(surfaceSource, /kernel === 'web-awesome'[\s\S]*?mountScope\?\.\(host\)[\s\S]*?this\.own\(releaseKernelScope/,
    'Web Awesome Surfaces must own and release their theme/token scope');

const commandsSource = read('modules/mainChatCommands.js');
assert.doesNotMatch(commandsSource, /\.click\s*\(/,
    'canonical commands must not proxy through presentation DOM clicks');
assert.match(commandsSource, /createAgent[\s\S]*?createGroup/,
    'canonical creation entries must remain shared business commands');

const itemListSource = read('modules/itemListManager.js');
assert.doesNotMatch(itemListSource, /assistant-catalog|getCatalogState|getCatalogSnapshot|whenSettled|catalogChannel/,
    'item list must not publish a test-only catalog store');

const chatRepositorySource = read('modules/chat/chatRepository.js');
assert.match(chatRepositorySource, /createChatRepository/,
    'ChatRepository must define the explicit history capability boundary');
assert.match(read('renderer.js'), /createChatRepository\(chatAPI\)[\s\S]*?chatRepository/,
    'ChatRepository must have a real main renderer consumer');
assert.match(read('renderer.js'), /topicListManager\.init\([\s\S]*?chatRepository,/,
    'TopicListManager must receive the shared ChatRepository at its production entry');
assert.match(read('renderer.js'), /searchManager\.init\([\s\S]*?chatRepository,/,
    'SearchManager must receive the shared ChatRepository at its production entry');
assert.match(read('renderer.js'), /createStreamTransientHistory\([\s\S]*?repository: chatRepository/,
    'the composition root must provide transient stream history from the shared ChatRepository');
assert.match(read('modules/messageRenderer.js'), /transientStreamHistory: mainRendererReferences\.transientStreamHistory/,
    'MessageRenderer must pass through the injected transient-history provider');
assert.doesNotMatch(read('modules/renderer/streamManager.js'), /chatRepository/,
    'StreamProjection must not retain direct repository authority');
// 历史只由聊天核心写：窗口只发意图和显示视图，主进程的改动化成带版本校验的 history 命令。
const chatCoreClientSource = read('modules/renderer/chatCoreClient.js');
assert.doesNotMatch(chatCoreClientSource, /saveChatHistory|saveGroupChatHistory|saveHistory|historyMutationAuthority/,
    'the window-side chat core client must only display; it must never persist history');
const coreHistoryWriterSource = read('modules/services/coreHistoryWriter.js');
assert.match(coreHistoryWriterSource, /command\('history'[\s\S]*expect/,
    'main-process history changes must go to the chat core with the expected revision');
assert.match(read('main.js'), /createCoreHistoryWriter\(/,
    'the main process must compose the core history writer');
// 语音与划词窗口的会话归聊天核心：窗口不自己发请求、不收旧流事件、不整段保存历史。
for (const auxiliaryWindow of ['Voicechatmodules/voicechat.js', 'rust_assistant_engine/ui/assistant.js']) {
    const auxiliarySource = read(auxiliaryWindow);
    assert.match(auxiliarySource, /createAuxChatSession\(/,
        `${auxiliaryWindow} must run its conversation through the chat core session`);
    assert.doesNotMatch(auxiliarySource, /sendToVCP|onVCPStreamEvent|interruptVcpRequest|historyMutationAuthority\.replace/,
        `${auxiliaryWindow} must not send requests, consume legacy stream events or save whole histories`);
}
const assistantHandlersSource = read('modules/ipc/assistantHandlers.js');
assert.match(assistantHandlersSource, /did-finish-load/, 'assistant context must wait for renderer load');
assert.match(assistantHandlersSource, /send\(['"]assistant-data['"]/, 'assistant context must be sent to the loaded renderer');
assert.match(read('modules/chat/chatDomRenderer.js'), /createChatDomRenderer/,
    'ChatDomRenderer must define the explicit root/teardown adapter');
assert.match(read('modules/chat/contentRuntime.js'), /createRenderModel/,
    'ContentRuntime must expose a DOM-free render-model operation');
assert.doesNotMatch(read('modules/chat/contentRuntime.js'), /from ['"]\.\.\/renderer\//,
    'ContentRuntime must not depend on renderer implementation modules');
assert.doesNotMatch(read('modules/chat/chatSurface.js'), /presentationState\?\.subscribe\?\.\(\(\) => \{\}\)/,
    'ChatSurface must not create a test-only no-op state subscription');
assert.match(read('modules/renderer/streamManager.js'), /createRenderModel\([\s\S]*PIPELINE_MODES\.STREAM_FAST/,
    'StreamManager must consume the DOM-free ContentRuntime render model');
assert.match(read('modules/messageRenderer.js'), /cleanupAnimationsInContent\(contentDiv\)[\s\S]*unobserveMessage\(messageItem\)/,
    'message teardown must release animation and visibility resources per root');
assert.match(read('modules/messageRenderer.js'), /cleanupChatMedia\(/);
assert.match(read('modules/renderer/mediaLifecycle.js'), /player\._vcpAudioCleanup\?\.\(\)/);
assert.match(read('modules/renderer/audioPlayer.js'), /vcpAudioCleanup[\s\S]*listenerDisposers[\s\S]*audio\.removeAttribute\('src'\)/,
    'audio controls must remove listeners and release media sources on root teardown');
assert.match(read('modules/messageRenderer.js'), /disposeRootResources[\s\S]*cleanupMessageDomResources/,
    'independent ChatSurface roots must have an explicit resource disposer');
assert.match(read('modules/messageRenderer.js'), /createRenderSessionAuthority[\s\S]*invalidateRenderSession\(root\)/,
    'message rendering must revoke progressive work per owning Surface root');
assert.doesNotMatch(read('modules/messageRenderer.js'), /let activeRenderSessionId\s*=/,
    'message rendering must not retain a module-wide scalar render generation');
assert.match(read('modules/messageRenderer.js'), /export function createMessageRenderer\(options = \{\}\)/,
    'message rendering must be created by an explicit Surface-owned factory');
assert.doesNotMatch(read('modules/messageRenderer.js'), /export const messageRenderer\s*=/,
    'message rendering must not expose a shared mutable singleton instance');
for (const [file, factory] of [
    ['modules/renderer/imageHandler.js', 'createImageHandler'],
    ['modules/renderer/emoticonUrlFixer.js', 'createEmoticonUrlFixer'],
    ['modules/renderer/contentProcessor.js', 'createContentProcessor'],
    ['modules/renderer/messageContextMenu.js', 'createMessageContextMenu'],
    ['modules/renderer/middleClickHandler.js', 'createMiddleClickHandler'],
    ['modules/renderer/visibilityOptimizer.js', 'createVisibilityOptimizer'],
]) {
    assert.match(read(file), new RegExp(`export function ${factory}\\(`),
        `${file} must expose a renderer-owned provider factory`);
}
for (const factory of ['createImageHandler', 'createVisibilityOptimizer', 'createEmoticonUrlFixer', 'createContentProcessor', 'createMessageContextMenu', 'createMiddleClickHandler']) {
    assert.match(read('modules/messageRenderer.js'), new RegExp(`${factory}\\(`),
        `each MessageRenderer must construct its own ${factory} provider`);
}
assert.doesNotMatch(read('modules/renderer/imageHandler.js'), /export (?:const|let|var) (?:imageHandlerRefs|ownedContentListeners)/,
    'image interaction ownership must not be exported as mutable module state');
assert.doesNotMatch(read('modules/renderer/emoticonUrlFixer.js'), /export (?:const|let|var) (?:emoticonLibrary|initializationPromise)/,
    'emoticon catalog ownership must not be exported as mutable module state');
assert.match(read('modules/renderer/visibilityOptimizer.js'), /visibilityOwnerByMessage\.get\(messageItem\)\?\.captureWebAnimation/,
    'the realm animation interceptor may route only through the exact message owner');
assert.match(read('modules/renderer/visibilityOptimizer.js'), /scanTimers[\s\S]*unobserveMessage[\s\S]*scanTimer\.window\.clearTimeout\(scanTimer\.id\)/,
    'visibility teardown must cancel delayed per-message scans');
assert.match(read('modules/renderer/animation.js'), /controller\.own\([\s\S]*renderer\.dispose\(\)[\s\S]*unregisterAnimationResource/,
    'Three.js resources must be released by the animation owner');
assert.match(read('modules/renderer/animation.js'), /function cleanupAnimationsInContent[\s\S]*mounts\.get\(contentDiv\)\?\.revoke\(\)/,
    'removing a message must revoke its animation mount');
assert.match(read('modules/renderer/animationMountController.js'), /MutationObserver[\s\S]*controller\.own\(\(\) => observer\.disconnect\(\)\)/,
    'animation observers must disconnect with their owning mount');
assert.match(read('modules/renderer/contentProcessor.js'), /scheduleOwnedTimeout[\s\S]*clearOwnedTimeouts[\s\S]*cleanupPreviewsInContent/,
    'content processor delayed work must be owned by the message root and cleared on teardown');
assert.match(read('modules/chat/chatOperation.js'), /cancelRequested[\s\S]*if \(cancelRequested\) return true/,
    'interactive surface cancellation must be idempotent for repeated user actions');
assert.doesNotMatch(read('modules/renderer/streamManager.js'), /historySaveQueue|historySaveChains|saveHistoryForContext|debouncedSaveHistory/,
    'StreamManager must not retain a second durable queue or repository write policy');
assert.match(read('modules/renderer/desktopPushConsumer.js'), /export function createDesktopPushConsumer[\s\S]*unsubscribe[\s\S]*cleanupMessage[\s\S]*dispose/,
    'Desktop push must have an explicit subscription, per-message cleanup and lifecycle owner');
assert.doesNotMatch(read('modules/renderer/streamManager.js'), /const desktopPushStates = new Map|onDesktopStatus\(/,
    'StreamManager must not retain Desktop push state or a hidden Desktop status subscription');
assert.match(read('modules/renderer/streamManager.js'), /createDesktopPushConsumer[\s\S]*desktopPushConsumer\?\.processToken[\s\S]*desktopPushConsumer\?\.dispose/,
    'StreamManager may only consume Desktop push through its explicit owned capability');
assert.doesNotMatch(read('modules/renderer/streamManager.js'), /persistProjectedStreamTerminal|finalizeStreamedMessage/,
    'StreamManager must not expose a second durable terminal facade');
assert.match(read('modules/chat/surfaceConversation.js'), /createSurfaceConversation[\s\S]*selectedItemRef[\s\S]*topicIdRef[\s\S]*historyRef[\s\S]*dispose/,
    'internal chat Surfaces must own fixed conversation identity, local history and disposal authority');
assert.doesNotMatch(read('modules/renderer/streamManager.js'), /(?<![A-Za-z_$])(document|window)\s*[.\[]/,
    'StreamProjection must consume its owning DOM realm through injected capabilities');
assert.doesNotMatch(read('modules/renderer/streamManager.js'), /(?<![A-Za-z_$.])requestAnimationFrame\s*\(/,
    'StreamProjection animation frames must be owned by its scheduler capability');
assert.match(read('modules/renderer/internalChatRenderer.js'), /createSurfaceConversation[\s\S]*conversationCapability/,
    'internal Surface renderers must receive an explicit conversation capability');
assert.match(read('modules/ui-system/interactive-chat-app.js'), /createChatCoreClient[\s\S]*chatCoreCommand\(\s*'submit'/,
    'interactive chat must submit to and render from the chat core');
assert.match(chatCoreClientSource, /dispose\(\)[\s\S]*disposed = true[\s\S]*\+\+generation[\s\S]*controller\?\.abort\(\)/,
    'disposing a chat core subscription must revoke frames already in flight');
assert.match(chatCoreClientSource, /if \(!live\(\)\) return;/,
    'frames of a superseded subscription must be dropped');
assert.match(read('modules/services/chatCoreEffects.js'), /REPORTED_LIMIT[\s\S]*reported\.delete\(/,
    'the settled-reply memory must be bounded for a long-lived main process');
assert.doesNotMatch(read('modules/renderer/messageContextMenu.js'), /contextMenuDependencies\.(?:startStreamingMessage|finalizeStreamedMessage)/,
    'regeneration and context-menu cancellation must use the coordinator-owned bridge');
assert.match(read('modules/renderer/mainChatSendOwner.js'), /chatCoreCommand\('stop'/,
    'the main send button must stop replies through the chat core');
assert.doesNotMatch(read('renderer.js'), /mainChatAdapter\?\.cancelStream|function\s+interruptActiveResponseFromSendButton/,
    'renderer composition must not regain cancellation policy');
assert.match(read('modules/renderer/mainChatCoreSubscription.js'), /createChatCoreClient\(/,
    'the main window view subscription must be owned by the chat core client');
assert.match(read('modules/renderer/mainChatCoreSubscription.js'), /chatCoreClient\.dispose\(\)/,
    'the main window view subscription must be disposed with the window');
assert.doesNotMatch(rendererSource, /messageRenderer\.renderFullMessage\(/,
    'renderer must not retain a non-streaming terminal fallback');
const compositionSource = read('modules/renderer/mainChatComposition.js');
assert.match(compositionSource, /createChatSurface\([\s\S]*?mode: 'interactive'/,
    'main chat composition must compose a real interactive ChatSurface');
assert.match(compositionSource, /createChatOperations/,
    'main chat composition must provide a real operation consumer');
assert.match(read('modules/ui-system/standalone-chat-app.js'), /id: 'standalone-chat-history'/,
    'standalone read-only chat must have a registered internal-app consumer');
assert.match(read('modules/ui-system/standalone-chat-app.js'), /createChatSurfaceSlots/,
    'named surface slots must have a real production consumer');
assert.match(read('modules/chat/chatPresentationState.js'), /createChatPresentationState/,
    'presentation state must define a narrow read-only state provider');
assert.match(read('modules/ui-system/standalone-chat-app.js'), /createChatPresentationState/,
    'standalone presentation must consume the formal state provider');
assert.match(read('modules/ui-system/standalone-chat-app.js'), /createPresentationSkin/,
    'standalone presentation must consume the controlled skin provider');
assert.match(read('modules/ui-system/standalone-chat-app.js'), /createChatThemePlugin/,
    'standalone presentation must consume the token-only theme provider');
assert.match(read('modules/ui-system/standalone-chat-app.js'), /createChatPluginLoader[\s\S]*pluginLoader\.install/,
    'standalone presentation must consume the controlled chat plugin loader');
assert.match(read('modules/chat/chatPluginManifest.js'), /subscribeState[\s\S]*presentation-state capability/,
    'chat plugin state subscriptions must be capability-gated');
assert.match(read('main.html'), /modules\/ui-system\/standalone-chat-app\.js/,
    'standalone chat app must be loaded by the real renderer entry');
assert.match(read('modules/ui-system/interactive-chat-app.js'), /id: 'standalone-chat-compose'/,
    'interactive chat must have a registered internal-app consumer');
for (const sourceFile of [
    'modules/chatManager.js', 'modules/messageRenderer.js',
    'modules/renderer/messageContextMenu.js',
    'modules/topicListManager.js', 'modules/searchManager.js'
]) {
    assert.match(read(sourceFile), /chatRepository|historyMutationAuthority/,
        `${sourceFile} must consume the shared ChatRepository or history mutation authority boundary`);
}
const interactiveChatSource = read('modules/ui-system/interactive-chat-app.js');
assert.doesNotMatch(interactiveChatSource, /__vcpCancelActiveResponse|vcp-chat-stream-terminal/,
    'independent chat must not cancel or settle through main-window global stream state');
assert.doesNotMatch(interactiveChatSource, /from ['"]\.\.\/messageRenderer\.js|from ['"]\.\.\/chatManager\.js|window\.__vcpChat/,
    'independent chat must consume injected mount capabilities rather than renderer singletons or window providers');
assert.match(interactiveChatSource, /createRenderer\([\s\S]*rendererOwner\.renderer[\s\S]*rendererOwner\.dispose\(\)/,
    'independent chat must create and dispose its own MessageRenderer owner');
assert.doesNotMatch(interactiveChatSource, /context\.chat\?\.renderer/,
    'independent chat must not borrow the main-window renderer instance');
assert.match(interactiveChatSource, /withdrawing \? 'withdraw' : 'stop'/,
    'independent chat must cancel through the chat core');
const standaloneChatSource = read('modules/ui-system/standalone-chat-app.js');
assert.doesNotMatch(standaloneChatSource, /from ['"]\.\.\/messageRenderer\.js|window\.__vcp(?:Chat|Presentation)/,
    'read-only chat must consume injected mount capabilities rather than renderer singletons or window providers');
assert.match(standaloneChatSource, /createRenderer\([\s\S]*rendererOwner\.renderer[\s\S]*rendererOwner\.dispose\(\)/,
    'read-only chat must create and dispose its own MessageRenderer owner');
assert.doesNotMatch(standaloneChatSource, /context\.chat\?\.renderer/,
    'read-only chat must not borrow the main-window renderer instance');
const nextShellSource = read('modules/ui-system/next-shell/next-shell-controller.js');
assert.match(nextShellSource, /chat: chatCapabilities/,
    'Next Shell must pass the chat capability closure to internal application consumers');
assert.match(nextShellSource, /function provideChatCapabilities[\s\S]*repository: capabilities\.repository/,
    'Next Shell must accept the real chat capability provider from the composition root');
assert.match(nextShellSource, /getSnapshot: capabilities\.getSnapshot[\s\S]*createRenderer: capabilities\.createRenderer/,
    'Next Shell must expose state reads and renderer creation as narrow capabilities');
assert.doesNotMatch(nextShellSource, /renderer: capabilities\.renderer/,
    'Next Shell must not propagate the main-window renderer instance to child Surfaces');
assert.match(read('modules/renderer/internalChatRenderer.js'), /function createOwnedInternalChatRenderer[\s\S]*const streamProjection = createStreamProjection\(\)[\s\S]*streamManager: streamProjection[\s\S]*initializeStreamProjection: mode === 'interactive'[\s\S]*exposeGlobalCommands: false[\s\S]*await streamProjection\.dispose\(\)/,
    'internal applications must own and dispose their projection; readonly Surfaces must not initialize it while interactive Surfaces may consume it');
assert.doesNotMatch(read('renderer.js'), /window\.__vcp(?:ChatContext|ChatRepository|PresentationState)\s*=/,
    'the renderer composition root must not publish chat services as ambient window providers');
assert.doesNotMatch(read('modules/renderer/messageContextMenu.js'), /electronAPI\.save(?:Group)?ChatHistory/,
    'message edit persistence must use ChatRepository rather than renderer IPC fallbacks');
assert.match(read('Flowlockmodules/flowlock-integration.js'), /requires a ready ChatManager provider/,
    'Flowlock must fail fast when its production history consumer is absent or not ready');
assert.match(read('modules/services/chatReplyFinish.js'), /core\.command\('submit', \{\s*topic, trigger: 'reply', prompt, immediate: true,\s*\.\.\.\(receipt \? \{ receipt \} : \{\}\),?\s*\}\)/,
    'Flowlock heartbeats must be submitted to the chat core from the main process');
assert.doesNotMatch(read('Flowlockmodules/flowlock.js') + read('Flowlockmodules/flowlock-integration.js'), /chatCoreCommand|setTimeout\([^)]*triggerRound/,
    'the window must not decide or submit Flowlock heartbeats');
assert.doesNotMatch(read('Flowlockmodules/flowlock-integration.js'), /saveChatHistory|saveGroupChatHistory/,
    'Flowlock must not save history; the chat core owns it');
for (const sourceFile of [
    'modules/chatManager.js',
    'modules/topicListManager.js',
    'modules/searchManager.js',
    'modules/renderer/streamManager.js',
]) {
    assert.doesNotMatch(read(sourceFile), /allowLegacyHistoryFallback/,
        `${sourceFile} must not retain a production-unused direct IPC history fallback`);
}

const contributionSource = read('modules/ui-system/contribution-registry.js');
assert.doesNotMatch(contributionSource, /new ContributionRegistry\(['"](?:menu|setting)['"]\)|\bmenus\b|\bsettings\b/,
    'contribution registry must not expose kinds without production producers and consumers');
assert.match(contributionSource, /Object\.freeze\(\{ ContributionRegistry, CommandRegistry, commands, apps, diagnostics \}\)/,
    'contribution registry must retain only the production command/app contract');
const accountMenuSource = read('modules/ui-system/next-shell/account-menu-controller.js');
assert.doesNotMatch(accountMenuSource, /getMenuRegistry|renderContributions|data-contribution|account-menu-contributions/,
    'account menu must not retain an empty dynamic contribution surface');
assert.match(read('modules/ui-system/component-showcase.js'), /id: 'ui-component-library'/,
    'the user-visible component library must remain a registered internal application');
assert.match(read('modules/ui-system/next-shell/launchpad-controller.js'), /getInternalApps\(\)\.filter\(app => app\.discoverable !== false\)\.forEach/,
    'Launchpad must expose discoverable internal applications while hiding internal test surfaces');

const quickActionsSchema = read('modules/settings/schema/quick-actions.js');
const typedSettingsOwners = read('modules/ui-system/typed-field-owners.js');
const middleClickHandler = read('modules/renderer/middleClickHandler.js');
for (const id of ['enableMiddleClickQuickAction', 'middleClickQuickAction', 'enableMiddleClickAdvanced', 'middleClickAdvancedDelay']) {
    assert.match(quickActionsSchema, new RegExp(`['"]${id}['"]`),
        `settings schema must declare #${id}`);
    assert.match(typedSettingsOwners, new RegExp(id),
        `typed settings owner must retain behavior for #${id}`);
}
assert.match(read('modules/messageRenderer.js'), /enableMiddleClickQuickAction|enableMiddleClickAdvanced/,
    'message renderer must consume middle-click enable settings');
assert.match(middleClickHandler, /middleClickQuickAction|middleClickAdvancedDelay/,
    'middle-click business handler must consume action/delay settings');
assert.doesNotMatch(read('modules/event-listeners.js'), /getElementById\(['"](?:enableMiddleClickQuickAction|middleClickQuickAction|enableMiddleClickAdvanced|middleClickAdvancedDelay)['"]\)/,
    'middle-click settings must not regress to a second event-listener owner');

const sharedBaseline = JSON.parse(read('scripts/next-delta-shared-baseline.json'));
for (const [file, entry] of Object.entries(sharedBaseline)) {
    assert.equal(typeof entry.reason, 'string');
    assert.ok(entry.reason.length >= 12, `${file} requires a review rationale`);
    const digest = canonicalTextDigest(read(file));
    assert.equal(digest, entry.sha256,
        `${file} changed across the Next/upstream business boundary; review it explicitly and update its rationale/hash`);
}

console.log('Next delta contract passed (canonical ownership, upstream reachability, modal and child policy).');
