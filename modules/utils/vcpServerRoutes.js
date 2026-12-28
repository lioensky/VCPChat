'use strict';

(function (factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else globalThis.vcpServerRoutes = factory();
})(function () {
    const paths = Object.freeze({
        chat: '/v1/chat/completions',
        chatWithTools: '/v1/chatvcp/completions',
        models: '/v1/models',
        interrupt: '/v1/interrupt',
        humanTool: '/v1/human/tool',
        weather: '/admin_api/weather',
        asyncResults: '/v1/async-results',
    });

    // The global VCP setting denotes an HTTP origin, never an API endpoint.
    // Accept past path-bearing values and bare host[:port] during migration.
    function normalizeVcpServerUrl(value) {
        const raw = typeof value === 'string' ? value.trim() : '';
        if (!raw || /^[/?#]/.test(raw) || /[\s\\]/.test(raw)) return '';
        const absolute = /^[a-z][a-z\d+.-]*:\/\//i.test(raw);
        if (!absolute && /^[a-z][a-z\d+.-]*:(?!\d+(?:[/?#]|$))/i.test(raw)) return '';
        const candidate = absolute ? raw : `http://${raw}`;
        try {
            const url = new URL(candidate);
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
            return url.origin;
        } catch {
            return '';
        }
    }

    function vcpServerEndpoint(value, route) {
        const origin = normalizeVcpServerUrl(value);
        if (!origin) throw new TypeError('VCP 服务器地址必须是有效的 HTTP(S) URL');
        if (!Object.hasOwn(paths, route)) throw new TypeError(`Unknown VCP route: ${route}`);
        if (route !== 'humanTool') return origin + paths[route];
        const url = new URL(origin);
        const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80)) + 2;
        if (port > 65535) throw new RangeError('VCP 主端口 + 2 超出 HumanTool 端口范围');
        url.port = String(port);
        return url.origin + paths[route];
    }

    function vcpChatUrl(value, enableVcpToolInjection) {
        return vcpServerEndpoint(value, enableVcpToolInjection === true ? 'chatWithTools' : 'chat');
    }

    function humanServiceOrigin(settings) {
        const { vcpServerUrl, vcpToolUrl } = settings ?? {};
        const override = typeof vcpToolUrl === 'string' && vcpToolUrl.trim();
        if (override) {
            const normOverride = normalizeVcpServerUrl(override);
            if (!normOverride) throw new TypeError('VCP HumanTool 地址必须是有效的 HTTP(S) URL');
            return normOverride;
        }
        const origin = normalizeVcpServerUrl(vcpServerUrl);
        if (!origin) throw new TypeError('VCP 服务器地址必须是有效的 HTTP(S) URL');
        const url = new URL(origin);
        const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80)) + 2;
        if (port > 65535) throw new RangeError('VCP 主端口 + 2 超出 HumanTool 端口范围');
        url.port = String(port);
        return url.origin;
    }

    function fetchHumanApi(settings, subPath = '/v1/human/tool', { method = 'GET', headers = {}, body, signal } = {}) {
        const { vcpToolKey } = settings ?? {};
        const key = typeof vcpToolKey === 'string' ? vcpToolKey.trim() : '';
        if (!key) throw new Error('VcpToolKey 未配置（设置 → VCP 连接）');
        const origin = humanServiceOrigin(settings);
        const cleanPath = subPath.startsWith('/') ? subPath : `/${subPath}`;
        const target = new URL(origin + cleanPath);

        const mergedHeaders = {
            Authorization: `Bearer ${key}`,
            ...headers
        };
        if (body !== undefined && !Object.keys(mergedHeaders).some(k => k.toLowerCase() === 'content-type')) {
            mergedHeaders['Content-Type'] = 'application/json';
        }

        return fetch(target.href, {
            method,
            redirect: 'error',
            credentials: 'omit',
            headers: mergedHeaders,
            ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
            signal
        });
    }

    // Keep response handling with the caller: search parses results, writers only need status.
    function postHumanTool(settings, name, args, { signal, normalized = false } = {}) {
        const subPath = normalized ? `${paths.humanTool}?envelope=normalized` : paths.humanTool;
        return fetchHumanApi(settings, subPath, {
            method: 'POST',
            headers: normalized ? { 'X-VCP-Envelope': 'normalized' } : {},
            body: { name, arguments: args },
            signal
        });
    }

    return Object.freeze({
        normalizeVcpServerUrl,
        vcpServerEndpoint,
        vcpChatUrl,
        humanServiceOrigin,
        fetchHumanApi,
        postHumanTool
    });
});