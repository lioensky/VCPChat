// 用法：
//   node tests/core-request/record.mjs <夹具目录>            打印请求体
//   node tests/core-request/record.mjs <夹具目录> --write    写入 expected.body.json、expected.meta.json、recorded.materials.json
//   node tests/core-request/record.mjs <夹具目录> --check    与已提交的期望逐字节比对，不一致时退出码为 1
// 录制自己的数据：照 fixtures/ 下任一目录的布局放好 settings.json、Agent 配置和 history.json，再加 fixture.json。
import fs from 'node:fs';
import path from 'node:path';
import { buildCoreRequest } from './pipeline.mjs';

const [dir, mode] = process.argv.slice(2);
if (!dir) {
    console.error('缺少夹具目录');
    process.exit(2);
}
const fixtureDir = path.resolve(dir);
const bodyFile = path.join(fixtureDir, 'expected.body.json');
const metaFile = path.join(fixtureDir, 'expected.meta.json');
const materialsFile = path.join(fixtureDir, 'recorded.materials.json');

let result;
try {
    result = await buildCoreRequest(fixtureDir);
} catch (error) {
    console.error(error?.stack || String(error));
    process.exit(1);
}
const meta = JSON.stringify(result.meta, null, 2);
const materials = JSON.stringify(result.materials, null, 2);

if (mode === '--write') {
    // 请求体不加换行：文件的全部字节就是请求体。
    fs.writeFileSync(bodyFile, result.body);
    fs.writeFileSync(metaFile, meta);
    fs.writeFileSync(materialsFile, materials);
    console.log(`${path.basename(fixtureDir)}: ${Buffer.byteLength(result.body)} 字节`);
} else if (mode === '--check') {
    const expected = fs.readFileSync(bodyFile, 'utf8');
    const failures = [];
    if (expected !== result.body) {
        let at = 0;
        while (at < expected.length && expected[at] === result.body[at]) at++;
        failures.push(`请求体在第 ${at} 个字符处不同\n  期望: ${JSON.stringify(expected.slice(Math.max(0, at - 40), at + 80))}\n  实际: ${JSON.stringify(result.body.slice(Math.max(0, at - 40), at + 80))}`);
    }
    if (fs.readFileSync(metaFile, 'utf8') !== meta) failures.push(`随请求体交给核心的其余字段不同\n${meta}`);
    if (fs.readFileSync(materialsFile, 'utf8') !== materials) failures.push(`重放时记下的材料不同\n${materials}`);
    if (failures.length) {
        console.error(failures.join('\n'));
        process.exit(1);
    }
} else {
    if (mode === '--logs') for (const [level, text] of result.logs) console.error(`[${level}] ${text}`);
    process.stdout.write(result.body);
}
// 主进程模块留有定时器与文件句柄；结果已经拿到，直接结束。
process.exit(0);
