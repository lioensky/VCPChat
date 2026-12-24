// 随机时序：提问、排队、停止、撤回、刷新、关窗、重建、写入失败与延迟、非流式、重新生成、续写随意交错，
// 结束后检查不变量（见 docs/VChat-Stream-Core-P2-States.md）。失败时按提示用同一种子重放。
import assert from 'node:assert/strict';
import test from 'node:test';
import { simulate } from './helpers/stream-occupancy-simulation.mjs';

for (const enabled of [true, false]) {
    for (const late of [false, true]) {
        test(`随机时序，宿主${enabled ? '开' : '关'}${late ? '，旧文档的调用可能迟到' : ''}`, async () => {
            for (let seed = 1; seed <= 300; seed++) {
                const { violations } = await simulate({ seed, enabled, late });
                assert.deepEqual(violations, [], `重放：node tests/helpers/stream-occupancy-simulation.mjs ${seed} ${enabled ? 'on' : 'off'}${late ? ' late' : ''}`);
            }
        });
    }
}
