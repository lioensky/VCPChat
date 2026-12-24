// 提示符只用于推迟唤醒。编辑器判空后才能原子领取脚本。
// Bash bind -x 直接加载文件，不经函数作用域。ZLE 只提交固定加载语句，离开 widget 后才执行。
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const chords = { ']': '\x18\x1d', '^': '\x18\x1e', '_': '\x18\x1f' };

// Bash 4.3 至 5.0 共用 bind -x 命令表，5.1 起按键表分开。
// 三种模式必须选同一个空键、绑定同一条命令。旧版也能保留 READLINE_LINE 判空。
const bashInstall = String.raw`
__vcp_install() {
    local map suffix key line matched keys=''
    for map in "$@"; do
        keys+=$(bind -m "$map" -p && bind -m "$map" -s && bind -m "$map" -X) || return 1
    done
    for suffix in ']' '^' '_'; do
        key='"\C-x\C-'"$suffix"'"'
        [[ $keys == *"$key"* ]] && continue
        for map in "$@"; do
            bind -m "$map" -x "$key"':. "$__vcp_dir/dispatch"' || return 1
            # 不同 Bash 版本的分隔符不同，键序列和处理器必须出现在同一条绑定中。
            matched=''
            while IFS= read -r line; do
                if [[ $line == "$key"*"/dispatch"* ]]; then matched=1; break; fi
            done <<< "$(bind -m "$map" -X)"
            [[ $matched ]] || return 1
        done
        printf %s "$suffix" > "$__vcp_dir/binding"
        return
    done
    return 1
}
__vcp_install emacs vi-insert vi-command || : > "$__vcp_dir/unbound"
unset -f __vcp_install
[[ -v PROMPT_COMMAND ]] || PROMPT_COMMAND=''
PROMPT_COMMAND[0]='__vcp_ready; '"$PROMPT_COMMAND"
`;

const bashDispatch = `
if [[ ! -v READLINE_LINE || -n $READLINE_LINE ]]; then
    command mv "$__vcp_dir/request" "$__vcp_dir/busy" 2>/dev/null
elif command mv "$__vcp_dir/request" "$__vcp_dir/active" 2>/dev/null; then
    . "$__vcp_dir/active"
fi
`;

const zshInstall = `
__vcp_receive() {
    if [[ -n $BUFFER || -n $PREBUFFER || $PENDING -gt 0 || $KEYS_QUEUED_COUNT -gt 0 ]]; then
        command mv "$__vcp_dir/request" "$__vcp_dir/busy" 2>/dev/null
    elif command mv "$__vcp_dir/request" "$__vcp_dir/active" 2>/dev/null; then
        BUFFER=' . "$__vcp_dir/active"'
        zle .accept-line
    fi
}
zle -N __vcp_receive
__vcp_install() {
    local map suffix key
    for suffix in ']' '^' '_'; do
        key="^X^$suffix"
        for map in emacs viins vicmd; do
            [[ $(bindkey -M "$map" "$key") == *" undefined-key" ]] || continue 2
        done
        for map in emacs viins vicmd; do
            bindkey -M "$map" "$key" __vcp_receive || return 1
        done
        printf %s "$suffix" > "$__vcp_dir/binding"
        return
    done
}
__vcp_install
unfunction __vcp_install
precmd_functions+=(__vcp_ready)
`;

function createPosixEditor(pty, shell, temp = os.tmpdir()) {
    const name = path.basename(shell);
    if (!['bash', 'zsh'].includes(name)) return null;
    const dir = fs.mkdtempSync(path.join(temp, 'vcp-line-'));
    const file = key => path.join(dir, key);
    const exists = key => fs.existsSync(file(key));
    const remove = key => {
        try { fs.unlinkSync(file(key)); } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    };
    fs.writeFileSync(file('init'), '__vcp_dir=' + quote(dir)
        + '\n__vcp_ready() { : > "$__vcp_dir/prompt"; : > "$__vcp_dir/idle"; }\n'
        + (name === 'bash' ? bashInstall : zshInstall));
    if (name === 'bash') fs.writeFileSync(file('dispatch'), bashDispatch);
    pty.write(' . ' + quote(file('init')) + '\r');

    let typed = false;
    let closed = false;
    let cancel;
    const pending = () => typed && !exists('prompt');
    const foreground = () => path.basename(pty.process || '').replace(/^-/, '');
    function command(text) {
        if (closed || cancel) throw new Error('行编辑器已切换或正在接收命令。');
        if (pending()) throw new Error('手动输入后尚未回到提示符，未发送命令。');
        const start = Date.now();
        return new Promise((resolve, reject) => {
            let sent = false;
            let timer;
            function finish(error) {
                clearTimeout(timer);
                cancel = null;
                if (error) reject(error);
                else resolve();
            }
            cancel = () => {
                if (sent) {
                    try {
                        fs.unlinkSync(file('request'));
                    } catch {
                        // ZLE 已取走文件但还未返回顶层时，仍可和脚本开头的 mv 竞争撤销。
                        try { fs.unlinkSync(file('active')); } catch {
                            // 很快结束的命令可能先写完回执，投递在这里收尾，不挡住下一条。
                            if (exists('started')) finish();
                            return false;
                        }
                    }
                }
                finish(new Error('行编辑器尚未接收命令，已取消投递。'));
                return true;
            };
            function poll() {
                try {
                    if (sent && exists('busy')) {
                        remove('busy');
                        return finish(new Error('编辑器仍有手动输入，未发送命令。'));
                    }
                    if (sent && exists('started')) return finish();
                    if (closed) return finish(new Error('终端已关闭。'));
                    if (!sent && exists('unbound')) {
                        return finish(new Error('Bash 快捷键绑定失败，请检查 Readline 和按键占用。命令未发送。'));
                    }
                    if (Date.now() - start >= 5000) {
                        if (!sent) return finish(new Error('未确认 Bash 或 Zsh 的按键绑定，未发送命令。'));
                        if (!cancel()) {
                            if (exists('started')) return finish();
                            return finish(new Error('无法确认编辑器是否已领取命令。'));
                        }
                        return;
                    }
                    if (!sent && exists('binding') && exists('prompt')) {
                        const key = chords[fs.readFileSync(file('binding'), 'utf8')];
                        if (!key) throw new Error('未确认按键绑定。');
                        if (foreground() !== name) throw new Error('前台程序仍在运行，未发送命令。');
                        remove('started');
                        remove('busy');
                        // 顶层实际加载后才能回报已启动。移走 active 还可防历史重放重复执行。
                        // idle 由提示符重建。先删它再报告启动，之后重新出现说明已回到提示符。
                        const claim = 'command rm -f "$__vcp_dir/idle"\ncommand mv "$__vcp_dir/active" "$__vcp_dir/started" || return\n';
                        fs.writeFileSync(file('request'), claim + text + '\n', { flag: 'wx' });
                        sent = true;
                        pty.write(key);
                    }
                    timer = setTimeout(poll, 40);
                } catch (error) {
                    if (sent) remove('request');
                    finish(error);
                }
            }
            poll();
        });
    }
    return {
        typed(data) {
            cancel?.();
            // 有可能启动程序的提交要等新提示符。普通编辑和清空仍由编辑器判空。
            if (!data || /[\r\n\x03]/.test(data)) {
                typed = true;
                remove('prompt');
            }
        },
        pending,
        delivering: () => Boolean(cancel),
        returned: () => exists('started') && exists('idle'),
        foreground,
        command,
        submit: wrapper => command('. ' + quote(wrapper)),
        cancel: () => cancel?.() || false,
        dispose() {
            closed = true;
            cancel?.();
            for (const key of ['init', 'dispatch', 'binding', 'unbound', 'prompt', 'idle',
                'request', 'active', 'started', 'busy']) {
                try { remove(key); } catch { /* 正在退出 */ }
            }
            try { fs.rmdirSync(dir); } catch { /* 正在退出 */ }
        },
    };
}

module.exports = { createPosixEditor };
