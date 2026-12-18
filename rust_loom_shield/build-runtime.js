'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const target = path.join(__dirname, 'target');
execFileSync('cargo', ['build','--locked','--release','--target-dir',target], { cwd: __dirname, stdio: 'inherit' });
const lib = {win32:'loom_shield.dll',darwin:'libloom_shield.dylib',linux:'libloom_shield.so'}[process.platform];
fs.copyFileSync(path.join(target,'release',lib),path.join(__dirname,'shield.node'));
