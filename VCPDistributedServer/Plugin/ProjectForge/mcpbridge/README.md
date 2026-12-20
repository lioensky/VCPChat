# ProjectForge MCP · 中央代理

同机运行 VChat 与 Node 22。桥目录 npm ci，复制 config.example.json 到私有配置。port 必须使用 VChat 日志中 distributed server 的实际 HTTP 端口（示例值不代表默认值；端口冲突或随机监听后需更新）。

为 VChat（可在 ProjectForge 插件 `config.env` 或宿主环境变量配置 `PROJECTFORGE_MCP_TOKEN`）和 Harness（可在私有 `config.*.json` 的 `token` 字段或环境变量 `PROJECTFORGE_MCP_TOKEN` 配置）设置同一高熵令牌（至少 32 字符，不写入仓库）。重启 VChat。MCP stdio：`node server.cjs --config <配置绝对路径>`。只连接 127.0.0.1，不启动私库或重试写入。旧 dbPath/workspaces/binaryPath/maid 配置不再支持，旧库不自动导入或删除。仅向可信客户端分发令牌：可读写中央工程。

所有 pf_* 请求逐次传 maid / valet / agent。ProjectForge 插件 `config.env` 或宿主环境变量设置 PROJECTFORGE_MCP_ALLOW_CREATE_WORKSPACE=true 允许外部登记目录（默认关闭）。Bash、EvalSymbol、PurgeProjects 分别要求宿主（插件 `config.env` 或环境变量）PROJECTFORGE_MCP_BASH、PROJECTFORGE_MCP_EVALSYMBOL、PROJECTFORGE_MCP_PURGEPROJECTS=true 和桥配置 enableBash、enableEval、enablePurge；Bash 还需工程服务 BASH_ENABLED。

话题独立走 HumanTool：enableTopic=true，配置 vcpUrl（主服务地址，默认 http://127.0.0.1:6005，工具端口 +2）与环境变量 VCP_TOOL_KEY。虚拟收件箱为可信协作域共享，按 topic_id 访问，不做租户隔离；内存保存，读取续期 24h，重启或注销清空。见 MCPPrompt.md。测试：node --test bridge.test.cjs search.test.cjs。
