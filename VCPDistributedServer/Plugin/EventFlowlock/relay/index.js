'use strict';

// Deploy this directory as Plugin/FlowlockRelay on VCPToolBox.
const path = require('node:path');
const fs = require('node:fs');
const { Relay } = require('./relay');
let relay;
async function initialize(config, dependencies) {
  await shutdown();
  const root = path.resolve(__dirname, '../..');
  const dir = path.join(root, 'VCPAsyncResults');
  const data = path.join(root, 'AppData', 'FlowlockRelay');
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { recursive: true });
  relay = new Relay(dependencies.pluginManager, {
    dir, file: path.join(data, 'claims.sqlite'), archiveDir: path.join(root, 'file/document/AgentTask'),
    resultPath: require('../../modules/asyncResultStore').resultPath,
    assertSafePath: require('../../modules/safeFilePath').assertSafePath
  });
}
async function shutdown() {
  const current = relay;
  relay = null;
  await current?.stop();
}
module.exports = { initialize, shutdown, processToolCall: args => relay?.call(args) || { v: 1, state: 'unavailable' } };
