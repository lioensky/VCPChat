/* global apiFetch, currentFolder, loadMemos */
globalThis.memoLinks = (() => {
    const dialog = document.querySelector('#rf-editor');
    const get = s => dialog.querySelector(s);
    const name = get('input'), text = get('textarea'), status = get('[role=status]');
    const save = get('[data-rf=save]'), remove = get('[data-rf=delete]');
    const isLink = folder => /^RiverFix[. ]*$/i.test(folder);
    let hash = null, busy = false, original = '';
    function lock(value) {
        busy = value;
        save.disabled = remove.disabled = text.disabled = value;
        name.readOnly = value || hash !== null;
        remove.hidden = hash === null;
    }
    async function open(path = '', draft = '') {
        if (dialog.open || busy) return;
        hash = null;
        name.value = path;
        original = path ? '' : 'Title: \nLink:  →  [1.0]\n';
        text.value = path ? '' : draft || original;
        lock(!!path);
        status.textContent = path ? '读取中…' : '保存只更新声明，不发布';
        dialog.showModal();
        if (!path) return name.focus();
        try {
            const file = await apiFetch('/riverfix/read?path=' + encodeURIComponent(path));
            if (file.path !== path || !file.hash || typeof file.text !== 'string') throw Error('链接文件响应无效');
            hash = file.hash;
            text.value = file.text;
            original = text.value;
            status.textContent = '保存只更新声明，不发布';
            lock(false);
            text.focus();
        } catch (err) {
            busy = false;
            status.textContent = '读取失败：' + err.message;
        }
    }
    function close() {
        if (!busy && (text.value === original || window.confirm('放弃未保存的链接修改？'))) dialog.close();
    }
    dialog.addEventListener('cancel', e => { e.preventDefault(); close(); });
    dialog.addEventListener('keydown', e => {
        e.stopPropagation();
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save.click(); }
    });
    get('[data-rf=close]').onclick = close;
    async function change(deleted) {
        if (busy || save.disabled || (deleted && !hash)) return;
        let path = name.value.trim();
        if (!path) { status.textContent = '请填写文件名'; return name.focus(); }
        if (!/\.(md|txt)$/i.test(path)) path += '.md';
        if (deleted && !window.confirm(`删除链接文件 ${path}？已发布关系不会立即改变。`)) return;
        lock(true);
        status.textContent = '处理中…';
        try {
            const result = await apiFetch('/riverfix/' + (deleted ? 'delete' : hash ? 'save' : 'create'), {
                method:'POST', body:JSON.stringify({path,expectedHash:hash,...(deleted ? {} : {text:text.value})})
            });
            if (result.path !== path || (!deleted && !result.hash)) throw Error('请重新读取核对文件状态');
            hash = result.hash;
            original = text.value;
            name.value = path;
            const message = result.staged ? '已收纳 · 尚未发布' : `文件已变更，收纳失败：${result.error || '请检查后台'}`;
            status.textContent = message;
            if (deleted) { dialog.close(); if (!result.staged) window.alert(message); }
            if (isLink(currentFolder)) void loadMemos(currentFolder);
        } catch (err) {
            status.textContent = /CONFLICT|COLLISION/.test(err.message) ? '文件已变更或重名，请复制草稿后重新打开' : err.message;
        } finally { lock(false); }
    }
    save.onclick = () => change(false);
    remove.onclick = () => change(true);
    return {open,isLink};
})();