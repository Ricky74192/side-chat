# 侧边对话（side-chat）

DSH Web UI 的客户端插件。**会话 header 里多一枚「侧边对话」，点开右侧栏就多一个附着在当前对话上的侧边对话：它继承主对话的上下文，你在侧边问什么都不写进主对话。**

```
┌─────────────────────────────┬──────────────────────────────┐
│  主对话（一个字都不会变）      │ 侧边对话 · 附着主对话          │
│                             ├──────────────────────────────┤
│  ...你要继续推进的内容...     │ 你：这个函数还有别的写法吗？    │
│                             │ 侧边：有，可以改成……           │
│  [ 主对话输入框 ]             │ [ 侧边输入框 ]                │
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
| 侧边 tab | `sidebar.right.pane.tab`（key = `@local/side-chat`） | session | 页类型，默认每个会话一张 |
| 子槽位 | `side.chat.conversation` | session | 预留给宿主会话外壳，当前正文不依赖它 |

### 3. 正文自己画，不依赖宿主 `ui-session`

右侧栏是窄栏，宿主完整的 `conversation.content` 外壳在这里会触发
`uiSession.provide: missing prop 'sessionId'` 一类的作用域问题。所以正文直接走
两条最稳定的 Remote：

- `remote.session.page({ address, throughSeq: -1, maxMessages: 120 })` 读历史；
- `remote.session.prompt({ requestId, sessionId, mode: 'queue', content, clientTimeZone })` 发送。

输入框和发送按钮都不需要宿主会话壳；历史按 `user/message` /
`assistant/message` 的文本块渲染，工具卡片只作为上下文存在、不展开画在窄栏里。
发送后先轮询几次历史；同时监听子会话 `running` 由 true → false，跑完再自动重读一遍，
所以即使本机 `session/follow` 不可靠，回答也会落进面板。

### 4. 附着点

`localStorage` 的 `dsh.side-chat.v1.<主会话 id>` → 子会话 id。

- 关掉 tab：`suspend()` 释放引用并归档子会话（左侧栏那一行同步消失），记录保留；
  下次打开先 `unarchiveSession` 再认领，接着聊。
- **重新附着**：按主对话最新进展重新 fork，旧侧边会话归档。
- **结束**：归档并断开，显示「重新开始」。
- **刷新**：重新调 `remote.session.page` 读最新历史。
- **清理 N 个残留**：只在有本会话名下、当前没在用的子会话时出现；显式点击才归档，
  不自动扫描（用户自己手动 fork 的分叉也挂在同一个 `parentId` 下）。

## 边界

- 侧边对话是真正独立的会话，所以使用期间会在左侧栏出现一行（标题
  `侧边对话 · <主对话标题>`）。收起/结束会归档，默认视图里就不见了。
- 上下文冻结在 fork 那一刻。主对话继续推进后，点「重新附着」才会跟上最新进展。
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

- 零依赖冒烟测试（127 项，不需要宿主/浏览器）：

  ```bash
  node plugins/side-chat/test/client-smoke.cjs
  ```

  覆盖模块契约、三个座位、语言包、主题 CSS、fork/认领重试、开放首轮 `atSeq` 回退、
  `requestId` / `clientTimeZone` 的 prompt 形状、附着/重新附着/结束/收起/卸载、
  残留清理、组件三态与 `resolvePhase`。
- 活体验收：`Slots.listSubTree root=conversation.session.header.utilities` 应出现
  `{"id":"side-chat-trigger","order":-20,"active":true}`；
  root=`sidebar.right.pane.tab` 应出现 key=`@local/side-chat`。
- 本插件只依赖 `react`（宿主模块表）与主题变量，不装任何第三方运行时。
