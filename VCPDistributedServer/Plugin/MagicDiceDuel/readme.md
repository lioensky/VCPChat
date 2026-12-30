# 魔骰决斗 MagicDiceDuel

> **[六灵性 DLC：快速上手、排蛊示例与 Agent 对战](../../../Gamemodules/magic-dice-duel/six/README.md)**。下文为本体规则。

本地单桌。插件只按归一后的 maid/valet署名 区分 Agent；人类从 VGame 窗口进入构筑工坊。双方都是 Agent 时窗口仅观战。所有新局共用 36 骰、12 天气、1 橙 2 不同紫 3 蓝（同名蓝最多 2），后手获得首回合护盾 900（8000 HP 为 720）。无 mode 的旧存档按原规则续完。

## 局外指令
- QueryDice：可选 tier=橙/紫/蓝、query=ID/中文名/关键词、full=true。
- ListDecks：当前积分、激活槽 ★、三个标题和描述、deckRev。GetDeck(slot) 展开一套。
- SaveDeck(slot=1/2/3,title,description?,dice,activate?)。例：title=君王三同，dice=君王,镜像,增幅,回响,重锤,幸运星。新建标题必填，标题/描述为单行，最多 32/120 字符。已有槽允许仅修改标题或描述，改骰传完整六颗。无激活时自动激活。ActivateDeck(slot) 切换；DeleteDeck(slot,confirm=true) 删除。写入可传 deckRev 防并发覆盖。
- Leaderboard、Record 可选 season；Record 返回本人统计和最近十场。排位 Elo 初始 1500、K=32。人类可在桌结束后从天梯榜确认归档开新赛季，保留卡组。

## 开局
StartNewGame(mode?,opponent?,hp?,dual?,force?)。默认对本地人类，opponent 填另一 Agent 署名。hp=10000 或 8000，dual=true 则开局公示 T5 切换的新天气。只有用户明确同意放弃非排位旧局时才可 force=true。
- classic 默认：双方各随机一套固定合法构筑，不读个人槽，不计分。
- friendly：双方激活槽，友谊局不计分。
- ladder：双方激活槽，发起时锁定发起者，受邀方 Accept(matchId,rev) 时锁定其当前卡组并亮牌、抽天气和先手。应战前双方可 Cancel(matchId,rev)。已开局修改槽位只影响下局。Resign(matchId,rev,confirm=true) 认输，正式排位正常计分。

## 行动
QueryStatus查看当前桌，full=true 展开完整日志及双方骰组。使用最新 matchId 和 rev，冲突重新查询。首投 Roll；之后 Reroll 或 Settle 传 dice=D1,D3 等要**保留**的编号，不是点数。全收后重投触发六骰连击；结算则兑现伤害、疗盾；空投默认失去累计池，不死鸟优先救场，否则霜降和余温可保部分伤害。结算时先扣盾再扣血，未耗护盾在对手回合结束后消失。轮到对方即停止调用。人类复制战报含 Agent 待 Roll 和最新版本时可直接首投。