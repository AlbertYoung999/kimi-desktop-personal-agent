/// <reference path="../api.d.ts" />
import type { OpenSessionResult, PresetMode, PromptImage, SessionMeta } from '../../shared/types';
import type { ChatBackend, ChatHost, MentionGroup, MentionToken } from './chat-backend';
import { createElectronBackend, createElectronHost } from './backend-electron';

import { escapeHtml, mdToHtml } from './md';
import { SentenceStream } from '../../shared/speech-text';

// ---------- public interface ----------

export interface ChatPanelOpts {
  getSessionId(): string;              // 当前绑定 session
  onSwitchSession?: (sid: string) => void;  // 允许切会话(悬浮窗用)
  /** panel 需要宿主同步会话标题时回调(悬浮窗 topbar);channel 页可不传 */
  onTitleChange?: (title: string) => void;
  windowControls?: boolean;            // pin/close/theme 按钮,悬浮窗=true(当前由宿主 topbar 渲染,保留字段)
  /**
   * 统一会话入口(channel 页用,design/design-v7.md §3.2):提供时 setSession 改走它,
   * history 渲染回放 / live 补放缓冲区后挂实时流 / stale 丢弃;
   * 不提供时保持 loadSession 默认路径(悬浮窗行为不变)。
   */
  openSession?: (sid: string) => Promise<OpenSessionResult>;
  /**
   * 对话后端(会话/流式/权限/模式/模型/思考)。缺省 = Electron 桌面端
   * (backend-electron.ts,走 window.kimi);远程端(手机网页)传 HTTP/SSE 适配器。
   */
  backend?: ChatBackend;
  /**
   * 宿主专属能力(截图/外链/球状态/TTS 等),全部可选,缺省时对应 UI 隐藏或 no-op。
   * 缺省规则:未提供自定义 backend 时用 Electron 默认 host;提供了自定义 backend
   * 而未提供 host 时为空对象(即远程端默认无桌面能力)。
   */
  host?: ChatHost;
  /** 图片选择入口(远程宿主的文件选择);提供时输入区显示 📎 按钮 */
  imagePicker?: () => Promise<PromptImage[]>;
}

export interface ChatPanelHandle {
  /** 补发队首一条:turn 结束但 turn-done 事件被错过(锁屏/断线)时的补偿路径 */
  flushQueue(): void;
  setSession(sid: string): Promise<void>;
  /** 新建空会话并绑定(悬浮窗「新建会话」按钮:立即创建,不做 loadSession 回放) */
  newSession(): Promise<void>;
  /** 宿主编辑预设模式后调用,重新拉取并刷新模式 chips */
  reloadModes(): Promise<void>;
  /** 设置输入框文本(远程宿主的语音转写等场景) */
  setInputText(text: string): void;
  /** 等价点击发送按钮(空文本+无附件不发送;streaming 中则入队) */
  sendNow(): void;
  /**
   * 宿主在容器从隐藏变为可见后调用:强制滚底(幂等)。
   * display:none 时 scrollHeight=0,加载期的 scrollToBottom 白滚,显示后停在顶部——
   * 修复「重开面板停在历史顶部」的滚动 bug。
   */
  notifyVisible(): void;
  destroy(): void;
}

/**
 * 可复用对话面板:消息列表、输入区、模式 chips、权限条、流式渲染、截图/粘贴。
 * 浮层 panel(sessions/vault/settings)与窗口控制由宿主负责;
 * 宿主通过 setSession/newSession 驱动会话切换,工厂经 onSwitchSession/onTitleChange 回告。
 */
export function createChatPanel(container: HTMLElement, opts: ChatPanelOpts): ChatPanelHandle {
  let destroyed = false;

  // ---------- dom ----------
  container.innerHTML = `
    <div class="kp-root">
      <div class="kp-messages"></div>
      <div class="kp-mode-bar">
        <div class="kp-perm-mode">
          <button class="kp-menu-btn kp-perm-mode-btn" data-mode="default">
            <span class="kp-perm-dot"></span><span class="kp-perm-mode-name">常规</span>
          </button>
        </div>
        <div class="kp-preset-mode">
          <button class="kp-menu-btn kp-preset-btn">💬 对话</button>
        </div>
        <div class="kp-model-mode">
          <button class="kp-menu-btn kp-model-btn">模型</button>
        </div>
        <div class="kp-mode-spacer"></div>
      </div>
      <div class="kp-attach-preview hidden">
        <div class="kp-attach-list"></div>
      </div>
      <div class="kp-queue-bar hidden"></div>
      <div class="kp-quote-preview hidden">
        <div class="kp-quote-text"></div>
        <button class="kp-quote-remove">×</button>
      </div>
      <div class="kp-mention-row hidden"></div>
      <div class="kp-mention-picker hidden"></div>
      <div class="kp-input-area">
        <div class="kp-input-shell">
          <button class="kp-btn-capture icon-btn" title="截图">
            <svg viewBox="0 0 24 24"><path d="M7 3v12a2 2 0 0 0 2 2h12"/><path d="M3 7h12a2 2 0 0 1 2 2v12"/></svg>
          </button>
          <button class="kp-btn-attach icon-btn hidden" title="添加图片">
            <svg viewBox="0 0 24 24"><path d="M21 11.5l-8.8 8.8a5.2 5.2 0 0 1-7.4-7.4l9-9a3.5 3.5 0 0 1 5 5l-9 9a1.7 1.7 0 0 1-2.5-2.5l8.2-8.2"/></svg>
          </button>
          <textarea class="kp-input" rows="1" placeholder="问点什么…"></textarea>
          <button class="kp-btn-stop hidden" title="停止">
            <svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none"/></svg>
          </button>
          <button class="kp-btn-send" title="发送">
            <svg viewBox="0 0 24 24"><path d="M21 3L10.5 13.5"/><path d="M21 3l-6.8 18-3.7-7.5L3 9.8z"/></svg>
          </button>
        </div>
      </div>
      <div class="kp-permission-bar hidden">
        <div class="kp-permission-text"></div>
        <div class="kp-perm-actions"></div>
      </div>
    </div>`;

  const root = container.querySelector('.kp-root') as HTMLElement;
  const $ = <T extends HTMLElement>(sel: string) => root.querySelector(sel) as T;
  const messagesEl = $('.kp-messages');
  const inputEl = $('.kp-input') as unknown as HTMLTextAreaElement;
  const sendBtn = $('.kp-btn-send') as unknown as HTMLButtonElement;
  const stopBtn = $('.kp-btn-stop') as unknown as HTMLButtonElement;

  // ---------- backend / host(可插拔;缺省 Electron 桌面端) ----------
  const backend: ChatBackend = opts.backend ?? createElectronBackend();
  const host: ChatHost = opts.host ?? (opts.backend ? {} : createElectronHost());

  // 截图按钮:宿主无 captureRegion 能力(如纯网页)时隐藏
  if (!host.captureRegion) $('.kp-btn-capture').classList.add('hidden');
  // 📎 图片选择按钮:宿主提供 imagePicker(远程文件选择)时显示
  if (opts.imagePicker) {
    const attachBtn = $('.kp-btn-attach') as unknown as HTMLButtonElement;
    attachBtn.classList.remove('hidden');
    attachBtn.onclick = async () => {
      const imgs = await opts.imagePicker!();
      for (const img of imgs) addAttach(img);
      inputEl.focus();
    };
  }

  // ---------- state ----------
  let currentSession: SessionMeta | null = null;
  let modes: PresetMode[] = [];
  let activeModeId: string | null = null;
  let pendingImages: PromptImage[] = []; // 待发送附件(上限 MAX_IMAGES)
  const MAX_IMAGES = 10;
  // 输入草稿按 session 绑定:切 session 时存旧的、恢复新的,防止带草稿误发到别的 session
  const drafts = new Map<string, { text: string; images: PromptImage[]; quote: string | null; mentions: MentionToken[] }>();
  let streaming = false;
  let currentAgentEl: HTMLElement | null = null;
  let currentAgentText = '';
  let currentThoughtBox: HTMLElement | null = null;
  let currentThoughtBody: HTMLElement | null = null;
  let pendingPermissionId: string | null = null;
  let loadingEl: HTMLElement | null = null;
  // 本面板刚发出的用户消息文本：主进程会把它以 kind:'user' 的 chunk 回投，
  // 匹配则跳过并清除标记，避免自己发的消息显示两遍
  let lastSentText: string | null = null;

  // ---------- scroll: stick to bottom unless the user scrolled up ----------
  let stickToBottom = true;
  messagesEl.addEventListener('scroll', () => {
    stickToBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 40;
  });

  function scrollToBottom(force = false) {
    if (force || stickToBottom) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
  }

  // links inside agent messages open in the system browser; images open the lightbox
  messagesEl.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest('a[data-link]');
    if (a) {
      e.preventDefault();
      const href = a.getAttribute('href');
      if (href) {
        // 宿主未提供 openExternal(纯网页)时回退浏览器默认行为
        if (host.openExternal) host.openExternal(href);
        else window.open(href, '_blank');
      }
      return;
    }
    const img = (e.target as HTMLElement).closest('img.md-img, img.msg-img') as HTMLImageElement | null;
    if (img?.src) {
      e.preventDefault();
      openLightbox(img.src);
    }
  });

  // ---------- lightbox(消息图片/附件缩略图共用;遮罩点击/Esc 关闭) ----------
  let lightboxEl: HTMLElement | null = null;

  function openLightbox(src: string) {
    closeLightbox();
    lightboxEl = document.createElement('div');
    lightboxEl.className = 'kp-lightbox';
    const img = document.createElement('img');
    img.src = src;
    const close = document.createElement('button');
    close.className = 'kp-lightbox-close';
    close.textContent = '×';
    close.title = '关闭';
    close.onclick = (e) => {
      e.stopPropagation();
      closeLightbox();
    };
    lightboxEl.append(img, close);
    lightboxEl.onclick = (e) => {
      if (e.target === lightboxEl) closeLightbox(); // 点遮罩关闭,点图片不关
    };
    document.body.appendChild(lightboxEl);
  }

  function closeLightbox() {
    lightboxEl?.remove();
    lightboxEl = null;
  }

  // ---------- context menu: copy / quote ----------
  let ctxMenu: HTMLElement | null = null;

  function closeCtxMenu() {
    // remove any stale menu (the host may have opened one too — only one lives at a time)
    document.querySelector('.kp-ctx-menu')?.remove();
    ctxMenu = null;
  }

  function messageText(el: Element): string {
    // thought box: quote/copy only the body, not the header
    const body = el.querySelector('.thought-body');
    const raw = ((body ?? el) as HTMLElement).innerText ?? '';
    return raw.trim();
  }

  messagesEl.addEventListener('contextmenu', (e) => {
    const target = (e.target as HTMLElement).closest('.msg, .thought-box');
    if (!target) return;
    // prefer the user's text selection inside this message; fall back to the whole message
    const sel = window.getSelection();
    let text = '';
    if (sel && !sel.isCollapsed && sel.anchorNode && target.contains(sel.anchorNode)) {
      text = sel.toString().trim();
    }
    if (!text) text = messageText(target);
    if (!text) return;
    e.preventDefault();
    closeCtxMenu();

    ctxMenu = document.createElement('div');
    ctxMenu.className = 'kp-ctx-menu';
    const copyBtn = document.createElement('button');
    copyBtn.textContent = '复制';
    copyBtn.onclick = async () => {
      await navigator.clipboard.writeText(text);
      closeCtxMenu();
    };
    const quoteBtn = document.createElement('button');
    quoteBtn.textContent = '引用提问';
    quoteBtn.onclick = () => {
      setQuote(text);
      sel?.removeAllRanges();
      inputEl.focus();
      closeCtxMenu();
    };
    ctxMenu.append(copyBtn, quoteBtn);
    document.body.appendChild(ctxMenu);

    // keep the menu inside the window
    const mw = ctxMenu.offsetWidth;
    const mh = ctxMenu.offsetHeight;
    ctxMenu.style.left = Math.min(e.clientX, window.innerWidth - mw - 8) + 'px';
    ctxMenu.style.top = Math.min(e.clientY, window.innerHeight - mh - 8) + 'px';
  });

  const onDocClick = (e: MouseEvent) => {
    if (ctxMenu && !ctxMenu.contains(e.target as Node)) closeCtxMenu();
    // 弹出菜单(权限/预设/模型):点击菜单/触发按钮以外的地方关闭
    const t = e.target as Node;
    if (popupMenuEl && !popupMenuEl.contains(t) && !(t instanceof HTMLElement && popupAnchor?.contains(t))) {
      closePopupMenu();
    }
    // mention picker:点击弹层/输入框以外区域关闭
    if (pickerOpen && !(t instanceof HTMLElement && (t.closest('.kp-mention-picker') || t === inputEl))) {
      closeMentionPicker();
    }
  };
  const onDocKeydown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      closeCtxMenu();
      closePopupMenu();
      closeLightbox();
    }
  };
  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onDocKeydown);

  function addMessage(role: 'user' | 'agent', content: string, images?: PromptImage[], quote?: string | null): HTMLElement {
    const el = document.createElement('div');
    el.className = `msg ${role}`;
    if (quote) {
      const q = document.createElement('div');
      q.className = 'msg-quote';
      q.textContent = quote;
      el.appendChild(q);
    }
    for (const image of images ?? []) {
      const img = document.createElement('img');
      img.className = 'msg-img';
      img.src = `data:${image.mimeType};base64,${image.data}`;
      el.appendChild(img);
    }
    const body = document.createElement('div');
    body.innerHTML = role === 'agent' ? mdToHtml(content) : escapeHtml(content).replace(/\n/g, '<br>');
    el.appendChild(body);
    messagesEl.appendChild(el);
    scrollToBottom();
    return el;
  }

  // ---------- streaming ----------
  function createThoughtBox() {
    const box = document.createElement('div');
    box.className = 'thought-box expanded';
    const header = document.createElement('div');
    header.className = 'thought-header';
    header.textContent = '💭 思考中…';
    header.onclick = () => box.classList.toggle('expanded');
    const body = document.createElement('div');
    body.className = 'thought-body';
    box.append(header, body);
    messagesEl.appendChild(box);
    currentThoughtBox = box;
    currentThoughtBody = body;
  }

  /** thinking finished (answer started or turn done): collapse the box */
  function finishThoughtBox() {
    if (!currentThoughtBox) return;
    currentThoughtBox.classList.remove('expanded');
    const header = currentThoughtBox.querySelector('.thought-header');
    if (header) header.textContent = '💭 思考过程';
  }

  function showLoading() {
    removeLoading();
    loadingEl = document.createElement('div');
    loadingEl.className = 'msg agent loading';
    loadingEl.innerHTML = '<span class="dot"></span><span class="dot"></span><span class="dot"></span>';
    messagesEl.appendChild(loadingEl);
    scrollToBottom();
  }

  function removeLoading() {
    loadingEl?.remove();
    loadingEl = null;
  }

  backend.onChunk((e) => {
    if (destroyed || !currentSession || e.sessionId !== currentSession.sessionId) return;
    removeLoading();
    if (e.kind === 'user') {
      // 其他界面发出的用户消息 → 渲染为用户气泡（本面板刚发的去重跳过）
      if (lastSentText !== null && e.text === lastSentText) {
        lastSentText = null;
        return;
      }
      addMessage('user', e.text);
      scrollToBottom();
      return;
    }
    if (e.kind === 'thought') {
      if (!currentThoughtBody) createThoughtBox();
      currentThoughtBody!.textContent += e.text;
    } else {
      if (!currentAgentEl) {
        currentAgentText = '';
        currentAgentEl = addMessage('agent', '');
      }
      currentAgentText += e.text;
      currentAgentEl.innerHTML = mdToHtml(currentAgentText);
      currentAgentEl.classList.add('cursor-blink');
      feedTtsStream(e.text);
    }
    scrollToBottom();
  });

  // ---------- tool call status: one rolling line ----------
  let toolLineEl: HTMLElement | null = null;
  const toolStates = new Map<string, { title: string; status: string }>();

  const STATUS_TEXT: Record<string, string> = {
    pending: '等待',
    in_progress: '进行中',
    completed: '完成',
    failed: '失败',
  };

  function renderToolLine() {
    if (!toolLineEl) {
      toolLineEl = document.createElement('div');
      toolLineEl.className = 'msg tool';
    }
    const all = [...toolStates.values()];
    const active = all.filter((t) => t.status === 'pending' || t.status === 'in_progress');
    const done = all.length - active.length;
    const latestTitled = [...toolStates.values()].reverse().find((t) => t.title);
    toolLineEl.textContent =
      active.length > 0
        ? `⚙ ${latestTitled?.title || '工具调用'} · ${active.length > 1 ? `${active.length} 项进行中` : (STATUS_TEXT[active[active.length - 1].status] ?? '进行中')}${done > 0 ? `（已完成 ${done} 项）` : ''}`
        : `⚙ 工具调用完成（${done} 项）`;
    messagesEl.appendChild(toolLineEl); // re-append keeps it at the bottom
    scrollToBottom();
  }

  backend.onToolCall((e) => {
    if (destroyed || !currentSession || e.sessionId !== currentSession.sessionId) return;
    removeLoading();
    const prev = toolStates.get(e.toolCallId) ?? { title: '', status: '' };
    if (e.title) prev.title = e.title;
    if (e.status) prev.status = e.status;
    toolStates.set(e.toolCallId, prev);
    renderToolLine();
  });

  // ---------- TTS 流式(统一切句器;有 host.ttsStream 时优先,否则回退整段 speakReply) ----------
  const ttsStreamer = new SentenceStream();
  let ttsStreamGate = false;
  let ttsStreamMainSkip = false;

  async function refreshTtsGate(): Promise<void> {
    ttsStreamGate = false;
    ttsStreamMainSkip = false;
    if (!host.getSettings) return;
    try {
      const st = await host.getSettings();
      ttsStreamGate = st.ttsEnabled !== false && st.ttsEnabledChat !== false;
      ttsStreamMainSkip = !!(st.mainSessionId && currentSession && st.mainSessionId === currentSession.sessionId);
    } catch {
      // 失败则不播报
    }
  }

  function feedTtsStream(chunk: string): void {
    if (!host.ttsStream || !ttsStreamGate || ttsStreamMainSkip) return;
    for (const s of ttsStreamer.push(chunk)) host.ttsStream.sentence(s);
  }

  function finishTtsStream(): void {
    if (!host.ttsStream || !ttsStreamGate || ttsStreamMainSkip) return;
    for (const s of ttsStreamer.flush()) host.ttsStream.sentence(s);
    host.ttsStream.end();
  }


  // ---------- TTS 播报（悬浮窗普通会话；主会话由 workbench voice.ts 统一播报） ----------
  async function speakReply(sessionId: string, text: string): Promise<void> {
    if (!text || !host.getSettings || !host.ttsSpeak) return; // 宿主无 TTS 能力则跳过
    try {
      const s = await host.getSettings();
      if (s.ttsEnabled === false || s.ttsEnabledChat === false) return;
      // 主会话不在这里播报，避免和 voice.ts 双重播报
      if (s.mainSessionId && sessionId === s.mainSessionId) return;
      const lang = /[一-鿿]/.test(text) ? 'zh' : 'en';
      await host.ttsSpeak(text, lang).catch(() => undefined);
    } catch {
      // 设置读取失败则不播报
    }
  }

  backend.onTurnDone((e) => {
    if (destroyed || !currentSession || e.sessionId !== currentSession.sessionId) return;
    if (directSendCancelPending) {
      directSendCancelPending = false;
      if (e.stopReason === 'cancelled') return; // 「直接发送」的 cancel:状态已被新一轮 doSend 接管,整条忽略
      // cancel 没产生 turn-done(turn 刚好自己结束):这是新一轮的正常结束,fall through 照常处理
    }
    removeLoading();
    finishThoughtBox();
    streaming = false;
    currentAgentEl?.classList.remove('cursor-blink');
    currentAgentEl = null;
    currentThoughtBox = null;
    currentThoughtBody = null;
    host.setBallState?.('idle');
    updateSendBtn();
    // TTS:流式已逐句播报,flush 尾句收尾;无 ttsStream 的主机回退整段播报
    const replyText = currentAgentText.trim();
    currentAgentText = '';
    if (host.ttsStream) {
      void refreshTtsGate().then(() => finishTtsStream());
    } else {
      void speakReply(e.sessionId, replyText);
    }
    // update session title from first user message
    const firstUser = messagesEl.querySelector('.msg.user div');
    if (currentSession && !currentSession.title && firstUser?.textContent) {
      currentSession.title = firstUser.textContent.slice(0, 30);
      opts.onTitleChange?.(currentSession.title);
    }
    // auto-send the next queued message (unless the turn was stopped manually)
    const queue = currentQueue();
    if (e.stopReason !== 'cancelled' && queue.length > 0) {
      const next = queue.shift()!;
      renderQueueBar();
      void doSend(next);
    }
  });

  // ---------- permission ----------
  // 只响应当前 session 的权限请求(channel 页多 panel 并存时互不串扰;悬浮窗单 panel 不受影响)
  backend.onPermission((e) => {
    if (destroyed) return;
    const sid = currentSession?.sessionId ?? opts.getSessionId();
    if (e.sessionId && sid && e.sessionId !== sid) return;
    pendingPermissionId = e.requestId;
    const actions = $('.kp-perm-actions');
    actions.innerHTML = '';
    const mkBtn = (text: string, cls: string, onclick: () => void) => {
      const btn = document.createElement('button');
      btn.className = cls;
      btn.textContent = text;
      btn.onclick = onclick;
      return btn;
    };
    if (e.options && e.options.length > 0) {
      // 多选项问题(AskUserQuestion):description 是 JSON 放不下,截断展示,选项渲染为按钮
      const desc = e.description.length > 200 ? e.description.slice(0, 200) + '…' : e.description;
      $('.kp-permission-text').textContent = `${e.title}${desc ? '：' + desc : ''}`;
      for (const opt of e.options) {
        const cls = opt.kind.toLowerCase().includes('reject') ? 'btn-danger' : 'btn-ghost';
        actions.appendChild(mkBtn(opt.name, cls, () => resolvePermission(true, false, opt.optionId)));
      }
    } else {
      // 标准工具权限:允许 / 本会话允许 / 拒绝(原有路径零变化)
      $('.kp-permission-text').textContent = `${e.title}${e.description ? '：' + e.description : ''}`;
      actions.append(
        mkBtn('允许', 'btn-primary', () => resolvePermission(true, false)),
        mkBtn('本会话允许', 'btn-ghost', () => resolvePermission(true, true)),
        mkBtn('拒绝', 'btn-danger', () => resolvePermission(false, false)),
      );
    }
    $('.kp-permission-bar').classList.remove('hidden');
  });

  function resolvePermission(approved: boolean, remember: boolean, optionId?: string) {
    if (!pendingPermissionId) return;
    backend.respondPermission(pendingPermissionId, approved, remember, currentSession?.sessionId ?? '', optionId);
    pendingPermissionId = null;
    $('.kp-permission-bar').classList.add('hidden');
  }

  // ---------- send / stop / queue ----------
  async function ensureSession(): Promise<SessionMeta> {
    if (currentSession) return currentSession;
    // 宿主已绑定会话(如 channel 页选中后)但本面板尚未加载 → 先加载
    const bound = opts.getSessionId();
    if (bound) {
      await setSession(bound);
      if (currentSession) return currentSession;
    }
    currentSession = (await backend.newSession()) as SessionMeta;
    opts.onSwitchSession?.(currentSession.sessionId);
    void refreshPermMode();
    void refreshModel();
    void refreshThinking();
    return currentSession;
  }

  interface QueuedMessage {
    text: string;
    images: PromptImage[];
    quote: string | null;
    mentions: MentionToken[];
  }
  // 按 sessionId 分队列:切 session 不串台,队列条只显示当前 session 的队列
  const queues = new Map<string, QueuedMessage[]>();
  function currentQueue(): QueuedMessage[] {
    const sid = boundSid();
    if (!sid) return [];
    let q = queues.get(sid);
    if (!q) {
      q = [];
      queues.set(sid, q);
    }
    return q;
  }
  // 「直接发送」置位:它触发的 cancel 会产生 turn-done(cancelled),
  // 该事件到来时状态已被新一轮 doSend 接管,整条忽略(不重置 streaming/不续发)
  let directSendCancelPending = false;

  const SEND_SVG = '<svg viewBox="0 0 24 24"><path d="M21 3L10.5 13.5"/><path d="M21 3l-6.8 18-3.7-7.5L3 9.8z"/></svg>';
  const MIC_SVG = '<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5v3.5"/></svg>';

  // ---------- 语音输入(Web Speech API;实时稿进状态条,定稿直接写进输入框) ----------
  // 轻量结构类型:lib.dom 不含 Web Speech API 类型
  interface SpeechRecognitionLike {
    lang: string;
    continuous: boolean;
    interimResults: boolean;
    onresult: ((e: any) => void) | null;
    onerror: ((e: any) => void) | null;
    onend: (() => void) | null;
    start(): void;
    stop(): void;
  }
  const SpeechRecognitionCtor =
    ((window as any).webkitSpeechRecognition ?? (window as any).SpeechRecognition) as
      | (new () => SpeechRecognitionLike)
      | undefined;
  // 非安全上下文(部分 http 远程页)或 API 缺失时:语音键不出现,回退纯文本输入
  const speechAvailable = !!SpeechRecognitionCtor && window.isSecureContext;

  let listening = false;
  let recognizer: SpeechRecognitionLike | null = null;
  let voiceBaseText = ''; // 开始识别前输入框已有文本(快照)
  let voiceFinalText = ''; // 累计 isFinal 的定稿
  let voiceInterimText = ''; // 当前非 final 尾段(实时稿)

  /** base + final + interim 合并写入输入框,光标置末尾 */
  function writeVoiceValue() {
    inputEl.value = voiceBaseText + voiceFinalText + voiceInterimText;
    autoGrow();
    inputEl.selectionStart = inputEl.selectionEnd = inputEl.value.length;
  }

  function startVoice() {
    if (!speechAvailable || listening) return;
    listening = true;
    voiceBaseText = inputEl.value; // 快照:识别期间只保护 base 之前的内容
    voiceFinalText = '';
    voiceInterimText = '';
    recognizer = new SpeechRecognitionCtor!();
    recognizer.lang = 'zh-CN';
    recognizer.continuous = true;
    recognizer.interimResults = true;
    recognizer.onresult = (e: any) => {
      if (!listening) return;
      let interim = '';
      for (let i = e.resultIndex as number; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) voiceFinalText += res[0].transcript as string;
        else interim += res[0].transcript as string;
      }
      voiceInterimText = interim;
      // 实时稿直接进输入框:整段重写尾部,下一帧覆盖刷新,无追加累积错误
      writeVoiceValue();
      updateSendBtn(); // 有定稿后空态→发送键切换
    };
    recognizer.onerror = () => stopVoice();
    recognizer.onend = () => stopVoice(); // 服务自行断流/stop() 都走这里(幂等)
    try {
      recognizer.start();
    } catch {
      stopVoice();
      return;
    }
    updateSendBtn();
  }

  /**
   * 停止识别。默认把输入框收敛为 base+final(去掉 interim 尾段);
   * keepValue(识别中用户手动打字触发自动停止)时保留输入框现状——
   * 用户刚打的内容已被 TA 自己"确认",不回滚。
   */
  function stopVoice(opts?: { keepValue?: boolean }) {
    listening = false;
    try {
      recognizer?.stop();
    } catch {
      // 已停止
    }
    recognizer = null;
    if (!opts?.keepValue) {
      // 停止时把剩余实时稿也转正——只停录音,不删用户刚说的内容
      voiceFinalText += voiceInterimText;
      voiceInterimText = '';
      writeVoiceValue(); // = baseText + finalText(含原实时稿)
    }
    updateSendBtn();
    inputEl.focus();
  }

  function updateSendBtn() {
    // 发送键恒为「发送」(streaming 时点击 = 排队,send() 内部处理);
    // 停止收进独立小按钮,仅 streaming 时显示;
    // 空输入且支持语音时发送键变为语音键;识别中变为「停止识别」
    stopBtn.classList.toggle('hidden', !streaming);
    const emptyInput = inputEl.value.trim() === '' && pendingImages.length === 0;
    if (listening) {
      sendBtn.innerHTML = MIC_SVG;
      sendBtn.title = '停止识别';
      sendBtn.classList.add('recording');
      sendBtn.classList.remove('streaming');
    } else if (streaming) {
      sendBtn.innerHTML = SEND_SVG;
      sendBtn.title = '排队发送';
      sendBtn.classList.add('streaming');
      sendBtn.classList.remove('recording');
    } else if (emptyInput && speechAvailable) {
      sendBtn.innerHTML = MIC_SVG;
      sendBtn.title = '语音输入';
      sendBtn.classList.remove('streaming', 'recording');
    } else {
      sendBtn.innerHTML = SEND_SVG;
      sendBtn.title = '发送';
      sendBtn.classList.remove('streaming', 'recording');
    }
    inputEl.placeholder = streaming ? '回复中… 可直接排队发送' : '问点什么…';
  }

  /** 补发队首一条:turn 结束但 turn-done 事件被错过(锁屏/断线)时的补偿路径,catchup 调用 */
  function flushQueue(): void {
    const queue = currentQueue();
    if (queue.length === 0) return;
    const next = queue.shift()!;
    renderQueueBar();
    void doSend(next);
  }

  function renderQueueBar() {
    const bar = $('.kp-queue-bar');
    const queue = currentQueue();
    bar.innerHTML = '';
    bar.classList.toggle('hidden', queue.length === 0);
    queue.forEach((q, i) => {
      const item = document.createElement('div');
      item.className = 'queue-item';
      const label = document.createElement('span');
      label.className = 'q-label';
      label.textContent = q.text || (q.images.length > 0 ? (q.images.length > 1 ? `[图片×${q.images.length}]` : '[图片]') : '[引用]');
      const actions = document.createElement('span');
      actions.className = 'q-actions';
      const edit = document.createElement('button');
      edit.textContent = '✎';
      edit.title = '编辑(填回输入框)';
      edit.onclick = () => {
        queue.splice(i, 1);
        inputEl.value = q.text;
        autoGrow();
        if (q.images.length > 0) {
          pendingImages = [...q.images]; // 恢复整个附件数组
          renderAttach();
        }
        if (q.quote) setQuote(q.quote);
        if (q.mentions.length > 0) {
          mentions = [...q.mentions]; // 恢复 mention chips(grant 已在主进程,无需重登)
          renderMentionChips();
        }
        renderQueueBar();
        inputEl.focus();
      };
      const sendNow = document.createElement('button');
      sendNow.textContent = '▶';
      sendNow.title = '直接发送(停止当前回复)';
      sendNow.onclick = () => {
        queue.splice(i, 1);
        renderQueueBar();
        void sendNowDirect(q);
      };
      const rm = document.createElement('button');
      rm.textContent = '×';
      rm.title = '移出队列';
      rm.onclick = () => {
        queue.splice(i, 1);
        renderQueueBar();
      };
      actions.append(edit, sendNow, rm);
      item.append(label, actions);
      bar.appendChild(item);
    });
  }

  /** 直接发送:停掉当前 turn(其 turn-done(cancelled) 由 directSendCancelPending 吞掉)并立即发该条 */
  async function sendNowDirect(msg: QueuedMessage): Promise<void> {
    if (streaming && currentSession) {
      directSendCancelPending = true; // 先置位再 cancel,防 turn-done 抢先到达
      try {
        await backend.cancel(currentSession.sessionId);
      } catch {
        // 取消失效(turn 可能刚好结束)也继续发;flag 由下一个 turn-done 清掉
      }
    }
    await doSend(msg);
  }

  async function doSend(msg: QueuedMessage) {
    const session = await ensureSession();
    host.ttsStop?.(); // 发送新消息打断上一轮播报(barge-in)
    host.ttsStream?.begin();
    void refreshTtsGate();
    ttsStreamer.flush(); // 丢弃上轮残余
    addMessage('user', msg.text, msg.images, msg.quote);
    lastSentText = msg.text; // 主进程回投的 kind:'user' chunk 据此去重
    scrollToBottom(true); // user's own message always snaps to bottom
    streaming = true;
    updateSendBtn();
    currentAgentEl = null;
    finishThoughtBox();
    currentThoughtBox = null;
    currentThoughtBody = null;
    toolStates.clear();
    toolLineEl = null;
    host.setBallState?.('thinking');
    showLoading();
    const promptText = msg.quote ? `> ${msg.quote.split('\n').join('\n> ')}\n\n${msg.text}` : msg.text;
    // 幂等补登记:@ 时面板可能尚无 session(首发),选定时的 grant 会落空,发送时对实际 session 补齐
    for (const m of msg.mentions) {
      void backend.mentionGrant(session.sessionId, m, 'grant').catch(() => undefined);
    }
    try {
      await backend.prompt(
        session.sessionId,
        promptText,
        activeModeId,
        msg.images.length > 0 ? msg.images : null,
        msg.mentions.length > 0 ? msg.mentions : null,
      );
    } catch (err) {
      removeLoading();
      lastSentText = null; // 发送失败没有回投，清掉去重标记
      addMessage('agent', `⚠ 出错了：${String(err)}`);
      streaming = false;
      updateSendBtn();
      host.setBallState?.('idle');
    }
  }

  function send() {
    const text = inputEl.value.trim();
    if (!text && pendingImages.length === 0 && mentions.length === 0) return;
    const msg: QueuedMessage = { text, images: [...pendingImages], quote: pendingQuote, mentions: [...mentions] };
    inputEl.value = '';
    autoGrow();
    updateSendBtn(); // 清空后空态恢复语音键
    clearAttach();
    clearQuote();
    mentions = []; // 发送成功后清空 chip 行(grant 已在主进程注册,与消息生命周期一致)
    renderMentionChips();
    closeMentionPicker();
    if (streaming) {
      currentQueue().push(msg);
      renderQueueBar();
      return;
    }
    void doSend(msg);
  }

  function stopStreaming() {
    if (currentSession) void backend.cancel(currentSession.sessionId);
  }

  sendBtn.onclick = () => {
    if (listening) {
      stopVoice();
      return;
    }
    const emptyInput = inputEl.value.trim() === '' && pendingImages.length === 0;
    if (!streaming && emptyInput && speechAvailable) {
      startVoice();
      return;
    }
    send();
  };
  stopBtn.onclick = () => stopStreaming();
  inputEl.addEventListener('keydown', (e) => {
    // mention picker 打开时:↑↓ 移动、Enter/Tab 选定、Esc 关闭(均不触发发送)
    if (pickerOpen) {
      if (e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) {
        e.preventDefault();
        movePicker(1);
        return;
      }
      if (e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) {
        e.preventDefault();
        movePicker(-1);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        activatePickerEntry(pickerEntries[pickerActiveIdx]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        // 第二级(无搜索词)Esc 先返回项目列表,否则关闭 picker
        if (pickerLevel === 'sessions' && !pickerQuery.trim()) backToProjects();
        else closeMentionPicker();
        return;
      }
      if (e.key === 'ArrowLeft' && pickerLevel === 'sessions' && !pickerQuery.trim()) {
        e.preventDefault();
        backToProjects();
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!streaming) send();
      else if (inputEl.value.trim() || pendingImages.length > 0) send();
    }
  });

  function autoGrow() {
    inputEl.style.height = 'auto';
    inputEl.style.height = Math.min(inputEl.scrollHeight, 96) + 'px';
  }
  inputEl.addEventListener('input', () => {
    if (listening) {
      // 识别中手动打字:继续渲染会覆盖用户刚打的内容 → 自动停止识别,
      // 保留输入框现状;再按语音键会以新 baseText 重新识别
      stopVoice({ keepValue: true });
    }
    autoGrow();
    updateSendBtn(); // 空↔有字 切换语音键/发送键
    updateMentionTrigger(); // @ 触发 mention picker
  });

  // ---------- @ mention(design/design-at-mention.md):picker + chip 行 + 授权 ----------
  // chip 行悬浮在输入区上方(与 quote/attach 卡同范式),textarea 文本保持干净;
  // 注入文本与 fs 授权由主进程处理,渲染层只传 MentionToken。
  type MentionItem = MentionGroup['sessions'][number];
  let mentions: MentionToken[] = [];
  let mentionGroups: MentionGroup[] | null = null;
  let mentionFetchedAt = 0;
  const MENTION_CACHE_MS = 30_000; // 缓存 30s,过期打开时后台刷新
  let pickerOpen = false;
  let pickerQuery = '';
  // 两级钻取层级:无搜索词时 projects(项目列表)→ sessions(项目内);有词时全局拍平
  type PickerEntry =
    | { kind: 'back' }
    | { kind: 'project'; group: MentionGroup }
    | { kind: 'session'; item: MentionItem; project: string };
  let pickerLevel: 'projects' | 'sessions' = 'projects';
  let pickerProject: MentionGroup | null = null;
  let pickerEntries: PickerEntry[] = [];
  let pickerActiveIdx = 0;

  function ensureMentionData(): void {
    const now = Date.now();
    if (mentionGroups && now - mentionFetchedAt <= MENTION_CACHE_MS) return;
    mentionFetchedAt = now;
    void backend
      .mentionScan()
      .then((groups) => {
        mentionGroups = groups;
        if (pickerOpen) renderMentionPicker();
      })
      .catch(() => {
        mentionFetchedAt = 0; // 失败下次重试,保留旧缓存
      });
  }

  function shortCwd(cwd: string): string {
    const parts = cwd.split('/').filter(Boolean);
    return parts.length <= 2 ? cwd : '…/' + parts.slice(-2).join('/');
  }

  function relTime(ts: number): string {
    const m = Math.floor((Date.now() - ts) / 60000);
    if (m < 1) return '刚刚';
    if (m < 60) return `${m} 分钟前`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} 小时前`;
    return `${Math.floor(h / 24)} 天前`;
  }

  function buildSessionRow(item: MentionItem, metaText: string): HTMLElement {
    const row = document.createElement('div');
    row.className = 'kp-mention-item';
    const title = document.createElement('span');
    title.className = 'kp-mention-title';
    title.textContent = item.title || '未命名会话';
    const meta = document.createElement('span');
    meta.className = 'kp-mention-meta';
    meta.textContent = metaText;
    row.append(title, meta);
    // mousedown + preventDefault:抢在 textarea blur 前完成选定,保住光标
    row.onmousedown = (e) => {
      e.preventDefault();
      pickMention(item);
    };
    return row;
  }

  function renderMentionPicker(): void {
    const el = $('.kp-mention-picker');
    el.innerHTML = '';
    pickerEntries = [];
    if (!mentionGroups) {
      el.innerHTML = '<div class="kp-mention-empty">加载中…</div>';
      return;
    }
    const q = pickerQuery.trim().toLowerCase();
    if (q) {
      // 有搜索词:跨项目拍平过滤(title/cwd/项目名),行内小字带项目名
      const rows: { item: MentionItem; project: string }[] = [];
      for (const g of mentionGroups) {
        for (const item of g.sessions) {
          if (
            item.title.toLowerCase().includes(q) ||
            item.cwd.toLowerCase().includes(q) ||
            g.project.toLowerCase().includes(q)
          ) {
            rows.push({ item, project: g.project });
          }
        }
      }
      rows.sort((a, b) => b.item.updatedAt - a.item.updatedAt);
      if (rows.length === 0) {
        el.innerHTML = '<div class="kp-mention-empty">没有匹配的 session</div>';
        return;
      }
      for (const r of rows) {
        pickerEntries.push({ kind: 'session', item: r.item, project: r.project });
        el.appendChild(buildSessionRow(r.item, `${r.project} · ${shortCwd(r.item.cwd)} · ${relTime(r.item.updatedAt)}`));
      }
    } else if (pickerLevel === 'sessions' && pickerProject) {
      // 第二级:项目内 session(updatedAt 倒序),顶部「‹ 返回」
      pickerEntries.push({ kind: 'back' });
      const back = document.createElement('div');
      back.className = 'kp-mention-item kp-mention-back';
      back.textContent = '‹ 返回';
      back.onmousedown = (e) => {
        e.preventDefault();
        backToProjects();
      };
      el.appendChild(back);
      const header = document.createElement('div');
      header.className = 'kp-mention-group';
      header.textContent = `${pickerProject.project} · ${pickerProject.sessions.length}`;
      el.appendChild(header);
      const sessions = [...pickerProject.sessions].sort((a, b) => b.updatedAt - a.updatedAt);
      for (const item of sessions) {
        pickerEntries.push({ kind: 'session', item, project: pickerProject.project });
        el.appendChild(buildSessionRow(item, `${shortCwd(item.cwd)} · ${relTime(item.updatedAt)}`));
      }
    } else {
      // 第一级:项目列表(按项目内最近活跃排序)
      const groups = [...mentionGroups]
        .map((g) => ({ ...g, latest: Math.max(0, ...g.sessions.map((x) => x.updatedAt)) }))
        .sort((a, b) => b.latest - a.latest);
      if (groups.length === 0) {
        el.innerHTML = '<div class="kp-mention-empty">没有可 @ 的 session</div>';
        return;
      }
      for (const g of groups) {
        pickerEntries.push({ kind: 'project', group: g });
        const row = document.createElement('div');
        row.className = 'kp-mention-item';
        const title = document.createElement('span');
        title.className = 'kp-mention-title';
        title.textContent = `${g.project} · ${g.sessions.length}`;
        const chevron = document.createElement('span');
        chevron.className = 'kp-mention-meta';
        chevron.textContent = '›';
        row.append(title, chevron);
        row.onmousedown = (e) => {
          e.preventDefault();
          drillIntoProject(g);
        };
        el.appendChild(row);
      }
    }
    pickerActiveIdx = Math.max(0, Math.min(pickerActiveIdx, pickerEntries.length - 1));
    highlightPicker();
  }

  function highlightPicker(): void {
    const rows = $('.kp-mention-picker').querySelectorAll<HTMLElement>('.kp-mention-item');
    rows.forEach((r, i) => r.classList.toggle('active', i === pickerActiveIdx));
    rows[pickerActiveIdx]?.scrollIntoView({ block: 'nearest' });
  }

  function movePicker(delta: number): void {
    if (pickerEntries.length === 0) return;
    pickerActiveIdx = (pickerActiveIdx + delta + pickerEntries.length) % pickerEntries.length;
    highlightPicker();
  }

  function drillIntoProject(group: MentionGroup): void {
    pickerLevel = 'sessions';
    pickerProject = group;
    pickerQuery = ''; // 进入第二级清空搜索词(无词才钻取)
    pickerActiveIdx = 0;
    renderMentionPicker();
    inputEl.focus();
  }

  function backToProjects(): void {
    pickerLevel = 'projects';
    pickerProject = null;
    pickerActiveIdx = 0;
    renderMentionPicker();
    inputEl.focus();
  }

  /** Enter 激活当前项:back=返回,project=钻取,session=选定 */
  function activatePickerEntry(entry: PickerEntry | undefined): void {
    if (!entry) return;
    if (entry.kind === 'back') backToProjects();
    else if (entry.kind === 'project') drillIntoProject(entry.group);
    else pickMention(entry.item);
  }

  function openMentionPicker(query: string): void {
    if (!pickerOpen) {
      pickerOpen = true;
      pickerActiveIdx = 0;
      pickerLevel = 'projects'; // 重新打开回到第一级
      pickerProject = null;
    }
    pickerQuery = query;
    ensureMentionData();
    renderMentionPicker();
    $('.kp-mention-picker').classList.remove('hidden');
  }

  function closeMentionPicker(): void {
    pickerOpen = false;
    pickerLevel = 'projects'; // 关闭后重置层级
    pickerProject = null;
    $('.kp-mention-picker').classList.add('hidden');
  }

  /** input 事件驱动:光标前文本匹配 /(^|\s)@([^\s@]*)$/ 时打开/过滤 picker */
  function updateMentionTrigger(): void {
    const pos = inputEl.selectionStart ?? inputEl.value.length;
    const upto = inputEl.value.slice(0, pos);
    const m = upto.match(/(^|\s)@([^\s@]*)$/);
    if (m) openMentionPicker(m[2]);
    else closeMentionPicker();
  }

  function pickMention(item: MentionItem): void {
    // 去掉输入框里的触发文本(@query,保留前导空白),textarea 保持干净
    const pos = inputEl.selectionStart ?? inputEl.value.length;
    const upto = inputEl.value.slice(0, pos);
    const trigger = upto.match(/(^|\s)@([^\s@]*)$/);
    if (trigger) {
      const cut = trigger[2].length + 1; // '@' + query
      inputEl.value = upto.slice(0, upto.length - cut) + inputEl.value.slice(pos);
      inputEl.selectionStart = inputEl.selectionEnd = upto.length - cut;
      autoGrow();
    }
    closeMentionPicker();
    const token: MentionToken = { sid: item.sid, title: item.title || '未命名会话', cwd: item.cwd };
    if (!mentions.some((x) => x.sid === token.sid)) {
      mentions.push(token);
      renderMentionChips();
      const sid = boundSid();
      if (sid) void backend.mentionGrant(sid, token, 'grant').catch(() => undefined);
    }
    updateSendBtn();
    inputEl.focus();
  }

  function removeMention(sid: string): void {
    const idx = mentions.findIndex((m) => m.sid === sid);
    if (idx < 0) return;
    const [m] = mentions.splice(idx, 1);
    renderMentionChips();
    const cur = boundSid();
    if (cur) void backend.mentionGrant(cur, m, 'revoke').catch(() => undefined);
  }

  function renderMentionChips(): void {
    const row = $('.kp-mention-row');
    row.innerHTML = '';
    row.classList.toggle('hidden', mentions.length === 0);
    for (const m of mentions) {
      const chip = document.createElement('span');
      chip.className = 'kp-mention-chip';
      chip.title = `${m.title}\n已授权访问 ${m.cwd}`;
      const label = document.createElement('span');
      label.className = 'kp-mention-chip-label';
      label.textContent = m.title;
      const badge = document.createElement('span');
      badge.className = 'kp-mention-chip-grant';
      badge.textContent = '已授权目录';
      const rm = document.createElement('button');
      rm.textContent = '×';
      rm.title = '移除并撤销授权';
      rm.onclick = () => removeMention(m.sid);
      chip.append(label, badge, rm);
      row.appendChild(chip);
    }
  }

  // ---------- capture / attach (多图,上限 MAX_IMAGES) ----------
  function renderAttach() {
    const list = $('.kp-attach-list');
    list.innerHTML = '';
    $('.kp-attach-preview').classList.toggle('hidden', pendingImages.length === 0);
    pendingImages.forEach((img, i) => {
      const item = document.createElement('div');
      item.className = 'kp-attach-item';
      const el = document.createElement('img');
      el.src = `data:${img.mimeType};base64,${img.data}`;
      el.alt = 'screenshot';
      el.onclick = () => openLightbox(el.src); // 缩略图点击看大图(× 按钮是独立元素,不触发)
      const rm = document.createElement('button');
      rm.className = 'kp-attach-remove';
      rm.textContent = '×';
      rm.title = '移除';
      rm.onclick = () => {
        pendingImages.splice(i, 1);
        renderAttach();
      };
      item.append(el, rm);
      list.appendChild(item);
    });
  }

  /** 追加一张附件;到上限轻提示并忽略 */
  function addAttach(img: PromptImage) {
    if (pendingImages.length >= MAX_IMAGES) {
      flashNotice(`最多添加 ${MAX_IMAGES} 张图片`);
      return;
    }
    pendingImages.push(img);
    renderAttach();
  }

  function clearAttach() {
    pendingImages = [];
    renderAttach();
  }

  /** 轻提示(附件超限等):输入区上方短暂浮出,自动消失 */
  let flashEl: HTMLElement | null = null;
  let flashTimer: number | undefined;
  function flashNotice(text: string) {
    flashEl?.remove();
    flashEl = document.createElement('div');
    flashEl.className = 'kp-flash';
    flashEl.textContent = text;
    root.appendChild(flashEl);
    window.clearTimeout(flashTimer);
    flashTimer = window.setTimeout(() => {
      flashEl?.remove();
      flashEl = null;
    }, 1600);
  }

  // ---------- quote (hangs above the input like the attach card) ----------
  let pendingQuote: string | null = null;
  function setQuote(text: string) {
    pendingQuote = text;
    $('.kp-quote-text').textContent = text;
    $('.kp-quote-preview').classList.remove('hidden');
  }
  function clearQuote() {
    pendingQuote = null;
    $('.kp-quote-preview').classList.add('hidden');
  }
  ($('.kp-quote-remove') as unknown as HTMLButtonElement).onclick = clearQuote;
  // 截图按钮:宿主提供 captureRegion(桌面)时才接线(无能力时按钮已隐藏)
  if (host.captureRegion) {
    ($('.kp-btn-capture') as unknown as HTMLButtonElement).onclick = async () => {
      const img = await host.captureRegion!();
      if (img) addAttach(img);
    };
  }
  // 系统级截图粘贴事件(桌面专属;网页走下方 document paste)
  host.onImagePasted?.((img) => {
    if (destroyed) return;
    addAttach(img); // 截图工具路径:追加,不替换
    inputEl.focus();
  });

  // paste images straight from the clipboard (e.g. screenshots from other apps)
  // 一次粘贴事件里的多个 image item 全部加入(到上限为止)
  const onDocPaste = (e: ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of items) {
      if (!item.type.startsWith('image/')) continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (files.length === 0) return;
    e.preventDefault();
    for (const file of files) {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = reader.result as string;
        const comma = dataUrl.indexOf(',');
        const mimeType = dataUrl.slice(5, dataUrl.indexOf(';')) || 'image/png';
        addAttach({ data: dataUrl.slice(comma + 1), mimeType });
        inputEl.focus();
      };
      reader.readAsDataURL(file);
    }
  };
  document.addEventListener('paste', onDocPaste);

  // ---------- 通用弹出菜单(向上展开;菜单外点击/Esc 关闭;同时只开一个) ----------
  interface PopupItem {
    id: string;
    label: string;
    dot?: boolean; // 色点(权限模式用,颜色按 data-mode 走 CSS)
    title?: string;
    header?: boolean; // 分组标题(不可点;含 header/sep 时菜单竖排)
    sep?: boolean; // 分隔线(不可点)
    active?: boolean; // 当前项高亮
    onPick?: (id: string) => void; // 覆盖菜单级 onPick(分段菜单各段独立处理)
  }
  let popupMenuEl: HTMLElement | null = null;
  let popupAnchor: HTMLElement | null = null;

  function closePopupMenu() {
    popupMenuEl?.remove();
    popupMenuEl = null;
    popupAnchor = null;
  }

  function togglePopupMenu(
    anchorWrap: HTMLElement,
    anchorBtn: HTMLElement,
    items: PopupItem[],
    onPick?: (id: string) => void,
  ) {
    if (popupMenuEl) {
      const same = popupAnchor === anchorBtn;
      closePopupMenu();
      if (same) return; // 点同一按钮 = 收起
    }
    popupMenuEl = document.createElement('div');
    popupMenuEl.className = 'kp-popup-menu';
    if (items.some((i) => i.header || i.sep)) popupMenuEl.classList.add('col'); // 分段菜单竖排
    for (const item of items) {
      if (item.sep) {
        const sep = document.createElement('div');
        sep.className = 'kp-popup-sep';
        popupMenuEl.appendChild(sep);
        continue;
      }
      if (item.header) {
        const h = document.createElement('div');
        h.className = 'kp-popup-header';
        h.textContent = item.label;
        popupMenuEl.appendChild(h);
        continue;
      }
      const el = document.createElement('button');
      el.className = 'kp-popup-item' + (item.active ? ' active' : '');
      el.dataset.mode = item.id;
      if (item.title) el.title = item.title;
      if (item.dot) {
        const d = document.createElement('span');
        d.className = 'kp-perm-dot';
        el.appendChild(d);
      }
      const name = document.createElement('span');
      name.textContent = item.label;
      el.appendChild(name);
      el.onclick = () => {
        closePopupMenu();
        (item.onPick ?? onPick)?.(item.id);
      };
      popupMenuEl.appendChild(el);
    }
    anchorWrap.appendChild(popupMenuEl);
    popupAnchor = anchorBtn;
    // 方向:默认向上展开;锚点上方空间不足(视口边缘检测)时改为向下
    const above = anchorWrap.getBoundingClientRect().top;
    popupMenuEl.classList.toggle('below', above < popupMenuEl.offsetHeight + 8);
  }

  /** 菜单开着且属于该按钮时同步高亮(activeIds = 各分段当前项 id 集合) */
  function syncPopupMenu(anchorBtn: HTMLElement, activeIds: (string | null)[]) {
    if (!popupMenuEl || popupAnchor !== anchorBtn) return;
    for (const item of popupMenuEl.querySelectorAll<HTMLElement>('.kp-popup-item')) {
      item.classList.toggle('active', activeIds.includes(item.dataset.mode ?? null));
    }
  }

  // ---------- 提示词预设(收拢为菜单按钮;激活行为与旧 chips 一致) ----------
  const presetWrap = $('.kp-preset-mode');
  const presetBtn = $('.kp-preset-btn') as unknown as HTMLButtonElement;

  function activePresetLabel(): string {
    if (activeModeId === null) return '💬 对话';
    const m = modes.find((m) => m.id === activeModeId);
    return m ? `${m.icon} ${m.name}` : '💬 对话';
  }

  function renderPresetBtn() {
    presetBtn.textContent = activePresetLabel();
    presetBtn.title = '提示词预设';
    syncPopupMenu(presetBtn, [activeModeId ?? '']);
  }

  presetBtn.onclick = () => {
    void (async () => {
      try {
        await reloadModes(); // 打开前拉最新列表(别用 init 快照;悬浮窗设置页/channel 外的改动也要能体现)
      } catch {
        /* 拉取失败则用现有快照 */
      }
      const items: PopupItem[] = [
        { id: '', label: '💬 对话', active: activeModeId === null },
        ...modes.map((m) => ({ id: m.id, label: `${m.icon} ${m.name}`, active: activeModeId === m.id })),
      ];
      togglePopupMenu(presetWrap, presetBtn, items, (id) => {
        activeModeId = id || null;
        renderPresetBtn();
        inputEl.focus();
      });
    })();
  };

  async function reloadModes(): Promise<void> {
    try {
      modes = (await backend.listModes()) as PresetMode[];
    } catch {
      // 拉取失败保留现有快照(菜单打开前的实时刷新也走这里)
    }
    // 被删掉的激活模式回退到「对话」
    if (activeModeId && !modes.some((m) => m.id === activeModeId)) activeModeId = null;
    renderPresetBtn();
  }

  // ---------- permission mode switch(常规/Auto/YOLO/Plan,与提示词预设是两个概念) ----------
  type PermModeId = 'default' | 'auto' | 'yolo' | 'plan';
  const PERM_MODES: { id: PermModeId; label: string }[] = [
    { id: 'default', label: '常规' },
    { id: 'auto', label: 'Auto' },
    { id: 'yolo', label: 'YOLO' },
    { id: 'plan', label: 'Plan' },
  ];
  let permMode: PermModeId = 'default';
  let permModeSource: 'session' | 'global' = 'global';

  function boundSid(): string {
    return currentSession?.sessionId ?? opts.getSessionId();
  }
  function normalizePermMode(mode: string | null): PermModeId {
    return PERM_MODES.some((m) => m.id === mode) ? (mode as PermModeId) : 'default';
  }

  const permWrap = $('.kp-perm-mode');
  const permBtn = $('.kp-perm-mode-btn') as unknown as HTMLButtonElement;

  function renderPermMode() {
    const sid = boundSid();
    permBtn.classList.toggle('disabled', !sid); // 空态(无 session)置灰
    permBtn.dataset.mode = permMode;
    permBtn.title = !sid
      ? '先开始一段对话'
      : permModeSource === 'global'
        ? '权限模式:跟随全局设置(点击改为本会话覆盖)'
        : '权限模式:本会话覆盖';
    ($('.kp-perm-mode-name') as HTMLElement).textContent =
      PERM_MODES.find((m) => m.id === permMode)!.label;
    syncPopupMenu(permBtn, [permMode]);
  }

  permBtn.onclick = () => {
    if (!boundSid()) return; // 空态不弹
    void (async () => {
      await refreshPermMode(); // 打开前拉最新(权限模式可能在终端/别的窗口改过)
      togglePopupMenu(
        permWrap,
        permBtn,
        PERM_MODES.map((m) => ({ id: m.id, label: m.label, dot: true, active: permMode === m.id })),
        (id) => void setPermMode(id as PermModeId),
      );
    })();
  };

  async function setPermMode(mode: PermModeId): Promise<void> {
    const sid = boundSid();
    if (!sid) return;
    // 从非 yolo 切到 yolo 时确认一句:不再询问任何权限
    if (mode === 'yolo' && permMode !== 'yolo') {
      if (!window.confirm('该会话将不再询问任何权限，agent 可自动执行所有操作')) return;
    }
    await backend.setSessionMode(sid, mode);
    permMode = mode;
    permModeSource = 'session';
    renderPermMode();
  }

  /** setSession/newSession 后初始化;source==='global' 也照常显示对应模式 */
  async function refreshPermMode(): Promise<void> {
    const sid = boundSid();
    if (!sid) {
      renderPermMode();
      return;
    }
    try {
      const r = await backend.getSessionMode(sid);
      if (boundSid() !== sid || destroyed) return; // 等待期间已切走
      permMode = normalizePermMode(r.mode);
      permModeSource = r.source;
    } catch {
      permMode = 'default';
      permModeSource = 'global';
    }
    renderPermMode();
  }

  // 终端 TUI /yolo 等外部切换的同步事件(按 sessionId 过滤)
  backend.onSessionMode((p) => {
    if (destroyed) return;
    const sid = boundSid();
    if (!sid || p.sessionId !== sid) return;
    if (p.modeId === null) {
      void refreshPermMode(); // 覆盖被清除,回退跟随全局
      return;
    }
    permMode = normalizePermMode(p.modeId);
    permModeSource = 'session';
    renderPermMode();
  });

  // ---------- 模型选择(菜单按钮;数据源为主进程缓存的 kimi 选项) ----------
  const modelWrap = $('.kp-model-mode');
  const modelBtn = $('.kp-model-btn') as unknown as HTMLButtonElement;
  let modelOptions: { value: string; name: string }[] = [];
  let sessionModel: string | null = null;
  let modelSource: 'session' | 'default' = 'default';

  function modelLabel(): string {
    if (!sessionModel) return '模型';
    return modelOptions.find((o) => o.value === sessionModel)?.name ?? sessionModel;
  }

  function renderModelBtn() {
    const sid = boundSid();
    modelBtn.classList.toggle('disabled', !sid); // 空态(无 session)置灰
    modelBtn.textContent = modelLabel();
    modelBtn.title = !sid
      ? '先开始一段对话'
      : modelSource === 'default'
        ? `模型:跟随默认(${modelLabel()})`
        : `模型:本会话指定(${modelLabel()})`;
    syncPopupMenu(modelBtn, combinedActiveIds());
  }

  /** 合并菜单两段各自的当前项 id(模型段 + 思考深度段) */
  function combinedActiveIds(): string[] {
    return [
      modelSource === 'session' ? (sessionModel ?? '') : '',
      thinkingSource === 'session' ? `t:${sessionThinking}` : 't:',
    ];
  }

  /** 合并菜单(参照 kimi TUI /model 面板):上段「模型」+ 分隔线 + 下段「思考深度」 */
  function modelMenuItems(): PopupItem[] {
    const thinkingActiveId = thinkingSource === 'session' ? `t:${sessionThinking}` : 't:';
    return [
      { id: '__h1', label: '模型', header: true },
      { id: '', label: '跟随默认', active: modelSource === 'default', onPick: () => void setModel('') },
      ...modelOptions.map((o) => ({
        id: o.value,
        label: o.name,
        active: modelSource === 'session' && sessionModel === o.value,
        onPick: (id: string) => void setModel(id),
      })),
      { id: '__sep', label: '', sep: true },
      { id: '__h2', label: '思考深度', header: true },
      { id: 't:', label: '跟随全局', active: thinkingSource === 'global', onPick: () => void setThinking('') },
      ...THINKING_LEVELS.map((t) => ({
        id: `t:${t.id}`,
        label: t.label,
        active: thinkingActiveId === `t:${t.id}`,
        onPick: () => void setThinking(t.id),
      })),
    ];
  }

  modelBtn.onclick = () => {
    if (!boundSid() || modelOptions.length === 0) return;
    void (async () => {
      await Promise.all([refreshModel(), refreshThinking()]); // 打开前两段都拉最新
      if (!boundSid()) return;
      togglePopupMenu(modelWrap, modelBtn, modelMenuItems());
    })();
  };

  async function setModel(value: string): Promise<void> {
    const sid = boundSid();
    if (!sid) return;
    await backend.setSessionModel(sid, value || null);
    await refreshModel(); // 回读生效值(跟随默认时拿到默认模型名)
  }

  async function refreshModel(): Promise<void> {
    if (modelOptions.length === 0) await refreshModelOptions(); // 选项缓存可能晚于面板初始化才就绪
    const sid = boundSid();
    if (!sid) {
      renderModelBtn();
      return;
    }
    try {
      const r = await backend.getSessionModel(sid);
      if (boundSid() !== sid || destroyed) return; // 等待期间已切走
      sessionModel = r.model;
      modelSource = r.source;
    } catch {
      sessionModel = null;
      modelSource = 'default';
    }
    renderModelBtn();
  }

  async function refreshModelOptions(): Promise<void> {
    try {
      modelOptions = await backend.modelOptions();
    } catch {
      modelOptions = [];
    }
    if (!destroyed) renderModelBtn();
  }

  // 外部(终端 TUI 等)切换模型的同步事件(按 sessionId 过滤)
  backend.onSessionModel((p) => {
    if (destroyed) return;
    const sid = boundSid();
    if (!sid || p.sessionId !== sid) return;
    sessionModel = p.model;
    modelSource = 'session';
    renderModelBtn();
  });

  // ---------- 思考深度状态(合并进模型菜单下段;setThinking/refreshThinking/同步逻辑不变) ----------
  const THINKING_LEVELS = [
    { id: 'low', label: 'Low' },
    { id: 'high', label: 'High' },
    { id: 'max', label: 'Max' },
  ];
  let sessionThinking: string | null = null;
  let thinkingSource: 'session' | 'global' = 'global';

  async function setThinking(value: string): Promise<void> {
    const sid = boundSid();
    if (!sid) return;
    await backend.setSessionThinking(sid, (value || null) as 'low' | 'high' | 'max' | null);
    await refreshThinking(); // 回读生效值(跟随全局时拿到全局值)
  }

  async function refreshThinking(): Promise<void> {
    const sid = boundSid();
    if (!sid) {
      renderModelBtn(); // 无独立按钮,只刷新合并菜单高亮
      return;
    }
    try {
      const r = await backend.getSessionThinking(sid);
      if (boundSid() !== sid || destroyed) return; // 等待期间已切走
      sessionThinking = r.thinking;
      thinkingSource = r.source;
    } catch {
      sessionThinking = null;
      thinkingSource = 'global';
    }
    renderModelBtn();
  }

  // 外部切换思考深度的同步事件(按 sessionId 过滤)
  backend.onSessionThinking((p) => {
    if (destroyed) return;
    const sid = boundSid();
    if (!sid || p.sessionId !== sid) return;
    sessionThinking = p.thinking;
    thinkingSource = 'session';
    renderModelBtn();
  });

  // ---------- 输入草稿 per-session(切换时现读输入区再存,发送/清附件无需同步) ----------
  function saveDraft() {
    const sid = currentSession?.sessionId;
    if (!sid) return;
    drafts.set(sid, { text: inputEl.value, images: [...pendingImages], quote: pendingQuote, mentions: [...mentions] });
  }

  function restoreDraft(sid: string) {
    const d = drafts.get(sid);
    inputEl.value = d?.text ?? '';
    autoGrow();
    pendingImages = d ? [...d.images] : [];
    renderAttach();
    if (d?.quote) setQuote(d.quote);
    else clearQuote();
    mentions = d?.mentions ? [...d.mentions] : []; // chip 行随草稿恢复
    renderMentionChips();
    updateSendBtn(); // 草稿恢复后刷新语音/发送键
  }

  // ---------- session switching ----------
  async function setSession(sessionId: string): Promise<void> {
    host.ttsStop?.(); // 切换会话打断播报
    saveDraft(); // 先把当前输入区存入旧 session 的草稿
    messagesEl.innerHTML = '';
    if (opts.openSession) {
      await setSessionViaOpenSession(sessionId);
      return;
    }
    const { meta, history, live } = (await backend.loadSession(sessionId)) as {
      meta: SessionMeta;
      history: { role: 'user' | 'agent'; text: string }[];
      live?: boolean;
    };
    if (destroyed) return;
    currentSession = meta;
    directSendCancelPending = false;
    restoreDraft(sessionId); // 恢复新 session 的草稿(无则清空)
    for (const item of history) {
      addMessage(item.role, item.text);
    }
    if (live) {
      // session is mid-turn (e.g. a task session just launched) — don't replay,
      // stream what's coming; a hint marks the seam
      const hint = document.createElement('div');
      hint.className = 'msg tool';
      hint.textContent = '⏵ 任务正在执行中，输出将实时显示…';
      messagesEl.appendChild(hint);
      host.setBallState?.('thinking');
    }
    // streaming 跟随被切到 session 的忙闲(per-session 队列的前提:切到空闲 session 必须可直发)
    streaming = !!live;
    updateSendBtn();
    renderQueueBar(); // 队列条切换为当前 session 的队列
    scrollToBottom(true);
    opts.onTitleChange?.(currentSession.title || '会话');
    opts.onSwitchSession?.(sessionId);
    void refreshPermMode();
    void refreshModel();
    void refreshThinking();
    inputEl.focus();
  }

  /**
   * channel 页统一入口路径(design/design-v7.md §3.2,永不 load 忙中 session):
   * history → 回放;live → 补放主进程 turn 缓冲区后挂实时流;stale → 令牌过期,丢弃。
   * openSession 不返回 meta,这里构造最小 SessionMeta(标题由宿主头部展示,
   * 首轮结束后仍会从首条用户消息推导标题并经 onTitleChange 回告)。
   */
  async function setSessionViaOpenSession(sessionId: string): Promise<void> {
    const result = await opts.openSession!(sessionId);
    if (destroyed || result.mode === 'stale') return;
    currentSession = { sessionId, cwd: '', title: '', createdAt: 0, updatedAt: 0 };
    directSendCancelPending = false;
    restoreDraft(sessionId); // 恢复新 session 的草稿(无则清空)
    if (result.mode === 'history') {
      for (const item of result.messages) {
        addMessage(item.role, item.text);
      }
    } else {
      // live: 先回放 recent(最近若干轮,旧→新),再渲染接缝,最后 buffered 续流
      // recent 字段由主进程契约新增;类型未落地前本地拓宽,落地后此处自然兼容
      const recent = [
        ...((result as { recent?: { role: 'user' | 'agent'; text: string }[] }).recent ?? []),
      ];
      const bufferedText = result.buffered.join('');
      // 去重:recent 末尾的进行中 agent 消息与 buffered 是同一条(相等或互为前缀)时,
      // 不重复渲染,取更全的一份作为续流气泡;两边都没有则各自正常渲染
      let streamText: string | null = null;
      const last = recent[recent.length - 1];
      if (last?.role === 'agent') {
        if (last.text === bufferedText) {
          streamText = bufferedText;
          recent.pop();
        } else if (last.text && bufferedText.startsWith(last.text)) {
          streamText = bufferedText; // buffered 更全(快照更晚)
          recent.pop();
        } else if (bufferedText && last.text.startsWith(bufferedText)) {
          streamText = last.text; // recent 更全
          recent.pop();
        }
      }
      for (const item of recent) {
        addMessage(item.role, item.text);
      }
      // 接缝提示(有 recent 时用小字式样;无 recent 维持原提示)
      const hint = document.createElement('div');
      hint.className = 'msg tool';
      hint.textContent =
        recent.length > 0 ? '··· 任务正在执行中，输出将实时显示 ···' : '⏵ 任务正在执行中，输出将实时显示…';
      messagesEl.appendChild(hint);
      // 当前 turn 文本渲染为带光标的 agent 气泡,后续 chunk 经 onChunk 续流同一气泡
      const liveText = streamText ?? bufferedText;
      if (liveText) {
        currentAgentText = liveText;
        currentAgentEl = addMessage('agent', liveText);
        currentAgentEl.classList.add('cursor-blink');
      }
      host.setBallState?.('thinking');
    }
    streaming = result.mode === 'live';
    updateSendBtn();
    renderQueueBar(); // 队列条切换为当前 session 的队列
    scrollToBottom(true);
    opts.onSwitchSession?.(sessionId);
    void refreshPermMode();
    void refreshModel();
    void refreshThinking();
    inputEl.focus();
  }

  async function newSession(): Promise<void> {
    host.ttsStop?.(); // 新会话打断播报
    saveDraft(); // 旧 session 草稿先存
    messagesEl.innerHTML = '';
    currentSession = (await backend.newSession()) as SessionMeta;
    directSendCancelPending = false;
    restoreDraft(currentSession.sessionId); // 新会话无草稿 → 清空输入区
    streaming = false;
    updateSendBtn();
    renderQueueBar();
    opts.onTitleChange?.('新会话');
    opts.onSwitchSession?.(currentSession.sessionId);
    void refreshPermMode();
    void refreshModel();
    void refreshThinking();
    inputEl.focus();
  }

  // 悬浮窗打开时聚焦输入框(仅悬浮窗宿主提供该事件;其他宿主无此概念)
  host.onOpenChat?.(() => {
    if (!destroyed) inputEl.focus();
  });

  // ---------- init ----------
  void reloadModes();
  void refreshPermMode(); // 空态置灰;宿主已预绑定 session(channel 页)则直接初始化
  void refreshModelOptions();
  void refreshModel();
  void refreshThinking();

  return {
    /** 补发队首一条(turn 结束但 turn-done 事件被错过时的补偿路径,catchup 用) */
    flushQueue,
    setSession,
    newSession,
    reloadModes,
    setInputText(text: string) {
      inputEl.value = text;
      autoGrow();
      updateSendBtn(); // 有字/空字切换发送键与语音键
      inputEl.focus();
    },
    sendNow() {
      send(); // 等价点击发送按钮(内部已处理空内容与 streaming 入队)
    },
    notifyVisible() {
      scrollToBottom(true);
    },
    destroy() {
      destroyed = true;
      if (listening) stopVoice();
      window.clearTimeout(flashTimer);
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onDocKeydown);
      document.removeEventListener('paste', onDocPaste);
      closeCtxMenu();
      closePopupMenu();
      closeLightbox();
      root.remove();
    },
  };
}
