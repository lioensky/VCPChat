'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadResolver() {
  const file = path.resolve(__dirname, '..', 'VCPDistributedServer', 'Plugin', 'TimeGrainSideCard', 'plugin.js');
  const source = fs.readFileSync(file, 'utf8');
  const instrumented = source.replace(
    /tryMount\(0\);\s*\}\)\(\);\s*$/,
    'globalThis.__test = { findAgentByName, normalizeAgentKey, shouldHideFamilyStrip };\n})();\n'
  );
  assert.notEqual(instrumented, source, 'test instrumentation must replace tryMount(0)');
  const sandbox = {
    console,
    window: {
      VCPFrontendPlugins: {
        get() { return undefined; },
        register() {},
      },
      matchMedia() {
        return { matches: false, addEventListener() {}, removeEventListener() {} };
      },
      addEventListener() {},
    },
    document: {
      addEventListener() {},
      hidden: false,
      querySelector() { return null; },
      getElementById() { return null; },
      body: { classList: { contains() { return false; }, toggle() {} } },
    },
    localStorage: { getItem() { return null; }, setItem() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout() { return 0; },
    clearTimeout() {},
    requestAnimationFrame() { return 0; },
    cancelAnimationFrame() {},
    AbortController,
    URLSearchParams,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(instrumented, sandbox, { filename: file });
  return sandbox.__test;
}

test('TimeGrainSideCard matches TimeGrain IDs through display-name aliases', () => {
  const { findAgentByName } = loadResolver();
  const list = [
    { name: 'Aemeath', aliases: ['Aemeath', '爱弥斯（Aemeath）', '爱弥斯'] },
    { name: 'DeepSeekOfficial', aliases: ['DeepSeekOfficial', '鱼娘'] },
    { name: 'Hornet', aliases: ['Hornet'] },
    { name: 'NovaV2', aliases: ['NovaV2', '诺娃（Nova）', '诺娃'] },
    { name: 'ThemeMaidCoco', aliases: ['ThemeMaidCoco', '可可（Coco）', '可可'] },
  ];

  assert.equal(findAgentByName(list, 'Hornet'), 'Hornet');
  assert.equal(findAgentByName(list, '鱼娘'), 'DeepSeekOfficial');
  assert.equal(findAgentByName(list, '爱弥斯（Aemeath）'), 'Aemeath');
  assert.equal(findAgentByName(list, '爱弥斯'), 'Aemeath');
  assert.equal(findAgentByName(list, '诺娃（Nova）'), 'NovaV2');
  assert.equal(findAgentByName(list, '可可（Coco）'), 'ThemeMaidCoco');
});

test('TimeGrainSideCard normalizes parenthetical Latin names for newly added agents', () => {
  const { findAgentByName } = loadResolver();
  const list = [{ name: 'NewHelper', aliases: ['NewHelper'] }];
  assert.equal(findAgentByName(list, '新助手（NewHelper）'), 'NewHelper');
  assert.equal(findAgentByName(list, '  newhelper  '), 'NewHelper');
});

test('TimeGrainSideCard returns empty for unknown or ambiguous names instead of picking first member', () => {
  const { findAgentByName } = loadResolver();
  const list = [
    { name: 'Aemeath', aliases: ['Aemeath'] },
    { name: 'HelperA', aliases: ['HelperA', '同名'] },
    { name: 'HelperB', aliases: ['HelperB', '同名'] },
  ];
  assert.equal(findAgentByName(list, '小助手'), '');
  assert.equal(findAgentByName(list, '群组测试 (群组)'), '');
  assert.equal(findAgentByName(list, '同名'), '');
});

test('TimeGrainSideCard hides the family strip only when the close-list toggle is on and the current agent is matched', () => {
  const { shouldHideFamilyStrip } = loadResolver();
  assert.equal(shouldHideFamilyStrip(false, ''), false);
  assert.equal(shouldHideFamilyStrip(false, 'Weiming'), false);
  assert.equal(shouldHideFamilyStrip(true, 'Weiming'), true);
  assert.equal(shouldHideFamilyStrip(true, ''), false);
});
