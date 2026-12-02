# 话题库入口盘点（pdpgn #2）

此表是 A 批接线依据，也是 C 批阻塞清单，不表示归档已经安全。归属范围以 `(itemType,itemId,topicId)` 校验，但现有物理历史命名空间仅含 itemId；归档前必须证明跨类型 ID 不碰撞或明确解决共享路径。

| 入口 | 当前边界 | 施工与验收 |
|---|---|---|
| `modules/ipc/chatHandlers.js`：单聊历史、摘要、标题、删除、单群排序 | 读历史不建目录；旧摘要 IPC 仅检查路径段；单聊排序经 AgentConfigManager，群聊排序直接读写配置 | 管理窗从 owner 配置确认普通话题成员；禁止透传路径。接全量写入口再启共享调序；防删锁、备份和末话题行为分别验证 |
| `modules/ipc/groupChatHandlers.js`：群历史、重做、群话题删除 | 群调度和业务配置与单聊不同，不可套单聊删除 | 群聊/游戏分流，单群分别测重做、保护、恢复首条写入 |
| `modules/services/historyMutationQueue.js`、`topicOutline.js` | 文件路径基于 owner/topics；同话题串行和 owner barrier 只在本进程；已有按历史版本的摘要校对、活动时间缓存 | 摘要管理走只读探测；批量生成复用队列协调；物理搬移需和外部写入协议共识，不能拿进程内 barrier 冒充跨进程锁 |
| `modules/services/topicConversationResolver.js`、`TopicSponsor` | 配置中识别成员/唯一归属并直接指向活跃目录；派工与暂挂投递涉及生命周期 | 归档读可见性与投递权限分离，向归档发消息必须拒绝；核对锁范围覆盖新租约和暂挂入队 |
| `VCPDistributedServer/Plugin/TopicMemo/TopicMemo.js` | findOwnerByTopicId、listTopics 读配置；loadTopicHistory 拼 UserData/owner/topics/topicId/history.json | 按 ID 读归档与普通列表排除归档分别验；不得只改 Node 主窗 resolver |
| `VCPDistributedServer/Plugin/VCPMobileSync/{index.js,sync/entity.js,sync/message.js}`、`rust_chat_data_service/src/{sync,ingest,storage,search}.rs` | Rust 有专用 path 解析、原子历史写、历史源缺失和 tombstone；移动可能被当成缺失或删除 | C 批先用副本追 watcher、扫描、同步 push/pull、搜索与 tombstone；归档不是删除，防迟到同步重建活跃路径 |
| `VCPDistributedServer/Plugin/{ChatRoomViewer,DeepMemo}` 与旁聊目录 | 都是历史读取候选；旁聊不等于普通 owner 话题 | C 批对插件调用与旁聊关联逐条复核，永久删除才做有据可查的清理 |
| `modules/topicListManager.js`、`preloads/api/{chat,groupChat}.js` | 排序含全局偏好、每 owner 手动模式、固定槽位、活动时间；侧栏自己的搜索和虚拟列表 | 共享排序比较器与活动源；列表过滤+分页后不得提交完整顺序；锚点移动写回最新 owner 配置 |
| `renderer.js`、`modules/ui-system/conversation-turn-navigator.js`、`modules/messageRenderer.js` | 导轨文字读 outline；全历史挂载由 renderOlderMessagesInBatches 负责，挂载并非历史分页接口 | 快照建目录；按 ID 等当前 render session 的真实目标，切题取消；不承诺现有精准跳转 API |
| `modules/ipc/windowHandlers.js`、`modules/ipc/desktopHandlers.js`、`preloads/api/forum.js`、`modules/shared/embeddedAppAllowlist.js` | 论坛提供现有窗口入口与 preload capability 范式；独立窗口与嵌入需分别注册 | 话题库窗口最小 preload；不要为了独立窗默认开启嵌入或暴露通用文件能力 |

A 批只消费活跃元数据，不引入真实目录移动。同步边界、配置写锁收口、删除副作用及确切注册点在接对应批次时按本表补调用链和回归测试。