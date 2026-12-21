/* global memoAdminFetch */
(() => {
    'use strict';
    const bar = document.querySelector('#rf-maint'), dialog = document.querySelector('#rf-review');
    const title = dialog.querySelector('strong'), status = dialog.querySelector('p');
    const panel = dialog.querySelector('section'), actions = dialog.querySelector('footer');
    const preview = '/rag-tag-consistency/preview', train = '/rag-active-full-training';
    let timer, session = 0, writing = false;
    const active = task => ['queued','running'].includes(task?.status);
    function button(text, fn) {
        const b = document.createElement('button');
        b.className = 'glass-btn'; b.textContent = text; b.onclick = fn;
        actions.append(b);
    }
    function reset(message) {
        clearTimeout(timer);
        status.textContent = message; panel.replaceChildren(); actions.replaceChildren();
    }
    async function call(path, body) {
        const result = await memoAdminFetch(path, {cache:'no-store', signal:AbortSignal.timeout(path.endsWith('/apply') ? 1800000 : 45000),
            ...(body ? {method:'POST', body:JSON.stringify(body)} : {})});
        if (result.success !== true) throw Error(result.error || '未收到管理端确认');
        return result;
    }
    function audit(p) {
        const s = p.summary, r = p.riverFix;
        status.textContent = `全库 Tag · 扫描 ${s.scannedFiles} / ${s.totalDatabaseFiles} 个文件，影响 ${s.affectedFiles} 个`;
        const states = {consistent:'一致',missing:'缺向量',uncollected:'待收纳',pending:'待迭代',error:'联检异常'};
        panel.textContent = `关系 +${s.relationsToAdd} / −${s.relationsToRemove} · 序位更新 ${s.positionsToUpdate}\n向量 +${s.vectorsToCreate} / −${s.vectorsToRemove} · 移除孤立 Tag ${s.orphanTagsToRemove}\n缺失文件 ${s.missingFiles} · 忽略 ${s.ignoredFiles}\n\n`;
        if (!r || r.error) panel.append('RiverFix · ' + (r?.error || '未返回链接联检结果'));
        else {
            panel.append(`RiverFix G${r.generation} · ${states[r.state] || r.state}\n文件 ${r.files} · 收纳差异 ${r.drift} · 缺向量 ${r.missing} · 休眠 ${r.dormant}`);
            if (r.baseMismatch) panel.append('\n基础图已换代，需重新迭代。');
            if (!r.drift && !r.missing && r.diff) panel.append(`\n有效边 ${r.active} · 新增 ${r.diff.added} / 移除 ${r.diff.removed} · 改权 ${r.diff.changed} · 向量差异 ${r.diff.vectors}`);
        }
        if (s.affectedFiles) {
            const d = document.createElement('details'), h = document.createElement('summary');
            h.textContent = '受影响文件' + (p.detailTruncated ? '（部分）' : ''); d.append(h);
            for (const f of p.affectedFileDetails || []) d.append(`${f.path} · ${f.status} · 序位 ${f.positionUpdates}\n+ ${f.added.join('、')}\n− ${f.removed.join('、')}\n`);
            panel.append(d);
        }
        panel.append('\n修复不发布链接。检查结果截至 ' + new Date(p.createdAt).toLocaleTimeString());
        function repair(link) {
            if (!(p.expiresAt > Date.now())) return reset('预览已过期，请重新联检。');
            const msg = link ? (r.drift ? '收纳当前链接文件及删除记录？' : '调用配置的向量服务补齐 Link 向量？') : `按预览修复全库 Tag？影响 ${s.affectedFiles} 个文件，包含关系、序位和向量增删，可能调用向量服务。`;
            if (window.confirm(msg + '\n不会发布 RiverFix。')) run('repair',{token:p.token,...(link ? {target:'riverFix',stamp:r.stamp} : {})});
        }
        if (p.requiresConfirmation && p.token) button('修复全库 Tag',()=>repair(false));
        if (p.token && r?.stamp && !r.error && (r.drift || r.missing)) button(r.drift ? '收纳链接差异' : '补齐链接向量',()=>repair(true));
        button('重新联检',()=>run('check'));
    }
    const warning = '按执行时的全库数据强制训练并发布新代际，包括所有尚未 Apply 的共享 Link。空链接目录将撤销现有覆盖。训练可能调用向量服务。';
    async function run(mode, payload, expected) {
        if (writing) return;
        const id = ++session, training = ['train','start'].includes(mode);
        writing = ['repair','start'].includes(mode);
        reset(({check:'正在扫描全库…',repair:'正在修复…',start:'正在提交训练…'})[mode] || '正在读取任务…');
        try {
            if (mode === 'repair') {
                const result = await call('/rag-tag-consistency/apply',payload);
                if (!payload.target && !result.result?.applied) throw Error('未确认 Tag 修复成功');
                if (dialog.open && id === session) {
                    reset('修复已完成，未发布链接。请重新联检确认剩余差异。');
                    button('重新联检',()=>run('check'));
                }
                return;
            }
            const root = training ? train : preview;
            const data = await (mode === 'check' || mode === 'start' ? call(root,{}) : call(root+'/status'));
            if (!dialog.open || id !== session) return;
            if (mode === 'start' && !data.result?.queued) throw Error('未确认训练排队');
            const task = data.task || data.result?.task || (data.result?.queued && {status:'queued',taskId:data.result.taskId});
            if (!task?.status) throw Error('未返回任务状态');
            if (expected && expected !== task.taskId) throw Error('后台任务已变更，请重新打开查看。');
            if (training) {
                const names = {idle:'空闲',queued:'排队中',running:'训练中',completed:'训练完成',failed:'训练失败'};
                status.textContent = [names[task.status] || task.status, task.failedPhase || task.phase, task.error?.message || task.error].filter(Boolean).join(' · ');
                panel.textContent = (task.artifactSig ? `图签名 ${task.artifactSig}\n` : '') + (active(task) ? '关闭面板不会取消后台训练。' : warning);
                if (!active(task)) button('强制全量迭代…',()=>{if(window.confirm(warning+'\n确认执行？')) run('start');});
                button('刷新状态',()=>run('train'));
            } else if (!active(task)) {
                if (task.status !== 'completed' || !task.preview) throw Error(task.error?.message || '预览不可用或已过期');
                audit(task.preview);
            } else status.textContent = 'Tag 与链接联检中…';
            if (active(task)) timer = setTimeout(()=>run(training?'train':'poll',null,task.taskId),1600);
        } catch (e) {
            if (id === session && dialog.open) reset(e.message + (writing ? ' · 请先核实后台状态，勿重复提交。' : ''));
        } finally { if (mode === 'repair' || mode === 'start') writing = false; }
    }
    bar.onclick = e => {
        const mode = e.target.closest('button')?.dataset.mode;
        if (!mode || dialog.open) return;
        title.textContent = mode === 'check' ? 'Tag 一致性与链接联检' : '全库代际训练';
        dialog.showModal();
        if (writing) { session++; reset('上一操作仍在提交，请稍后重新打开。'); return; }
        run(mode);
    };
    dialog.querySelector('header button').onclick = ()=>dialog.close();
    dialog.addEventListener('keydown',e=>{if(e.key==='Escape') e.stopPropagation();});
    dialog.addEventListener('close',()=>{if (!dialog.open) {clearTimeout(timer); session++;}});
})();