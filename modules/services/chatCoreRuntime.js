'use strict';

// 聊天核心组装请求体时要用、而只有主进程知道的运行态：数据目录、Agent 目录、当前曲目、要追加的系统提示、
// 话题首页、本机时区。小而变化少，所以整份推给核心（POST /v1/chat/runtime），核心只放在内存里。
// 任何一项变了就整份重发；核心重启或事件流重连后再发一次。约定见 docs/VChat-Core-Context.md §4。

const DAY = 86_400_000;

/**
 * 本机时区的偏移表：[[起始毫秒, 比 UTC 快的分钟数], …]，按时间升序。某一时刻的偏移是起始不晚于它的最后一项，
 * 早于第一项的用第一项。由本机的 Date 算出，所以与今天 JS 写进提示词的本地时间一致，核心不必自带时区库。
 */
function utcOffsets(until = Date.now() + 2 * 366 * DAY) {
    const at = time => 0 - new Date(time).getTimezoneOffset(); // 不写成 -x：UTC 时会得到 -0
    const table = [[0, at(0)]];
    for (let from = 0; from < until;) {
        const to = Math.min(from + DAY, until);
        if (at(from) === at(to)) { from = to; continue; }
        // 这一天里偏移变了：二分找到变化的那一毫秒，再从那里接着找。
        let [before, after] = [from, to];
        while (after - before > 1) {
            const middle = Math.floor((before + after) / 2);
            if (at(middle) === at(from)) before = middle; else after = middle;
        }
        table.push([after, at(after)]);
        from = after;
    }
    return table;
}

/**
 * @param {object} options
 * @param {() => Promise<{ chatRuntime(state: object): Promise<unknown> }>} options.client 核心的客户端；核心没启动时抛错
 * @param {object} options.sources
 * @param {string} options.sources.userDataRoot 写进系统提示词的数据目录
 * @param {string} [options.sources.agentsRoot] Agent 目录：群成员的头像地址按它写
 * @param {() => object | null} [options.sources.song] 当前曲目
 * @param {() => Array<{ agentId: string, text: string, unless?: { source: string, flags: string } | null }>} [options.sources.systemAppend]
 * @param {(topicId: string) => Promise<object | null>} [options.sources.projectHome] 话题首页
 * @param {(listener: () => void) => (() => void) | null} [options.sources.watchProjects] 订阅首页与待办的变化；来源还没加载时返回 null
 */
function createChatCoreRuntime({ client, sources, logger = console }) {
    const topics = new Set(); // 核心处理过的话题：只为它们读首页
    const homes = new Map(); // 话题 → 首页
    let offsets = utcOffsets();
    let sent = null; // 核心手里那一份（JSON 文本）
    let dirty = false;
    let flight = null;
    let unsupported = false; // 这个核心还没有 runtime 接口
    let warned = false;
    let unwatchProjects = null;

    function state() {
        const song = sources.song?.() || null;
        const systemAppend = {};
        for (const { agentId, text, unless } of sources.systemAppend?.() || []) {
            if (typeof agentId !== 'string' || typeof text !== 'string' || !text) continue;
            (systemAppend[agentId] ||= []).push({ text, unless: unless ? { source: unless.source, flags: unless.flags || '' } : null });
        }
        return {
            userDataRoot: sources.userDataRoot,
            ...(sources.agentsRoot ? { agentsRoot: sources.agentsRoot } : {}),
            // 只给提示词里用到的三项，曲目的本机路径不出主进程。
            music: { song: song ? { title: song.title, artist: song.artist, album: song.album } : null },
            systemAppend,
            projectHome: Object.fromEntries(homes),
            utcOffsets: offsets,
        };
    }

    async function send() {
        while (dirty) {
            dirty = false;
            const next = state();
            const text = JSON.stringify(next);
            if (unsupported || text === sent) continue;
            try {
                await (await client()).chatRuntime(next);
                sent = text;
            } catch (error) {
                // 不重试：下一次变化或事件流重连时会再发整份。
                if (error?.status === 404) {
                    unsupported = true;
                    if (!warned) logger.warn('[ChatCore] 核心还没有 /v1/chat/runtime，运行态暂不推送');
                    warned = true;
                } else if (error?.code !== 'CORE_UNAVAILABLE') {
                    logger.warn('[ChatCore] runtime push failed', error?.message || error);
                }
            }
        }
    }

    /** 运行态可能变了：重新取一遍，与核心手里的不同才发。返回的 Promise 在这次推送有了结果后完成。 */
    function refresh() {
        dirty = true;
        flight ??= send().finally(() => { flight = null; });
        return flight;
    }

    async function readHome(topicId) {
        if (!sources.projectHome) return;
        unwatchProjects ??= sources.watchProjects?.(() => { void refreshHomes(); }) || null;
        const home = await sources.projectHome(topicId).catch(() => null);
        if (home) homes.set(topicId, home); else homes.delete(topicId);
    }

    async function refreshHomes() {
        await Promise.all([...topics].map(readHome));
        return refresh();
    }

    return {
        refresh,
        refreshHomes,
        /**
         * 话题要交给核心处理了：先把它的首页读到最新并推过去，核心组装这个话题的请求时才用得上。
         * 首页此后的变化由 watchProjects 通知。
         */
        async watchTopic(topicId) {
            if (typeof topicId !== 'string' || !topicId || !sources.projectHome) return;
            topics.add(topicId);
            await readHome(topicId);
            await refresh();
        },
        /** 核心（重新）连上了：它手里什么都没有，整份重发。 */
        reset() {
            sent = null;
            unsupported = false;
            offsets = utcOffsets();
            return refresh();
        },
        stop() { unwatchProjects?.(); unwatchProjects = null; },
        _state: state,
    };
}

module.exports = { createChatCoreRuntime, utcOffsets };
