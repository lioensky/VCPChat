'use strict';

const DEFAULT_DESCRIPTION = 'Call one server-managed VCP tool per call. Supply tool_name, optional command and its parameters as top-level arguments, or JEV as a string for semantic routing. Parallel independent calls are supported. Do not duplicate the same call as a VCP text block.';
const HOSTED_NATIVE_FC_SCOPES = ['agent', 'group', 'global'];
const MAX_DESCRIPTION_LENGTH = 4000;

const HOSTED_NATIVE_FC_RULE = Object.freeze({
    id: 'builtin_hosted_native_fc',
    name: 'VCP 原生函数调用 (FC)',
    type: 'system_suffix',
    content: '', // Runtime switch, not prompt injection.
    enabled: false,
    scope: 'agent',
    source: 'official',
    isBuiltin: true,
    runtimeSwitch: true,
    description: '为所选范围的聊天启用原生 vcptools。标题、压缩、润色不受影响；关闭不禁用 VCP 文本工具。',
});
const HOSTED_NATIVE_FC_KEY = `${HOSTED_NATIVE_FC_RULE.source}:${HOSTED_NATIVE_FC_RULE.id}`;

function applyHostedNativeFc(requestBody, description) {
    if (['tools', 'tool_choice', 'functions', 'function_call'].some(key => Object.hasOwn(requestBody, key))) return;
    requestBody.tools = [{
        type: 'function',
        function: {
            name: 'vcptools',
            description: normalizeDescription(description) || DEFAULT_DESCRIPTION,
            strict: false,
            parameters: { type: 'object', additionalProperties: true },
        },
    }];
    requestBody.tool_choice = 'auto';
    requestBody.vcpchatExtensions = { ...requestBody.vcpchatExtensions, hostedNativeFc: 'vcptools-v1' };
}

function hostedNativeFcRule(store) {
    return {
        ...HOSTED_NATIVE_FC_RULE,
        enabled: store?.hostedNativeFcEnabled === true,
        scope: HOSTED_NATIVE_FC_SCOPES.includes(store?.hostedNativeFcScope) ? store.hostedNativeFcScope : 'agent',
        functionDescription: normalizeDescription(store?.hostedNativeFcDescription) || DEFAULT_DESCRIPTION,
    };
}

function normalizeDescription(value) {
    return typeof value === 'string' ? value.trim().slice(0, MAX_DESCRIPTION_LENGTH) : '';
}

module.exports = {
    HOSTED_NATIVE_FC_RULE, HOSTED_NATIVE_FC_KEY, HOSTED_NATIVE_FC_SCOPES,
    DEFAULT_DESCRIPTION, MAX_DESCRIPTION_LENGTH, normalizeDescription, hostedNativeFcRule, applyHostedNativeFc,
};
