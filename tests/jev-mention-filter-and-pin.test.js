'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    stripNonMentionRegions,
    detectMentionedAgentIds
} = require('../Groupmodules/groupMentionParser');
const { JevGroupSessionOrchestrator } = require('../Groupmodules/jevGroupSessionOrchestrator');

const MEMBERS = [
    { id: 'nova_1', name: 'Nova' },
    { id: 'alice_2', name: 'Alice' },
    { id: 'bob_3', name: '小博' }
];

test('detectMentionedAgentIds ignores @ inside fenced code, inline code, tool blocks, and comments', () => {
    const text = [
        '这里有一段代码示例：',
        '```js',
        '// 示例代码里不要触发 @Nova 或 @小博',
        'const mention = "@Alice";',
        '```',
        '~~~md',
        '@Alice 在波浪线代码块里也不应触发',
        '~~~',
        '行内代码 `@Nova` 和 ``@Alice`` 不应触发。',
        '<!-- HTML 注释里的 @Alice 也不应触发 -->',
        '/* 块注释里的 @Nova 也不应触发 */',
        '<<<[TOOL_REQUEST]>>>',
        'tool_name:「始」Demo「末」, message:「始」@Alice 请核对「末」',
        '<<<[END_TOOL_REQUEST]>>>',
        '【工具返回批次开始】返回正文提及 @Nova 【工具返回批次结束】',
        '普通邮箱 user@alice.com 和前缀重合 @AliceChen 也不应误触发。',
        '最后真正点名：请 @小博 先复核，然后 @Nova 总结。'
    ].join('\n');

    assert.deepEqual(detectMentionedAgentIds(text, MEMBERS), ['bob_3', 'nova_1']);
});

test('detectMentionedAgentIds handles unclosed trailing code fence without leaking mentions', () => {
    const text = '请看这段日志：\n```txt\nERROR from @Nova at line 42';
    assert.deepEqual(detectMentionedAgentIds(text, MEMBERS), []);
    assert.equal(stripNonMentionRegions(text).includes('@Nova'), false);
});

test('detectMentionedAgentIds matches @memberId and deduplicates preserving first-appearance order', () => {
    const text = '@alice_2 你先看，@Nova 补充，最后 @Alice 收尾';
    assert.deepEqual(detectMentionedAgentIds(text, MEMBERS), ['alice_2', 'nova_1']);
});

function createTestOrchestrator(runLog, options = {}) {
    const members = [
        { id: 'nova', name: 'Nova' },
        { id: 'alice', name: 'Alice' },
        { id: 'bob', name: 'Bob' }
    ];
    const history = [{ id: 'u1', role: 'user', content: '开始讨论' }];
    return new JevGroupSessionOrchestrator({
        jevService: {
            async decide() {
                return {
                    answers: {
                        speaker_routing: {
                            probabilities: {
                                agent_0: 0.9,
                                agent_1: 0.05,
                                agent_2: 0.05,
                                end_conversation: 0.05
                            }
                        },
                        continue_discussion: { noul: 0.1 }
                    }
                };
            }
        },
        loadGroupConfig: async () => ({
            id: 'g1',
            members: members.map(m => m.id),
            mode: 'jev',
            modeSettings: {
                jev: {
                    speakerThreshold: 0.1,
                    continueThreshold: 0.4,
                    stopThreshold: 0.6,
                    maxSpeakersPerRound: 1,
                    maxAutonomousRounds: 2,
                    historyWindow: 20,
                    continueDebounceMs: 0,
                    memberStyles: {}
                }
            }
        }),
        loadActiveMembers: async () => members,
        readHistory: async () => [...history],
        runAgent: options.runAgent || (async ({ agent, turnInstruction }) => {
            runLog.push({ agentId: agent.id, turnInstruction });
        }),
        emitEvent: options.emitEvent || (() => {}),
        logger: { log() {}, warn() {}, error() {} },
        random: () => 0
    });
}

test('start with pinnedAgentId runs pinned speaker first with one-shot turnInstruction that does not leak', async () => {
    const runLog = [];
    const orchestrator = createTestOrchestrator(runLog);

    const started = orchestrator.start('g1', 't1', {
        trigger: 'external_message',
        pinnedAgentId: 'bob',
        turnInstruction: '请签收本次外部回执。'
    });
    await started.promise;

    assert.equal(runLog[0].agentId, 'bob');
    assert.equal(runLog[0].turnInstruction, '请签收本次外部回执。');

    // Subsequent run must NOT inherit the consumed one-shot instruction
    const secondRun = orchestrator.start('g1', 't1', {
        trigger: 'user_message',
        initialAgentId: 'bob'
    });
    await secondRun.promise;
    assert.equal(runLog[runLog.length - 1].agentId, 'bob');
    assert.equal(runLog[runLog.length - 1].turnInstruction, '');
});

test('pinNextSpeaker promotes target to head of manualQueue while running and delivers one-shot instruction', async () => {
    const runLog = [];
    const events = [];
    let releaseFirstTurn;
    const firstTurnGate = new Promise(resolve => { releaseFirstTurn = resolve; });

    const orchestrator = createTestOrchestrator(runLog, {
        emitEvent: ev => events.push(ev),
        runAgent: async ({ agent, turnInstruction }) => {
            runLog.push({ agentId: agent.id, turnInstruction });
            if (runLog.length === 1) {
                await firstTurnGate;
            }
        }
    });

    const started = orchestrator.start('g1', 't1', {
        trigger: 'user_message',
        initialAgentId: 'nova'
    });
    await new Promise(resolve => setTimeout(resolve, 10));

    // Queue bob first, then pin alice ahead of bob with a one-shot instruction
    orchestrator.enqueueAgent('g1', 't1', 'bob');
    const snap = orchestrator.pinNextSpeaker('g1', 't1', 'alice', '请优先核验风险项');
    assert.equal(snap.manualQueue[0], 'alice');
    assert.ok(events.some(e => e.type === 'group_queue_updated' && e.reason === 'pinned_speaker' && e.enqueuedAgentId === 'alice'));

    releaseFirstTurn();
    await started.promise;

    assert.deepEqual(
        runLog.slice(0, 3),
        [
            { agentId: 'nova', turnInstruction: '' },
            { agentId: 'alice', turnInstruction: '请优先核验风险项' },
            { agentId: 'bob', turnInstruction: '' }
        ]
    );
});
