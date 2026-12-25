// ProjectForgemodules/projectforge-replies.js
// 标题栏上的运行状态：有回复正在生成时才显示。只读，数据来自 modules/services/streamRuntime。
'use strict';

(() => {
    const api = window.utilityAPI || window.electronAPI;
    const line = document.getElementById('reply-status');

    function show(snapshot) {
        const runs = snapshot?.runs ?? [];
        const unsaved = runs.filter(run => run.state === 'unsaved').length, active = runs.length - unsaved;
        const parts = [active && `正在生成 ${active} 条回复`, unsaved && `${unsaved} 条回复尚未保存`].filter(Boolean);
        line.textContent = parts.join('，');
        line.hidden = !parts.length;
    }

    api.onStreamRuntimeChanged(show);
    api.subscribeMainState('stream-runtime').then(result => { if (result?.state) show(result.state); }).catch(() => {});
})();
