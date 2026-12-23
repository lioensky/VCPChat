'use strict';

// 没设头像的 Agent 按 ID 固定分到一种配色，重启和换窗口都不变。
(function expose(root, make) {
    if (typeof module === 'object' && module.exports) module.exports = make();
    else root.vcpDefaultAvatar = make();
})(globalThis, () => {
    const AGENT = 'assets/default_avatar.png';
    const GROUP = 'assets/default_group_avatar.png';
    const VARIANTS = [AGENT, ...Array.from({ length: 7 }, (_, i) => `assets/default_avatar_${i + 1}.png`)];

    function forAgent(id) {
        if (!id) return AGENT;
        let hash = 0x811c9dc5;
        for (const char of String(id)) hash = Math.imul(hash ^ char.codePointAt(0), 0x01000193) >>> 0;
        return VARIANTS[((hash ^ (hash >>> 15)) >>> 0) % VARIANTS.length];
    }

    return {
        forAgent,
        forItem: item => (item?.type === 'group' ? GROUP : forAgent(item?.id)),
        isDefaultAgent: src => /(?:^|\/)assets\/default_avatar(?:_[1-7])?\.png(?:[?#]|$)/.test(String(src || '')),
    };
});
