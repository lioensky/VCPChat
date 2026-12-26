// 心流锁派工请求的认领、归还与列出（modules/services/flowlockClaims.js）：主进程里的真实读写，
// 用临时目录里的真助手配置与历史。认领之后会话怎么交接见 tests/flowlock-service.test.cjs。
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('认领派工请求：支持多 Pending 自动选最新并归档旧残留为 superseded，且支持按 topicId 精准认领', async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vcp-flowlock-claim-'));
    const agentDir = path.join(tmpRoot, 'Agents');
    const userDataDir = path.join(tmpRoot, 'UserData');
    const agentId = '_Agent_Test_Alpha';

    try {
        await fsp.mkdir(path.join(agentDir, agentId), { recursive: true });
        await fsp.mkdir(path.join(userDataDir, agentId, 'topics', 'topic_old_1'), { recursive: true });
        await fsp.mkdir(path.join(userDataDir, agentId, 'topics', 'topic_new_2'), { recursive: true });
        await fsp.mkdir(path.join(userDataDir, agentId, 'topics', 'topic_specific_3'), { recursive: true });

        await fsp.writeFile(path.join(userDataDir, agentId, 'topics', 'topic_old_1', 'history.json'), '[]');
        await fsp.writeFile(path.join(userDataDir, agentId, 'topics', 'topic_new_2', 'history.json'), '[]');
        await fsp.writeFile(path.join(userDataDir, agentId, 'topics', 'topic_specific_3', 'history.json'), '[]');
        // 放入一个非目录干扰文件，验证列出时的 withFileTypes 过滤
        await fsp.writeFile(path.join(agentDir, '.DS_Store'), 'ignore');

        const initialConfig = {
            id: agentId,
            name: '小克',
            topics: [
                {
                    id: 'topic_old_1',
                    name: '旧遗留待认领1',
                    createdAt: 1000,
                    flowlockRequest: {
                        requestId: 'req_old_1',
                        requestedByAgentId: agentId,
                        createdAt: 1000,
                        heartbeatSeconds: 60,
                        prompt: 'old prompt',
                        status: 'pending',
                    },
                },
                {
                    id: 'topic_new_2',
                    name: '最新待认领2',
                    createdAt: 2000,
                    flowlockRequest: {
                        requestId: 'req_new_2',
                        requestedByAgentId: agentId,
                        createdAt: 2000,
                        heartbeatSeconds: 25,
                        prompt: 'new prompt',
                        status: 'pending',
                    },
                },
                {
                    id: 'topic_specific_3',
                    name: '指定话题待认领3',
                    createdAt: 1500,
                    flowlockRequest: {
                        requestId: 'req_specific_3',
                        requestedByAgentId: agentId,
                        createdAt: 1500,
                        heartbeatSeconds: 40,
                        prompt: 'specific prompt',
                        status: 'pending',
                    },
                },
            ],
        };
        await fsp.writeFile(
            path.join(agentDir, agentId, 'config.json'),
            JSON.stringify(initialConfig, null, 2)
        );

        const AgentConfigManager = require('../modules/utils/agentConfigManager');
        const agentConfigManager = new AgentConfigManager(agentDir);

        // 假的聊天核心现状：这位助手有没有别的回复在进行
        let coreReplying = false;
        const coreAsked = [];
        const { createFlowlockClaims } = require('../modules/services/flowlockClaims');
        const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
        const claims = createFlowlockClaims({
            agentConfigManager, historyMutationQueue: new HistoryMutationQueue({ userDataDir }),
            USER_DATA_DIR: userDataDir, AGENT_DIR: agentDir,
            getChatCore: () => ({ isAgentReplying: (id, options) => { coreAsked.push([id, options]); return coreReplying; } }),
        });
        const listHandler = () => claims.listPending();
        const claimHandler = (_event, id, constraints) => claims.claim(id, constraints);

        const listed = await listHandler();
        assert.equal(listed.success, true);
        assert.equal(listed.requests.length, 3);


        // 0. 助手还有别的回复在进行：延后认领，请求原样留着；正在收尾的那条回复交给核心排除
        coreReplying = true;
        const busyRes = await claimHandler({}, agentId, { topicId: 'topic_specific_3', completingMessageId: ' reply-1 ' });
        assert.equal(busyRes.success, false);
        assert.equal(busyRes.code, 'AGENT_STREAM_ACTIVE');
        assert.deepEqual(coreAsked, [[agentId, { except: 'reply-1' }]]);
        assert.equal((await listHandler()).requests.length, 3);
        coreReplying = false;

        // 1. 先测试按 topicId 精准认领 topic_specific_3（不影响其他 pending）
        const byTopicRes = await claimHandler({}, agentId, { topicId: 'topic_specific_3' });
        assert.equal(byTopicRes.success, true);
        assert.equal(byTopicRes.claim.topicId, 'topic_specific_3');
        assert.equal(byTopicRes.claim.requestId, 'req_specific_3');

        // 2. 若显式传 strictConflict: true，剩余 2 个 pending 返回 CONFLICT
        const strictRes = await claimHandler({}, agentId, { strictConflict: true });
        assert.equal(strictRes.success, false);
        assert.equal(strictRes.code, 'CONFLICT');

        // 3. 默认模式下自动认领最新创建的 req_new_2 (createdAt: 2000)，并将旧残留 req_old_1 标记为 superseded！
        const autoLatestRes = await claimHandler({}, agentId, {});
        assert.equal(autoLatestRes.success, true);
        assert.equal(autoLatestRes.claim.topicId, 'topic_new_2');
        assert.equal(autoLatestRes.claim.requestId, 'req_new_2');

        const finalConfig = await agentConfigManager.readAgentConfig(agentId);
        const byId = new Map(finalConfig.topics.map(t => [t.id, t.flowlockRequest]));
        // 认领只到 claimed：第一轮心跳交给聊天核心之后才确认为 consumed
        assert.equal(byId.get('topic_specific_3').status, 'claimed');
        assert.equal(byId.get('topic_new_2').status, 'claimed');
        assert.equal((await claims.confirm(agentId, 'req_specific_3')).success, true);
        assert.equal((await claims.confirm(agentId, 'req_specific_3')).success, false, '确认只有一次');
        assert.equal((await agentConfigManager.readAgentConfig(agentId)).topics
            .find(t => t.id === 'topic_specific_3').flowlockRequest.status, 'consumed');

        // 程序在认领之后、第一轮心跳发出之前被强行结束：请求停在 claimed。
        // 运行中它由活着的会话持有，不算待认领；重启后的恢复把它列出来并接着做，确认过的不再出现。
        assert.deepEqual((await claims.listPending()).requests, []);
        assert.deepEqual((await claims.listPending({ includeClaimed: true })).requests.map(r => r.requestId), ['req_new_2']);
        assert.equal((await claimHandler({}, agentId, { requestId: 'req_new_2' })).code, 'NOT_FOUND');
        const resumed = await claimHandler({}, agentId, { requestId: 'req_new_2', resume: true });
        assert.equal(resumed.success, true);
        assert.equal(resumed.claim.topicId, 'topic_new_2');
        assert.equal((await claimHandler({}, agentId, { requestId: 'req_specific_3', resume: true })).code, 'NOT_FOUND');
        assert.equal((await claims.confirm(agentId, 'req_new_2')).success, true);
        assert.equal(byId.get('topic_old_1').status, 'superseded');
        assert.equal(byId.get('topic_old_1').supersededByRequestId, 'req_new_2');

        // 4. 再次认领应返回 NOT_FOUND，证明无任何残留死锁
        const emptyRes = await claimHandler({}, agentId, {});
        assert.equal(emptyRes.success, false);
        assert.equal(emptyRes.code, 'NOT_FOUND');

        const topicId = 'topic_dispatch';
        const dir = path.join(userDataDir, agentId, 'topics', topicId);
        await fsp.mkdir(dir, { recursive: true });
        const historyFile = path.join(dir, 'history.json');
        const initial = { id: 'dispatch-message', role: 'assistant', agentId: 'sender' };
        const terminal = { id: 'terminal', role: 'assistant', agentId, admissionTerminal: true, finishReason: 'completed' };
        const writeHistory = (...messages) => fsp.writeFile(historyFile, JSON.stringify([initial, ...messages]));
        await writeHistory();
        await agentConfigManager.updateAgentConfig(agentId, config => ({
            ...config,
            topics: [...config.topics, { id: topicId, name: '子任务', flowlockRequest: {
                requestId: 'dispatch-flowlock', requestedByAgentId: agentId, createdAt: 3000,
                status: 'pending', idleOnly: true, initialMessageId: initial.id,
            } }],
        }));
        assert.equal((await claimHandler({}, agentId, { topicId })).code, 'NOT_FOUND');
        await writeHistory({ ...terminal, content: '[ERROR] upstream rejected' });
        assert.equal((await claimHandler({}, agentId, { topicId })).code, 'NOT_FOUND');
        await writeHistory({ ...terminal, content: '首轮完成' });
        assert.equal((await claimHandler({}, agentId, { topicId, skipIdleOnly: true })).code, 'NOT_FOUND');
        // 聊天核心存下的回复没有 admissionTerminal，只有结局；失败的不算首轮完成
        const coreSaved = { id: 'terminal', role: 'assistant', agentId, isThinking: false };
        await writeHistory({ ...coreSaved, content: '', finishReason: 'failed' });
        assert.equal((await claimHandler({}, agentId, { topicId })).code, 'NOT_FOUND');
        await writeHistory({ ...coreSaved, content: '首轮完成', finishReason: 'completed' });
        const idleClaim = await claimHandler({}, agentId, { topicId });
        assert.equal(idleClaim.success, true);
        assert.equal(idleClaim.claim.idleOnly, true);

        // 认领后没能交接：归还，请求回到待认领；标识对不上的不动
        assert.equal((await claims.restore(agentId, 'someone-else', 'handoff_failed')).success, false);
        const restored = await claims.restore(agentId, 'dispatch-flowlock', 'handoff_failed');
        assert.equal(restored.success, true);
        assert.deepEqual((await listHandler()).requests.map(request => request.requestId), ['dispatch-flowlock']);
    } finally {
        await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
});
