import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = await fs.mkdtemp(path.join(os.tmpdir(),'vcp-scholar-ui-'));
const env = { ...process.env, VCP_ELECTRON_TEST_DATA:dir, VCP_ELECTRON_TEST_ENTRY:path.join(root,'tests/helpers/scholar-electron.cjs') };
delete env.ELECTRON_RUN_AS_NODE;
const electron = createRequire(import.meta.url)('electron');
const child = spawn(electron,[path.join(root,'tests/helpers/electron-test-main.cjs')],{cwd:root,env,stdio:['ignore','pipe','inherit'],windowsHide:true});
let output='';
child.stdout.setEncoding('utf8').on('data',chunk=>{ output+=chunk; process.stdout.write(chunk); });
const timer = setTimeout(()=>{
    if (!child.pid || child.exitCode!==null) return;
    if (process.platform==='win32') spawnSync('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
    else child.kill();
},45000);
try {
    const code = await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
    assert.equal(code,0);
    assert.match(output,/SCHOLAR_ELECTRON_OK/);
} finally {
    clearTimeout(timer);
    await fs.rm(dir,{recursive:true,force:true}).catch(()=>{});
}
