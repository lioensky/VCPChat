'use strict';
const { spawn } = require('node:child_process');
const path = require('node:path');

/**
 * Windows：结束指定的进程和它们启动的进程，主进程随后退出也会做完。
 * 直接 detached 启动 PowerShell 会立刻退出，直接 detached 启动 taskkill 又分不清进程号有没有被别的程序接着用，
 * 所以由本文件另起一个脱离主进程的 Node 进程，再由它启动隐藏的 PowerShell。
 *
 * roots：[{ pid, startedAt }]，startedAt 是启动它之后记下的时间（毫秒）。那一刻进程号属于它，所以创建时间不晚于
 * startedAt 的就是它，早多少都算（机器忙时启动可能很慢）；晚于的是后来的进程，
 * 它启动的也不算。留 1 秒给计时误差。
 * 主进程活着时握着子进程的句柄，进程号不会被复用；它退出后才可能。所以只认 before（发出时的时间）之前就在运行的
 * 那个进程；子进程要比父进程晚启动；结束前先拿住句柄再核对一次启动时间。
 * 主进程一退出，它直接启动的进程（通常是 cmd.exe 外壳）会被系统一起结束，真正的插件进程却留下，
 * 所以根进程不在了也要按父进程号找：在它启动之后、before 之前启动的才是它的子进程。
 */
function stopProcessTrees(roots, before = Date.now()) {
    const child = spawn(process.execPath, [__filename, String(before), ...roots.map(({ pid, startedAt }) => `${pid}:${startedAt}`)], {
        detached: true, windowsHide: true, stdio: 'ignore', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' },
    });
    child.unref();
    return new Promise(resolve => {
        child.once('error', error => { console.warn('[DistPluginManager] 没能启动结束插件进程的程序:', error.message); resolve(false); });
        child.once('exit', code => resolve(code === 0));
    });
}

const time = value => `[DateTimeOffset]::FromUnixTimeMilliseconds(${value}).LocalDateTime`;
const script = (before, roots) => `
$before = ${time(before)}
$roots = @(${roots.map(([pid, startedAt]) => `@{ Id = ${pid}; Started = ${time(startedAt)} }`).join(', ')})
$all = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate -ErrorAction Stop | Where-Object { $_.CreationDate })
$stop = New-Object Collections.ArrayList
foreach ($root in $roots) {
    $latest = $root.Started.AddSeconds(1)
    $reused = $all | Where-Object { $_.ProcessId -eq $root.Id -and $_.CreationDate -gt $latest } | Select-Object -First 1
    foreach ($item in $all) {
        if ($item.CreationDate -gt $before) { continue }
        if ($reused -and $item.CreationDate -ge $reused.CreationDate) { continue }
        if (($item.ProcessId -eq $root.Id -and $item.CreationDate -le $latest) -or ($item.ParentProcessId -eq $root.Id -and $item.CreationDate -ge $root.Started)) { [void]$stop.Add($item) }
    }
}
for ($i = 0; $i -lt $stop.Count; $i++) {
    foreach ($item in $all) {
        if ($item.ParentProcessId -eq $stop[$i].ProcessId -and $item.CreationDate -ge $stop[$i].CreationDate -and -not $stop.Contains($item)) { [void]$stop.Add($item) }
    }
}
foreach ($item in $stop) {
    try {
        $process = [Diagnostics.Process]::GetProcessById($item.ProcessId)
        [void]$process.Handle
        if ([Math]::Abs(($process.StartTime - $item.CreationDate).TotalMilliseconds) -lt 1) { $process.Kill() }
    } catch { }
}
exit 0`;

if (require.main === module) {
    const [before, ...roots] = process.argv.slice(2).map(value => value.split(':').map(Number));
    if (!roots.length || ![...before, ...roots.flat()].every(value => Number.isSafeInteger(value) && value > 0)) process.exit(2);
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', script(before[0], roots)], { windowsHide: true, stdio: 'ignore' })
        .once('error', () => process.exit(1)).once('exit', code => process.exit(code ?? 1));
}

module.exports = { stopProcessTrees };
