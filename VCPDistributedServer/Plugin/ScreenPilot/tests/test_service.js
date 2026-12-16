'use strict';

const assert = require('node:assert/strict');
const service = require('../ScreenPilotService');

async function expectCompatibilityError() {
    try {
        await service.processToolCall({ command: '__CompatibilityProbe__' });
        assert.fail('Compatibility probe must report an unknown command.');
    } catch (error) {
        assert.match(error.message, /未知指令/);
        assert.equal(error.code, 'COMMAND_FAILED');
    }
}

async function run() {
    await service.initialize({
        logger: {
            error() {},
            warn() {},
            log() {},
        },
        config: {},
    });

    try {
        await expectCompatibilityError();
        const first = service._test.getRuntimeStatus();
        assert.equal(first.workerRunning, true);
        assert.equal(Number.isInteger(first.workerPid), true);

        await expectCompatibilityError();
        const second = service._test.getRuntimeStatus();
        assert.equal(second.workerRunning, true);
        assert.equal(second.workerPid, first.workerPid);
        assert.equal(second.workerGeneration, first.workerGeneration);
        assert.equal(second.pendingRequests, 0);

        const batch = await service.processToolCall({ command1: '__Probe__', command2: '__Probe__' });
        assert.equal(batch.successCount, 0);
        assert.deepEqual(batch.skipped, [2]);
        assert.match(batch.content.map((part) => part.text).join('\n'), /未知指令/);

        await assert.rejects(
            service.processToolCall({ command: 'QueryWindows', command1: 'QueryWindows' }),
            /不能与 command1、command2 等编号指令混用，本次未执行/
        );
        await assert.rejects(service.processToolCall({ command1: ' ' }), /编号指令不能为空/);

        // Worker 在批次执行中退出：只发送一次，并提示结果未知
        const lost = service.processToolCall({ command1: 'QueryWindows', command2: 'QueryWindows' });
        const lostCheck = assert.rejects(lost, /可能已有部分步骤生效/);
        await new Promise((resolve) => setTimeout(resolve, 50));
        service._test.stopWorker('test');
        await lostCheck;
        assert.equal(service._test.getRuntimeStatus().workerGeneration, second.workerGeneration);
    } finally {
        service.cleanup();
    }

    const stopped = service._test.getRuntimeStatus();
    assert.equal(stopped.workerRunning, false);
    assert.equal(stopped.workerPid, null);
    console.log('ScreenPilot persistent service tests passed.');
}

run().catch((error) => {
    service.cleanup();
    console.error(error);
    process.exitCode = 1;
});