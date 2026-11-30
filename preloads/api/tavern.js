'use strict';

// VCPChatTarven（高级回复）：回复规则的读取、保存与单条启停。
// 主进程：modules/ipc/tavernHandlers.js
// 渲染端：Tavernmodules/
const { invoke } = require('../core/define');

module.exports = {
    handlers: ['modules/ipc/tavernHandlers.js'],
    roles: ['chat'],
    api: {
        resolveConversationContext: invoke('conversation:resolve-context', 'owner'),
        updateConversationOverride: invoke('conversation:update-override', 'owner', 'patch'),
        tavernToggleRuleEnabled: invoke('tavern:toggle-rule-enabled', 'key'),
        tavernGetRules: invoke('tavern:get-rules'),
        tavernSaveRules: invoke('tavern:save-rules', 'store'),
        tavernSetRuleEnabled: invoke('tavern:set-rule-enabled', 'ruleId', 'enabled'),
        tavernSaveHostedNativeFc: invoke('tavern:save-hosted-native-fc', 'patch'),
    },
};