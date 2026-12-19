
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {minimatch}=require('minimatch');const root=path.resolve(__dirname,'..');const pkg=require('../package.json');
// 执行器及其同目录模块里用 require('./x') 引到的文件，都得跟着打进包里
function localRequires(prefix,entries){
 const seen=new Set();const queue=[...entries];
 while(queue.length){const file=queue.shift();if(seen.has(file))continue;seen.add(file);
  const source=fs.readFileSync(path.join(root,prefix,file),'utf8');
  for(const [,spec] of source.matchAll(/require\(\s*'\.\/([^']+)'\s*\)/g))queue.push(spec.endsWith('.js')?spec:spec+'.js');}
 return [...seen];
}
test('packaged terminal includes its executor, GUI, admin helper and native dependencies',()=>{
 const prefix='VCPDistributedServer/Plugin/PowerShellExecutor/';
 const modules=localRequires(prefix,['PowerShellExecutor.js','commandRunStore.js']);
 for(const file of ['commandSecurityCheck.js','secretRedactor.js','shellEditor.js','commandRunStore.js','terminalOutputSanitizer.js','command-output-parser.js','nativeHelperPath.js'])assert.ok(modules.includes(file),file);
 const required=[...modules,'plugin-manifest.json','AdminConfirm.py',...fs.readdirSync(path.join(root,prefix,'gui'),{recursive:true}).map(file=>'gui/'+String(file).replaceAll('\\','/'))];
 for(const file of required){const relative=prefix+file;if(fs.statSync(path.join(root,relative)).isFile())assert.ok(pkg.build.files.some(pattern=>minimatch(relative,pattern)),relative);}
 for(const dependency of ['node-pty','tmp','chokidar','xterm','xterm-addon-fit'])assert.ok(pkg.dependencies[dependency],dependency);
 assert.ok(pkg.build.asarUnpack.includes('node_modules/node-pty/**/*'));
 assert.ok(pkg.build.asarUnpack.some(pattern=>minimatch(prefix+'AdminConfirm.py',pattern)),'Python script must be physically unpacked for external execution');
 assert.equal(pkg.build.files.some(pattern=>minimatch(prefix+'config.env',pattern)),false,'local configuration stays outside the package');
});
test('the command run store loads without Electron or the executor', async () => {
    // 独立的模块缓存，避免读入其他测试的执行器或本机脱敏配置。
    const { Worker } = require('node:worker_threads');
    const { once } = require('node:events');
    const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        const fs = require('node:fs');
        const path = require('node:path');
        const exists = fs.existsSync;
        fs.existsSync = file => !String(file).endsWith('.env') && exists(file);
        const store = require(workerData);
        parentPort.postMessage({
            exports: Object.keys(store),
            loaded: Object.keys(require.cache).map(file => path.basename(file))
        });
    `, {
        eval: true, execArgv: [], env: {},
        workerData: path.join(root, 'VCPDistributedServer/Plugin/PowerShellExecutor/commandRunStore.js'),
    });
    const [out] = await once(worker, 'message');
    assert.deepEqual(out.exports.sort(), ['COMMAND_RUN_RAW_LIMIT', 'appendCommandRunOutput', 'beginCommandRun',
        'finishCommandRun', 'getCommandRun', 'listCommandRuns', 'subscribeCommandRuns']);
    assert.deepEqual(out.loaded.sort(), ['commandRunStore.js', 'secretRedactor.js', 'terminalOutputSanitizer.js']);
});

for (const platform of ['mac', 'linux']) {
    test(platform + ' packages the POSIX shell editor with its executor and GUI', () => {
        const prefix = 'VCPDistributedServer/Plugin/PTYShellExecutor/';
        const included = file => [...pkg.build.files, ...pkg.build[platform].files]
            .some(pattern => minimatch(prefix + file, pattern));
        for (const file of ['PTYShellExecutor.js', 'PTYShellExecutor.impl.js', 'shellEditor.js',
            'commandCapture.js', 'plugin-manifest.json', 'gui/ShellViewer.html', 'gui/preload.js']) {
            assert.ok(included(file), file);
        }
        assert.equal(included('config.env'), false);
    });
}
