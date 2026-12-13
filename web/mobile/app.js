// app.js: Portrait-touch Mobile Companion PWA for Google Antigravity
// Features: HTTP non-secure crypto.randomUUID polyfill, auto-reconnecting JSON-RPC WebSocket,
// real-time thinking/tool/markdown streaming, /plan artifact viewer & one-tap approval, and touch gestures.

(function () {
  'use strict';

  // Polyfill crypto.randomUUID on plain HTTP LAN origins
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID !== 'function') {
    crypto.randomUUID = function () {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    };
  }

  const state = {
    paired: false,
    policy: { accessMode: 'interactive', visibilityMode: 'all' },
    projects: [],
    conversations: [],
    selectedProject: '',
    searchQuery: '',
    activeConvId: localStorage.getItem('agy_active_cid') || '',
    activeConv: null,
    entries: [], // normalized transcript entries
    hasMore: false,
    nextBeforeStep: null,
    artifacts: [],
    selectedArtifact: '',
    actionTargetConv: null,
    telemetry: null,
    quota: null,
    studioOverview: null,
    telemetryTab: 'ctx',
    gitStatus: null,
    gitSelectedPath: '',
    gitDiffText: '',
    modelCatalog: [],
    pickerFamilyId: 'gemini-4-carbon',
    pickerTier: 'medium',
    pendingSwitchModelId: '',
    preferredNewModelId: localStorage.getItem('agy_preferred_model') || 'gemini-4-carbon-medium',
    notifyEnabled: localStorage.getItem('agy_notify') === '1',
    ws: null,
    wsConnected: false,
    lastEventSeq: 0,
    rpcSeq: 1,
    pendingRpc: new Map(),
    reconnectTimer: null,
  };

  const $ = (id) => document.getElementById(id);

  // ---------- Theme & Toast ----------
  function initTheme() {
    const saved = localStorage.getItem('agy_theme') || 'dark';
    document.documentElement.setAttribute('data-theme', saved);
  }

  function toggleTheme() {
    const cur = document.documentElement.getAttribute('data-theme') || 'dark';
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('agy_theme', next);
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
  }

  // ---------- Safe Markdown Renderer ----------
  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderInlineMd(line) {
    let s = escapeHtml(line);
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    s = s.replace(
      /\[([^\]]+)\]\((file:\/\/\/[^\s)]+)\)/g,
      '<button type="button" class="file-link-chip" data-file-uri="$2">📄 $1</button>'
    );
    return s;
  }

  function renderMarkdown(mdText) {
    const src = String(mdText || '').replace(/\r\n/g, '\n');
    if (!src.trim()) return '';

    const codeBlocks = [];
    const withPlaceholders = src.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = codeBlocks.length;
      const cleanLang = escapeHtml(lang || 'text');
      const escapedCode = escapeHtml(code.replace(/\n$/, ''));
      codeBlocks.push(
        `<div class="code-card"><div class="code-head"><span>${cleanLang}</span><button type="button" class="copy-code-btn" data-copy-idx="${idx}">复制</button></div><pre><code data-raw-code="${idx}">${escapedCode}</code></pre></div>`
      );
      return `\n@@CODEBLOCK_${idx}@@\n`;
    });

    const lines = withPlaceholders.split('\n');
    const html = [];
    let inUl = false;
    let inOl = false;
    let tableRows = [];

    const flushLists = () => {
      if (inUl) { html.push('</ul>'); inUl = false; }
      if (inOl) { html.push('</ol>'); inOl = false; }
    };
    const flushTable = () => {
      if (!tableRows.length) return;
      let t = '<table>';
      tableRows.forEach((row, idx) => {
        if (idx === 1 && /^[\s|:-]+$/.test(row.join('|'))) return;
        const tag = idx === 0 ? 'th' : 'td';
        t += '<tr>' + row.map((c) => `<${tag}>${renderInlineMd(c.trim())}</${tag}>`).join('') + '</tr>';
      });
      t += '</table>';
      html.push(t);
      tableRows = [];
    };

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      const cbMatch = trimmed.match(/^@@CODEBLOCK_(\d+)@@$/);
      if (cbMatch) {
        flushLists();
        flushTable();
        html.push(codeBlocks[Number(cbMatch[1])]);
        continue;
      }

      if (trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.length > 2) {
        flushLists();
        tableRows.push(trimmed.slice(1, -1).split('|'));
        continue;
      } else {
        flushTable();
      }

      if (!trimmed) {
        flushLists();
        continue;
      }

      const hMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
      if (hMatch) {
        flushLists();
        const lvl = hMatch[1].length;
        html.push(`<h${lvl}>${renderInlineMd(hMatch[2])}</h${lvl}>`);
        continue;
      }

      if (trimmed.startsWith('>')) {
        flushLists();
        const quoteBody = trimmed.replace(/^>\s*/, '').replace(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i, '<strong>[$1]</strong> ');
        html.push(`<blockquote>${renderInlineMd(quoteBody)}</blockquote>`);
        continue;
      }

      const ulMatch = trimmed.match(/^[-*]\s+(.+)$/);
      if (ulMatch) {
        if (inOl) { html.push('</ol>'); inOl = false; }
        if (!inUl) { html.push('<ul>'); inUl = true; }
        html.push(`<li>${renderInlineMd(ulMatch[1])}</li>`);
        continue;
      }

      const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
      if (olMatch) {
        if (inUl) { html.push('</ul>'); inUl = false; }
        if (!inOl) { html.push('<ol>'); inOl = true; }
        html.push(`<li>${renderInlineMd(olMatch[1])}</li>`);
        continue;
      }

      flushLists();
      html.push(`<p>${renderInlineMd(rawLine)}</p>`);
    }
    flushLists();
    flushTable();
    return html.join('');
  }

  function formatRelTime(isoOrMs) {
    const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs || '');
    if (!Number.isFinite(ts)) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 45) return '刚刚';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
    return `${Math.floor(diffSec / 86400)}天前`;
  }

  function authHeaders(extra = {}) {
    const tok = localStorage.getItem('agy_device_token') || '';
    return tok ? { ...extra, 'x-agy-remote-token': tok } : { ...extra };
  }

  // ---------- WebSocket JSON-RPC Client ----------
  function connectWebSocket() {
    clearTimeout(state.reconnectTimer);
    if (state.ws) {
      const old = state.ws;
      state.ws = null;
      old.onopen = null;
      old.onmessage = null;
      old.onclose = null;
      old.onerror = null;
      for (const p of state.pendingRpc.values()) {
        p.reject(new Error('正在重连服务器...'));
      }
      state.pendingRpc.clear();
      try { old.close(); } catch {}
    }

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const tok = localStorage.getItem('agy_device_token') || '';
    const qs = tok ? `?auth=${encodeURIComponent(tok)}` : '';
    const ws = new WebSocket(`${proto}//${location.host}/ws${qs}`);
    state.ws = ws;

    ws.onopen = async () => {
      if (state.ws !== ws) return;
      state.wsConnected = true;
      updateConnBadge(true);
      try {
        const st = await rpcCall('status.get', {});
        applyPolicy(st.policy);
        state.projects = st.upstream?.projects || [];
        renderProjectSelectors();
        rpcCall('telemetry.get', { conversationId: state.activeConvId || '' })
          .then((tm) => {
            if (tm.models?.families) {
              state.modelCatalog = tm.models.families;
              syncNewChatModelOptions();
            }
            if (tm.quota) state.quota = tm.quota;
            if (tm.telemetry) state.telemetry = tm.telemetry;
            renderCapsules();
          })
          .catch(() => {});
        await refreshConversationList();
        if (state.activeConvId) {
          if (state.entries.length > 0 && state.activeConv?.id === state.activeConvId) {
            try {
              const subRes = await rpcCall('session.subscribe', {
                conversationId: state.activeConvId,
                sinceSeq: state.lastEventSeq || 0,
              });
              if (subRes?.latestSeq !== undefined) {
                state.lastEventSeq = Math.max(state.lastEventSeq || 0, Number(subRes.latestSeq || 0));
              }
              if (subRes?.needsResync || subRes?.gap || subRes?.replayTruncated) {
                await openConversation(state.activeConvId, { silentError: true });
              } else {
                refreshGitStatus(true).catch(() => {});
              }
            } catch {
              await openConversation(state.activeConvId, { silentError: true });
            }
          } else {
            await openConversation(state.activeConvId, { silentError: true });
          }
        } else if (state.conversations.length > 0) {
          await openConversation(state.conversations[0].id, { silentError: true });
        }
      } catch {}
    };

    ws.onmessage = (ev) => {
      if (state.ws !== ws) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.t === 'res') {
        const pending = state.pendingRpc.get(msg.id);
        if (!pending) return;
        state.pendingRpc.delete(msg.id);
        if (msg.ok) pending.resolve(msg.r);
        else pending.reject(new Error(msg.e?.msg || '请求失败'));
      } else if (msg.t === 'evt') {
        const payload = msg.d && typeof msg.d === 'object' ? msg.d : {};
        if (msg.seq !== undefined && payload.seq === undefined) {
          payload.seq = msg.seq;
        }
        handleServerEvent(msg.e, payload);
      }
    };

    ws.onclose = (ev) => {
      if (state.ws !== ws) return;
      state.wsConnected = false;
      updateConnBadge(false);
      for (const p of state.pendingRpc.values()) {
        p.reject(new Error('连接已断开'));
      }
      state.pendingRpc.clear();
      if (ev.code === 4001) {
        showPairingView('设备配对已被电脑端撤销，请重新配对');
        return;
      }
      if (state.paired) {
        state.reconnectTimer = setTimeout(connectWebSocket, 2200);
      }
    };
  }

  function rpcCall(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
        return reject(new Error('正在重连服务器，请稍候...'));
      }
      const id = state.rpcSeq++;
      const timer = setTimeout(() => {
        state.pendingRpc.delete(id);
        reject(new Error(`请求超时: ${method}`));
      }, 12_000);
      state.pendingRpc.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      state.ws.send(JSON.stringify({ t: 'req', id, m: method, p: params }));
    });
  }

  function updateConnBadge(online) {
    const el = $('conn-badge');
    el.textContent = online ? '● 实时连接' : '◌ 正在重连...';
    el.classList.toggle('offline', !online);
  }

  // ---------- Server Push Events ----------
  function handleServerEvent(event, data) {
    state.lastEventSeq = Math.max(state.lastEventSeq || 0, Number(data?.seq || 0));
    if (event === 'auth.revoked') {
      showPairingView('电脑端已断开远程访问');
      return;
    }
    if (event === 'policy.updated') {
      applyPolicy(data);
      refreshConversationList().catch(() => {});
      return;
    }
    if (event === 'session.delta' && data.conversationId === state.activeConvId) {
      const wasNearBottom = isScrollerNearBottom();
      mergeIncrementalEntries(data.entries || []);
      if (data.telemetry) {
        state.telemetry = data.telemetry;
        renderCapsules();
      }
      renderMessages();
      if (wasNearBottom) scrollToBottom();
      return;
    }
    if (event === 'artifact.updated' && data.conversationId === state.activeConvId) {
      state.artifacts = data.artifacts || [];
      renderArtifactIndicators();
      return;
    }
    if (event === 'session.state') {
      const c = state.conversations.find((x) => x.id === data.conversationId);
      if (c) {
        c.runState = data.runState;
        if (data.title) c.title = data.title;
        if (data.updateTime) c.updateTime = data.updateTime;
        renderConversationList();
      }
      if (data.conversationId === state.activeConvId && state.activeConv) {
        const prev = state.activeConv.runState;
        state.activeConv.runState = data.runState;
        if (data.title) state.activeConv.title = data.title;
        if (data.telemetry) {
          state.telemetry = data.telemetry;
          renderCapsules();
        }
        renderTopbar();
        if (prev === 'RUN_STATE_RUNNING' && data.runState === 'RUN_STATE_IDLE') {
          notifyTurnFinished(state.activeConv.title);
          refreshGitStatus(true).catch(() => {});
        }
      }
      return;
    }
    if (event === 'session.turn_complete') {
      refreshConversationList().catch(() => {});
      if (data.conversationId === state.activeConvId) {
        notifyTurnFinished(state.activeConv?.title || '当前对话');
        refreshGitStatus(true).catch(() => {});
      }
    }
  }

  function notifyTurnFinished(title) {
    if (navigator.vibrate) {
      try { navigator.vibrate(80); } catch {}
    }
    if (state.notifyEnabled && 'Notification' in window && Notification.permission === 'granted' && document.hidden) {
      try {
        new Notification('Antigravity 任务已完成', {
          body: `${title} 已执行完毕，点击查看结果`,
          icon: '/m/logo.svg',
        });
      } catch {}
    }
  }

  // ---------- Pairing & Auth ----------
  async function boot() {
    initTheme();
    updateNotifyButton();
    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      navigator.serviceWorker.register('/m/sw.js').catch(() => {});
    }

    try {
      const res = await fetch('/api/me', { cache: 'no-store', headers: authHeaders() });
      if (!res.ok) {
        showPairingView();
        return;
      }
      const data = await res.json();
      state.paired = true;
      applyPolicy(data.policy);
      state.projects = data.upstream?.projects || [];
      showAppView();
      syncNewChatModelOptions();
      renderCapsules();
      renderProjectSelectors();
      connectWebSocket();
    } catch {
      showPairingView('无法连接网关，请检查网络');
    }
  }

  function showPairingView(errMsg = '') {
    state.paired = false;
    try { localStorage.removeItem('agy_device_token'); } catch {}
    $('app-view').classList.add('hidden');
    $('pair-view').classList.remove('hidden');
    const errEl = $('pair-error');
    if (errMsg) {
      errEl.textContent = errMsg;
      errEl.classList.remove('hidden');
    } else {
      errEl.classList.add('hidden');
    }
  }

  function showAppView() {
    $('pair-view').classList.add('hidden');
    $('app-view').classList.remove('hidden');
  }

  async function submitPin(pin) {
    const clean = String(pin || '').replace(/\D+/g, '');
    if (clean.length !== 6) return;
    const btn = $('pin-submit');
    btn.disabled = true;
    btn.textContent = '正在验证...';
    $('pair-error').classList.add('hidden');
    try {
      const res = await fetch('/api/pair/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: clean }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || '配对失败');
      }
      if (data.deviceToken) {
        try { localStorage.setItem('agy_device_token', data.deviceToken); } catch {}
      }
      $('pin-input').value = '';
      state.paired = true;
      showAppView();
      showToast('✅ 配对成功');
      connectWebSocket();
    } catch (err) {
      const errEl = $('pair-error');
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = '立即配对连接';
    }
  }

  function applyPolicy(policy) {
    if (!policy) return;
    state.policy = policy;
    const isReadonly = policy.accessMode === 'readonly';
    $('readonly-banner').classList.toggle('hidden', !isReadonly);
    $('composer-bar').classList.toggle('hidden', isReadonly);
    $('btn-new-chat').disabled = isReadonly;
    $('btn-approve-plan').classList.toggle('hidden', isReadonly);
    $('btn-sheet-approve').classList.toggle('hidden', isReadonly);
  }

  // ---------- Conversations & Transcript ----------
  async function refreshConversationList() {
    const res = await rpcCall('session.list', {
      projectId: state.selectedProject,
      query: state.searchQuery,
    });
    state.conversations = res.conversations || [];
    renderConversationList();
  }

  function renderProjectSelectors() {
    const pillsEl = $('project-pills');
    const selectEl = $('new-chat-project');

    const pills = [
      `<button type="button" class="project-pill ${state.selectedProject === '' ? 'active' : ''}" data-pid="">全部项目</button>`,
      ...state.projects.map(
        (p) =>
          `<button type="button" class="project-pill ${state.selectedProject === p.projectId ? 'active' : ''}" data-pid="${escapeHtml(p.projectId)}">${escapeHtml(p.name)}</button>`
      ),
    ];
    pillsEl.innerHTML = pills.join('');

    selectEl.innerHTML = [
      `<option value="">默认项目 (跟随最近活跃工作区)</option>`,
      ...state.projects.map(
        (p) => `<option value="${escapeHtml(p.projectId)}">${escapeHtml(p.name)} (${escapeHtml(p.cwd || '')})</option>`
      ),
    ].join('');
  }

  function renderConversationList() {
    const listEl = $('conv-list');
    if (!state.conversations.length) {
      listEl.innerHTML = `<div style="padding:28px 12px;text-align:center;color:var(--text-muted);font-size:13px">暂无匹配对话</div>`;
      return;
    }

    listEl.innerHTML = state.conversations
      .map((c) => {
        const running = c.runState === 'RUN_STATE_RUNNING';
        const active = c.id === state.activeConvId;
        const badges = [
          c.pinned ? '📌' : '',
          c.starred ? '⭐' : '',
          c.hasPlan ? '📋' : '',
        ].filter(Boolean).join(' ');

        return `<div class="conv-item ${active ? 'active' : ''}" data-cid="${escapeHtml(c.id)}">
          <span class="conv-dot ${running ? 'running' : ''}"></span>
          <div class="conv-body">
            <div class="conv-title-line">${badges ? badges + ' ' : ''}${escapeHtml(c.title)}</div>
            <div class="conv-meta-line">
              ${c.projectName ? `<span>${escapeHtml(c.projectName)}</span> · ` : ''}
              <span>${formatRelTime(c.updateTime)}</span>
            </div>
          </div>
          <button type="button" class="conv-more-btn" data-more-cid="${escapeHtml(c.id)}" aria-label="更多操作">⋯</button>
        </div>`;
      })
      .join('');
  }

  async function openConversation(cid, { silentError = false } = {}) {
    if (!cid) return;
    const isSwitching = state.activeConvId && state.activeConvId !== cid;
    if (isSwitching) {
      rpcCall('session.unsubscribe', { conversationId: state.activeConvId }).catch(() => {});
      state.lastEventSeq = 0;
    }
    state.activeConvId = cid;
    localStorage.setItem('agy_active_cid', cid);
    closeDrawer();
    renderConversationList();

    try {
      const res = await rpcCall('session.get', { conversationId: cid, limit: 70 });
      state.activeConv = res.conversation;
      state.entries = res.entries || [];
      state.hasMore = Boolean(res.hasMore);
      state.nextBeforeStep = res.nextBeforeStep;
      state.artifacts = res.artifacts || [];
      state.telemetry = res.telemetry || null;
      state.pendingSwitchModelId = '';
      state.gitStatus = null;
      state.gitSelectedPath = '';
      state.gitDiffText = '';
      if (res.latestSeq !== undefined || res.seq !== undefined) {
        state.lastEventSeq = Number(res.latestSeq ?? res.seq ?? 0);
      }
      $('git-count').textContent = '0';
      renderTopbar();
      renderCapsules();
      renderArtifactIndicators();
      renderMessages();
      scrollToBottom(true);
      refreshGitStatus(true).catch(() => {});
    } catch (err) {
      if (!silentError) showToast(err.message);
    }
  }

  async function loadEarlierMessages() {
    if (!state.activeConvId || !state.hasMore || state.nextBeforeStep === null) return;
    const scroller = $('messages-scroller');
    const prevHeight = scroller.scrollHeight;
    try {
      const res = await rpcCall('session.get', {
        conversationId: state.activeConvId,
        limit: 60,
        beforeStep: state.nextBeforeStep,
        subscribe: false,
      });
      state.entries = [...(res.entries || []), ...state.entries];
      state.hasMore = Boolean(res.hasMore);
      state.nextBeforeStep = res.nextBeforeStep;
      renderMessages();
      scroller.scrollTop = scroller.scrollHeight - prevHeight;
    } catch (err) {
      showToast(err.message);
    }
  }

  function mergeIncrementalEntries(newItems) {
    for (const item of newItems) {
      if (item.kind === 'tool_result' && state.entries.length > 0 && state.entries[state.entries.length - 1].kind === 'assistant') {
        const last = state.entries[state.entries.length - 1];
        if (!last.toolResults) last.toolResults = [];
        if (last.toolResults.length < 12) {
          last.toolResults.push({
            stepIndex: item.stepIndex,
            status: item.status,
            preview: item.preview,
            output: item.output,
          });
        }
        continue;
      }
      const existingIdx = state.entries.findIndex((e) => e.stepIndex === item.stepIndex && e.kind === item.kind);
      if (existingIdx >= 0) {
        state.entries[existingIdx] = item;
      } else if (item.kind === 'user') {
        const optIdx = state.entries.findIndex((e) => e.optimistic && e.kind === 'user' && e.text === item.text);
        if (optIdx >= 0) {
          state.entries[optIdx] = item;
        } else {
          state.entries.push(item);
        }
      } else {
        state.entries.push(item);
      }
    }
  }

  function renderTopbar() {
    const c = state.activeConv;
    if (!c) {
      $('active-conv-title').textContent = '选择或新建对话';
      $('active-conv-sub').textContent = '右滑屏幕呼出会话抽屉';
      $('run-state-pill').textContent = '空闲';
      $('run-state-pill').className = 'state-pill idle';
      $('btn-open-git').classList.add('hidden');
      return;
    }
    $('active-conv-title').textContent = c.title;
    $('active-conv-sub').textContent = c.projectName
      ? `${c.projectName} · ${c.id.slice(0, 8)}`
      : `ID: ${c.id.slice(0, 8)}`;

    const running = c.runState === 'RUN_STATE_RUNNING';
    const pill = $('run-state-pill');
    pill.textContent = running ? '⚡ 执行中' : '就绪';
    pill.className = `state-pill ${running ? 'running' : 'idle'}`;
    $('btn-open-git').classList.remove('hidden');
  }

  function renderArtifactIndicators() {
    const arts = state.artifacts || [];
    const btn = $('btn-open-artifacts');
    $('artifact-count').textContent = String(arts.length);
    btn.classList.toggle('hidden', arts.length === 0);

    const planArt = arts.find((a) => a.isPlan);
    const bar = $('plan-quick-bar');
    if (planArt) {
      $('plan-bar-name').textContent = planArt.name;
      bar.classList.remove('hidden');
    } else {
      bar.classList.add('hidden');
    }
  }

  function renderMessages() {
    $('load-more-wrap').classList.toggle('hidden', !state.hasMore);
    const listEl = $('messages-list');
    if (!state.activeConvId) return;

    if (!state.entries.length) {
      listEl.innerHTML = `<div class="empty-hero"><p>该对话暂无消息记录，可在下方输入框直接发送指令。</p></div>`;
      return;
    }

    listEl.innerHTML = state.entries
      .map((entry) => {
        if (entry.kind === 'user') {
          return `<div class="msg-user">${escapeHtml(entry.text)}</div>`;
        }
        if (entry.kind === 'error' || entry.kind === 'system') {
          return `<div class="msg-error">${escapeHtml(entry.text)}</div>`;
        }
        if (entry.kind === 'assistant') {
          const parts = [];
          if (entry.thinking) {
            const firstLine = entry.thinking.split('\n')[0].slice(0, 46);
            parts.push(
              `<details class="think-box"><summary>🧠 思考过程 · ${escapeHtml(firstLine)}...</summary><div class="think-content">${escapeHtml(entry.thinking)}</div></details>`
            );
          }
          if (Array.isArray(entry.stepsChecklist) && entry.stepsChecklist.length > 0) {
            const rows = entry.stepsChecklist
              .map((s) => {
                const icon = s.status === 'done' ? '✅' : s.status === 'in_progress' ? '🔄' : s.status === 'failed' ? '❌' : '⏳';
                return `<div class="step-row ${escapeHtml(s.status)}"><span>${icon}</span><span>${escapeHtml(s.title)}</span></div>`;
              })
              .join('');
            parts.push(`<div class="steps-card">${rows}</div>`);
          }
          if (Array.isArray(entry.toolCalls) && entry.toolCalls.length > 0) {
            const pills = entry.toolCalls
              .map((tc) => `<span class="tool-pill" title="${escapeHtml(tc.detail || tc.name)}">🔧 ${escapeHtml(tc.label)}</span>`)
              .join('');
            parts.push(`<div class="tool-pills">${pills}</div>`);
          }
          if (Array.isArray(entry.toolResults) && entry.toolResults.length > 0) {
            const combined = entry.toolResults.map((tr) => tr.output).join('\n---\n');
            parts.push(
              `<details class="tool-output-box"><summary>📟 工具执行输出 (${entry.toolResults.length} 项)</summary><pre class="tool-pre">${escapeHtml(combined)}</pre></details>`
            );
          }
          if (entry.text) {
            parts.push(`<div class="md-body">${renderMarkdown(entry.text)}</div>`);
          }
          return `<article class="msg-assistant">${parts.join('')}</article>`;
        }
        return '';
      })
      .join('');
  }

  function isScrollerNearBottom() {
    const el = $('messages-scroller');
    return el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  }

  function scrollToBottom(instant = false) {
    const el = $('messages-scroller');
    el.scrollTo({ top: el.scrollHeight, behavior: instant ? 'auto' : 'smooth' });
    $('btn-scroll-bottom').classList.add('hidden');
  }

  // ---------- Sending Messages & Creating Chats ----------
  async function sendPromptText(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return;

    if (!state.activeConvId) {
      $('new-chat-prompt').value = text;
      syncNewChatModelOptions();
      if (state.preferredNewModelId) {
        ensureOptionInNewChatSelect(state.preferredNewModelId);
      }
      $('new-chat-modal').classList.remove('hidden');
      return;
    }

    const sendBtn = $('btn-send');
    sendBtn.disabled = true;
    try {
      // If user armed a model switch for this conversation, seamlessly carry over context to new model
      if (state.pendingSwitchModelId) {
        const targetModel = state.pendingSwitchModelId;
        state.pendingSwitchModelId = '';
        renderCapsules();
        $('composer-input').value = '';
        $('composer-input').style.height = 'auto';
        showToast('⚡ 正在携当前上下文切换模型...');
        const swRes = await rpcCall('session.switchModel', {
          conversationId: state.activeConvId,
          model: targetModel,
          prompt: text,
          clientMsgId: crypto.randomUUID(),
        });
        await refreshConversationList();
        if (swRes.conversation?.id) {
          await openConversation(swRes.conversation.id);
        }
        showToast(`✅ 已切换至 ${swRes.model?.familyName || targetModel}`);
        return;
      }

      // Optimistically append user message
      state.entries.push({
        stepIndex: Date.now(),
        kind: 'user',
        optimistic: true,
        createdAt: new Date().toISOString(),
        text,
      });
      if (state.activeConv) state.activeConv.runState = 'RUN_STATE_RUNNING';
      renderTopbar();
      renderMessages();
      scrollToBottom();

      $('composer-input').value = '';
      $('composer-input').style.height = 'auto';

      const sendKey = `${state.activeConvId}\0${text}`;
      if (state.pendingSendKey !== sendKey || !state.pendingSendMsgId) {
        state.pendingSendKey = sendKey;
        state.pendingSendMsgId = crypto.randomUUID();
      }
      const clientMsgId = state.pendingSendMsgId;

      await rpcCall('session.send', {
        conversationId: state.activeConvId,
        text,
        clientMsgId,
      });
      state.pendingSendKey = '';
      state.pendingSendMsgId = '';
      showToast('已发送至 Antigravity');
    } catch (err) {
      showToast(`发送失败: ${err.message}`);
    } finally {
      sendBtn.disabled = false;
    }
  }

  // ---------- Artifacts Sheet ----------
  async function openArtifactsModal(preferredName = '') {
    if (!state.activeConvId || !state.artifacts.length) return;
    $('artifact-modal').classList.remove('hidden');
    const target = preferredName || state.artifacts[0].name;
    await selectArtifactTab(target);
  }

  async function selectArtifactTab(name) {
    state.selectedArtifact = name;
    $('artifact-tabs').innerHTML = state.artifacts
      .map(
        (a) =>
          `<button type="button" class="project-pill ${a.name === name ? 'active' : ''}" data-art-name="${escapeHtml(a.name)}">${a.isPlan ? '📋 ' : a.isImage ? '🖼️ ' : '📄 '}${escapeHtml(a.name)}</button>`
      )
      .join('');

    const viewer = $('artifact-viewer');
    viewer.innerHTML = `<div style="padding:24px;text-align:center;color:var(--text-muted)">正在读取 ${escapeHtml(name)}...</div>`;
    try {
      const art = await rpcCall('artifact.get', {
        conversationId: state.activeConvId,
        name,
      });
      const isPlan = /plan/i.test(art.name);
      $('btn-sheet-approve').classList.toggle('hidden', !isPlan || state.policy.accessMode === 'readonly');

      if (art.isBinary) {
        viewer.innerHTML = `<img src="${art.rawUrl}" alt="${escapeHtml(art.name)}">`;
      } else {
        viewer.innerHTML = `<div class="md-body">${renderMarkdown(art.text)}</div>`;
      }
    } catch (err) {
      viewer.innerHTML = `<div class="msg-error">${escapeHtml(err.message)}</div>`;
    }
  }

  // ---------- Telemetry Capsules, Context/Quota Sheet & Model Switcher ----------
  // Slim fallback catalog used briefly before `telemetry.get` hydrates `state.modelCatalog` from backend `models.list`.
  const DEFAULT_MODEL_FAMILIES = [
    {
      id: 'gemini-4-carbon',
      name: 'Gemini 4 Carbon',
      shortName: 'Carbon',
      color: '#d97706',
      description: '旗舰深度架构与复杂推理模型',
      efforts: [
        { tier: 'low', label: 'Low', modelId: 'gemini-4-carbon-low' },
        { tier: 'medium', label: 'Medium', modelId: 'gemini-4-carbon-medium' },
        { tier: 'high', label: 'High', modelId: 'gemini-4-carbon-high' },
      ],
      defaultTier: 'medium',
    },
    {
      id: 'gemini-4-neon',
      name: 'Gemini 4 Neon',
      shortName: 'Neon',
      color: '#3b82f6',
      description: '全能前沿推理模型，支持 Extra 极高思考档位',
      efforts: [
        { tier: 'low', label: 'Low', modelId: 'gemini-4-neon-low' },
        { tier: 'medium', label: 'Medium', modelId: 'gemini-4-neon-medium' },
        { tier: 'high', label: 'High', modelId: 'gemini-4-neon-high' },
        { tier: 'xhigh', label: 'Extra', modelId: 'gemini-4-neon-xhigh' },
      ],
      defaultTier: 'medium',
    },
  ];

  function getModelFamilies() {
    return Array.isArray(state.modelCatalog) && state.modelCatalog.length > 0
      ? state.modelCatalog
      : DEFAULT_MODEL_FAMILIES;
  }

  function syncNewChatModelOptions() {
    const sel = $('new-chat-model');
    if (!sel) return;
    const families = getModelFamilies();
    const prevVal = sel.value || '';
    const options = [];
    for (const fam of families) {
      for (const ef of fam.efforts || []) {
        if (!ef?.modelId) continue;
        const label = ef.tier ? `${fam.name} (${ef.label})` : fam.name;
        options.push(`<option value="${escapeHtml(ef.modelId)}">${escapeHtml(label)}</option>`);
      }
    }
    if (!options.length) return;
    sel.innerHTML = options.join('');

    const validValues = new Set([...sel.options].map((o) => o.value));
    if (state.preferredNewModelId && validValues.has(state.preferredNewModelId)) {
      sel.value = state.preferredNewModelId;
    } else if (prevVal && validValues.has(prevVal)) {
      sel.value = prevVal;
    } else {
      const firstFam = families[0];
      const defEff =
        firstFam?.efforts?.find((e) => e.tier === firstFam.defaultTier) || firstFam?.efforts?.[0];
      if (defEff?.modelId && validValues.has(defEff.modelId)) {
        sel.value = defEff.modelId;
      }
    }
  }

  function resolveModelBadge(rawOrObj) {
    if (rawOrObj && typeof rawOrObj === 'object' && rawOrObj.familyName) {
      return rawOrObj;
    }
    const raw = String(rawOrObj || '').trim();
    const families = getModelFamilies();
    if (!raw) {
      return {
        modelId: '',
        familyId: 'gemini-4-carbon',
        familyName: 'Gemini 4 Carbon',
        effortLabel: 'Medium',
        color: '#d97706',
      };
    }
    const paren = raw.match(/^(.*?)\s*\((off|minimal|low|medium|high|xhigh|extra|max)(?:\s+thinking)?\)$/i);
    if (paren) {
      const famName = paren[1].trim();
      const effRaw = paren[2].toLowerCase();
      const normTier = effRaw === 'extra' ? 'xhigh' : effRaw;
      const tierLabels = { off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra', max: 'Max' };
      const hitFam = families.find((f) => f.name.toLowerCase() === famName.toLowerCase());
      if (hitFam) {
        const hitEf = (hitFam.efforts || []).find((e) => e.tier === normTier) || hitFam.efforts[0];
        return {
          modelId: hitEf.modelId,
          familyId: hitFam.id,
          familyName: hitFam.name,
          effortLabel: tierLabels[normTier] || paren[2],
          color: hitFam.color || '#3b82f6',
        };
      }
    }
    for (const fam of families) {
      if (fam.name.toLowerCase() === raw.toLowerCase()) {
        const def = fam.efforts.find((e) => e.tier === fam.defaultTier) || fam.efforts[0];
        return {
          modelId: def.modelId,
          familyId: fam.id,
          familyName: fam.name,
          effortLabel: def.tier ? def.label : '',
          color: fam.color || '#3b82f6',
        };
      }
      for (const ef of fam.efforts || []) {
        if (ef.modelId.toLowerCase() === raw.toLowerCase()) {
          return {
            modelId: ef.modelId,
            familyId: fam.id,
            familyName: fam.name,
            effortLabel: ef.tier ? ef.label : '',
            color: fam.color || '#3b82f6',
          };
        }
      }
    }
    const m = raw.match(/^(.*?)(?:-tiered)?-(off|minimal|low|medium|high|xhigh|extra|max)(?:-thinking)?$/i);
    const base = m ? m[1] : raw;
    const tierRaw = m ? m[2].toLowerCase() : '';
    const tierMap = { off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra', extra: 'Extra', max: 'Max' };
    return {
      modelId: raw,
      familyId: base.toLowerCase(),
      familyName: base.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      effortLabel: tierMap[tierRaw] || '',
      color: /carbon/i.test(raw) ? '#d97706' : /claude|opus|sonnet/i.test(raw) ? '#e07b53' : /hydrogen/i.test(raw) ? '#06b6d4' : '#3b82f6',
    };
  }

  function fmtTokPrecise(n) {
    const val = Number(n || 0);
    if (!Number.isFinite(val) || val <= 0) return '0';
    if (val < 1000) return String(Math.round(val));
    if (val < 1_000_000) return `${(val / 1000).toFixed(1).replace(/\.0$/, '')}k`;
    return `${(val / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  }

  function fmtTokCompact(n) {
    const val = Number(n || 0);
    if (!Number.isFinite(val) || val <= 0) return '0';
    if (val < 1000) return String(Math.round(val));
    if (val < 100_000) return `${(val / 1000).toFixed(1).replace(/\.0$/, '')}k`;
    if (val < 1_000_000) return `${Math.round(val / 1000)}k`;
    return `${(val / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }

  function formatQuotaReset(resetSec, isWeekly) {
    const sec = Number(resetSec || 0);
    if (!sec) return '等待额度刷新';
    const nowSec = Math.floor(Date.now() / 1000);
    const diff = sec - nowSec;
    if (diff <= 0) return '即将重置';
    if (!isWeekly || diff < 6 * 3600) {
      const h = Math.floor(diff / 3600);
      const m = Math.max(1, Math.floor((diff % 3600) / 60));
      return h > 0 ? `Resets in ${h}h ${m}m` : `Resets in ${m}m`;
    }
    const d = new Date(sec * 1000);
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `Resets ${days[d.getDay()]} ${hh}:${mm}`;
  }

  function renderCapsules() {
    // 1. Model + Thinking Effort capsule
    const isArmed = Boolean(state.pendingSwitchModelId);
    const modelInfo = isArmed
      ? resolveModelBadge(state.pendingSwitchModelId)
      : state.activeConvId && state.telemetry?.model?.modelId
        ? resolveModelBadge(state.telemetry.model)
        : resolveModelBadge(state.preferredNewModelId);

    const modelPill = $('pill-model');
    const dotEl = $('pill-model-dot');
    const nameEl = $('pill-model-name');
    const effEl = $('pill-model-effort');

    modelPill.classList.toggle('armed', isArmed);
    dotEl.style.background = modelInfo.color || '#d97706';
    nameEl.textContent = isArmed ? `切换 → ${modelInfo.familyName}` : modelInfo.familyName;
    if (modelInfo.effortLabel) {
      effEl.textContent = modelInfo.effortLabel;
      effEl.classList.remove('hidden');
    } else {
      effEl.classList.add('hidden');
    }

    // 2. Context SVG ring + ratio capsule
    const ctxPill = $('pill-context');
    const ctxArc = $('pill-ctx-arc');
    const ctxText = $('pill-ctx-text');
    const C = 42.73; // 2 * Math.PI * 6.8
    const ctx = state.telemetry?.context;
    if (ctx && ctx.limit > 0) {
      const pct = Math.max(0, Math.min(100, Number(ctx.usedPct || 0)));
      const dash = (pct / 100) * C;
      ctxArc.setAttribute('stroke-dasharray', `${dash.toFixed(1)} ${C.toFixed(1)}`);
      const isCrit = pct >= 85;
      ctxPill.classList.toggle('crit', isCrit);
      ctxArc.setAttribute('stroke', isCrit ? '#ef4444' : pct >= 50 ? '#eab308' : '#38bdf8');
      ctxText.textContent = `${fmtTokPrecise(ctx.used)} / ${fmtTokCompact(ctx.limit)}`;
    } else {
      ctxPill.classList.remove('crit');
      ctxArc.setAttribute('stroke-dasharray', `0 ${C.toFixed(1)}`);
      ctxArc.setAttribute('stroke', '#eab308');
      ctxText.textContent = `0 / 512k`;
    }

    // 3. Generation speed + TTFT capsule
    const speedPill = $('pill-speed');
    const speedText = $('pill-speed-text');
    const sp = state.telemetry?.speed;
    if (sp && sp.tokPerSec > 0) {
      speedPill.classList.remove('hidden');
      const ttftPart = sp.ttftSec > 0 ? ` · ${sp.mode || 'TTFT'} ${Number(sp.ttftSec).toFixed(1)}s` : '';
      speedText.textContent = `${sp.tokPerSec} tok/s${ttftPart}`;
    } else {
      speedPill.classList.add('hidden');
    }
  }

  function renderTelemetryModal() {
    const ctx = state.telemetry?.context;
    const limit = ctx?.limit || 512_000;
    const used = ctx?.used || 0;
    const cached = ctx?.cached || 0;
    const uncached = ctx?.uncached || 0;
    const free = ctx ? ctx.free : limit;
    const usedPct = ctx ? ctx.usedPct : 0;
    const cachedPct = ctx ? ctx.cachedPct : 0;
    const uncachedPct = ctx ? ctx.uncachedPct : 0;
    const freePct = ctx ? ctx.freePct : 100;

    const pctDisplay = usedPct >= 10 ? Math.round(usedPct) : Math.round(usedPct * 10) / 10;
    $('ctx-used-pct').textContent = `${pctDisplay}% used`;
    $('ctx-used-pct').style.color = usedPct >= 85 ? '#f87171' : '#facc15';
    $('ctx-used-ratio').textContent = `${fmtTokCompact(used)} / ${fmtTokCompact(limit)}`;

    $('ctx-bar-cached').style.width = `${Math.min(100, cachedPct)}%`;
    $('ctx-bar-uncached').style.width = `${Math.min(Math.max(0, 100 - cachedPct), uncachedPct)}%`;

    $('ctx-val-cached').textContent = fmtTokCompact(cached);
    $('ctx-pct-cached').textContent = `${cachedPct.toFixed(1)}%`;
    $('ctx-val-uncached').textContent = fmtTokCompact(uncached);
    $('ctx-pct-uncached').textContent = `${uncachedPct.toFixed(1)}%`;
    $('ctx-val-free').textContent = fmtTokCompact(free);
    $('ctx-pct-free').textContent = `${freePct.toFixed(1)}%`;

    $('ctx-cache-hit').textContent = `${(ctx?.lastCacheHitPct || 0).toFixed(1)}%`;
    $('ctx-cache-avg').textContent = `avg ${(ctx?.avgCacheHitPct || 0).toFixed(1)}%`;
    $('ctx-out-split').textContent = `Think ${fmtTokCompact(ctx?.totalThink || 0)} · Resp ${fmtTokCompact(ctx?.totalResp || 0)}`;
    $('ctx-turns-calls').textContent = `${ctx?.turns || 0} turns · ${ctx?.calls || 0} calls`;

    const canCompact = Boolean(state.activeConvId) && state.policy.accessMode !== 'readonly';
    $('btn-trigger-compact').classList.toggle('hidden', !canCompact);

    // Antigravity & Codex 3-Pool Quota
    const q = state.quota;
    const poolsEl = $('quota-pools-container');
    const hasAnyQuota = Boolean(
      q && (q.available || q.gemini?.fiveHour || q.claude?.fiveHour || q.codex?.fiveHour || q.codex?.weekly)
    );
    if (!hasAnyQuota) {
      $('quota-tier-badge').textContent = 'Quota';
      $('quota-updated-time').textContent = '';
      poolsEl.innerHTML = `<div style="padding:12px 4px;color:#9ca3af;font-size:12.5px">暂未读取到本机配额快照（请确认电脑端 Antigravity 已登录并生成配额状态）</div>`;
      return;
    }

    $('quota-tier-badge').textContent = q.tierName || 'Antigravity';
    $('quota-updated-time').textContent = q.updatedAt ? `更新于 ${formatRelTime(q.updatedAt)}` : '';

    const rawItems = [
      { label: 'Gemini · 5h', dot: '#3b82f6', cls: 'gemini', win: q.gemini?.fiveHour, weekly: false },
      { label: 'Gemini · Weekly', dot: '#3b82f6', cls: 'gemini', win: q.gemini?.weekly, weekly: true },
      { label: 'Claude / GPT · 5h', dot: '#e07b53', cls: 'claude', win: q.claude?.fiveHour, weekly: false },
      { label: 'Claude / GPT · Weekly', dot: '#e07b53', cls: 'claude', win: q.claude?.weekly, weekly: true },
    ];
    if (q.codex) {
      rawItems.push(
        { label: 'Codex · 5h', dot: '#10b981', cls: 'codex', win: q.codex?.fiveHour, weekly: false },
        { label: 'Codex · Weekly', dot: '#10b981', cls: 'codex', win: q.codex?.weekly, weekly: true }
      );
    }
    const items = rawItems.filter((it) => it.win);

    poolsEl.innerHTML = items
      .map((it) => {
        const usedP = Math.max(0, Math.min(100, Number(it.win.usedPct || 0)));
        const lit = usedP > 0 ? Math.max(1, Math.min(20, Math.round((usedP / 100) * 20))) : 0;
        let segHtml = '';
        for (let i = 0; i < 20; i++) {
          segHtml += `<i class="q-seg ${i < lit ? 'on ' + it.cls : ''}"></i>`;
        }
        const paceHtml =
          typeof it.win.pacePct === 'number'
            ? `<div class="pace-track"><div class="pace-line"></div><span class="pace-tick" style="left:${it.win.pacePct}%"></span></div>`
            : `<div class="pace-track"><div class="pace-line"></div></div>`;
        const resetSec =
          it.win.resetSec || (it.win.resetAt ? Math.floor(Date.parse(it.win.resetAt) / 1000) : 0);

        return `<div class="quota-box">
          <div class="quota-top">
            <span style="display:inline-flex;align-items:center;gap:6px"><i class="cap-dot" style="background:${it.dot}"></i>${escapeHtml(it.label)}</span>
            <span>${usedP.toFixed(1)}% used</span>
          </div>
          <div class="quota-segs">${segHtml}</div>
          ${paceHtml}
          <div class="quota-reset">${escapeHtml(formatQuotaReset(resetSec, it.weekly))}</div>
        </div>`;
      })
      .join('');
  }

  function pathBasename(rawPath) {
    const clean = String(rawPath || '').replace(/[\\/]+$/, '');
    if (!clean) return '';
    const parts = clean.split(/[\\/]/);
    return parts[parts.length - 1] || clean;
  }

  function formatPctValue(val) {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) return '';
    return num <= 1 ? `${Math.round(num * 100)}%` : `${Math.round(num)}%`;
  }

  function renderStudioOverview() {
    const ov = state.studioOverview;
    const connBadge = $('studio-conn-badge');
    const verBadge = $('studio-version-badge');
    const statusBody = $('studio-status-body');
    const lineageBody = $('studio-lineage-body');
    const lineageCount = $('studio-lineage-count');
    const wtBody = $('studio-worktrees-body');
    const wtCount = $('studio-wt-count');

    if (!ov) {
      connBadge.textContent = '独立模式';
      connBadge.className = 'studio-conn-badge standalone';
      verBadge.classList.add('hidden');
      statusBody.innerHTML = `<div class="studio-empty">正在读取 AGY Studio 状态...</div>`;
      lineageCount.textContent = '0';
      lineageBody.innerHTML = `<div class="studio-empty">暂无阶段里程碑或会话锚点</div>`;
      wtCount.textContent = '0';
      wtBody.innerHTML = `<div class="studio-empty">未检测到 Git Worktrees</div>`;
      return;
    }

    // 1. AGY Studio Status Card
    const rawConn = String(ov.connectionMode || ov.source || ov.transport || ov.mode || '').toLowerCase();
    if (ov.pipeConnected || rawConn.includes('pipe') || rawConn.includes('ipc')) {
      connBadge.textContent = '● Pipe 实时连接';
      connBadge.className = 'studio-conn-badge pipe';
    } else if (ov.installed || ov.available || rawConn.includes('disk') || rawConn.includes('file')) {
      connBadge.textContent = '◐ 磁盘同步';
      connBadge.className = 'studio-conn-badge disk';
    } else {
      connBadge.textContent = '○ 独立模式';
      connBadge.className = 'studio-conn-badge standalone';
    }

    const ver = ov.version || ov.studioVersion || ov.studio?.version || '';
    if (ver) {
      verBadge.textContent = /^v/i.test(String(ver)) ? String(ver) : `v${ver}`;
      verBadge.classList.remove('hidden');
    } else {
      verBadge.classList.add('hidden');
    }

    const prefs = ov.prefs || {};
    const ac = ov.autoCompact || prefs.autoCompact || ov.studio?.autoCompact || {};
    const acModeRaw = String(
      prefs.autoCompactMode ?? ac.mode ?? (ac.enabled === false ? 'off' : ac.enabled ? 'auto' : '未配置')
    );
    const acThreshold = formatPctValue(
      prefs.autoCompactThresholdPct ?? ac.thresholdPct ?? ac.threshold ?? ac.triggerPct
    );
    const acPillCls = acModeRaw === 'off' ? '' : acModeRaw === 'auto' ? 'ok' : 'info';

    const og = ov.opusGate || ov.reviewGate || prefs.opusGate || ov.studio?.opusGate || {};
    const ogMode = String(prefs.opusGateMode ?? og.mode ?? (og.enabled === false ? 'off' : '未配置'));
    const ogModel = String(prefs.opusGateModel ?? og.model ?? og.opusGateModel ?? '');
    let activeRevText = '';
    let ogReviewCls = 'info';
    if (og.blockingPlanHash || og.blockingLandingHash) {
      activeRevText = 'HOLD 阻塞待修';
      ogReviewCls = 'warn';
    } else if (og.activeReviewWorker) {
      activeRevText = `审查中 (${og.activeReviewWorker})`;
      ogReviewCls = 'info';
    } else if (og.pendingPlanHash) {
      activeRevText = '待审计划';
      ogReviewCls = 'info';
    } else {
      const activeRev = og.activeReview || og.reviewStatus || og.verdict || og.status || '';
      activeRevText =
        activeRev && typeof activeRev === 'object'
          ? String(activeRev.status || activeRev.verdict || activeRev.stage || activeRev.state || '')
          : String(activeRev || (ov.opusGate ? '就绪' : ''));
      ogReviewCls = /hold|revise|block|fail/i.test(activeRevText)
        ? 'warn'
        : /approve|align|pass|idle|ready|就绪/i.test(activeRevText)
          ? 'ok'
          : 'info';
    }

    const autoRaw =
      prefs.autonomyProfile ?? ov.autonomy ?? ov.autonomyProfile ?? prefs.autonomy ?? ov.studio?.autonomy;
    const autonomyText =
      autoRaw && typeof autoRaw === 'object'
        ? String(autoRaw.label || autoRaw.profile || autoRaw.mode || autoRaw.name || '默认')
        : String(autoRaw || '默认');

    statusBody.innerHTML = `
      <div class="studio-kv-row">
        <span class="studio-kv-label">Auto-Compact</span>
        <span class="studio-kv-val">
          <span class="studio-sub-pill ${acPillCls}">${escapeHtml(acModeRaw)}</span>
          ${acThreshold ? `<span>阈值 ${escapeHtml(acThreshold)}</span>` : ''}
        </span>
      </div>
      <div class="studio-kv-row">
        <span class="studio-kv-label">Opus Gate</span>
        <span class="studio-kv-val">
          <span>${escapeHtml(ogModel ? `${ogMode} · ${ogModel}` : ogMode)}</span>
          ${activeRevText ? `<span class="studio-sub-pill ${ogReviewCls}">${escapeHtml(activeRevText)}</span>` : ''}
        </span>
      </div>
      <div class="studio-kv-row">
        <span class="studio-kv-label">Autonomy</span>
        <span class="studio-kv-val"><span class="studio-sub-pill info">${escapeHtml(autonomyText)}</span></span>
      </div>
    `;

    // 2. Task Lineage Milestones & Session Anchors Card
    const lineage = ov.lineage || ov.taskLineage || {};
    const rootGoal = String(lineage.rootUserGoal || lineage.goal || '').trim();
    const milestones = Array.isArray(lineage.milestones) ? lineage.milestones : [];
    const anchors = Array.isArray(lineage.anchors) ? lineage.anchors : [];
    lineageCount.textContent = String(milestones.length + anchors.length);

    if (!rootGoal && !milestones.length && !anchors.length) {
      lineageBody.innerHTML = `<div class="studio-empty">当前会话暂无 Task Lineage 里程碑或会话锚点</div>`;
    } else {
      const parts = [];
      if (rootGoal) {
        parts.push(`<div class="lineage-goal"><strong>🎯 目标：</strong>${escapeHtml(rootGoal)}</div>`);
      }
      if (milestones.length) {
        const msLabels = { done: '已完成', active: '进行中', pending: '待开始', failed: '失败' };
        const msRows = milestones
          .map((m) => {
            const st = String(m.status || 'pending').toLowerCase();
            const cls = st === 'done' || st === 'active' || st === 'failed' ? st : 'pending';
            const title = m.title || m.stage_key || m.stageKey || '阶段';
            return `<div class="milestone-row">
              <span class="ms-pill ${cls}">${escapeHtml(msLabels[cls] || st)}</span>
              <div class="ms-body">
                <div class="ms-title">${escapeHtml(title)}</div>
                ${m.detail ? `<div class="ms-detail">${escapeHtml(m.detail)}</div>` : ''}
              </div>
            </div>`;
          })
          .join('');
        parts.push(`<div class="studio-subhead">阶段里程碑 (${milestones.length})</div><div class="milestone-list">${msRows}</div>`);
      }
      if (anchors.length) {
        const anchorLabels = {
          user_veto: '⛔ 用户否决',
          verified_dead_end: '🚫 已证伪死路',
          quant_anchor: '📌 量化锚点',
        };
        const aRows = anchors
          .map((a) => {
            const kind = String(a.kind || 'quant_anchor');
            const badgeCls =
              kind === 'user_veto' || kind === 'verified_dead_end' || kind === 'quant_anchor'
                ? kind
                : 'quant_anchor';
            const kv = a.metric_or_key && a.value ? `${a.metric_or_key} = ${a.value}` : '';
            return `<div class="anchor-item">
              <div class="anchor-head">
                <span class="anchor-badge ${badgeCls}">${escapeHtml(anchorLabels[kind] || kind)}</span>
                ${kv ? `<span class="anchor-kv">${escapeHtml(kv)}</span>` : ''}
              </div>
              <div class="anchor-stmt">${escapeHtml(a.statement || a.text || '')}</div>
              ${a.detail ? `<div class="ms-detail">${escapeHtml(a.detail)}</div>` : ''}
            </div>`;
          })
          .join('');
        parts.push(`<div class="studio-subhead">会话锚点 (${anchors.length})</div><div class="anchor-list">${aRows}</div>`);
      }
      lineageBody.innerHTML = parts.join('');
    }

    // 3. Git Worktrees Card (prefer studio.overview worktrees; fallback to project.gitStatus worktrees)
    const ovWts = Array.isArray(ov.worktrees)
      ? ov.worktrees
      : Array.isArray(ov.gitWorktrees)
        ? ov.gitWorktrees
        : [];
    const worktrees = ovWts.length > 0 ? ovWts : Array.isArray(state.gitStatus?.worktrees) ? state.gitStatus.worktrees : [];
    wtCount.textContent = String(worktrees.length);
    if (!worktrees.length) {
      wtBody.innerHTML = `<div class="studio-empty">当前工作区未检测到 Git Worktrees</div>`;
    } else {
      wtBody.innerHTML = `<div class="wt-list">${worktrees
        .map((wt) => {
          const branch = wt.branch || (wt.detached ? 'detached HEAD' : 'HEAD');
          const base = wt.basename || wt.name || pathBasename(wt.path) || '-';
          const isMain = Boolean(wt.isMain || wt.main || wt.isPrimary);
          return `<div class="wt-item">
            <div class="wt-left">
              <div class="wt-branch-row">
                <span>🌿 ${escapeHtml(branch)}</span>
                ${isMain ? `<span class="wt-main-badge">main</span>` : ''}
              </div>
              <div class="wt-path">📁 ${escapeHtml(base)}</div>
            </div>
            ${wt.head ? `<span class="plan-tier-pill">${escapeHtml(String(wt.head).slice(0, 7))}</span>` : ''}
          </div>`;
        })
        .join('')}</div>`;
    }
  }

  async function refreshStudioOverview(showFeedback = false) {
    try {
      const ov = await rpcCall('studio.overview', { conversationId: state.activeConvId || '' });
      state.studioOverview = ov || { installed: false, pipeConnected: false };
      if ((!Array.isArray(ov?.worktrees) || ov.worktrees.length === 0) && !state.gitStatus && state.activeConvId) {
        rpcCall('project.gitStatus', { conversationId: state.activeConvId })
          .then((gs) => {
            if (gs) {
              state.gitStatus = gs;
              $('git-count').textContent = String(getGitChangedFiles(gs).length);
              if (!$('telemetry-modal').classList.contains('hidden') && state.telemetryTab === 'studio') {
                renderStudioOverview();
              }
            }
          })
          .catch(() => {});
      }
      renderStudioOverview();
      if (showFeedback) showToast('已同步 AGY Studio 状态');
    } catch (err) {
      state.studioOverview = { installed: false, pipeConnected: false, error: err.message };
      renderStudioOverview();
      if (showFeedback) showToast(err.message);
    }
  }

  function switchTelemetryTab(tab) {
    const next = tab === 'studio' ? 'studio' : 'ctx';
    state.telemetryTab = next;
    $('tab-ctx').classList.toggle('active', next === 'ctx');
    $('tab-ctx').setAttribute('aria-selected', String(next === 'ctx'));
    $('tab-studio').classList.toggle('active', next === 'studio');
    $('tab-studio').setAttribute('aria-selected', String(next === 'studio'));
    $('tm-tab-ctx').classList.toggle('hidden', next !== 'ctx');
    $('tm-tab-studio').classList.toggle('hidden', next !== 'studio');
    if (next === 'studio') {
      renderStudioOverview();
      refreshStudioOverview(false);
    }
  }

  async function refreshTelemetryAndQuota(showFeedback = false) {
    try {
      const tm = await rpcCall('telemetry.get', { conversationId: state.activeConvId || '' });
      if (tm.models?.families) {
        state.modelCatalog = tm.models.families;
        syncNewChatModelOptions();
      }
      if (tm.quota) state.quota = tm.quota;
      if (tm.telemetry) state.telemetry = tm.telemetry;
      renderCapsules();
      if (!$('telemetry-modal').classList.contains('hidden')) {
        renderTelemetryModal();
      }
      if (showFeedback) showToast('已同步最新上下文与配额');
    } catch (err) {
      if (showFeedback) showToast(err.message);
    }
  }

  function openTelemetryModal() {
    closeDrawer();
    renderTelemetryModal();
    $('telemetry-modal').classList.remove('hidden');
    refreshTelemetryAndQuota(false);
    if (state.telemetryTab === 'studio') {
      refreshStudioOverview(false);
    }
  }

  // ---------- Git Status & Colorized Diff Modal ----------
  function copyTextToClipboard(text, okMsg = '已复制') {
    const str = String(text || '');
    if (!str) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(str).then(
        () => showToast(okMsg),
        () => fallbackCopyText(str, okMsg)
      );
      return;
    }
    fallbackCopyText(str, okMsg);
  }

  function fallbackCopyText(str, okMsg) {
    try {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showToast(okMsg);
    } catch {
      showToast('复制失败，请手动选中复制');
    }
  }

  function normalizeGitStatusBadge(rawStatus) {
    const s = String(rawStatus || 'M').trim().toUpperCase();
    if (s.includes('?') || s === 'UNTRACKED') return { code: '?', cls: 'st-Q' };
    if (s.includes('D') || s === 'DELETED') return { code: 'D', cls: 'st-D' };
    if (s.includes('A') || s === 'ADDED') return { code: 'A', cls: 'st-A' };
    if (s.includes('R') || s === 'RENAMED') return { code: 'R', cls: 'st-R' };
    return { code: 'M', cls: 'st-M' };
  }

  function getGitChangedFiles(statusObj) {
    const raw = statusObj?.files || statusObj?.changes || statusObj?.entries || [];
    if (!Array.isArray(raw)) return [];
    return raw
      .map((item) => {
        if (typeof item === 'string') {
          return { path: item, status: 'M' };
        }
        return {
          path: String(item.path || item.file || item.filePath || ''),
          status: String(item.status || item.code || item.xy || 'M'),
        };
      })
      .filter((f) => f.path);
  }

  function renderColorizedDiff(diffText, truncated = false) {
    const text = String(diffText || '').replace(/\r\n/g, '\n');
    if (!text.trim()) {
      return `<div class="git-empty-hint">该文件暂无可展示的文本差异（可能是二进制文件或尚未产生行级修改）</div>`;
    }
    const lines = text.split('\n');
    const html = lines.map((line) => {
      let cls = 'diff-ctx';
      if (line.startsWith('@@')) {
        cls = 'diff-hunk';
      } else if (
        line.startsWith('+++') ||
        line.startsWith('---') ||
        line.startsWith('diff --git') ||
        line.startsWith('index ') ||
        line.startsWith('new file mode') ||
        line.startsWith('deleted file mode')
      ) {
        cls = 'diff-meta';
      } else if (line.startsWith('+')) {
        cls = 'diff-add';
      } else if (line.startsWith('-')) {
        cls = 'diff-del';
      }
      return `<div class="diff-line ${cls}">${escapeHtml(line) || ' '}</div>`;
    });
    if (truncated) {
      html.push(`<div class="diff-trunc-note">… Diff 内容较长，已截断部分行 …</div>`);
    }
    return html.join('');
  }

  function renderGitModal() {
    const gs = state.gitStatus;
    const branchEl = $('git-branch-pill');
    const syncEl = $('git-sync-pill');
    const summaryEl = $('git-summary-text');
    const filesEl = $('git-files-list');
    const viewerEl = $('git-diff-viewer');

    if (!gs) {
      branchEl.textContent = '🌿 加载中...';
      syncEl.classList.add('hidden');
      summaryEl.textContent = '';
      filesEl.innerHTML = `<div class="git-empty-hint">正在检查 Git 状态...</div>`;
      return;
    }

    if (gs.isRepo === false || gs.available === false) {
      branchEl.textContent = '🌿 非 Git 仓库';
      syncEl.classList.add('hidden');
      summaryEl.textContent = '';
      filesEl.innerHTML = '';
      $('git-diff-path').textContent = '当前工作区未初始化 Git';
      $('btn-copy-git-diff').classList.add('hidden');
      viewerEl.innerHTML = `<div class="git-empty-hint">${escapeHtml(gs.error || gs.reason || '当前会话所属目录不是 Git 仓库')}</div>`;
      return;
    }

    branchEl.textContent = `🌿 ${gs.branch || 'HEAD'}`;
    const ahead = Number(gs.ahead || 0);
    const behind = Number(gs.behind || 0);
    if (ahead > 0 || behind > 0) {
      const syncParts = [];
      if (ahead > 0) syncParts.push(`↑${ahead}`);
      if (behind > 0) syncParts.push(`↓${behind}`);
      syncEl.textContent = syncParts.join(' ');
      syncEl.classList.remove('hidden');
    } else {
      syncEl.classList.add('hidden');
    }

    const files = getGitChangedFiles(gs);
    summaryEl.textContent = files.length ? `${files.length} 个改动文件` : '工作区干净';

    if (!files.length) {
      filesEl.innerHTML = '';
      state.gitSelectedPath = '';
      state.gitDiffText = '';
      $('git-diff-path').textContent = '工作区无未提交改动';
      $('btn-copy-git-diff').classList.add('hidden');
      viewerEl.innerHTML = `<div class="git-empty-hint">✨ 工作区干净，暂无未提交的代码改动</div>`;
      return;
    }

    filesEl.innerHTML = files
      .map((f) => {
        const b = normalizeGitStatusBadge(f.status);
        const active = f.path === state.gitSelectedPath;
        return `<button type="button" class="git-file-row ${active ? 'active' : ''}" data-git-path="${escapeHtml(f.path)}">
          <span class="git-badge ${b.cls}">${escapeHtml(b.code)}</span>
          <span class="git-file-path">${escapeHtml(f.path)}</span>
        </button>`;
      })
      .join('');
  }

  async function loadGitFileDiff(filePath) {
    if (!filePath) return;
    state.gitSelectedPath = filePath;
    renderGitModal();
    $('git-diff-path').textContent = filePath;
    $('btn-copy-git-diff').classList.add('hidden');
    $('git-diff-viewer').innerHTML = `<div class="git-empty-hint">正在加载 ${escapeHtml(filePath)} 的 Diff...</div>`;
    try {
      const res = await rpcCall('project.gitDiff', {
        conversationId: state.activeConvId || '',
        path: filePath,
      });
      const diffText = String(res?.diff ?? res?.patch ?? res?.text ?? '');
      state.gitDiffText = diffText;
      $('btn-copy-git-diff').classList.toggle('hidden', !diffText.trim());
      $('git-diff-viewer').innerHTML = renderColorizedDiff(diffText, Boolean(res?.truncated));
    } catch (err) {
      state.gitDiffText = '';
      $('btn-copy-git-diff').classList.add('hidden');
      $('git-diff-viewer').innerHTML = `<div class="git-empty-hint" style="color:var(--danger)">${escapeHtml(err.message)}</div>`;
    }
  }

  async function refreshGitStatus(silent = false) {
    if (!state.wsConnected) return;
    try {
      const res = await rpcCall('project.gitStatus', {
        conversationId: state.activeConvId || '',
      });
      state.gitStatus = res;
      const files = getGitChangedFiles(res);
      $('git-count').textContent = String(files.length);
      if (!$('git-modal').classList.contains('hidden')) {
        const stillExists = files.some((f) => f.path === state.gitSelectedPath);
        if (!stillExists) {
          state.gitSelectedPath = files[0]?.path || '';
        }
        renderGitModal();
        if (state.gitSelectedPath) {
          await loadGitFileDiff(state.gitSelectedPath);
        }
      }
      if (!silent) showToast('Git 状态已刷新');
    } catch (err) {
      if (!$('git-modal').classList.contains('hidden')) {
        state.gitStatus = { isRepo: false, error: err.message };
        renderGitModal();
      }
      if (!silent) showToast(err.message);
    }
  }

  function openGitModal() {
    closeDrawer();
    $('git-modal').classList.remove('hidden');
    renderGitModal();
    refreshGitStatus(true);
  }

  function syncPickerFromModelId(modelId) {
    const families = getModelFamilies();
    const clean = String(modelId || '').trim();
    for (const fam of families) {
      for (const ef of fam.efforts || []) {
        if (ef.modelId.toLowerCase() === clean.toLowerCase()) {
          state.pickerFamilyId = fam.id;
          state.pickerTier = ef.tier;
          $('custom-model-input').value = '';
          return;
        }
      }
    }
    // Check parenthesized display name via resolveModelBadge
    const badge = resolveModelBadge(clean);
    const matchFam = families.find((f) => f.id === badge.familyId);
    if (matchFam) {
      state.pickerFamilyId = matchFam.id;
      const matchEf = matchFam.efforts.find((e) => e.label.toLowerCase() === String(badge.effortLabel || '').toLowerCase()) || matchFam.efforts[0];
      state.pickerTier = matchEf.tier;
      $('custom-model-input').value = '';
      return;
    }
    if (clean) {
      $('custom-model-input').value = clean;
    }
  }

  function getSelectedModelIdFromPicker() {
    const custom = $('custom-model-input').value.trim();
    if (custom) return custom;
    const families = getModelFamilies();
    const fam = families.find((f) => f.id === state.pickerFamilyId) || families[0];
    const ef = fam.efforts.find((e) => e.tier === state.pickerTier) || fam.efforts[0];
    return ef.modelId;
  }

  function ensureOptionInNewChatSelect(modelId) {
    const sel = $('new-chat-model');
    if (!sel || !modelId) return;
    const exists = [...sel.options].some((o) => o.value === modelId);
    if (!exists) {
      const b = resolveModelBadge(modelId);
      const opt = document.createElement('option');
      opt.value = modelId;
      opt.textContent = b.effortLabel ? `${b.familyName} (${b.effortLabel})` : b.familyName;
      sel.prepend(opt);
    }
    sel.value = modelId;
  }

  function renderModelModal() {
    const families = getModelFamilies();
    const fam = families.find((f) => f.id === state.pickerFamilyId) || families[0];
    state.pickerFamilyId = fam.id;
    if (!fam.efforts.some((e) => e.tier === state.pickerTier)) {
      state.pickerTier = fam.defaultTier ?? fam.efforts[0].tier;
    }

    $('model-family-list').innerHTML = families
      .map((f) => {
        const sel = f.id === state.pickerFamilyId && !$('custom-model-input').value.trim();
        return `<div class="mf-item ${sel ? 'selected' : ''}" data-fam-id="${escapeHtml(f.id)}">
          <div class="mf-left">
            <span class="cap-dot" style="background:${escapeHtml(f.color || '#3b82f6')};width:9px;height:9px"></span>
            <div>
              <div style="font-weight:600;font-size:13.5px">${escapeHtml(f.name)}</div>
              <div class="mf-desc">${escapeHtml(f.description || '')}</div>
            </div>
          </div>
          <span style="color:var(--accent);font-weight:700">${sel ? '✓' : ''}</span>
        </div>`;
      })
      .join('');

    const effWrap = $('effort-picker-wrap');
    if (fam.efforts.length <= 1 && !fam.efforts[0].tier) {
      effWrap.classList.add('hidden');
    } else {
      effWrap.classList.remove('hidden');
      $('effort-seg-bar').innerHTML = fam.efforts
        .map(
          (ef) =>
            `<button type="button" class="eff-btn ${ef.tier === state.pickerTier ? 'active' : ''}" data-eff-tier="${escapeHtml(ef.tier)}">${escapeHtml(ef.label)}</button>`
        )
        .join('');
    }

    const chosenId = getSelectedModelIdFromPicker();
    const chosenBadge = resolveModelBadge(chosenId);
    const chosenLabel = chosenBadge.effortLabel ? `${chosenBadge.familyName} (${chosenBadge.effortLabel})` : chosenBadge.familyName;
    const isReadonly = state.policy.accessMode === 'readonly';

    if (isReadonly) {
      $('model-switch-hint').textContent = '当前处于电脑端设定的「只读观察模式」，无法远程切换模型。';
    } else if (state.activeConvId) {
      $('model-switch-hint').textContent = `当前选中：${chosenLabel}（${chosenId}）。点击「应用此模型」后，你发送下一条指令时将自动携当前对话上下文与产物切换到该模型；也可点击下方闪电按钮立即切换续聊。`;
    } else {
      $('model-switch-hint').textContent = `当前选中：${chosenLabel}（${chosenId}）。将作为新建对话的默认推理模型。`;
    }

    $('btn-apply-model').disabled = isReadonly;
    $('btn-switch-now').classList.toggle('hidden', !state.activeConvId || isReadonly);
    $('btn-cancel-switch').classList.toggle('hidden', !state.pendingSwitchModelId);
  }

  function openModelModal() {
    const seed =
      state.pendingSwitchModelId ||
      state.telemetry?.model?.modelId ||
      state.preferredNewModelId ||
      'gemini-4-carbon-medium';
    syncPickerFromModelId(seed);
    renderModelModal();
    $('model-modal').classList.remove('hidden');
    if (!state.modelCatalog.length && state.wsConnected) {
      refreshTelemetryAndQuota(false).then(() => renderModelModal());
    }
  }

  // ---------- Drawer & Touch Swipe Gestures ----------
  function openDrawer() {
    $('sidebar-drawer').classList.add('open');
    $('drawer-backdrop').classList.remove('hidden');
  }
  function closeDrawer() {
    $('sidebar-drawer').classList.remove('open');
    $('drawer-backdrop').classList.add('hidden');
  }

  let touchStartX = 0;
  let touchStartY = 0;
  document.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    if (!t) return;
    touchStartX = t.clientX;
    touchStartY = t.clientY;
  }, { passive: true });

  document.addEventListener('touchend', (e) => {
    const t = e.changedTouches[0];
    if (!t) return;
    const dx = t.clientX - touchStartX;
    const dy = Math.abs(t.clientY - touchStartY);
    if (dy > 60) return;
    const isOpen = $('sidebar-drawer').classList.contains('open');
    if (!isOpen && touchStartX < 28 && dx > 65) {
      openDrawer();
    } else if (isOpen && dx < -65) {
      closeDrawer();
    }
  }, { passive: true });

  // ---------- Notifications ----------
  function updateNotifyButton() {
    $('btn-toggle-notify').textContent = state.notifyEnabled ? '🔔 提醒: 开' : '🔕 提醒: 关';
  }

  async function toggleNotifications() {
    if (!state.notifyEnabled && 'Notification' in window) {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        showToast('请在浏览器设置中允许通知权限');
        return;
      }
    }
    state.notifyEnabled = !state.notifyEnabled;
    localStorage.setItem('agy_notify', state.notifyEnabled ? '1' : '0');
    updateNotifyButton();
    showToast(state.notifyEnabled ? '已开启后台完成提醒' : '已关闭提醒');
  }

  // ---------- Wire DOM Events ----------
  $('pin-input').addEventListener('input', (e) => {
    const clean = e.target.value.replace(/\D+/g, '').slice(0, 6);
    e.target.value = clean;
    if (clean.length === 6) submitPin(clean);
  });

  $('pin-form').addEventListener('submit', (e) => {
    e.preventDefault();
    submitPin($('pin-input').value);
  });

  $('btn-open-drawer').addEventListener('click', openDrawer);
  $('btn-close-drawer').addEventListener('click', closeDrawer);
  $('drawer-backdrop').addEventListener('click', closeDrawer);
  $('btn-toggle-theme').addEventListener('click', toggleTheme);
  $('btn-toggle-notify').addEventListener('click', toggleNotifications);

  $('btn-logout').addEventListener('click', async () => {
    if (!confirm('确定断开此手机与电脑端 Antigravity 的配对吗？')) return;
    await fetch('/api/logout', { method: 'POST', headers: authHeaders() }).catch(() => {});
    if (state.ws) state.ws.close();
    showPairingView('已主动断开配对');
  });

  $('btn-refresh-list').addEventListener('click', () => {
    refreshConversationList().then(() => showToast('列表已刷新')).catch((e) => showToast(e.message));
  });

  $('conv-search').addEventListener('input', (e) => {
    state.searchQuery = e.target.value.trim();
    refreshConversationList().catch(() => {});
  });

  $('project-pills').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pid]');
    if (!btn) return;
    state.selectedProject = btn.getAttribute('data-pid') || '';
    renderProjectSelectors();
    refreshConversationList().catch(() => {});
  });

  $('conv-list').addEventListener('click', (e) => {
    const moreBtn = e.target.closest('[data-more-cid]');
    if (moreBtn) {
      e.stopPropagation();
      const cid = moreBtn.getAttribute('data-more-cid');
      const conv = state.conversations.find((x) => x.id === cid);
      if (conv) {
        state.actionTargetConv = conv;
        $('conv-action-title').textContent = conv.title;
        $('act-pin').textContent = conv.pinned ? '📌 取消置顶' : '📌 置顶对话';
        $('act-star').textContent = conv.starred ? '⭐ 取消星标' : '⭐ 添加星标';
        $('conv-action-modal').classList.remove('hidden');
      }
      return;
    }
    const row = e.target.closest('[data-cid]');
    if (row) openConversation(row.getAttribute('data-cid'));
  });

  $('btn-new-chat').addEventListener('click', () => {
    closeDrawer();
    syncNewChatModelOptions();
    $('new-chat-modal').classList.remove('hidden');
  });
  $('btn-empty-new').addEventListener('click', () => {
    syncNewChatModelOptions();
    $('new-chat-modal').classList.remove('hidden');
  });

  $('new-chat-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const prompt = $('new-chat-prompt').value.trim();
    if (!prompt) return showToast('请输入首条任务指令');
    const submitBtn = $('btn-create-submit');
    submitBtn.disabled = true;
    submitBtn.textContent = '正在创建...';
    try {
      const res = await rpcCall('session.create', {
        projectId: $('new-chat-project').value,
        model: $('new-chat-model').value,
        title: $('new-chat-title').value.trim(),
        prompt,
        clientMsgId: crypto.randomUUID(),
      });
      $('new-chat-modal').classList.add('hidden');
      $('new-chat-prompt').value = '';
      $('new-chat-title').value = '';
      await refreshConversationList();
      if (res.conversation?.id) {
        await openConversation(res.conversation.id);
      }
      showToast('🚀 新对话已启动');
    } catch (err) {
      showToast(err.message);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = '立即创建并启动';
    }
  });

  $('messages-scroller').addEventListener('scroll', () => {
    $('btn-scroll-bottom').classList.toggle('hidden', isScrollerNearBottom());
  }, { passive: true });

  $('btn-scroll-bottom').addEventListener('click', () => scrollToBottom(false));
  $('btn-load-more').addEventListener('click', loadEarlierMessages);

  async function previewWorkspaceFileUri(uri) {
    $('artifact-modal').classList.remove('hidden');
    $('artifact-tabs').innerHTML = `<span class="project-pill active">📄 工作区源码预览</span>`;
    $('btn-sheet-approve').classList.add('hidden');
    const viewer = $('artifact-viewer');
    viewer.innerHTML = `<div style="padding:24px;text-align:center;color:var(--text-muted)">正在读取文件...</div>`;
    try {
      const file = await rpcCall('workspace.readFile', { path: uri });
      state.selectedArtifact = file.name;
      const ext = (file.name.split('.').pop() || 'text').toLowerCase();
      viewer.innerHTML = `<div class="md-body">${renderMarkdown('```' + ext + '\n' + file.text + '\n```')}</div>`;
    } catch (err) {
      // Fallback: check if it is an artifact inside current brain directory
      const baseName = decodeURIComponent(String(uri).split('/').pop() || '').replace(/#L.*$/i, '');
      const matchArt = state.artifacts.find((a) => a.name === baseName);
      if (matchArt) {
        await selectArtifactTab(matchArt.name);
        return;
      }
      viewer.innerHTML = `<div class="msg-error">${escapeHtml(err.message)}</div>`;
    }
  }

  $('messages-list').addEventListener('click', (e) => {
    const fileBtn = e.target.closest('[data-file-uri]');
    if (fileBtn) {
      previewWorkspaceFileUri(fileBtn.getAttribute('data-file-uri'));
      return;
    }
    const copyBtn = e.target.closest('[data-copy-idx]');
    if (!copyBtn) return;
    const idx = copyBtn.getAttribute('data-copy-idx');
    const codeEl = copyBtn.closest('.code-card')?.querySelector(`[data-raw-code="${idx}"]`);
    if (codeEl && navigator.clipboard) {
      navigator.clipboard.writeText(codeEl.textContent || '').then(() => showToast('代码已复制'));
    }
  });

  $('composer-input').addEventListener('input', (e) => {
    e.target.style.height = 'auto';
    e.target.style.height = Math.min(132, e.target.scrollHeight) + 'px';
  });

  $('btn-send').addEventListener('click', () => sendPromptText($('composer-input').value));

  document.querySelector('.quick-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('.cmd-chip');
    if (!chip) return;
    const toInsert = chip.getAttribute('data-insert');
    const toSend = chip.getAttribute('data-send');
    if (toSend) {
      sendPromptText(toSend);
    } else if (toInsert) {
      const box = $('composer-input');
      box.value = toInsert + box.value;
      box.focus();
    }
  });

  $('btn-open-artifacts').addEventListener('click', () => openArtifactsModal());
  $('btn-preview-plan').addEventListener('click', () => {
    const plan = state.artifacts.find((a) => a.isPlan);
    openArtifactsModal(plan?.name || '');
  });

  const approveCurrentPlan = () => {
    $('artifact-modal').classList.add('hidden');
    sendPromptText('我已审阅并批准 implementation_plan.md 实施方案，请按计划开始执行。');
  };
  $('btn-approve-plan').addEventListener('click', approveCurrentPlan);
  $('btn-sheet-approve').addEventListener('click', approveCurrentPlan);
  $('btn-sheet-feedback').addEventListener('click', () => {
    const name = state.selectedArtifact || 'implementation_plan.md';
    $('artifact-modal').classList.add('hidden');
    const box = $('composer-input');
    box.value = `关于文档 ${name} 的修改意见：\n`;
    box.focus();
  });

  $('artifact-tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('[data-art-name]');
    if (tab) selectArtifactTab(tab.getAttribute('data-art-name'));
  });

  // Conversation action sheet handlers
  async function mutateTargetConv(annotations, okMsg) {
    const c = state.actionTargetConv;
    if (!c) return;
    $('conv-action-modal').classList.add('hidden');
    try {
      await rpcCall('session.update', { conversationId: c.id, annotations });
      await refreshConversationList();
      if (state.activeConvId === c.id) {
        Object.assign(state.activeConv, annotations);
        renderTopbar();
      }
      showToast(okMsg);
    } catch (err) {
      showToast(err.message);
    }
  }

  $('act-pin').addEventListener('click', () => {
    const c = state.actionTargetConv;
    if (c) mutateTargetConv({ pinned: !c.pinned }, c.pinned ? '已取消置顶' : '已置顶');
  });
  $('act-star').addEventListener('click', () => {
    const c = state.actionTargetConv;
    if (c) mutateTargetConv({ starred: !c.starred }, c.starred ? '已取消星标' : '已加星标');
  });
  $('act-rename').addEventListener('click', () => {
    const c = state.actionTargetConv;
    if (!c) return;
    const next = prompt('重命名对话标题：', c.title);
    if (next && next.trim()) mutateTargetConv({ title: next.trim() }, '标题已更新');
  });
  $('act-archive').addEventListener('click', () => {
    const c = state.actionTargetConv;
    if (c && confirm(`确定归档「${c.title}」吗？`)) {
      mutateTargetConv({ archived: true }, '对话已归档');
    }
  });

  // Capsule strip, Tabbed Studio Monitor, Git Diff & Model switcher events
  $('pill-model').addEventListener('click', openModelModal);
  $('pill-context').addEventListener('click', openTelemetryModal);
  $('pill-speed').addEventListener('click', openTelemetryModal);
  $('btn-drawer-quota').addEventListener('click', openTelemetryModal);
  $('btn-drawer-git').addEventListener('click', openGitModal);
  $('btn-open-git').addEventListener('click', openGitModal);
  $('btn-refresh-git').addEventListener('click', () => refreshGitStatus(false));
  $('btn-copy-git-diff').addEventListener('click', () => copyTextToClipboard(state.gitDiffText, 'Diff 已复制'));
  $('git-files-list').addEventListener('click', (e) => {
    const row = e.target.closest('[data-git-path]');
    if (row) loadGitFileDiff(row.getAttribute('data-git-path'));
  });
  $('telemetry-tabs').addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-tm-tab]');
    if (tabBtn) switchTelemetryTab(tabBtn.getAttribute('data-tm-tab'));
  });
  $('btn-refresh-telemetry').addEventListener('click', () => {
    if (state.telemetryTab === 'studio') {
      refreshStudioOverview(true);
    } else {
      refreshTelemetryAndQuota(true);
    }
  });

  $('btn-trigger-compact').addEventListener('click', async () => {
    if (!state.activeConvId) return;
    if (!confirm('确定对当前会话执行 /compact 压缩上下文吗？')) return;
    const btn = $('btn-trigger-compact');
    btn.disabled = true;
    try {
      await rpcCall('session.compact', {
        conversationId: state.activeConvId,
        clientMsgId: crypto.randomUUID(),
      });
      $('telemetry-modal').classList.add('hidden');
      state.entries.push({
        stepIndex: Date.now(),
        kind: 'user',
        createdAt: new Date().toISOString(),
        text: '/compact',
      });
      if (state.activeConv) state.activeConv.runState = 'RUN_STATE_RUNNING';
      renderTopbar();
      renderMessages();
      scrollToBottom();
      showToast('⤬ 已触发 /compact 上下文压缩');
    } catch (err) {
      showToast(`压缩失败: ${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });

  $('model-family-list').addEventListener('click', (e) => {
    const item = e.target.closest('[data-fam-id]');
    if (!item) return;
    state.pickerFamilyId = item.getAttribute('data-fam-id');
    $('custom-model-input').value = '';
    const fam = getModelFamilies().find((f) => f.id === state.pickerFamilyId);
    if (fam) state.pickerTier = fam.defaultTier ?? fam.efforts[0].tier;
    renderModelModal();
  });

  $('effort-seg-bar').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-eff-tier]');
    if (!btn) return;
    state.pickerTier = btn.getAttribute('data-eff-tier') || '';
    $('custom-model-input').value = '';
    renderModelModal();
  });

  $('custom-model-input').addEventListener('input', () => renderModelModal());

  $('btn-apply-model').addEventListener('click', () => {
    const chosenId = getSelectedModelIdFromPicker();
    if (!chosenId) return;
    state.preferredNewModelId = chosenId;
    try { localStorage.setItem('agy_preferred_model', chosenId); } catch {}
    ensureOptionInNewChatSelect(chosenId);

    const curModelId = state.telemetry?.model?.modelId || '';
    const badge = resolveModelBadge(chosenId);
    const label = badge.effortLabel ? `${badge.familyName} (${badge.effortLabel})` : badge.familyName;

    if (state.activeConvId && chosenId.toLowerCase() !== curModelId.toLowerCase()) {
      state.pendingSwitchModelId = chosenId;
      showToast(`已就绪：发下一条消息将自动切至 ${label}`);
    } else {
      state.pendingSwitchModelId = '';
      showToast(`已设为默认模型：${label}`);
    }
    renderCapsules();
    $('model-modal').classList.add('hidden');
  });

  $('btn-switch-now').addEventListener('click', async () => {
    if (!state.activeConvId) return;
    const chosenId = getSelectedModelIdFromPicker();
    if (!chosenId) return;
    const draft = $('composer-input').value.trim();
    const btn = $('btn-switch-now');
    btn.disabled = true;
    btn.textContent = '⚡ 正在携上下文切换...';
    try {
      state.preferredNewModelId = chosenId;
      try { localStorage.setItem('agy_preferred_model', chosenId); } catch {}
      ensureOptionInNewChatSelect(chosenId);

      const swRes = await rpcCall('session.switchModel', {
        conversationId: state.activeConvId,
        model: chosenId,
        prompt: draft,
        clientMsgId: crypto.randomUUID(),
      });
      state.pendingSwitchModelId = '';
      if (draft) {
        $('composer-input').value = '';
        $('composer-input').style.height = 'auto';
      }
      $('model-modal').classList.add('hidden');
      await refreshConversationList();
      if (swRes.conversation?.id) {
        await openConversation(swRes.conversation.id);
      }
      const badge = resolveModelBadge(chosenId);
      showToast(`✅ 已切换至 ${badge.familyName}`);
    } catch (err) {
      showToast(`切换失败: ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '⚡ 立即携当前上下文切到此模型续聊';
    }
  });

  $('btn-cancel-switch').addEventListener('click', () => {
    state.pendingSwitchModelId = '';
    renderCapsules();
    $('model-modal').classList.add('hidden');
    showToast('已取消待切换状态');
  });

  document.addEventListener('click', (e) => {
    const closeBtn = e.target.closest('[data-close-modal]');
    if (closeBtn) {
      $(closeBtn.getAttribute('data-close-modal')).classList.add('hidden');
    } else if (e.target.classList.contains('sheet-modal')) {
      e.target.classList.add('hidden');
    }
  });

  // Instant reconnect & sync when unlocking phone screen or switching back to browser
  const handleWakeSync = () => {
    if (!state.paired || document.hidden) return;
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      connectWebSocket();
    } else {
      refreshConversationList().catch(() => {});
      refreshTelemetryAndQuota(false).catch(() => {});
      if (state.activeConvId) {
        openConversation(state.activeConvId, { silentError: true }).catch(() => {});
      }
    }
  };
  document.addEventListener('visibilitychange', handleWakeSync);
  window.addEventListener('online', handleWakeSync);

  boot();
})();
