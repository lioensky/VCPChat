# Renderer 插件的可选原生展示

应用入口仍由 `pluginType: "renderer"` 的 `frontend.script` 加载，通过 `VCPFrontendPlugins.register` 管理实例，自行注册和撤销 `nextUiApps` 贡献。普通 DOM 应用无需改动。以下是新增的可选展示接口，不是新的插件类型或应用清单。

```js
// 在 next-ui-apps-ready 且 await chatAPI.nativeViewReady('Sample') 后
const app = nextUiApps.register({
    id: 'sample-view', title: '示例', kind: 'internal', nativeView: 'Sample',
    mount(container) { container.textContent = '当前环境不支持内嵌'; },
    openWindow: () => chatAPI.openNativeWindow('Sample')
});
// 停用或服务不可用时：nextUiApps.unregister(app.id, app)
```

监听 `chatAPI.onNativeViewsChanged` 后按名重查，不枚举服务。销毁时解除订阅，并忽略迟到结果。只需标签可省略 openWindow；只需窗口则省略 nativeView，使用 windowOnly: true 和 openWindow。

已启用的本地 direct service/hybridservice 在初始化及路由就绪后可通过模块导出 `nativeView: { attach, open }`。目录名须与服务名一致（字母开头，最多 80 个 ASCII 字母、数字、下划线或连字符）。同步 attach(webContents) 返回释放函数，页面固定为服务目录 ui/index.html?vcpEmbedded=1，专属沙箱 preload.js；可选 open() 成功返回 true。只提供 open 时不能嵌入。停止服务会撤销绑定。

主页面脚本共享同一上下文，任何脚本都能请求已开放的展示。服务名不是身份凭据，禁用入口不是撤回业务授权。业务 IPC 必须自行验证独立 WebContents、顶层 frame 和固定页面地址，并在释放时撤权。禁止向聊天页面提供业务数据、授权操作或任意路径。分离会重新打开窗口，不迁移未提交表单。
