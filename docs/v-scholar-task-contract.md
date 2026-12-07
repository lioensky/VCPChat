# 学术任务 v1（唯一对外 IPC）
Kerr 单人维护 renderer → preload → scholar:request → tasks → ScholarController。以下参数为对象；禁止向 renderer 公开插件交卷凭据或整个 job.scope。

- taskSettings(), setTaskSettings({radarAgentId,compareAgentId}) → {agents:[{id,name}],radarAgentId,compareAgentId}；null 禁用。
- startComparison({paperIds,dimensions,mode:'abstract'|'full'}) → {id}。getTask({id}) → {id,status,error?,interruptStatus?,result?}；状态 queued/running/completed/failed/timeout。矩阵 result.cells 为 paperId,dimension,conclusion,evidence。
- radarState(), scanRadar() → {subscriptions,candidates,sources,scanning}。手动扫描启用规则；sources 按规则和来源返回扫描状态，不将失败当零结果。
- saveSubscription({id?,name,term,category,topic,instructions,enabled,sources}), removeSubscription({id}), saveRadarCandidate({id}), dismissRadarCandidate({id})；成功重读 radarState。候选含 id,record,matches:[{name}],review?,savedId?,dismissed。
- 插件 SubmitTaskResult({taskId,result})：taskId 为单任务交卷凭据，与界面 id 分开。雷达必须由用户手动选篇并确认发送；扫描、启动、定时器不得派发。雷达 selected 仅列入选项 id/reason，可为空；未成功交卷不产生本轮结论；矩阵 cells 用 id 标识固定论文。完整校验、持久化后 accepted；相同交卷幂等。五分钟到期先封卷，再以该 messageId 作 requestId 投递标准 /v1/interrupt。
- 验收区分离线跨层测试与实际模型/服务器；测试不得访问用户馆藏、修改运行区或索取真实模型额度。