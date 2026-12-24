// 随机时序：群聊的发言、邀请、重做、停止、刷新、关窗、写入失败与延迟、上游失败随意交错，结束后检查不变量
// （见 docs/VChat-Stream-Core-P4-Group.md）。失败时按提示用同一种子重放。
import assert from 'node:assert/strict';
import test from 'node:test';
import { simulateGroup } from './helpers/group-occupancy-simulation.mjs';

for (const enabled of [true, false]) {
    test(`群聊随机时序，宿主${enabled ? '开' : '关'}`, async () => {
        for (let seed = 1; seed <= 600; seed++) {
            const { violations } = await simulateGroup({ seed, enabled });
            assert.deepEqual(violations, [], `重放：node tests/helpers/group-occupancy-simulation.mjs ${seed} ${enabled ? 'on' : 'off'}`);
        }
    });
}
