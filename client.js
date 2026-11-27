/**
 * 侧边对话（Side Chat）—— 附着于主对话的侧边临时辅助对话
 *
 * 干的事：
 *   1) 会话 header 右侧工具组里多一枚「侧边对话」；
 *   2) 点一下 → 右侧栏多一个 `sidechat` tab，里面是**一个真正独立会话**的完整对话界面
 *      （聊天流 + 输入框 + 停止 + 流式输出，全是宿主自己的组件）；
 *   3) 那个会话是主会话在「最近一次完成的轮次」处的 fork：它继承了主对话的全部上下文，
 *      之后的提问只写进它自己的日志 —— 主对话一个字都不会变。
 *
 * 为什么这么实现（对着宿主源码核对过，不是猜）：
 *   · 共享上下文只有一条正路：`ctx.sessions.fork({sessionId})`。省略 `atSeq` 时由 Host
 *     自己取「最近的完整轮次前缀」，切在开启中的轮次里也会被 Host 用合成收尾补齐，
 *     不会把主对话写坏。fork 出来的子会话是**另一个会话**，所以它回什么都不进主日志 ——
 *     这正是「侧边用主对话的上下文，主对话不受侧边影响」。
 *   · 侧边 tab 的座位：`ctx.sidebarRightTabs.register({id, kind})` 注册类型，
 *     `ctx.slots.register({name:'sidebar.right.pane.tab', key:id})` 注册正文。
 *   · 正文里怎么把「另一个会话」的对话界面画出来：宿主自己就是这么干的
 *     （`dsh-client-ui-subagent` 的右侧栏子智能体对话）——用 `SessionProvider` 把作用域
 *     换成子会话的 `SessionReference`，再 `renderSlot` 渲一个挂在它下面的会话槽位；
 *     槽位里 `renderFactorySlot('conversation.content', {variant:'embedded'})` 就是完整的
 *     宿主对话外壳。输入框、停止按钮、流式渲染因此都是原生的，不需要自己重写。
 *   · 侧边的「附着点」记在 localStorage：`dsh.side-chat.v1.<主会话 id>` → 子会话 id。
 *     关掉 tab 不销毁侧边会话，下次打开接着聊；点「结束」才归档断开。
 *
 * 落点（都由 cordis_inspect_query 核对过）：
 *   · 触发按钮 → `conversation.session.header.utilities`（list / session 作用域）
 *   · 侧边 tab → `sidebar.right.pane.tab`（keyed / session 作用域，key = 类型 id）
 *   · 侧边对话 → 本插件自己声明的子槽位 `side.chat.conversation`（single / session）
 */

window.__ModuleLoader__.load({
  id: '@local/side-chat',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** 本插件的文案命名空间。 */
    const NS = 'sideChat';
    /** 右侧栏 tab 类型：kind 是用户可见的页类型，id 是它在 tab 系统里的实现身份。 */
    const TAB_KIND = 'sidechat';
    const TAB_ID = '@local/side-chat';
    /** 宿主的三个扩展席位 + 本插件自己的会话槽位。 */
    const SLOT_TRIGGER = 'conversation.session.header.utilities';
    const SLOT_TAB = 'sidebar.right.pane.tab';
    const SLOT_CHAT = 'side.chat.conversation';
    /** 附着关系：主会话 id → 侧边会话 id。 */
    const STORAGE_PREFIX = 'dsh.side-chat.v1.';
    /** 子会话标题最长多少字（宿主侧栏里一行放不下会截断，先自己截）。 */
    const TITLE_MAX = 48;
    /** 等 `reference.ready` 的上限；超过就先把界面放出来，会话自己的 loading 态会接手。 */
    const READY_TIMEOUT_MS = 8000;
    /** 认领的重试预算：fork 返回时对象常常还没物化（见 `claim` 的注释）。 */
    const CLAIM_ATTEMPTS = 6;
    const CLAIM_RETRY_MS = 250;
    /** 触发按钮在 header 工具组里的位置：排在宿主那几枚（-10 / -5 / 0）之前，最靠标题。 */
    const TRIGGER_ORDER = -20;

    const DICT = {
      zh: {
        'trigger.label': '侧边对话',
        'trigger.tip': '在右侧栏开一个附着于本对话的侧边对话：共享上下文，不改动主对话',
        'tab.title': '侧边对话',
        'guide.title': '侧边对话',
        'guide.description': '附着在主对话上，另开一个问题不打断它',
        'childTitle.prefix': '侧边对话',
        'note.shared': '附着主对话 · 双向独立 · 收起即归档',
        'thread.you': '你',
        'thread.side': '侧边',
        'thread.empty': '还没有内容。在下面问第一句，它读得到主对话的上下文。',
        'composer.placeholder': '在这里问，不打断主对话…',
        'composer.hint': 'Ctrl/Cmd+Enter 发送',
        'composer.send': '发送',
        'state.attaching': '正在附着主对话…',
        'state.failed': '附着失败：{message}',
        'state.ended': '侧边对话已结束（已归档并断开）',
        'state.restart': '重新开始',
        'state.retry': '重试',
        'state.unavailable': '侧边对话不可用：宿主缺少会话渲染能力',
        'reattach': '重新附着',
        'reattach.tip': '按主对话的最新进展重建侧边对话（当前侧边对话会归档）',
        'reload': '刷新',
        'reload.tip': '重新读取侧边对话的最新内容（本机实时帧不可靠时用它）',
        'end': '结束',
        'end.tip': '归档这个侧边对话并断开连接（主对话不受影响）',
        'leftover.label': '清理 {n} 个残留',
        'leftover.tip':
          '这个主对话名下还有 {n} 个没在用的侧边/分叉会话（多半是之前附着失败留下的），点一下把它们归档，左侧栏里那几行就消失',
        'error.noSession': '没有可附着的会话'
      },
      en: {
        'trigger.label': 'Side chat',
        'trigger.tip': 'Open a side conversation attached to this one: shared context, main log untouched',
        'tab.title': 'Side chat',
        'guide.title': 'Side chat',
        'guide.description': 'Attached to the main conversation; ask without interrupting it',
        'childTitle.prefix': 'Side chat',
        'note.shared': 'Attached to main · independent · archived when closed',
        'thread.you': 'You',
        'thread.side': 'Side',
        'thread.empty': 'Nothing yet. Ask the first question below; it sees the main conversation context.',
        'composer.placeholder': 'Ask here without interrupting the main conversation…',
        'composer.hint': 'Ctrl/Cmd+Enter to send',
        'composer.send': 'Send',
        'state.attaching': 'Attaching to the main conversation…',
        'state.failed': 'Attach failed: {message}',
        'state.ended': 'Side chat ended (archived and detached)',
        'state.restart': 'Start again',
        'state.retry': 'Retry',
        'state.unavailable': 'Side chat unavailable: this Harness cannot render a conversation here',
        'reattach': 'Re-attach',
        'reattach.tip': 'Rebuild the side chat from the latest main conversation (the current one is archived)',
        'reload': 'Reload',
        'reload.tip': 'Re-read the side conversation (use it when live frames are unreliable)',
        'end': 'End',
        'end.tip': 'Archive this side chat and detach it (the main conversation is untouched)',
        'leftover.label': 'Clear {n} leftover',
        'leftover.tip':
          'This conversation still owns {n} unused side/fork session(s) — usually left by earlier failed attaches. Archive them and their sidebar rows disappear',
        'error.noSession': 'No conversation to attach to'
      }
    };

    // 所有颜色都走 --dsw-alias-* / --dsw-radius-*，深浅色主题自动跟随。
    const CSS =
      '.sdc-root{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;' +
      'background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);' +
      'font-size:12px;line-height:1.5}' +
      '.sdc-strip{flex:none;display:flex;align-items:center;gap:6px;min-width:0;' +
      'padding:4px 8px 4px 10px;border-bottom:.5px solid var(--dsw-alias-border-l3);' +
      'color:var(--dsw-alias-label-tertiary);font-size:11px}' +
      '.sdc-dot{flex:none;width:6px;height:6px;border-radius:50%;' +
      'background:var(--dsw-alias-brand-primary)}' +
      '.sdc-stripText{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;' +
      'white-space:nowrap;color:var(--dsw-alias-label-secondary)}' +
      '.sdc-spacer{flex:1 1 auto;min-width:4px}' +
      '.sdc-link{border:none;background:transparent;color:inherit;font:inherit;font-size:11px;' +
      'cursor:pointer;padding:1px 5px;border-radius:var(--dsw-radius-sm,4px);flex:none;' +
      'line-height:1.5;white-space:nowrap}' +
      '.sdc-link:hover:not(:disabled){color:var(--dsw-alias-label-primary);' +
      'background:var(--dsw-alias-interactive-bg-hover)}' +
      '.sdc-link:disabled{opacity:.5;cursor:default}' +
      '.sdc-body{flex:1 1 auto;min-height:0;display:flex;flex-direction:column}' +
      '.sdc-state{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;align-items:center;' +
      'justify-content:center;gap:10px;padding:24px 12px;text-align:center;overflow:hidden;' +
      'color:var(--dsw-alias-label-tertiary);font-size:12px}' +
      '.sdc-stateText{width:100%;max-width:32em;color:var(--dsw-alias-label-secondary);' +
      'white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}' +
      '.sdc-stateAction{border:.5px solid var(--dsw-alias-border-l2);' +
      'background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);' +
      'font:inherit;font-size:11px;cursor:pointer;padding:3px 12px;' +
      'border-radius:var(--dsw-radius-sm,4px)}' +
      '.sdc-stateAction:hover{background:var(--dsw-alias-bg-layer-2)}' +
      '.sdc-trigger{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 8px;' +
      'border:none;border-radius:var(--dsw-radius-sm,4px);background:transparent;' +
      'color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:1;' +
      'cursor:pointer;white-space:nowrap;flex:none}' +
      '.sdc-trigger:hover{color:var(--dsw-alias-label-primary);' +
      'background:var(--dsw-alias-interactive-bg-hover)}' +
      '.sdc-trigger:focus-visible{outline:none;color:var(--dsw-alias-label-primary);' +
      'background:var(--dsw-alias-interactive-bg-hover)}' +
      '.sdc-trigger svg{flex:none}' +
      '.sdc-thread{flex:1 1 auto;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:10px;' +
      'padding:10px 12px}' +
      '.sdc-row{display:flex;flex-direction:column;gap:2px}' +
      '.sdc-role{font-size:10px;letter-spacing:.04em;color:var(--dsw-alias-label-caption)}' +
      '.sdc-row[data-role="user"] .sdc-role{color:var(--dsw-alias-brand-primary)}' +
      '.sdc-text{font-size:12px;line-height:1.6;white-space:pre-wrap;word-break:break-word;' +
      'color:var(--dsw-alias-label-primary)}' +
      '.sdc-composer{flex:none;border-top:.5px solid var(--dsw-alias-border-l3);padding:8px 10px;' +
      'display:flex;flex-direction:column;gap:6px}' +
      '.sdc-input{width:100%;box-sizing:border-box;resize:vertical;min-height:56px;max-height:180px;' +
      'font:inherit;font-size:12px;line-height:1.6;padding:6px 8px;border-radius:var(--dsw-radius-sm,4px);' +
      'border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);' +
      'color:var(--dsw-alias-label-primary);outline:none}' +
      '.sdc-actions{display:flex;align-items:center;gap:8px}' +
      '.sdc-hint{flex:1 1 auto;font-size:10px;color:var(--dsw-alias-label-caption)}' +
      '.sdc-send{border:none;height:24px;padding:0 12px;border-radius:var(--dsw-radius-sm,4px);' +
      'background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-inverse);' +
      'font:inherit;font-size:12px;cursor:pointer}' +
      '.sdc-send:disabled{opacity:.5;cursor:default}';

    // #region 小工具
    function messageOf(error) {
      if (error && typeof error.message === 'string' && error.message !== '') return error.message;
      return String(error);
    }

    /** 等一会儿（认领重试用）。 */
    function delay(ms) {
      return new Promise(function (resolve) {
        later(resolve, ms);
      });
    }

    /** 释放一条引用，失败也不吵。 */
    function releaseQuietly(ref) {
      if (!ref) return;
      try {
        ref.release();
      } catch (_released) {
        /* 已经释放过 */
      }
    }

    /** 读一条引用的会话快照（引用失效时返回 undefined）。 */
    function snapshotOf(ref) {
      try {
        const session = ref && ref.binding ? ref.binding.session : undefined;
        return session ? session.getSnapshot() : undefined;
      } catch (_stale) {
        return undefined;
      }
    }

    /** setTimeout 包一层：没这个全局也能跑（冒烟测试里就是这么喂的）。 */
    function later(fn, ms) {
      return typeof setTimeout === 'function' ? setTimeout(fn, ms) : 0;
    }
    function cancelLater(handle) {
      if (handle && typeof clearTimeout === 'function') clearTimeout(handle);
    }

    /**
     * 等一个 promise 落定，但最多等 ms：超时不算失败，只是「先不拦着」。
     * @returns 'ok' | 'timeout' | 原始错误对象
     */
    function settleWithin(promise, ms) {
      return new Promise(function (resolve) {
        let done = false;
        const timer = later(function () {
          if (done) return;
          done = true;
          resolve('timeout');
        }, ms);
        promise.then(
          function () {
            if (done) return;
            done = true;
            cancelLater(timer);
            resolve('ok');
          },
          function (error) {
            if (done) return;
            done = true;
            cancelLater(timer);
            resolve(error);
          }
        );
      });
    }

    function box() {
      try {
        if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
      } catch (_unavailable) {
        /* 无痕模式/被禁用：附着关系退化成只在内存里 */
      }
      return undefined;
    }

    function readChild(parentId) {
      const store = box();
      if (!store || typeof parentId !== 'string') return undefined;
      try {
        const raw = store.getItem(STORAGE_PREFIX + parentId);
        return typeof raw === 'string' && raw !== '' ? raw : undefined;
      } catch (_unreadable) {
        return undefined;
      }
    }

    function writeChild(parentId, childId) {
      const store = box();
      if (!store) return;
      try {
        store.setItem(STORAGE_PREFIX + parentId, childId);
      } catch (_unwritable) {
        /* 配额满：本次会话仍然可用，只是刷新后要重新附着 */
      }
    }

    function clearChild(parentId) {
      const store = box();
      if (!store) return;
      try {
        store.removeItem(STORAGE_PREFIX + parentId);
      } catch (_unwritable) {
        /* 同上 */
      }
    }

    /**
     * 侧边对话外壳的相位，抄宿主 `conversation.content` 的判据（子智能体侧栏对话同款）。
     * @returns {phase, hero}
     */
    function resolvePhase(session, conversation, summaryBlank) {
      const snapshot = session || {};
      const targets = conversation && conversation.activeTargets ? conversation.activeTargets.size : 0;
      const engaged = (!snapshot.blank && !snapshot.awaitingFirstTurn) || snapshot.running === true || targets > 0;
      const shellPhase = engaged ? 'active' : snapshot.promptAttempted ? 'engaging' : 'blank';
      const settling = shellPhase === 'blank' && snapshot.openState === 'loading' && summaryBlank !== true;
      const hero = shellPhase === 'blank' && (snapshot.openState === 'open' || summaryBlank === true);
      return { phase: settling ? 'settling' : hero ? 'hero' : 'active', hero: hero };
    }

    function truncate(text, max) {
      if (typeof text !== 'string') return '';
      if (text.length <= max) return text;
      return text.slice(0, Math.max(1, max - 1)) + '…';
    }

    /** 没有会话列表时用的空壳（保证 hook 调用序列稳定）。 */
    const EMPTY_LIST = { ids: [], byId: {} };

    /**
     * 这个主对话名下、当前没在用的子会话 —— 也就是「残留」。
     * 侧边会话是 fork 出来的子会话（`parentId` 指回主对话），历史失败会在这里堆；
     * 使用者手动 fork 出来的分叉也会被列出来，所以清理永远是显式点一下才做。
     */
    function leftoverIds(list, parentId, currentChildId) {
      if (!list || !Array.isArray(list.ids) || !list.byId || typeof parentId !== 'string') return [];
      return list.ids.filter(function (id) {
        const row = list.byId[id];
        if (!row || id === currentChildId) return false;
        return row.parentId === parentId;
      });
    }
    // #endregion

    // #region 侧边会话的附着关系
    /** 当前 apply 注入给组件的服务；插件卸载时清空，组件据此退化成不可用态。 */
    let runtime = null;

    /**
     * 每个主会话对应一个侧边会话：先认本地记下的那个，认不出来（被删/被归档/读不出）就 fork 一个新的。
     * 引用由本模块持有、只在「替换」和「插件卸载」时释放，所以 tab 关掉再打开能接着聊。
     */
    function createAttachments(ctx, t) {
      /** parentId → { parentId, childId, ref, phase } */
      const entries = new Map();
      /** parentId → Promise<entry>（同一个会话并发打开两次时只 fork 一次） */
      const inflight = new Map();

      /** 引用还是这个 Controller 的当次世代吗（重连后旧引用会失效）。 */
      function live(entry) {
        if (!entry || !entry.ref || typeof entry.childId !== 'string') return false;
        try {
          return ctx.sessions.binding(entry.childId) === entry.ref.binding;
        } catch (_stale) {
          return false;
        }
      }

      function drop(entry) {
        if (!entry) return;
        // 只删自己那一格：重新附着时新条目已经占住了同一个 parentId，别把它一起删掉。
        if (entries.get(entry.parentId) === entry) entries.delete(entry.parentId);
        const ref = entry.ref;
        entry.ref = undefined;
        entry.phase = 'dropped';
        if (ref) {
          try {
            ref.release();
          } catch (_released) {
            /* 已经释放过 */
          }
        }
      }

      /** 归档一个侧边会话（可逆：`unarchiveSession`）。失败不影响界面。 */
      function archive(childId) {
        const workspace = ctx.get('uiWorkspace') || ctx.get('workspaces');
        if (!workspace || typeof workspace.archiveSession !== 'function') return;
        try {
          const running = workspace.archiveSession(childId, { stopActivity: true });
          if (running && typeof running.catch === 'function') running.catch(function () {});
        } catch (_unsupported) {
          /* 归档只是收拾屋子，做不成也不报错 */
        }
      }

      /** 把归档过的侧边会话放回来（归档态的 agent 会被 `agent/pre-step` 直接拒绝，不能跑）。 */
      async function restore(childId) {
        const workspace = ctx.get('uiWorkspace') || ctx.get('workspaces');
        if (!workspace || typeof workspace.unarchiveSession !== 'function') return;
        try {
          await workspace.unarchiveSession(childId);
        } catch (_unsupported) {
          /* 本来就没归档，或者版本不支持：认领会告诉我们真的行不行 */
        }
      }

      function childTitle(parentId) {
        const listing = ctx.sessions.list && ctx.sessions.list.getSnapshot ? ctx.sessions.list.getSnapshot() : undefined;
        const row = listing && listing.byId ? listing.byId[parentId] : undefined;
        const parentTitle = row && typeof row.title === 'string' ? row.title.trim() : '';
        const head = t('childTitle.prefix');
        return truncate(parentTitle === '' ? head : head + ' · ' + parentTitle, TITLE_MAX);
      }

      /**
       * 认领一个子会话。
       *
       * 为什么要重试（2026-11-03 实测踩出来的坑）：`ctx.sessions.fork` 只把子会话写进
       * **列表摘要**（`recordMutation({kind:'placeholder'})`），而 `retain` → `materializeScope`
       * → `manager.get(id)` 需要客户端已经**物化**出那个 Session 对象 —— 物化跟着
       * `session/added` 那条控制流走，比 fork 的 RPC 返回晚一点。于是「fork 完立刻 retain」
       * 会抛 `sessions.retain: unknown session …`，表现就是面板上「附着失败」，
       * 而 Host 那边**子会话已经建好了**（每次都留一条空会话在侧边栏 —— 使用者看到的就是这个）。
       *
       * 所以：认领允许失败，用「一次 refresh + 若干次退避重试」把它等出来，并把最后一次
       * 真实原因带回去给界面看，而不是吞成一句「fork」。
       */
      async function claim(childId) {
        await primeSession(childId);
        let reason = 'unknown';
        let failure;
        for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
          if (attempt > 0) {
            await primeSession(childId);
            await delay(CLAIM_RETRY_MS);
          }
          if (attempt === 0 && typeof ctx.sessions.refresh === 'function') {
            try {
              await ctx.sessions.refresh();
            } catch (_refreshFailed) {
              /* 拉不到就靠重试 */
            }
          }
          let ref;
          try {
            ref = ctx.sessions.retain({ sessionId: childId }, { source: 'gateway' });
          } catch (error) {
            reason = 'retain';
            failure = error;
            continue;
          }
          const outcome = await settleWithin(ref.ready, READY_TIMEOUT_MS);
          if (outcome !== 'ok' && outcome !== 'timeout') {
            releaseQuietly(ref);
            reason = 'open';
            failure = outcome;
            continue;
          }
          if (outcome === 'ok') {
            const snapshot = snapshotOf(ref);
            if (snapshot && snapshot.removed === true) {
              releaseQuietly(ref);
              reason = 'state';
              failure = new Error('session removed');
              continue;
            }
            // `openState === 'error'` **不算失败**（2026-11-03 实测）：
            // 本机构建的 `session/follow` 请求体过不了网关的 wire 校验
            // （`gateway/input-invalid: session/follow: wire field "request" failed boundary validation`），
            // 于是 `doOpen` 早先把状态置成 error；但那一页历史其实已经拿到了，
            // 会话本身完全可用（宿主自己的对话界面也不看这个状态）。
            // 之前把它当致命错误 → 面板永远「附着失败」。
            return { ok: true, ref: ref, degraded: snapshot ? snapshot.openState === 'error' : false };
          }
          return { ok: true, ref: ref };
        }
        return { ok: false, reason: reason, error: failure };
      }

      /**
       * 让 Host 先把子会话「热起来」再认领。
       *
       * `session.page` 走的是 Host 的 `sessionQuery.observeSession`；刚 fork 出来的会话如果还
       * 不在查询索引里、也不是活着的 agent，就会以 `session/not-found` 收场 —— 而
       * `commands.list(sessionId)` 会经由 `resolveAgent` 把那个会话 **resume** 成 live，
       * 之后的 `page` 就能从活会话读到历史。这一步失败也不要紧，认领自己会报原因。
       */
      async function primeSession(childId) {
        try {
          const remote = ctx.remote;
          if (!remote || !remote.commands || typeof remote.commands.list !== 'function') return false;
          const result = await remote.commands.list(childId);
          return Boolean(result && result.ok);
        } catch (_primeFailed) {
          return false;
        }
      }

      /**
       * 把失败原因写进子会话的标题（`session.rename` 是直连 RPC，不需要认领就能调）。
       * 注意：`ctx.remote.session` 必须在 `inject` 里声明过 —— 否则受限 Context 在**取属性**时
       * 就抛 `cannot get property "remote.session" without inject`，连 try/catch 都进不去。
       */
      async function writeDiagnosis(childId, reason, error) {
        try {
          const remote = ctx.remote;
          if (!remote || !remote.session || typeof remote.session.rename !== 'function') return;
          const detail = String(reason) + ': ' + messageOf(error).replace(/\s+/g, ' ');
          await remote.session.rename({ sessionId: childId, title: truncate('DBG ' + detail, 180) });
        } catch (_renameFailed) {
          /* 诊断写不进去也不影响主流程 */
        }
      }

      /**
       * 主会话当前最新事件的 seq（显式 fork 边界用）。
       * 只取最后一段事件页：throughSeq=-1 表示读到日志末端，最后一个 record 就是当前最后事件。
       */
      async function latestBoundary(sessionId) {
        const remote = ctx.remote;
        if (!remote || !remote.session || typeof remote.session.page !== 'function') return undefined;
        try {
          const result = await remote.session.page({
            address: { kind: 'session', sessionId: sessionId },
            throughSeq: -1,
            maxMessages: 120
          });
          if (!result || !result.ok) return undefined;
          const records = result.value && Array.isArray(result.value.records) ? result.value.records : [];
          let latest;
          for (const record of records) {
            const seq = record && record.event && record.event.seq;
            if (Number.isSafeInteger(seq) && seq >= 0 && (latest === undefined || seq > latest)) latest = seq;
          }
          return latest;
        } catch (_pageFailed) {
          return undefined;
        }
      }

      /**
       * fork 一个继承主对话上下文的新会话，改个能认出来的名字，然后认领它。
       *
       * 第一个轮次还在跑、还没有「完整轮次」时，Host 的默认 fork 会回
       * `session/fork-unavailable: ... has no completed turn to fork from`。
       * 这不是失败：显式给一个当前已存在的 `atSeq`，Host 会在开放轮次尾部补合成收尾事件。
       * 所以这里先走默认（尽量只继承完整轮次），只在没有完整轮次时退到当前日志末端。
       */
      async function fork(parentId) {
        let childId;
        try {
          childId = await ctx.sessions.fork({ sessionId: parentId });
        } catch (error) {
          const text = messageOf(error);
          if (!/fork-unavailable|no completed turn/i.test(text)) throw error;
          const atSeq = await latestBoundary(parentId);
          if (atSeq === undefined) throw error;
          childId = await ctx.sessions.fork({ sessionId: parentId, atSeq: atSeq });
        }
        writeChild(parentId, childId);
        const claimed = await claim(childId);
        if (!claimed.ok) {
          await writeDiagnosis(childId, claimed.reason, claimed.error);
          archive(childId);
          throw new Error(claimed.reason + ': ' + messageOf(claimed.error));
        }
        try {
          const renamed = claimed.ref.binding.session.rename(childTitle(parentId));
          if (renamed && typeof renamed.catch === 'function') renamed.catch(function () {});
        } catch (_renameFailed) {
          /* 名字只是给人看的 */
        }
        return { parentId: parentId, childId: childId, ref: claimed.ref, phase: 'ready' };
      }

      function peek(parentId) {
        const entry = entries.get(parentId);
        if (!entry) return undefined;
        if (entry.phase === 'ready' && !live(entry)) {
          drop(entry);
          return undefined;
        }
        return entry;
      }

      /** 拿到（或建立）这个主会话的侧边会话。 */
      function ensure(parentId) {
        if (typeof parentId !== 'string' || parentId === '') return Promise.reject(new Error(t('error.noSession')));
        const ready = peek(parentId);
        if (ready && ready.phase === 'ready') return Promise.resolve(ready);
        const running = inflight.get(parentId);
        if (running) return running;
        const task = (async function () {
          const remembered = readChild(parentId);
          if (remembered) {
            await restore(remembered);
            const claimed = await claim(remembered);
            if (claimed.ok) {
              const entry = { parentId: parentId, childId: remembered, ref: claimed.ref, phase: 'ready' };
              entries.set(parentId, entry);
              return entry;
            }
            await writeDiagnosis(remembered, claimed.reason, claimed.error);
            archive(remembered);
            // 只有「这个 id 根本不存在」才换新的；其它失败保留同一个子会话，
            // 下次点开还是它 —— 不然每失败一次就多一条侧边栏垃圾。
            if (claimed.reason !== 'retain') {
              throw new Error(claimed.reason + ': ' + messageOf(claimed.error));
            }
            clearChild(parentId);
          }
          const entry = await fork(parentId);
          entries.set(parentId, entry);
          return entry;
        })();
        const tracked = task.finally(function () {
          inflight.delete(parentId);
        });
        inflight.set(parentId, tracked);
        return tracked;
      }

      /** 按主对话最新进展重建：新 fork 一个，旧的释放并归档。 */
      async function reattach(parentId) {
        const previous = peek(parentId);
        const entry = await fork(parentId);
        entries.set(parentId, entry);
        if (previous) {
          const oldChild = previous.childId;
          drop(previous);
          archive(oldChild);
        }
        return entry;
      }

      /** 结束：断开、忘掉、归档。主对话一概不动。 */
      async function end(parentId) {
        const previous = peek(parentId);
        clearChild(parentId);
        if (!previous) return;
        const oldChild = previous.childId;
        drop(previous);
        archive(oldChild);
      }

      /**
       * 侧边面板不再显示时的「临时」处理：释放引用 + 归档，于是左侧边栏里那条也没了
       * （归档会话在默认视图里不出现）。正在跑的轮次不动 —— 归档会让 `agent/pre-step`
       * 拒绝下一步，把回答切断。
       */
      async function suspend(parentId) {
        const entry = entries.get(parentId);
        if (!entry || entry.phase !== 'ready' || !entry.ref) return;
        const snapshot = snapshotOf(entry.ref);
        if (snapshot && snapshot.running === true) return;
        const childId = entry.childId;
        drop(entry);
        archive(childId);
      }

      /**
       * 重新读一遍：丢掉当前引用再认领一次（历史里就包括侧边对话新产生的内容）。
       * 本机 `session/follow` 坏掉、拿不到实时帧时，这是把新回答拉进面板的办法。
       */
      async function reopen(parentId) {
        const current = peek(parentId);
        if (!current || current.phase !== 'ready' || typeof current.childId !== 'string') {
          return ensure(parentId);
        }
        const childId = current.childId;
        drop(current);
        const claimed = await claim(childId);
        if (!claimed.ok) throw new Error(claimed.reason + ': ' + messageOf(claimed.error));
        const entry = { parentId: parentId, childId: childId, ref: claimed.ref, phase: 'ready' };
        entries.set(parentId, entry);
        return entry;
      }

      /** 读一页历史（直连 RPC；不依赖 follow 流）。 */
      async function read(childId) {
        const remote = ctx.remote;
        if (!remote || !remote.session || typeof remote.session.page !== 'function') return { records: [] };
        try {
          const result = await remote.session.page({
            address: { kind: 'session', sessionId: childId },
            throughSeq: -1,
            maxMessages: 120
          });
          if (!result || !result.ok) return { records: [] };
          return result.value;
        } catch (_readFailed) {
          return { records: [] };
        }
      }

      /** 发一句话（直连 RPC）。 */
      async function send(childId, text) {
        const remote = ctx.remote;
        if (!remote || !remote.session || typeof remote.session.prompt !== 'function') {
          throw new Error('prompt unavailable');
        }
        // 请求形状必须和宿主客户端一模一样：`requestId` 与 `clientTimeZone` 都是 wire 必填项，
        // 少了任何一个网关就回 `gateway/input-invalid`（2026-11-03 实测）。
        let clientTimeZone;
        try {
          clientTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
          if (typeof clientTimeZone !== 'string' || clientTimeZone === '') clientTimeZone = 'UTC';
        } catch (_noIntl) {
          clientTimeZone = 'UTC';
        }
        const requestId =
          'side-chat-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
        const result = await remote.session.prompt({
          requestId: requestId,
          sessionId: childId,
          mode: 'queue',
          content: [{ type: 'text', text: String(text) }],
          clientTimeZone: clientTimeZone
        });
        if (!result || !result.ok) {
          throw new Error('prompt failed: ' + String(result && result.error && result.error.code));
        }
        return true;
      }

      /** 清理残留：把这些子会话归档（显式点击才走这里，绝不自动扫）。 */
      function purge(ids) {
        if (!Array.isArray(ids)) return;
        for (const id of ids) archive(id);
      }

      function dispose() {
        for (const entry of Array.from(entries.values())) drop(entry);
        entries.clear();
        inflight.clear();
      }

      return {
        peek: peek,
        ensure: ensure,
        reattach: reattach,
        end: end,
        reopen: reopen,
        read: read,
        send: send,
        suspend: suspend,
        purge: purge,
        dispose: dispose
      };
    }
    // #endregion

    // #region 图标
    function SideChatIcon(props) {
      const size = props && typeof props.size === 'number' ? props.size : 15;
      const stroke = { stroke: 'currentColor', strokeWidth: '1.1', fill: 'none' };
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': 'true'
        },
        // 主对话那个大气泡（左下）
        h('path', {
          d: 'M2.9 4.6h6.6a1.5 1.5 0 0 1 1.5 1.5v3.6a1.5 1.5 0 0 1-1.5 1.5H6.1L3.9 13a.42.42 0 0 1-.7-.33V11.2h-.3a1.5 1.5 0 0 1-1.5-1.5V6.1a1.5 1.5 0 0 1 1.5-1.5Z',
          ...stroke,
          strokeLinejoin: 'round'
        }),
        // 侧边那个小气泡（右上，与大气泡不相交）
        h('path', {
          d: 'M11.7 1.4h2.3a1.3 1.3 0 0 1 1.3 1.3v1.6a1.3 1.3 0 0 1-1.3 1.3h-2.3a1.3 1.3 0 0 1-1.3-1.3V2.7a1.3 1.3 0 0 1 1.3-1.3Z',
          ...stroke,
          strokeLinejoin: 'round'
        }),
        h('circle', { cx: '4.5', cy: '8.1', r: '0.72', fill: 'currentColor' }),
        h('circle', { cx: '6.9', cy: '8.1', r: '0.72', fill: 'currentColor' }),
        h('circle', { cx: '9.3', cy: '8.1', r: '0.72', fill: 'currentColor' })
      );
    }
    // #endregion

    // #region header 触发按钮
    /**
     * 会话 header 里那一枚。点它只做一件事：把侧边 tab 开到右侧栏
     * （`openTab` 自己会展开面板，所以用户看得见）。
     */
    function SideChatTrigger(props) {
      const t = props.t;
      const sessionId = props.sessionId;
      return h(
        'button',
        {
          type: 'button',
          className: 'sdc-trigger',
          'data-side-chat-trigger': '',
          title: t('trigger.tip'),
          'aria-label': t('trigger.tip'),
          onClick: function (event) {
            event.preventDefault();
            event.stopPropagation();
            openSideTab(sessionId);
          }
        },
        h(SideChatIcon, { size: 14 }),
        h('span', null, t('trigger.label'))
      );
    }

    function openSideTab(sessionId) {
      if (!runtime || !runtime.right) return;
      try {
        runtime.right.openTab(TAB_KIND, {});
      } catch (error) {
        console.error('[side-chat] 打开侧边对话失败：', error, sessionId);
      }
    }
    // #endregion

    // #region 侧边对话正文（自己渲染，不依赖宿主 ui-session）
    /** 从一页历史里抽出可读文本行。纯函数，测试可直接喂 fixture。 */
    function readTranscript(page) {
      const rows = [];
      const records = page && Array.isArray(page.records) ? page.records : [];
      for (const record of records) {
        const event = record && record.event;
        if (!event || typeof event.type !== 'string') continue;
        if (event.type !== 'user/message' && event.type !== 'assistant/message') continue;
        const blocks = event.data && Array.isArray(event.data.content) ? event.data.content : [];
        const text = blocks
          .filter(function (block) {
            return block && block.type === 'text' && typeof block.text === 'string';
          })
          .map(function (block) {
            return block.text;
          })
          .join('\n')
          .trim();
        if (text === '') continue;
        rows.push({ role: event.type === 'user/message' ? 'user' : 'assistant', text: text, seq: event.seq });
      }
      return rows;
    }

    function SideChatBody(props) {
      const t = props.t;
      return h(
        'div',
        { className: 'sdc-thread' },
        props.rows.length === 0
          ? h('div', { className: 'sdc-stateText' }, t('thread.empty'))
          : props.rows.map(function (row, index) {
              return h(
                'div',
                { className: 'sdc-row', 'data-role': row.role, key: String(row.seq) + ':' + index },
                h('div', { className: 'sdc-role' }, row.role === 'user' ? t('thread.you') : t('thread.side')),
                h('div', { className: 'sdc-text' }, row.text)
              );
            })
      );
    }

    function SideChatComposer(props) {
      const t = props.t;
      const [draft, setDraft] = React.useState('');
      return h(
        'div',
        { className: 'sdc-composer' },
        h('textarea', {
          className: 'sdc-input',
          value: draft,
          rows: 3,
          placeholder: t('composer.placeholder'),
          'data-side-chat-input': '',
          onChange: function (event) {
            setDraft(event.target.value);
          },
          onKeyDown: function (event) {
            if (event.nativeEvent && event.nativeEvent.isComposing) return;
            // 和主对话一致：Enter 发送，Shift+Enter 换行。
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              if (draft.trim() === '') return;
              props.onSubmit(draft);
              setDraft('');
            }
          }
        }),
        h(
          'div',
          { className: 'sdc-actions' },
          h('span', { className: 'sdc-hint' }, t('composer.hint')),
          h(
            'button',
            {
              type: 'button',
              className: 'sdc-send',
              'data-side-chat-send': '',
              disabled: props.busy === true,
              onClick: function () {
                if (draft.trim() === '') return;
                props.onSubmit(draft);
                setDraft('');
              }
            },
            t('composer.send')
          )
        )
      );
    }
    // #endregion
    /** 只画聊天流的视图：侧边对话不需要 trajectory / 视图 tab 那一套。 */
    function ChatOnlyView(props) {
      if (!props || typeof props.renderSlot !== 'function') return null;
      return props.renderSlot('conversation.session', { view: 'chat' });
    }

    /** 把「另一个会话」的完整宿主对话外壳画出来（嵌进窄栏的 embedded 形态）。 */
    function EmbeddedConversationBody(props) {
      const session = props.useSession(function (value) {
        return value;
      });
      const conversation = props.useConversation(function (value) {
        return value;
      });
      const sessions = props.useSessions(function (state) {
        return state && state.byId ? state.byId[props.sessionId] : undefined;
      });
      const summaryBlank = sessions ? sessions.blank : undefined;
      const phase = resolvePhase(session, conversation, summaryBlank);
      return props.renderFactorySlot(
        'conversation.content',
        { variant: 'embedded', phase: phase.phase, hero: phase.hero },
        { slots: { views: ChatOnlyView } }
      );
    }

    /** 入口：宿主能力不全时给一句话，而不是让整个 slot 崩掉。 */
    function SideChatConversation(props) {
      const usable =
        props &&
        typeof props.useSession === 'function' &&
        typeof props.useConversation === 'function' &&
        typeof props.useSessions === 'function' &&
        typeof props.renderFactorySlot === 'function';
      if (!usable) {
        const t = (props && props.t) || function (key) {
          return key;
        };
        return h('div', { className: 'sdc-state' }, h('span', { className: 'sdc-stateText' }, t('state.unavailable')));
      }
      return h(EmbeddedConversationBody, props);
    }

    /** 顶部那一条：一句说明 + 残留清理 + 重新附着 + 结束。 */
    function SideChatStrip(props) {
      const t = props.t;
      const leftover = Array.isArray(props.leftovers) ? props.leftovers.length : 0;
      return h(
        'div',
        { className: 'sdc-strip' },
        h('span', { className: 'sdc-dot', 'aria-hidden': 'true' }),
        h('span', { className: 'sdc-stripText' }, t('note.shared')),
        h('span', { className: 'sdc-spacer' }),
        leftover > 0
          ? h(
              'button',
              {
                type: 'button',
                className: 'sdc-link',
                'data-side-chat-sweep': '',
                title: t('leftover.tip', { n: leftover }),
                disabled: props.busy === true,
                onClick: props.onSweep
              },
              t('leftover.label', { n: leftover })
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            className: 'sdc-link',
            'data-side-chat-reload': '',
            title: t('reload.tip'),
            disabled: props.busy === true,
            onClick: props.onReload
          },
          t('reload')
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'sdc-link',
            'data-side-chat-reattach': '',
            title: t('reattach.tip'),
            disabled: props.busy === true,
            onClick: props.onReattach
          },
          t('reattach')
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'sdc-link',
            'data-side-chat-end': '',
            title: t('end.tip'),
            disabled: props.busy === true,
            onClick: props.onEnd
          },
          t('end')
        )
      );
    }

    function StateBlock(props) {
      return h(
        'div',
        { className: 'sdc-state' },
        h('span', { className: 'sdc-stateText' }, props.text),
        props.actionLabel
          ? h(
              'button',
              { type: 'button', className: 'sdc-stateAction', onClick: props.onAction },
              props.actionLabel
            )
          : null
      );
    }

    /**
     * 兜住「对话外壳」的渲染错误。
     *
     * 不兜的话，嵌进来的宿主动话一崩，React 就把整棵子树摘掉 —— 面板只剩一片黑，
     * 谁也看不出发生了什么（2026-11-03 就是这样黑了一次）。这里把 message 直接画出来。
     */
    class ShellBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { failed: false, message: '' };
      }

      static getDerivedStateFromError(error) {
        return { failed: true, message: messageOf(error) };
      }

      componentDidCatch(error) {
        console.error('[side-chat] side conversation crashed:', error);
      }

      render() {
        if (this.state.failed) {
          return h(StateBlock, { text: '侧边对话渲染失败：' + this.state.message });
        }
        return this.props.children;
      }
    }

    /**
     * 侧边 tab 的正文：认领子会话的引用 → 换作用域 → 画宿主对话外壳。
     * 组件不持有任何「每个会话一份」的写状态，全部来自 `attachments` 缓存。
     */
    function SideChatTab(props) {
      const t =
        typeof props.t === 'function'
          ? props.t
          : function (key) {
              return key;
            };
      const parentId = props.parentSessionId || props.sessionId;
      const attachments = runtime ? runtime.attachments : undefined;

      const [entry, setEntry] = React.useState(function () {
        return attachments ? attachments.peek(parentId) : undefined;
      });
      const [failure, setFailure] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [ended, setEnded] = React.useState(false);
      const [revision, setRevision] = React.useState(0);
      const [rows, setRows] = React.useState([]);

      /** 读一遍历史（走 `remote.session.page`，不依赖 follow 流）。 */
      const loadRows = React.useCallback
        ? React.useCallback(function (childId) {
            if (!attachments || typeof childId !== 'string') return Promise.resolve([]);
            return attachments.read(childId).then(function (page) {
              const next = readTranscript(page);
              setRows(next);
              return next;
            }, function () {
              return [];
            });
          }, [attachments])
        : function (childId) {
            return attachments ? attachments.read(childId).then(function (page) {
              const next = readTranscript(page);
              setRows(next);
              return next;
            }, function () {
              return [];
            }) : Promise.resolve([]);
          };

      const useSessions =
        typeof props.useSessions === 'function'
          ? props.useSessions
          : function (selector) {
              return selector(EMPTY_LIST);
            };

      // 会话列表：只用来找「这个主对话名下还没在用的子会话」（残留清理）。
      // 选择器必须返回**稳定的原始值**：返回整个 state 会让 useSyncExternalStore
      // 每次都认为快照变了（React 会报 "getSnapshot should be cached" 并反复渲染）。
      const leftoverKey = useSessions(function (state) {
        if (!state || !Array.isArray(state.ids) || !state.byId) return '';
        const ids = [];
        for (const id of state.ids) {
          const row = state.byId[id];
          if (row && row.parentId === parentId) ids.push(id);
        }
        return ids.join(',');
      });

      React.useEffect(
        function () {
          if (!attachments || ended) return undefined;
          let cancelled = false;
          const current = attachments.peek(parentId);
          if (current && current.phase === 'ready') {
            setEntry(current);
            return undefined;
          }
          attachments.ensure(parentId).then(
            function (next) {
              if (!cancelled) {
                setEntry(next);
                setFailure(null);
              }
            },
            function (error) {
              if (!cancelled) setFailure(messageOf(error));
            }
          );
          return function () {
            cancelled = true;
          };
        },
        [attachments, parentId, revision, ended]
      );

      /** 面板不再显示时把侧边会话「收起来」：释放引用 + 归档（侧边栏那条也一起消失）。 */
      React.useEffect(
        function () {
          if (!attachments) return undefined;
          return function () {
            attachments.suspend(parentId);
          };
        },
        [attachments, parentId]
      );

      /**
       * 一轮跑完后自动「刷新」一次。
       *
       * 本机 `session/follow` 的请求体过不了网关校验（`gateway/input-invalid`），
       * 所以侧边对话拿不到实时事件帧；但 `running` 走的是另一条控制通道。
       * 于是监听 running 由 true → false，主动重读一遍历史 —— 回答就出现在面板里了。
       */
      React.useEffect(
        function () {
          if (!attachments || !entry || !entry.ref) return undefined;
          const session = entry.ref.binding.session;
          let wasRunning = session.getSnapshot().running === true;
          const check = function () {
            const running = session.getSnapshot().running === true;
            if (wasRunning && !running) {
              wasRunning = running;
              loadRows(entry.childId);
              return;
            }
            wasRunning = running;
          };
          try {
            return session.subscribe(check);
          } catch (_unsubscribable) {
            return undefined;
          }
        },
        [attachments, entry, parentId]
      );

      /** 拿到侧边会话后先把历史读出来。 */
      React.useEffect(
        function () {
          if (!entry || entry.phase !== 'ready' || typeof entry.childId !== 'string') return;
          loadRows(entry.childId);
        },
        [entry, loadRows]
      );

      /** 所有动作共用的「忙时忽略、错就写在脸上」外壳。 */
      function act(run) {
        if (busy) return;
        setBusy(true);
        setFailure(null);
        Promise.resolve()
          .then(run)
          .then(
            function () {
              setBusy(false);
            },
            function (error) {
              setBusy(false);
              setFailure(messageOf(error));
            }
          );
      }

      function handleReattach() {
        if (!attachments) return;
        act(function () {
          return attachments.reattach(parentId).then(function (next) {
            setEntry(next);
            setEnded(false);
          });
        });
      }

      /** 发一句话：直连 `remote.session.prompt`，然后隔几次把回答读回来。 */
      function handleSend(text) {
        if (!attachments || !entry || typeof entry.childId !== 'string') return;
        const childId = entry.childId;
        act(function () {
          return attachments.send(childId, text).then(function () {
            const poll = function (left) {
              return loadRows(childId).then(function () {
                if (left <= 0) return undefined;
                return new Promise(function (resolve) {
                  later(function () {
                    resolve(poll(left - 1));
                  }, 1200);
                });
              });
            };
            return poll(5);
          });
        });
      }

      /** 重新读一遍：把侧边对话最新的历史拉进面板。 */
      function handleReload() {
        if (!attachments || !entry || typeof entry.childId !== 'string') return;
        const childId = entry.childId;
        act(function () {
          return loadRows(childId);
        });
      }

      /** 残留清理：只归档点明了的那几个，不是自动扫描。 */
      function handleSweep(ids) {
        if (!attachments || ids.length === 0) return;
        act(function () {
          attachments.purge(ids);
        });
      }

      function handleEnd() {
        if (!attachments) return;
        act(function () {
          return attachments.end(parentId).then(function () {
            setEntry(undefined);
            setEnded(true);
          });
        });
      }

      function handleRestart() {
        setEnded(false);
        setFailure(null);
        setRevision(function (value) {
          return value + 1;
        });
      }

      function handleRetry() {
        setFailure(null);
        setRevision(function (value) {
          return value + 1;
        });
      }

      const style = h('style', null, CSS);

      if (!attachments) {
        return h(
          'div',
          { className: 'sdc-root', 'data-side-chat': 'unavailable' },
          style,
          h(StateBlock, { text: t('state.unavailable') })
        );
      }

      if (failure) {
        return h(
          'div',
          { className: 'sdc-root', 'data-side-chat': 'failed' },
          style,
          h(StateBlock, { text: t('state.failed', { message: failure }), actionLabel: t('state.retry'), onAction: handleRetry })
        );
      }

      if (ended) {
        return h(
          'div',
          { className: 'sdc-root', 'data-side-chat': 'ended' },
          style,
          h(StateBlock, { text: t('state.ended'), actionLabel: t('state.restart'), onAction: handleRestart })
        );
      }

      if (!entry) {
        return h(
          'div',
          { className: 'sdc-root', 'data-side-chat': 'attaching' },
          style,
          h(StateBlock, { text: t('state.attaching') })
        );
      }

      const ready = entry.phase === 'ready' && entry.ref;
      const leftovers = (leftoverKey === '' ? [] : leftoverKey.split(',')).filter(function (id) {
        return id !== entry.childId;
      });
      return h(
        'div',
        { className: 'sdc-root', 'data-side-chat': 'ready' },
        style,
        h(SideChatStrip, {
          t: t,
          busy: busy,
          leftovers: leftovers,
          onSweep: function () {
            handleSweep(leftovers);
          },
          onReload: handleReload,
          onReattach: handleReattach,
          onEnd: handleEnd
        }),
        h(
          'div',
          { className: 'sdc-body' },
          ready
            ? h(
                ShellBoundary,
                { key: 'thread' },
                h(SideChatBody, { t: t, rows: rows })
              )
            : h(StateBlock, { text: t('state.unavailable') })
        ),
        ready ? h(SideChatComposer, { t: t, busy: busy, onSubmit: handleSend }) : null
      );
    }
    // #endregion

    // #region apply
    function apply(ctx) {
      const t = ctx.locale.bind(NS);

      ctx.effect(function () {
        return ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en });
      }, 'side-chat: copy');

      const attachments = createAttachments(ctx, t);
      runtime = {
        ctx: ctx,
        t: t,
        attachments: attachments,
        right: ctx.sidebarRight
      };
      ctx.effect(function () {
        return function () {
          attachments.dispose();
          if (runtime && runtime.attachments === attachments) runtime = null;
        };
      }, 'side-chat: attachments');

      // 1) 右侧栏的 tab 类型（页类型：不挂资源地址，按 kind 打开）。
      ctx.effect(function () {
        return ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          priority: 'extension',
          // 千万别开 keepMounted：右栏会在**后台会话**的隐藏子树里保活正文，
          // 那时 SessionProvider 拿不到这个会话的作用域绑定，严格 session 槽位会抛
          // `uiSession.provide: missing prop 'sessionId'`（2026-11-03 实测）。
          keepMounted: false,
          title: function () {
            return t('tab.title');
          },
          guide: [
            {
              id: 'side',
              order: 30,
              title: function () {
                return t('guide.title');
              },
              description: function () {
                return t('guide.description');
              },
              icon: SideChatIcon
            }
          ]
        });
      }, 'side-chat: tab type');

      // 2) tab 正文；子槽位让 SessionProvider 能把作用域换成侧边会话。
      ctx.effect(function () {
        return ctx.slots.inject(SLOT_TAB, function () {
          const children = {};
          children[SLOT_CHAT] = { kind: 'single', scope: 'session' };
          return ctx.slots.register(
            { name: SLOT_TAB, key: TAB_ID, locale: NS, children: children },
            SideChatTab
          );
        });
      }, 'side-chat: tab body');

      // 3) 侧边会话自己的对话槽位。
      ctx.effect(function () {
        return ctx.slots.inject(SLOT_CHAT, function () {
          return ctx.slots.register({ name: SLOT_CHAT, locale: NS }, SideChatConversation);
        });
      }, 'side-chat: conversation');

      // 4) 会话 header 里的入口。
      ctx.effect(function () {
        return ctx.slots.inject(SLOT_TRIGGER, function () {
          return ctx.slots.register(
            { name: SLOT_TRIGGER, id: 'side-chat-trigger', order: TRIGGER_ORDER, locale: NS },
            SideChatTrigger
          );
        });
      }, 'side-chat: header trigger');
    }
    // #endregion

    return {
      inject: [
        'slots',
        'locale',
        'sessions',
        'sidebarRight',
        'sidebarRightTabs',
        'remote',
        'remote.session',
        'remote.commands'
      ],
      apply: apply,
      __internals: {
        NS: NS,
        TAB_KIND: TAB_KIND,
        TAB_ID: TAB_ID,
        SLOT_CHAT: SLOT_CHAT,
        SLOT_TAB: SLOT_TAB,
        SLOT_TRIGGER: SLOT_TRIGGER,
        STORAGE_PREFIX: STORAGE_PREFIX,
        DICT: DICT,
        CSS: CSS,
        resolvePhase: resolvePhase,
        leftoverIds: leftoverIds,
        readTranscript: readTranscript,
        messageOf: messageOf,
        truncate: truncate,
        readChild: readChild,
        writeChild: writeChild,
        clearChild: clearChild,
        createAttachments: createAttachments,
        runtimeOf: function () {
          return runtime;
        },
        openSideTab: openSideTab,
        SideChatTrigger: SideChatTrigger,
        SideChatTab: SideChatTab,
        SideChatConversation: SideChatConversation,
        SideChatStrip: SideChatStrip,
        ChatOnlyView: ChatOnlyView
      }
    };
  }
});
