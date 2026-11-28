# 侧边对话（side-chat）

DSH Web UI 的客户端插件。**会话 header 里多一枚「侧边对话」，点开右侧栏就多一个附着在当前对话上的侧边对话：它继承主对话的上下文，你在侧边问什么都不写进主对话。再次点击会开一个新的侧边对话 tab，每个 tab 是独立会话。**

```
┌─────────────────────────────┬──────────────────────────────┐
│  主对话（一个字都不会变）      │ 侧边对话 · 附着主对话          │
│                             ├──────────────────────────────┤
│  ...你要继续推进的内容...     │ 你：这个函数还有别的写法吗？    │
│                             │ 侧边：有，可以改成……           │
│  [ 主对话输入框 ]             │ [ 同一个宿主输入框 ]           │
└─────────────────────────────┴──────────────────────────────┘
```

## 它解决的问题

主对话正在推进时，你常常想插一句「刚才那段为什么这么改」「这个函数还有别的写法吗」
「把刚才那个结论也套到另一个文件上」。打在主输入框里会打断主线的节奏、污染主线的日志；
另开一个会话又要重新贴一遍上下文。

侧边对话把这两件事拆开：**上下文是主对话的（fork 出来的），输出只落在侧边。**

## 实现

### 1. 附着关系是另一个会话

`ctx.sessions.fork({ sessionId })` 由 Host 复制主会话的事件前缀。默认取「最近一次完成的轮次」；
如果主会话的第一个轮次还在跑、还没有完整轮次，Host 会回
`session/fork-unavailable: ... has no completed turn to fork from`，插件这时读一次主会话的
最新事件 `seq`，再用 `{ sessionId, atSeq }` 显式 fork。Host 会在开放轮次的尾部补合成收尾事件，
所以第一条消息就能打开侧边对话。

fork 出来的子会话是**另一个会话**：它的每一轮、每个工具调用都只写自己的日志，主对话完全不动。

### 2. 三个座位

| 部件 | 槽位 | 作用域 | 说明 |
| --- | --- | --- | --- |
| 触发按钮 | `conversation.session.header.utilities`（`order: -20`） | session | 排在宿主那几枚按钮之前，最靠标题 |
| 侧边 tab | `sidebar.right.pane.tab`（key = `@local/side-chat`） | session | 页类型，`multiple: true`，每次点击开一张新 tab |
| 子槽位 | `side.chat.conversation` | session | `SessionProvider` 换成侧边会话后，渲染完整宿主对话正文 |

### 3. 正文直接复用主对话的 `conversation.content`

不是只模仿样式，而是把宿主自己的对话正文和输入框整块搬进右侧栏：

1. `SideChatTab` 从 tab props 拿 `SessionProvider` 和 `renderSlot`；
2. 用 `SessionProvider session={entry.ref}` 把作用域切到侧边子会话；
3. 在子槽位 `side.chat.conversation` 里调
   `renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero }, { slots: { views: FixedChatConversationView } })`。

主对话框的真实代码在 `@deepseek-ai/dsh-client-ui-conversation`：
`skeleton/ConversationContent.tsx` 渲 `conversation.composer.bar`，
`skeleton/InputBar.tsx` 的 `InputBar` 就是主输入框（Lexical 编辑器、附件、模型选择、
权限模式、发送/停止按钮全在宿主里）。本插件不重写任何输入控件，所以侧边的输入框、
Enter 发送、流式输出、工具卡片和主对话完全同一份实现。

`FixedChatConversationView` 只把视图固定成 `conversation.session` 的 `chat` 视图，
避免窄栏里再出现 trajectory 等视图 tab。

侧边面板的可见内容只从 **fork 之后**开始：宿主 ChatView 仍会渲染继承事件，插件读取
子会话的 `session/end-seed` 切点、算出继承的最后一个 turn，再按 ChatView 的
`data-chat-turn` 标记隐藏这些行。Agent 的模型上下文仍完整包含主对话；隐藏的只是侧边面板的
展示层，所以是“单向共享上下文”，不是把主对话复制到侧边。

**最容易踩的坑**：普通会话的 `ctx.sessions.retain` 目标必须是纯字符串 `SessionId`，
不能写成 `{ sessionId }`。后者会让 `manager.resolveTarget` 取到 `undefined`，随后
`SessionProvider` 报 `uiSession.provide: missing prop 'sessionId'`，面板只剩黑底
（本轮已按真实 API 修掉并加回归断言）。另外读日志末端要**省略 `throughSeq`**；
`throughSeq: -1` 表示“第一条事件之前”，分页器会返回空页，继承切点就会算成 0。

### 4. 多开与附着点

右侧栏 tab 类型声明了 `multiple: true`，header 按钮每次点击都调用
`ctx.sidebarRight.openTab('sidechat', { preferNewPane: true })`：能在右栏拆出新 pane 就拆，
否则开成新的 tab。每个 tab 的 `tab.id` 就是该侧边会话的 key，附着关系记在
`localStorage` 的 `dsh.side-chat.v1.<tab id>` → 子会话 id，互不覆盖。

- 关掉某个 tab：`suspend()` 只释放并归档该 tab 自己的子会话，其它侧边 tab 不受影响。
- 同一个主对话可以同时开多个侧边对话，各自有独立的 fork 上下文、消息和输入框。
- 没有顶部说明条，也没有全局“重新附着/结束/刷新”按钮；关 tab 就是结束该侧边会话。

## 边界

- 侧边对话是真正独立的会话，所以使用期间会在左侧栏出现一行（标题
  `侧边对话 · <主对话标题>`）。关 tab 会归档，默认视图里就不见了。
- 每个侧边 tab 的上下文冻结在自己的 fork 时刻；后续想跟上主对话，关掉重开一个新 tab 即可。
- 侧边对话运行同一个 Agent 配置，也有工具权限；改动落在同一个工作区里。
- 没有选中会话时没有侧边栏，也没有入口。

## 安装

desktop profile 当前是手工 link（profile 里的 `dsh-purge-community` 是 GitHub Releases
tarball，`pnpm add` 会先 HEAD github.com，本机网络下 `install_bundle` 会超时）：

1. `node_modules/@local/side-chat` 建 junction 指向本目录；
2. profile `package.json` 加 `"@local/side-chat": "link:..."` 依赖，并把
   `@local/side-chat` 放进 `dsh.profile.bundles`；
3. `pnpm-lock.yaml` 的 importer 补 `specifier` / `link:` 版本；
4. `plugin_manager set_bundle target=@local/side-chat enabled=true` → `application: applied`。

正常迭代时 HMR 会轮询文件并换上新模块；但首次安装/启用一个已经在运行的宿主，页面
reload 可能只重放旧的模块清单，导致入口消失。最稳的是把 bundle 留在 profile 后重启宿主一次，
之后新开窗口即可看到。

## 验收

- 零依赖冒烟测试（122 项，不需要宿主/浏览器）：

  ```bash
  node plugins/side-chat/test/client-smoke.cjs
  ```

  覆盖模块契约、三个座位、语言包、主题 CSS、多 tab 独立附着、fork/认领重试、开放首轮
  `atSeq` 回退、`retain` 目标契约、继承 turn 切点与 ChatView 行过滤、`SessionProvider`
  包裹与子槽位、`conversation.content` 的 embedded 渲染、收起/卸载、组件三态与 `resolvePhase`。
- 活体验收：`Slots.listSubTree root=conversation.session.header.utilities` 应出现
  `{"id":"side-chat-trigger","order":-20,"active":true}`；
  root=`sidebar.right.pane.tab` 应出现 key=`@local/side-chat`。
- 本插件只依赖 `react`（宿主模块表）与主题变量，不装任何第三方运行时。
