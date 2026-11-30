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
    notifyEnabled: localStorage.getItem('agy_notify') === '1',
    ws: null,
    wsConnected: false,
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
      try { state.ws.close(); } catch {}
      state.ws = null;
    }

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const tok = localStorage.getItem('agy_device_token') || '';
    const qs = tok ? `?auth=${encodeURIComponent(tok)}` : '';
    const ws = new WebSocket(`${proto}//${location.host}/ws${qs}`);
    state.ws = ws;

    ws.onopen = async () => {
      state.wsConnected = true;
      updateConnBadge(true);
      try {
        const st = await rpcCall('status.get', {});
        applyPolicy(st.policy);
        state.projects = st.upstream?.projects || [];
        renderProjectSelectors();
        await refreshConversationList();
        if (state.activeConvId) {
          await openConversation(state.activeConvId, { silentError: true });
        } else if (state.conversations.length > 0) {
          await openConversation(state.conversations[0].id, { silentError: true });
        }
      } catch {}
    };

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.t === 'res') {
        const pending = state.pendingRpc.get(msg.id);
        if (!pending) return;
        state.pendingRpc.delete(msg.id);
        if (msg.ok) pending.resolve(msg.r);
        else pending.reject(new Error(msg.e?.msg || '请求失败'));
      } else if (msg.t === 'evt') {
        handleServerEvent(msg.e, msg.d || {});
      }
    };

    ws.onclose = (ev) => {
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
        renderTopbar();
        if (prev === 'RUN_STATE_RUNNING' && data.runState === 'RUN_STATE_IDLE') {
          notifyTurnFinished(state.activeConv.title);
        }
      }
      return;
    }
    if (event === 'session.turn_complete') {
      refreshConversationList().catch(() => {});
      if (data.conversationId === state.activeConvId) {
        notifyTurnFinished(state.activeConv?.title || '当前对话');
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
    if (state.activeConvId && state.activeConvId !== cid) {
      rpcCall('session.unsubscribe', { conversationId: state.activeConvId }).catch(() => {});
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
      renderTopbar();
      renderArtifactIndicators();
      renderMessages();
      scrollToBottom(true);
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
      $('new-chat-modal').classList.remove('hidden');
      return;
    }

    const sendBtn = $('btn-send');
    sendBtn.disabled = true;
    try {
      // Optimistically append user message
      state.entries.push({
        stepIndex: Date.now(),
        kind: 'user',
        createdAt: new Date().toISOString(),
        text,
      });
      if (state.activeConv) state.activeConv.runState = 'RUN_STATE_RUNNING';
      renderTopbar();
      renderMessages();
      scrollToBottom();

      $('composer-input').value = '';
      $('composer-input').style.height = 'auto';

      await rpcCall('session.send', {
        conversationId: state.activeConvId,
        text,
      });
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
    $('new-chat-modal').classList.remove('hidden');
  });
  $('btn-empty-new').addEventListener('click', () => {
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
      if (state.activeConvId) {
        openConversation(state.activeConvId, { silentError: true }).catch(() => {});
      }
    }
  };
  document.addEventListener('visibilitychange', handleWakeSync);
  window.addEventListener('online', handleWakeSync);

  boot();
})();
