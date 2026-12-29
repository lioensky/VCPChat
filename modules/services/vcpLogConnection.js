'use strict';

function createVcpLogConnection({
    notify, onIncoming, onOutgoing,
    openSocket = url => new (require('ws'))(url),
    schedule = setTimeout, cancel = clearTimeout,
}) {
    let socket = null;
    let retry = null;
    let generation = 0;
    let disposed = false;

    const status = (state, message) => notify('vcp-log-status', {
        source: 'VCPLog', status: state, message,
    });

    function reset() {
        generation++;
        if (retry !== null) cancel(retry);
        retry = null;
        const previous = socket;
        socket = null;
        previous?.close();
    }

    function connect({ url, key } = {}) {
        if (disposed) return;
        reset();
        if (!url || !key) return status('error', 'URL或KEY未配置。');
        const token = generation;
        function open() {
            if (token !== generation) return;
            retry = null;
            status('connecting', '连接中...');
            let current;
            try {
                current = openSocket(`${url.replace(/\/+$/, '')}/VCPlog/VCP_Key=${key}?deviceName=VCPChat-Desktop`);
            } catch {
                // 构造异常可能包含带密钥的 URL，不记录原始异常。
                status('error', '连接地址无效');
                return;
            }
            socket = current;
            const active = () => token === generation && current === socket;
            current.onopen = () => {
                if (!active()) return;
                status('open', '已连接');
                notify('vcp-log-message', { type: 'connection_ack', message: 'VCPLog 连接成功！' });
            };
            current.onmessage = event => {
                if (!active()) return;
                let data;
                try {
                    data = JSON.parse(event.data.toString());
                } catch {
                    notify('vcp-log-message', { type: 'error', data: '收到无法解析的消息' });
                    return;
                }
                try {
                    Promise.resolve(onIncoming(data)).catch(() => console.warn('[VCPLog] 后台投递失败'));
                } catch {
                    console.warn('[VCPLog] 后台投递失败');
                }
                notify('vcp-log-message', data);
            };
            current.onerror = () => {
                if (active()) status('error', '连接错误');
            };
            current.onclose = event => {
                if (!active()) return;
                socket = null;
                status('closed', `连接已断开 (${event.code})`);
                retry = schedule(open, 5000);
            };
        }
        open();
    }

    return {
        connect,
        disconnect() {
            if (disposed) return;
            reset();
            status('closed', '已手动断开');
        },
        send(data) {
            if (socket?.readyState !== 1) return false;
            try {
                socket.send(JSON.stringify(data));
                onOutgoing(data);
                return true;
            } catch {
                status('error', '消息发送失败');
                return false;
            }
        },
        dispose() {
            disposed = true;
            reset();
        },
    };
}

module.exports = { createVcpLogConnection };