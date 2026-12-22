import * as plainTextModule from './messagePlainText.js';

export const {
    NON_COPYABLE_DOM_SELECTOR,
    extractRawMessageText,
    safeSliceCodePoints,
    boundTextWithHeadTail,
    applyStripRegexRules,
    stripVcpProtocolBlocks,
    projectMessagePlainText,
    extractCopyableMessageText
} = plainTextModule.default ?? globalThis.vcpMessagePlainText;
