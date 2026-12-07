'use strict';
function createTaskApi(tasks) {
    const run = (op, args) => tasks.request(op, args);
    const settings = ({agents, radarAgentId, matrixAgentId}) => ({agents, radarAgentId, compareAgentId: matrixAgentId});
    async function radarState() {
        const {rules, candidates, jobs, review} = await run('radar.list');
        const labels = new Map(rules.map(r => [r.id, r.name]));
        return {
            subscriptions: rules.map(({keywords, criteria, ...r}) => ({...r, term:keywords, instructions:criteria})),
            sources: Object.fromEntries(rules.flatMap(r => Object.entries(r.sourceStatus).map(([source,s]) => [`${r.name} (${r.id.slice(0,8)}) / ${source}`, s.error || (s.lastSuccessAt ? new Date(s.lastSuccessAt).toISOString() : '尚未扫描')]))),
            review:review && {id:review.jobId,status:review.status,error:review.error}, latestScan:jobs[0] && {status:jobs[0].status,newCount:jobs[0].newCount,error:jobs[0].error}, scanning: jobs.some(j => ['queued','running'].includes(j.status)),
            candidates: candidates.map(c => ({id:c.id, record:c.record, matches:c.ruleIds.filter(id=>labels.has(id)).map(id=>({name:labels.get(id)})), dismissed:c.disposition==='dismissed', savedId:c.savedId || null,
                review:c.screening ? {agentName:c.screening.agent.name, decision:c.screening.decision, reason:c.screening.reason} : null}))
        };
    }
    const actions = {
        taskSettings: async () => settings(await run('settings.get')),
        setTaskSettings: async a => settings(await run('settings.save',{radarAgentId:a.radarAgentId,matrixAgentId:a.compareAgentId})),
        async startComparison({paperIds,dimensions,mode}) {
            if (!['full','abstract'].includes(mode)) throw Error('无效的证据范围');
            const {jobId} = await run('matrix.run',{ids:paperIds, dimensions, mode:mode==='full'?'fulltext':'abstract'}); return {id:jobId};
        },
        async getTask({id}) {
            const {status,error,interruptStatus,result} = await run('job.get',{jobId:id});
            return {id,status,error,interruptStatus,result:result?.cells ? {cells:result.cells.map(({id:paperId,...rest})=>({paperId,...rest}))} : result};
        },
        startRadarReview:a=>run('review.start',a), stopRadarReview:a=>run('review.stop',a),
        async stopRadar(){await run('radar.stop');return radarState();},
        radarState, async scanRadar() {
            const {rules} = await run('radar.list');
            for (const r of rules.filter(r=>r.enabled)) await run('radar.scan',{id:r.id});
            return radarState();
        },
        saveSubscription: a => run('radar.save',{...a,keywords:a.term,criteria:a.instructions}),
        removeSubscription:a=>run('radar.delete',a), saveRadarCandidate:a=>run('radar.collect',a), dismissRadarCandidate:a=>run('radar.dismiss',a)
    };
    return {has:op=>Object.hasOwn(actions,op), request:(op,args)=>actions[op](args ?? {})};
}
module.exports={createTaskApi};