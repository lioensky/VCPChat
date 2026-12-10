'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { normalizeVcpServerUrl } = require('../utils/vcpServerRoutes');

const LOCAL_TYPES = {
    stylesheet: /\.css$/i,
    font: /\.(?:woff2?|ttf|otf)$/i,
    image: /\.(?:png|jpe?g|gif|webp|avif|svg|bmp|ico)$/i,
};

function canonical(file) {
    try { return fs.realpathSync(file); } catch { return path.resolve(file); }
}

function inside(root, file) {
    if (!root) return false;
    const relative = path.relative(root, file);
    return Boolean(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function createCaptureSession({ session, projectRoot, appDataRoot, hostFilePath }) {
    const isolated = session.fromPartition('vcp-message-image-capture', { cache: false });
    const root = canonical(projectRoot);
    const appData = appDataRoot && canonical(appDataRoot);
    const userData = appDataRoot && canonical(path.join(appDataRoot, 'UserData'));
    const imageRoots = appDataRoot ? [
        path.join(appDataRoot, 'UserData', 'attachments'),
        path.join(appDataRoot, 'Agents'),
        path.join(appDataRoot, 'AgentGroups'),
        path.join(appDataRoot, 'avatarimage'),
        path.join(appDataRoot, 'PortraitCache'),
    ].map(canonical) : [];
    const host = canonical(hostFilePath);
    let origin = '';
    let imagePrefix = '';

    function allowsAppDataImage(file) {
        if (imageRoots.some((dir) => inside(dir, file))) return true;
        const dir = path.dirname(file);
        return (dir === userData || dir === appData) && /^user_avatar\./i.test(path.basename(file));
    }

    function allows(details) {
        if (details.method !== 'GET') return false;
        const type = details.resourceType;
        const url = new URL(details.url);
        if (url.protocol === 'file:' && !url.host) {
            const file = fs.realpathSync(fileURLToPath(url));
            if (type === 'mainFrame') return path.relative(host, file) === '';
            if (!Object.hasOwn(LOCAL_TYPES, type) || !LOCAL_TYPES[type].test(file)) return false;
            return (inside(root, file) && !inside(appData, file)) || (type === 'image' && allowsAppDataImage(file));
        }
        if (type !== 'image' || !origin || !imagePrefix || url.origin !== origin || url.username || url.password || url.search) return false;
        // Match decoded path segments, disallow encoded separators/traversal and limit the scope to image files.
        const segments = url.pathname.split('/').map(decodeURIComponent);
        return segments.length >= 4 && segments[1] === imagePrefix && segments[2] === 'images' &&
            segments.slice(3).every((segment) => segment && segment !== '.' && segment !== '..' &&
                !/[/\\%]/.test(segment) && [...segment].every((char) => char.codePointAt(0) >= 32)) &&
            LOCAL_TYPES.image.test(segments.at(-1));
    }

    isolated.webRequest.onBeforeRequest((details, callback) => {
        let allowed = false;
        try { allowed = allows(details); } catch { /* malformed or inaccessible resource */ }
        callback({ cancel: !allowed });
    });
    isolated.webRequest.onBeforeSendHeaders((details, callback) => {
        const requestHeaders = Object.fromEntries(Object.entries(details.requestHeaders).filter(([name]) =>
            !['cookie', 'authorization', 'referer'].includes(name.toLowerCase())));
        callback({ requestHeaders });
    });
    isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    isolated.setPermissionCheckHandler(() => false);
    return {
        session: isolated,
        setSettings(settings) {
            origin = normalizeVcpServerUrl(settings?.vcpServerUrl);
            const key = typeof settings?.fileKey === 'string' ? settings.fileKey.trim() : '';
            imagePrefix = key ? `pw=${key}` : '';
        },
    };
}

module.exports = { createCaptureSession };
