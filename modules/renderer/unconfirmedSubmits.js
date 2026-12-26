/**
 * 没等到答复的提交（SUBMIT_UNCONFIRMED）：核心也许已经收下，也许没有。草稿放回输入框时，
 * 这里记下那次提交的回执与消息标识；用户原样重发时带上同一份，核心已经收下的原样答复（replayed），不多出一条。
 * 记在 localStorage 里，窗口重新加载后仍在。一份记录只跟着那份草稿：发过别的内容、草稿被清掉、过了一天，就不再用。
 */
const STORAGE_KEY = 'vcp.chatCore.unconfirmedSubmits';
const MAX_AGE_MS = 24 * 3600 * 1000;
const MAX_ENTRIES = 32;

const topicKey = topic => `${topic?.ownerType === 'group' ? 'group' : 'agent'}/${topic?.ownerId}/${topic?.topicId}`;

/** 消息的内容：正文与附件。标识和时间每次发送都会换，不算。 */
function signatureOf(message) {
    const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
    return JSON.stringify([
        message?.role ?? null, message?.content ?? null,
        attachments.map(item => item?.src || item?._fileManagerData?.internalPath || item?.name || null),
    ]);
}

export function createUnconfirmedSubmits({ storage, now = () => Date.now() } = {}) {
    let store = storage;
    if (store === undefined) {
        try { store = globalThis.localStorage; } catch { store = null; }
    }
    // 存储读不了、写不了时只是不记：重发照常进行，只是失去“认得出是同一次”这一层。
    function read() {
        try {
            const value = JSON.parse(store?.getItem(STORAGE_KEY) || '{}');
            return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
        } catch { return {}; }
    }
    function write(entries) {
        try {
            const fresh = Object.entries(entries).filter(([, entry]) => now() - entry.at < MAX_AGE_MS)
                .sort((a, b) => a[1].at - b[1].at).slice(-MAX_ENTRIES);
            if (fresh.length) store?.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(fresh)));
            else store?.removeItem(STORAGE_KEY);
        } catch { /* 只是不记 */ }
    }
    function drop(topic) {
        const entries = read();
        const entry = entries[topicKey(topic)];
        if (!entry) return null;
        delete entries[topicKey(topic)];
        write(entries);
        return entry;
    }
    return {
        /**
         * 这个话题要发出 message 了：它若正是上次没等到答复的那条（内容没改），返回 { id, receipt }，
         * 调用方把消息标识换成 id、提交时带上 receipt。记录就此取走：不论是不是那条，那份草稿都已经不在输入框里了。
         */
        take(topic, message) {
            const entry = drop(topic);
            if (!entry || now() - entry.at >= MAX_AGE_MS || entry.signature !== signatureOf(message)) return null;
            return { id: entry.messageId, receipt: entry.receipt };
        },
        /** 提交有了结果：仍是“没等到答复”的，记下（或接着留着）这次用的回执。 */
        note(topic, message, result) {
            const receipt = result?.code === 'SUBMIT_UNCONFIRMED' ? result.receipt : null;
            if (!receipt?.key || !receipt.fingerprint || !message?.id) return;
            const entries = read();
            entries[topicKey(topic)] = {
                receipt: { key: receipt.key, fingerprint: receipt.fingerprint },
                messageId: message.id, signature: signatureOf(message), at: now(),
            };
            write(entries);
        },
        /** 这个话题的草稿被清掉了：之后再写的是新消息。 */
        forget(topic) { drop(topic); },
    };
}

/**
 * 带着回执提交一条消息：message 若是上次没等到答复的那条，换回那次的标识并带上那份回执；结果仍不确定的接着记。
 * submit(message, receipt) 由调用方发出命令并返回核心的答复。需要先画气泡的调用方自己分步用 take 与 note。
 */
export async function submitWithReceipt(store, topic, message, submit) {
    const known = store.take(topic, message);
    if (known) message.id = known.id;
    const result = await submit(message, known?.receipt);
    store.note(topic, message, result);
    return result;
}

let shared = null;
/** 本窗口共用的那一份。 */
export function unconfirmedSubmits() {
    shared ||= createUnconfirmedSubmits();
    return shared;
}
