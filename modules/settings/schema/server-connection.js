// schema/server-connection — "服务器连接" 分区（M1）。
// 三张可折叠卡片（VCP 连接 / VCP Mobile 中枢 / 网络笔记）；网络笔记的路径容器是
// 运行时动态追加子行的复合键，由分区 collect 钩子收集（M5-a）。
import { section, card, switchField, text, number, button, custom } from './kernel.js';

function getChatApi(doc) {
    const win = doc?.defaultView;
    return win?.chatAPI || win?.electronAPI || null;
}

async function copyText(doc, value) {
    const win = doc?.defaultView;
    if (win?.navigator?.clipboard?.writeText) {
        await win.navigator.clipboard.writeText(value);
        return true;
    }
    const api = getChatApi(doc);
    if (typeof api?.writeTextToClipboard === 'function') {
        await api.writeTextToClipboard(value);
        return true;
    }
    return false;
}

function flashButtonLabel(doc, btn, tempLabel, restoreLabel) {
    const win = doc?.defaultView;
    btn.textContent = tempLabel;
    const schedule = win?.setTimeout || setTimeout;
    schedule(() => {
        if (btn.textContent === tempLabel) {
            btn.textContent = restoreLabel;
        }
    }, 1500);
}

function describeMobileHubStatus(payload) {
    const status = payload?.status;
    if (!status) return { text: '状态未知', tone: 'idle', url: '' };
    const host = status.host || '0.0.0.0';
    const port = status.port || 5976;
    const lanAddresses = Array.isArray(payload?.lanAddresses) ? payload.lanAddresses : [];
    const primaryHost = (host === '0.0.0.0' || host === '::')
        ? (lanAddresses[0] || '127.0.0.1')
        : host;
    const url = `http://${primaryHost}:${port}`;
    const lifecycleStatus = status.state?.status || (status.enabled ? 'starting' : 'stopped');

    if (!status.enabled) {
        return { text: '已停用', tone: 'idle', url };
    }
    if (lifecycleStatus === 'ready') {
        const cdsLabel = status.cdsReady ? 'CDS 已就绪' : '等待 CDS 就绪';
        return {
            text: `运行中 · ${host}:${port} · ${cdsLabel}`,
            tone: status.cdsReady ? 'ready' : 'warn',
            url,
        };
    }
    if (lifecycleStatus === 'starting' || lifecycleStatus === 'restarting') {
        return { text: `启动中 · ${host}:${port}`, tone: 'warn', url };
    }
    if (lifecycleStatus === 'blocked') {
        const code = status.state?.code ? `（${status.state.code}）` : '';
        return { text: `已阻断${code}`, tone: 'error', url };
    }
    return { text: `未运行（${lifecycleStatus}）`, tone: 'idle', url };
}

// VCP Mobile 中枢运行状态与快捷地址栏：不参与表单收集与脏状态。
function buildMobileHubStatusRow(doc) {
    const row = doc.createElement('div');
    row.className = 'vcp-settings-row vcp-mobile-hub-status-row';
    row.id = 'mobileHubStatusRow';

    const summary = doc.createElement('div');
    summary.className = 'vcp-mobile-hub-status-summary';

    const badgeLine = doc.createElement('div');
    badgeLine.className = 'vcp-mobile-hub-status-line';
    const dot = doc.createElement('span');
    dot.className = 'vcp-mobile-hub-status-dot';
    dot.dataset.tone = 'idle';
    dot.setAttribute('aria-hidden', 'true');
    const statusText = doc.createElement('span');
    statusText.id = 'mobileHubRuntimeStatus';
    statusText.className = 'vcp-mobile-hub-status-text';
    statusText.textContent = '状态未检测';
    badgeLine.append(dot, statusText);

    const urlLine = doc.createElement('code');
    urlLine.id = 'mobileHubSuggestedUrl';
    urlLine.className = 'vcp-mobile-hub-url-preview';
    urlLine.textContent = 'http://127.0.0.1:5976';

    summary.append(badgeLine, urlLine);

    const actions = doc.createElement('div');
    actions.className = 'vcp-mobile-hub-inline-actions';

    const copyUrlBtn = doc.createElement('button');
    copyUrlBtn.type = 'button';
    copyUrlBtn.id = 'copyMobileHubUrlBtn';
    copyUrlBtn.className = 'vcp-mobile-hub-action-btn';
    copyUrlBtn.textContent = '复制地址';

    const refreshBtn = doc.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.id = 'refreshMobileHubStatusBtn';
    refreshBtn.className = 'vcp-mobile-hub-action-btn';
    refreshBtn.textContent = '刷新状态';

    actions.append(copyUrlBtn, refreshBtn);
    row.append(summary, actions);

    let currentUrl = urlLine.textContent;
    let everConnected = Boolean(row.isConnected);
    let applyEpoch = 0;
    let unsubscribeStatus = null;

    const applyStatusPayload = (result) => {
        if (!result?.success) {
            dot.dataset.tone = 'error';
            statusText.textContent = `状态获取失败：${result?.error || '未知错误'}`;
            return;
        }
        const info = describeMobileHubStatus(result);
        dot.dataset.tone = info.tone;
        statusText.textContent = info.text;
        if (info.url) {
            currentUrl = info.url;
            urlLine.textContent = info.url;
        }
    };

    const refreshStatus = async () => {
        const api = getChatApi(doc);
        if (typeof api?.getMobileHubStatus !== 'function') return;
        const ticket = ++applyEpoch;
        refreshBtn.disabled = true;
        try {
            const result = await api.getMobileHubStatus();
            if (ticket !== applyEpoch) return;
            applyStatusPayload(result);
        } catch (error) {
            if (ticket !== applyEpoch) return;
            dot.dataset.tone = 'error';
            statusText.textContent = `状态获取失败：${error?.message || error}`;
        } finally {
            refreshBtn.disabled = false;
        }
    };

    copyUrlBtn.addEventListener('click', async () => {
        if (!currentUrl) return;
        try {
            const copied = await copyText(doc, currentUrl);
            if (copied) flashButtonLabel(doc, copyUrlBtn, '已复制', '复制地址');
        } catch (error) {
            doc.defaultView?.console?.warn?.('[MobileHubSettings] 复制地址失败:', error);
        }
    });

    refreshBtn.addEventListener('click', () => {
        void refreshStatus();
    });

    const api = getChatApi(doc);
    if (typeof api?.onMobileHubStatusChanged === 'function') {
        unsubscribeStatus = api.onMobileHubStatusChanged((payload) => {
            if (row.isConnected) {
                everConnected = true;
            } else if (everConnected) {
                unsubscribeStatus?.();
                unsubscribeStatus = null;
                return;
            }
            applyEpoch += 1;
            applyStatusPayload(payload);
        });
    }
    queueMicrotask(() => {
        if (row.isConnected) everConnected = true;
        void refreshStatus();
    });

    return row;
}

// 网络笔记路径容器：子行由 typed-field-owners 动态追加，渲染器只出壳。
function buildNetworkNotesContainer(doc) {
    const row = doc.createElement('div');
    row.className = 'vcp-settings-row vcp-settings-row-stacked';
    const container = doc.createElement('div');
    container.id = 'networkNotesPathsContainer';
    container.setAttribute('data-vcp-style', '5');
    row.append(container);
    return row;
}

export const serverConnectionSection = section('server-connection', '服务器连接', [
    card('vcpConnection', {
        cardKey: 'vcp-connection',
        title: 'VCP 连接',
        description: '连接 VCP 主服务与 WebSocket 的地址和鉴权。',
        fields: [
            text('vcpServerUrl', {
                inputType: 'url',
                label: 'VCP 服务器根地址',
                placeholder: '例如 http://localhost:5890（不填 /v1）',
                required: true,
                stacked: true,
                hintStyle: null,
                save: {
                    trim: true,
                    transform: (value, scope) => scope.settingsManager.completeVcpUrl(value),
                },
            }),
            text('vcpApiKey', { inputType: 'password', label: 'VCP API Key', stacked: true }),
            text('vcpToolKey', { inputType: 'password', label: 'VcpToolKey（HumanTool）', stacked: true, save: { trim: true } }),
            text('vcpToolUrl', { inputType: 'url', label: 'HumanTool 独立地址（可选）', placeholder: '留空使用主端口 + 2', stacked: true, save: { trim: true } }),
            text('vcpLogUrl', { inputType: 'url', label: 'VCP WebSocket服务器 URL', stacked: true, save: { trim: true } }),
            text('fileKey', {
                inputType: 'password',
                label: 'VCP文件/图床密码',
                placeholder: '用于拼接表情包图片地址',
                stacked: true,
                hint: '用于访问VCP返回的文件/图片地址，将拼接为 [`/pw=密码/images或files/分类/文件名`]。',
                save: { falsy: '' },
            }),
            text('vcpLogKey', { inputType: 'password', label: 'VCP WebSocket鉴权 Key', stacked: true, save: { trim: true } }),
        ],
    }),
    card('mobileHub', {
        cardKey: 'mobile-hub',
        title: 'VCP Mobile 中枢',
        description: '供 VCPMobile 移动端直连的无状态中枢网关（默认端口 5976）。',
        fields: [
            switchField('mobileHubEnabled', {
                label: '启用 VCP Mobile 中枢',
                hint: '开启后自动启动本机中枢进程（vcp_mobile_hub），手机端免手动同步实时追平。',
                hintInsideWrapper: true,
            }),
            text('mobileHubBindHost', {
                label: '监听地址',
                placeholder: '0.0.0.0',
                hint: '局域网直连填 0.0.0.0；仅通过本机反向代理或 USB adb reverse 访问可填 127.0.0.1。',
                stacked: true,
                save: { trim: true, fallback: '0.0.0.0' },
            }),
            number('mobileHubPort', {
                label: '监听端口',
                min: 1,
                max: 65535,
                step: 1,
                defaultValue: 5976,
                hint: '默认 5976（合法范围 1–65535）；修改后自动热重启中枢网关。',
                save: { parse: 'int', min: 1, max: 65535, fallback: 5976 },
            }),
            custom('mobileHubStatusRow', buildMobileHubStatusRow),
        ],
    }),
    card('networkNotes', {
        cardKey: 'network-notes',
        title: '网络笔记',
        description: '供内置「便签 / 笔记」应用挂载外部局域网共享或本地 Markdown / TXT 笔记文件夹（可添加多个路径）。',
        fields: [
            custom('networkNotesPathsContainer', buildNetworkNotesContainer),
            button('addNetworkPathBtn', {
                label: '添加路径',
                className: 'sidebar-button small-button vcp-settings-card-add-row',
                rowStyle: 6,
            }),
        ],
    }),
], {
    // 网络笔记路径是动态子行的复合键：逐行 trim、过滤空行。
    collect(scope) {
        const container = scope.doc?.getElementById('networkNotesPathsContainer');
        const paths = container
            ? Array.from(container.querySelectorAll('input[name="networkNotesPath"]'))
                .map(input => input.value.trim())
                .filter(path => path)
            : [];
        return { networkNotesPaths: paths };
    },
});
