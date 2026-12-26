// 只关心侧栏界面的测试用：一个不联网的聊天核心。命令记下来并按 onCommand 答复；视图不推任何帧，
// 需要回复起止时用 turn() 直接发给侧栏订阅的监听器。
export function coreStub({ onCommand = null } = {}) {
    const commands = [];
    const listeners = new Set();
    let replying = false;
    let notify = () => {};
    const api = {
        async chatCoreCommand(name, body) {
            commands.push([name, structuredClone(body)]);
            return (onCommand && await onCommand(name, body)) || { success: true, replayed: false, queued: false };
        },
    };
    return {
        commands,
        api,
        submitted: () => commands.filter(([name]) => name === 'submit').map(([, body]) => body),
        /** 合并进测试自己的 electronAPI：{ ...core.api, 其他接口 }。 */
        capabilities: {
            electronAPI: api,
            createCoreClient(options) {
                notify = () => options.onChange?.();
                return {
                    watch() {},
                    command: api.chatCoreCommand,
                    onTurn(listener) { listeners.add(listener); return () => listeners.delete(listener); },
                    isReplying: () => replying,
                    topicOf: () => null,
                    dispose() { listeners.clear(); },
                };
            },
        },
        /** 回复开始或结束：type 为 start、end、error。 */
        turn(type, messageId = 'reply') {
            replying = type === 'start';
            for (const listener of [...listeners]) listener({ type, messageId });
            notify();
        },
    };
}
