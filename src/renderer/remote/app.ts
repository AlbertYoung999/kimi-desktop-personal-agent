/**
 * KIMI Remote — talking-to-the-moon 视觉移植版(P1)。
 * 视觉/交互骨架照搬 moon(#background/#stars/#moon-glow/#moon-container/顶栏/底栏/
 * result-card/toast/确认弹窗/历史浮层),后端换成我们的 REST + SSE(契约不变):
 * /api/tree /api/open-session /api/prompt /api/cancel
 * /api/permission-respond /api/tts,SSE /api/events?sid= + /api/events。
 * 新增(moon 没有、我们必须):底部抽屉式 session 切换器、权限审批卡、
 * busy(409)/held(423)提示、「重说」按钮、HTTPS 指引。
 * 2026-11-26:配对体系退役(LAN 内打开即用);导航改为底部 TabBar 四空间
 * (Chat/Moon/SA/Kiki),SA 灵动岛并入 tab 徽标。
 * 断线策略:SSE 指数退避 1s→2s→5s→15s,visibility/online 立即重连并重同步。
 */

import { escapeHtml, mdToHtml } from '../shared/md';
import { createChatPanel, type ChatPanelHandle } from '../shared/chat-panel';
import type { ChatHost } from '../shared/chat-backend';
import type { OpenSessionResult } from '../../shared/types';
import { createRemoteBackend, type RemoteSseEvent } from './backend-remote';
import { MoonRenderer, formatDate } from './moon';
import { BackgroundSwitcher } from './backgrounds';
import { SpeechRecognizer } from './speech';
import { AudioRecorder } from './recorder';

// ---------- 契约类型 ----------

interface RemoteSession {
  id: string;
  title: string;
  updatedAt: number;
  lastMessage: string;
  lastPrompt: string;
  pinned: boolean;
  busy: boolean;
  hasUpdate: boolean;
  agentId?: string;
}
interface RemoteProject {
  cwd: string;
  dirName: string;
  name?: string;
  sessions: RemoteSession[];
}
interface TreeData {
  projects: RemoteProject[];
}
interface PermOption {
  optionId: string;
  name: string;
  kind: string;
}

// ---------- api / 本地键 ----------

const DEVICE_KEY = 'kimi-remote-device';
const TTS_KEY = 'kimi-remote-tts';
const SESSION_KEY = 'kimi-remote-session';
// 配对体系已退役(2026-11-26 拍板):LAN 内打开即用,桥 auth() 对无 token 请求放行(lan-guest)

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const d = (await res.json()) as { error?: string };
      if (d.error) msg = d.error;
    } catch {
      /* keep */
    }
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return (await res.json()) as T;
}

// ---------- dom ----------

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const connectionStatus = $('connection-status');
const dateDisplay = $('date-display');
const phaseName = $('phase-name');
const phaseDetail = $('phase-detail');
const toast = $('toast');
const background = $('background');
const moonGlow = $('moon-glow');
const resultCard = $('result-card');
const resultScroll = $('result-scroll');
const resultText = $('result-text');
const resultExpand = $('result-expand');
const permCard = $('perm-card');
const tbLabel = $('tb-label');
/** 顶栏会话名:SA 屏固定「Super Agent」,其余屏随当前会话 */
function syncTbLabel(): void {
  tbLabel.textContent = space === 'sa' ? 'Super Agent' : currentSession ? sessLabel(currentSession) : '选择会话';
}
const sessionDrawer = $('session-drawer');
const drawerTree = $('drawer-tree');
const guideModal = $('guide-modal');
const toolLine = $('tool-line');
const chatView = $('chat-view');
const cvPanel = $('cv-panel');
const menuDrawer = $('menu-drawer');

// ---------- TabBar 平行空间(Chat / Moon / SA / Kiki;切换只显隐,状态保留) ----------

const SPACE_KEY = 'kimi-remote-space';
type Space = 'moon' | 'chat' | 'today' | 'sa' | 'kiki';
let space: Space = (() => {
  const saved = localStorage.getItem(SPACE_KEY) ?? localStorage.getItem('kimi-remote-view-mode');
  return saved === 'chat' || saved === 'sa' || saved === 'kiki' || saved === 'today' ? saved : 'moon';
})();

function setSpace(next: Space): void {
  space = next;
  localStorage.setItem(SPACE_KEY, next);
  chatView.classList.toggle('on', next === 'chat');
  saView.classList.toggle('on', next === 'sa');
  $('kiki-view').classList.toggle('on', next === 'kiki');
  $('today-view').classList.toggle('on', next === 'today');
  document.querySelectorAll('.tab-item').forEach((el) =>
    el.classList.toggle('on', (el as HTMLElement).dataset.space === next),
  );
  // 主输入只浮在 moon 上;chat 有工厂输入区,SA 有自己的面板
  $('main-input').hidden = next !== 'moon';
  $('topbar').hidden = next === 'kiki' || next === 'today'; // 统一顶栏只服务 chat/moon/SA
  syncTbLabel(); // SA 屏固定「Super Agent」,其余屏随会话
  applyMoonInfo(); // moon 信息显隐只对 moon 空间生效
  if (next === 'chat') {
    syncPermCard();
    // display:none 时加载历史的 scrollToBottom 白滚;可见后强制滚底
    requestAnimationFrame(() => panel.notifyVisible());
  } else if (next === 'sa') {
    applySaSeg();
    void ensureSaSession();
    void refreshSaBoard();
  } else if (next === 'kiki') {
    void renderKiki();
  } else if (next === 'today') {
    void refreshToday();
  }
  if (next !== 'sa') syncTfFab(); // 离开 SA 空间隐藏 FAB
  if (next !== 'chat') syncPermCard(); // perm 卡片只在 moon 空间渲染(chat 走工厂权限条)
}

document.querySelectorAll('.tab-item').forEach((el) =>
  el.addEventListener('click', () => setSpace((el as HTMLElement).dataset.space as Space)),
);

// ---------- moon 主视觉 ----------

const moon = new MoonRenderer('moon-container');
const bgSwitcher = new BackgroundSwitcher(background);
const recognizer = new SpeechRecognizer();
const recorder = new AudioRecorder();

function updateDateAndPhase(): void {
  const today = formatDate(new Date());
  dateDisplay.textContent = today;
  const phase = moon.updateForDate(today);
  phaseName.textContent = phase.name;
  phaseDetail.textContent = `月龄 ${phase.age.toFixed(1)} 天 · 照亮 ${(phase.illumination * 100).toFixed(1)}%`;
  // Tab 月相图标:亮区比例 ≈ 照亮度(新月→满月亮区在右,满月→新月在左)
  const hidePct = ((1 - phase.illumination) * 100).toFixed(1);
  ($('tab-moon-lit') as HTMLElement).style.clipPath =
    phase.age < 14.7653 ? `inset(0 0 0 ${hidePct}%)` : `inset(0 ${hidePct}% 0 0)`;
}

let toastTimer = 0;
function showToast(message: string, ms = 4000): void {
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove('show'), ms);
}

// 连接状态 = 顶栏小圆点(绿=已连接/琥珀脉冲=重连中),文字进 title;真断开才短暂 toast
let connWasConnected = false;
function setConnectionStatus(text: string): void {
  connectionStatus.textContent = '';
  connectionStatus.title = text;
  const ok = text === '已连接' || text === '思考中...'; // 思考中也是连着
  connectionStatus.classList.toggle('ok', ok);
  connectionStatus.classList.toggle('warn', !ok);
  if (!ok && connWasConnected) showToast('连接已断开，重连中…', 3000);
  connWasConnected = ok;
}

// ---------- result-card(moon 回复卡 + karaoke 滚动) ----------

let resultTimeout: ReturnType<typeof setTimeout> | null = null;
let expandedResult = false;
let scrollRaf = 0;

function setResultExpanded(expanded: boolean): void {
  expandedResult = expanded;
  resultCard.classList.toggle('expanded', expanded);
  resultScroll.classList.toggle('expanded', expanded);
  resultExpand.classList.toggle('expanded', expanded);
  resultExpand.setAttribute('aria-label', expanded ? '收起' : '展开');
}
resultExpand.addEventListener('click', (e) => {
  e.stopPropagation();
  setResultExpanded(!expandedResult);
});

function stopScrollAnimation(): void {
  cancelAnimationFrame(scrollRaf);
  resultText.style.transform = '';
}

/** TTS karaoke:随播放进度把文本向上滚动(原版同款,不追求逐字对齐) */
function startScrollAnimation(duration: number, getCurrentTime: () => number): void {
  stopScrollAnimation();
  if (duration <= 0) return;
  const maxOffset = Math.max(0, resultText.scrollHeight - resultScroll.clientHeight);
  if (maxOffset <= 0) return;
  const frame = (): void => {
    const t = Math.min(1, Math.max(0, getCurrentTime() / duration));
    resultText.style.transform = `translateY(-${t * maxOffset}px)`;
    if (t < 1) scrollRaf = requestAnimationFrame(frame);
  };
  scrollRaf = requestAnimationFrame(frame);
}

function showResultCard(html: string): void {
  if (resultTimeout) clearTimeout(resultTimeout);
  resultText.innerHTML = html;
  setResultExpanded(false);
  resultCard.classList.add('show');
}

function scheduleResultHide(): void {
  if (resultTimeout) clearTimeout(resultTimeout);
  resultTimeout = setTimeout(() => resultCard.classList.remove('show'), 30_000);
}

function clearAudioVisuals(): void {
  moon.setSpeaking(false);
  moonGlow.classList.remove('active');
  background.classList.remove('speaking');
  stopScrollAnimation();
}

// ---------- 会话状态 ----------

let currentSession: RemoteSession | null = null;
/** 共享消息数据(两个模式共用;open-session 灌入,send/chunk/turn-done 增量) */
let liveMessages: { role: 'user' | 'agent'; text: string }[] = [];
let streaming = false;
let lastSentText: string | null = null;
let currentAgentText = '';
let treeData: TreeData | null = null;

function sessLabel(s: RemoteSession): string {
  return s.title || s.lastPrompt?.slice(0, 30) || s.id.slice(0, 12);
}

function setSession(s: RemoteSession): void {
  currentSession = s;
  localStorage.setItem(SESSION_KEY, s.id);
  markSeen(s.id); // 选中即已读:清 pendingReview 对应项 + lastSeen 置 now
  syncTbLabel();
  hub.attachSession(s.id); // 换会话 SSE 通道(工厂与 moon 共享同一事件流)
  void panelSetSessionWithRetry(s.id);
  resultCard.classList.remove('show');
  clearToolLine();
  showToast(`已切换到「${sessLabel(s)}」`, 2500);
}

/** 工厂 setSession(open-session 三分支在 backend 适配);stale 退避重试,封顶 3 次 */
async function panelSetSessionWithRetry(sid: string): Promise<void> {
  const MAX_ATTEMPTS = 3;
  let delay = 800;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await panel.setSession(sid);
      syncFromHubLoad(sid);
      panel.flushQueue(); // turn 在离开期间结束时(history 分支),补发本地队列
      return;
    } catch {
      if (attempt === MAX_ATTEMPTS) {
        showToast('会话正忙，稍后再试');
        return;
      }
      await new Promise((res) => setTimeout(res, delay));
      delay *= 2; // 800 → 1600 → 3200,防任何残余循环
    }
  }
}

/** 工厂加载完成后,用 hub.lastLoad 同步 moon 侧(历史浮层/流式状态),免二次 open-session */
function syncFromHubLoad(sid: string): void {
  const l = hub.lastLoad;
  if (!l || l.sid !== sid || !currentSession || currentSession.id !== sid) return;
  // live 时用 recent(滚动最近消息)重建 moon 历史,切回忙中 session 也看得到上下文
  liveMessages = l.live ? (l.recent ?? []) : l.history;
  if (l.live) {
    currentAgentText = (l.buffered ?? []).join(''); // 断档续流:当前 turn 从缓冲整段接,后续 chunk 增量追加
    if (space === 'moon' && currentAgentText) showResultCard(mdToHtml(currentAgentText));
    setStreaming(true);
    setConnectionStatus('思考中...');
    showToast('正在执行中，输出将实时显示…', 2500);
  } else {
    setStreaming(false);
  }
}

function setStreaming(on: boolean): void {
  streaming = on;
  syncMainInput(); // 流式中主输入发送键变停止(⏹)
}

// ---------- 工具调用状态行(moon:result-card 上方小字;chat 模式工厂自带工具行) ----------

let toolDoneCount = 0;

function setToolLine(title: string, status: string): void {
  const STATUS_TEXT: Record<string, string> = {
    pending: '等待',
    in_progress: '进行中',
    completed: '完成',
    failed: '失败',
  };
  if (status === 'completed') toolDoneCount++;
  const text =
    status === 'completed' && toolDoneCount > 1
      ? `⚙ 工具调用完成（${toolDoneCount} 项）`
      : `⚙ ${title || '工具调用'} · ${STATUS_TEXT[status] ?? status}${toolDoneCount > 0 ? `（已完成 ${toolDoneCount} 项）` : ''}`;
  toolLine.textContent = text;
  toolLine.classList.add('show');
}

function clearToolLine(): void {
  toolLine.classList.remove('show');
  toolDoneCount = 0;
}

// ---------- 发送 ----------

async function sendText(text: string): Promise<void> {
  const t = text.trim();
  if (!t) return;
  if (!currentSession) {
    showToast('请先选择一个会话');
    openDrawer();
    return;
  }
  stopTts();
  lastSentText = t;
  liveMessages.push({ role: 'user', text: t });
  setStreaming(true);
  setConnectionStatus('思考中...');
  currentAgentText = '';
  clearToolLine();
  if (space === 'moon') showResultCard('<span style="opacity:.5">思考中…</span>');
  try {
    await post('/api/prompt', { sid: currentSession.id, text: t });
  } catch (err) {
    const status = (err as Error & { status?: number }).status;
    if (status === 409) showToast('对方正在回复中，稍后再发');
    else if (status === 423) showToast('该 session 正被终端接管，请先在桌面端交还', 5000);
    else showToast(`发送失败:${String(err)}`);
    lastSentText = null;
    setStreaming(false);
    setConnectionStatus('已连接');
    resultCard.classList.remove('show');
  }
}

// ---------- 确认弹窗(识别结果/文字输入;含「重说」) ----------

// ---------- 历史浮层(open-session 真实历史) ----------

const historyModal = $('history-modal');
const historyList = $('history-list');
function renderHistory(): void {
  $('history-title').textContent = currentSession ? `对话记录 · ${sessLabel(currentSession)}` : '对话记录';
  historyList.innerHTML = '';
  if (!currentSession || liveMessages.length === 0) {
    historyList.innerHTML = '<div class="history-empty">暂无对话记录</div>';
    return;
  }
  for (const m of liveMessages) {
    const item = document.createElement('div');
    item.className = 'history-entry';
    const role = document.createElement('div');
    role.className = `history-role ${m.role === 'user' ? 'user' : 'assistant'}`;
    role.textContent = m.role === 'user' ? '我' : 'Kimi';
    const text = document.createElement('div');
    text.className = 'history-text';
    text.textContent = m.text;
    item.append(role, text);
    historyList.appendChild(item);
  }
  historyList.scrollTop = historyList.scrollHeight;
}
// 历史入口已并入 ··· 菜单(menu-history);原 bottom-bar 的 history-btn 已随底栏退役
$('history-close').addEventListener('click', () => historyModal.classList.remove('show'));
historyModal.addEventListener('click', (e) => {
  if (e.target === historyModal) historyModal.classList.remove('show');
});

// ---------- 权限审批卡片(moon 没有的新件;chat 模式工厂自带权限条,moon 模式用卡片) ----------

const seenPermIds = new Set<string>();
let pendingPerm: { requestId: string; title: string; options: PermOption[] } | null = null;

function showPermCard(requestId: string, title: string, options: PermOption[]): void {
  if (seenPermIds.has(requestId)) return;
  seenPermIds.add(requestId);
  pendingPerm = { requestId, title, options };
  syncPermCard();
  if (navigator.vibrate) navigator.vibrate([80, 40, 80]);
}

/** chat 模式下权限走工厂自带的权限条;moon 模式渲染进 result-card 上方卡片 */
function syncPermCard(): void {
  permCard.classList.remove('show');
  $('perm-actions').innerHTML = '';
  if (!pendingPerm || space === 'chat') return;
  const { requestId, title, options } = pendingPerm;
  const onRespond = (optionId: string): void => {
    void post('/api/permission-respond', { requestId, optionId }).catch(() => undefined);
    pendingPerm = null;
    syncPermCard();
  };
  $('perm-title').textContent = title;
  const actions = $('perm-actions');
  for (const opt of options) {
    const btn = document.createElement('button');
    if (/reject|deny|拒绝/i.test(opt.kind + opt.name)) btn.className = 'danger';
    btn.textContent = opt.name;
    btn.addEventListener('click', () => onRespond(opt.optionId));
    actions.appendChild(btn);
  }
  permCard.classList.add('show');
}

// ---------- TTS(队列播放 + 月晕 + karaoke;开关在「···」菜单里) ----------

let ttsEnabled = localStorage.getItem(TTS_KEY) !== '0';
let ttsUnavailable = false;
const menuTts = $('menu-tts') as HTMLButtonElement;
interface TtsItem {
  text: string;
  audio?: Promise<string | null>; // 预取的 objectURL(双缓冲:播第 N 句时已在下第 N+1 句)
}
let ttsQueue: TtsItem[] = [];
let ttsPlaying = false;
let ttsEpoch = 0;
let audio: HTMLAudioElement | null = null;

function syncTtsToggle(): void {
  menuTts.textContent = ttsEnabled ? '🔊 语音播报：开' : '🔇 语音播报：关';
}
syncTtsToggle();
menuTts.addEventListener('click', () => {
  ttsEnabled = !ttsEnabled;
  localStorage.setItem(TTS_KEY, ttsEnabled ? '1' : '0');
  if (!ttsEnabled) stopTts();
  syncTtsToggle();
});

// ---------- 「···」菜单抽屉 ----------

const openMenuDrawer = () => {
  ($('menu-guide') as HTMLButtonElement).hidden = window.isSecureContext;
  menuDrawer.classList.add('show');
};
$('tb-menu').addEventListener('click', openMenuDrawer);
$('menu-close').addEventListener('click', () => menuDrawer.classList.remove('show'));
menuDrawer.addEventListener('click', (e) => {
  if (e.target === menuDrawer) menuDrawer.classList.remove('show');
});
$('menu-guide').addEventListener('click', () => {
  menuDrawer.classList.remove('show');
  openHttpsGuide();
});
$('menu-history').addEventListener('click', () => {
  menuDrawer.classList.remove('show');
  renderHistory();
  historyModal.classList.add('show');
});
function stopTts(): void {
  ttsEpoch++;
  ttsQueue = [];
  if (audio) {
    audio.pause();
    audio = null;
  }
  ttsPlaying = false;
  clearAudioVisuals();
}

// TTS epoch:stopTts 递增,打断前在途的 prepare 结果识别为过期,不回队
function enqueueTts(text: string): void {
  if (!ttsEnabled || ttsUnavailable || !text.trim()) return;
  const epoch = ttsEpoch;
  // 清洗+分句在服务端(与桌面同一套),拿回句列表逐句入队;每句单独请求 /api/tts
  void fetch('/api/tts-prepare', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: text.slice(0, 2000) }),
  })
    .then((r) => (r.ok ? r.json() : { sentences: [] }))
    .then((d: { sentences: string[] }) => {
      if (epoch !== ttsEpoch) return; // 已被新输入打断,丢弃
      for (const s of d.sentences ?? []) ttsQueue.push({ text: s });
      prefetchNextTts();
      void playNextTts();
    })
    .catch(() => undefined);
}

/** 合成一句 → objectURL;503 视为服务不可用(静默降级文字) */
async function fetchTtsUrl(text: string): Promise<string | null> {
  try {
    const res = await fetch('/api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (res.status === 503) {
      ttsUnavailable = true;
      ttsQueue = [];
      return null;
    }
    if (!res.ok) return null;
    return URL.createObjectURL(await res.blob());
  } catch {
    return null;
  }
}

/** 双缓冲:始终保证队首之外还有一句在预取 */
function prefetchNextTts(): void {
  const next = ttsQueue.find((i) => !i.audio);
  if (next) next.audio = fetchTtsUrl(next.text);
}

// 常驻 Audio 元素 + 首次手势解锁:iOS Safari 要求 play() 处于用户手势上下文;
// 只在空闲时解锁,播放中绝不触碰常驻元素
const ttsAudio = new Audio();
ttsAudio.setAttribute('playsinline', '');
let ttsAudioUnlocked = false;
function unlockTtsAudio(): void {
  if (ttsAudioUnlocked || ttsPlaying || ttsQueue.length > 0) return;
  ttsAudioUnlocked = true;
  ttsAudio.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQAAAAA=';
  ttsAudio
    .play()
    .then(() => ttsAudio.pause())
    .catch(() => {
      ttsAudioUnlocked = false; // 解锁失败,下次空闲手势再试
    });
}
document.addEventListener('pointerdown', unlockTtsAudio, { capture: true });

async function playNextTts(): Promise<void> {
  if (ttsPlaying) return;
  const item = ttsQueue.shift();
  if (item === undefined) return;
  ttsPlaying = true;
  try {
    const url = await (item.audio ?? fetchTtsUrl(item.text));
    prefetchNextTts(); // 开播即预取下一句,掩盖合成+网络耗时
    if (!url) {
      ttsPlaying = false;
      void playNextTts();
      return;
    }
    audio = ttsAudio;
    audio.src = url;
    moon.setSpeaking(true);
    moonGlow.classList.add('active');
    background.classList.add('speaking');
    audio.ontimeupdate = () => {
      if (audio && audio.duration > 0) startScrollAnimation(audio.duration, () => audio!.currentTime);
    };
    audio.onended = () => {
      URL.revokeObjectURL(url);
      audio = null;
      ttsPlaying = false;
      clearAudioVisuals();
      void playNextTts();
    };
    audio.onerror = () => {
      URL.revokeObjectURL(url);
      audio = null;
      ttsPlaying = false;
      clearAudioVisuals();
      void playNextTts();
    };
    await audio.play();
  } catch {
    audio = null;
    ttsPlaying = false;
    clearAudioVisuals();
    void playNextTts(); // 失败不阻塞队列
  }
}

/** newSession 的 cwd:当前选中 session 所属项目(树里查),无选中返回 '' */
function currentProjectCwd(): string {
  if (!currentSession || !treeData) return '';
  for (const p of treeData.projects) {
    if (p.sessions.some((s) => s.id === currentSession!.id)) return p.cwd;
  }
  return '';
}

const hub = createRemoteBackend({
  token: () => '', // 免配对:桥对空 token 放行(lan-guest);适配器契约保留
  getCwd: currentProjectCwd,
  onUnauthorized: () => {
    setConnectionStatus('重连中…'); // 桥已不再 401;兜底只更新状态,不再踢回配对屏
  },
  // 状态文案由 hub 真实连接状态驱动(SSE onopen/onerror),别在调用点手动设
  onStatus: (s) => {
    if (s === 'reconnecting') sseDropped = true; // 补拉触发条件之一:SSE 实际断开过重连
    setConnectionStatus(s === 'connected' ? '已连接' : '重连中…');
  },
});


/** 宿主能力:TTS 走现有队列(开关经 getSettings 门控工厂播报),外链走系统浏览器 */
let mainSessionId: string | null = null;
void fetch('/api/settings')
  .then((r) => (r.ok ? r.json() : null))
  .then((d: { mainSessionId?: string } | null) => {
    mainSessionId = d?.mainSessionId ?? null;
  })
  .catch(() => undefined);

const remoteHost: ChatHost = {
  openExternal: (url) => window.open(url, '_blank'),
  // 工厂流式(见 ttsStream)覆盖逐句播报;ttsSpeak 为整段兜底
  ttsSpeak: (text) => {
    enqueueTts(text);
    return Promise.resolve();
  },
  // 流式播报接入:begin=打断上轮(barge-in);逐句 enqueue(服务端清洗,合成即预取)
  ttsStream: {
    begin: () => stopTts(),
    sentence: (text) => enqueueTts(text),
    end: () => undefined,
  },
  ttsStop: () => stopTts(),
  getSettings: () => Promise.resolve({ ttsEnabled, ttsEnabledChat: ttsEnabled, mainSessionId: mainSessionId ?? undefined }),
  // captureRegion/setBallState/onOpenChat/onImagePasted:不提供(截图按钮自动隐藏,其余 no-op)
};



/** 📎 相册图片选择(≤10,FileReader → base64;工厂显示 📎 按钮并处理 addAttach) */
function pickImages(): Promise<{ data: string; mimeType: string }[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.multiple = true;
    input.onchange = async () => {
      const files = [...(input.files ?? [])].slice(0, 10);
      const out: { data: string; mimeType: string }[] = [];
      for (const f of files) {
        const dataUrl = await new Promise<string>((res) => {
          const reader = new FileReader();
          reader.onload = () => res(String(reader.result));
          reader.onerror = () => res('');
          reader.readAsDataURL(f);
        });
        const comma = dataUrl.indexOf(',');
        if (comma > 0) out.push({ data: dataUrl.slice(comma + 1), mimeType: dataUrl.slice(5, dataUrl.indexOf(';')) || 'image/png' });
      }
      resolve(out);
    };
    input.click();
  });
}

/**
 * 工厂 openSession 统一入口(design/design-v7.md §3.2,channel 同款):
 * live → recent 回放 + buffered 去重续流;history → 整段回放;stale 抛给调用方退避。
 * 经 hub.backend.loadSession 走一遍,顺带刷新 hub.lastLoad(moon 的 syncFromHubLoad 同源)。
 */
async function openSessionForPanel(sid: string): Promise<OpenSessionResult> {
  const r = (await hub.backend.loadSession(sid)) as {
    history: { role: 'user' | 'agent'; text: string }[];
    live?: boolean;
    recent?: { role: 'user' | 'agent'; text: string }[];
    buffered?: string[];
  };
  if (r.live) return { mode: 'live', buffered: r.buffered ?? [], recent: r.recent ?? [] };
  return { mode: 'history', messages: r.history };
}

const panel: ChatPanelHandle = createChatPanel(cvPanel, {
  getSessionId: () => currentSession?.id ?? '',
  backend: hub.backend,
  openSession: openSessionForPanel,
  host: remoteHost,
  imagePicker: pickImages,
  onSwitchSession: (sid) => {
    // 回显守卫:工厂加载完成会回告 onSwitchSession,若就是当前 session 直接忽略——
    // 否则会形成 setSession → panel.setSession → onSwitchSession → setSession 无限回环(实测每秒上千请求)
    if (currentSession?.id === sid) return;
    // 工厂内新建会话(ensureSession)后回告:挂到树上该 session
    const found = treeData?.projects.flatMap((p) => p.sessions).find((s) => s.id === sid);
    if (found) setSession(found);
  },
  onTitleChange: (title) => {
    if (space !== 'sa') tbLabel.textContent = title || '选择会话';
  },
});


/**
 * P0 气泡规范的 JS 部分(host 侧挂载,不改工厂 DOM 结构与桌面端):
 * - 时间分隔条:MutationObserver 记录消息到达间隔,>5 分钟插入居中时间戳
 *   (同日 HH:mm、跨天 M月D日 HH:mm;历史回放整批追加间隔≈0 自然合并);
 * - 顶部 24px 渐隐:上滚时给消息容器加 .scrolled,CSS mask 实现;
 * - 回底锚点:上滚超一屏时右下浮「↓」圆钮,点击 notifyVisible。
 */
function attachChatA11y(hostEl: HTMLElement, panel: ChatPanelHandle): void {
  const msgs = hostEl.querySelector('.kp-messages') as HTMLElement | null;
  if (!msgs) return;

  const anchor = document.createElement('button');
  anchor.className = 'chat-anchor';
  anchor.textContent = '↓';
  anchor.title = '回到底部';
  anchor.addEventListener('click', () => panel.notifyVisible());
  hostEl.appendChild(anchor);

  const SEP_MS = 5 * 60_000; // 微信策略:相邻消息间隔 >5 分钟插居中时间戳
  let lastMsgAt = 0;
  const makeSep = (at: number): HTMLElement => {
    const d = new Date(at);
    const today = new Date();
    const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
    const hm = d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
    const sep = document.createElement('div');
    sep.className = 'chat-timesep';
    sep.textContent = sameDay ? hm : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
    return sep;
  };
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      if (r.removedNodes.length > 0) lastMsgAt = 0; // setSession 清场,重置基线
      for (const node of r.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        const cls = node.classList;
        const isMsg = cls.contains('msg') || cls.contains('thought-box');
        if (!isMsg) continue;
        const now = Date.now();
        if (lastMsgAt > 0 && now - lastMsgAt > SEP_MS) node.before(makeSep(now));
        lastMsgAt = now;
      }
    }
  });
  mo.observe(msgs, { childList: true });

  const onScroll = () => {
    msgs.classList.toggle('scrolled', msgs.scrollTop > 4);
    anchor.classList.toggle('show', msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight > msgs.clientHeight);
  };
  msgs.addEventListener('scroll', onScroll);
  onScroll();
}
attachChatA11y(cvPanel, panel);

// ---------- Super Agent 屏(对话/看板/回执;对话 = 工厂复用远程后端) ----------

interface SaTaskItem {
  taskId: string;
  sid: string;
  title: string;
  goal: string;
  acceptance: string;
  status: 'in_progress' | 'review' | 'decision' | 'watching' | 'done';
  rounds: number;
  createdAt: number;
  updatedAt: number;
  lastVerdict?: string | null;
}
interface SaDecision {
  taskId: string;
  goal: string;
  acceptance: string;
  status: string;
  rounds: number;
  sid: string;
  updatedAt: number;
  inboxPreview: string;
}

const saView = $('sa-view');
let saSid = '';
let saPanel: ChatPanelHandle | null = null;
let saReady = false;
/** 默认看板;localStorage 记忆是默认值的覆盖 */
const SA_SEG_KEY = 'kimi-sa-seg';
let saSeg: 'board' | 'chat' | 'tasks' =
  (localStorage.getItem(SA_SEG_KEY) as 'board' | 'chat' | 'tasks' | null) ?? 'board';

/** 首次创建会等引导注入(几十秒),面板区显示「分身初始化中」 */
async function ensureSaSession(): Promise<void> {
  if (saReady) return;
  const host = $('sa-panel');
  host.innerHTML = '<div class="sa-loading">✦ 分身初始化中…<br /><span>首次创建需几十秒，请稍候</span></div>';
  try {
    const { sessionId } = await getJson<{ sessionId: string }>('/api/sa/session');
    saSid = sessionId;
    if (!saPanel) {
      host.innerHTML = '';
      saPanel = createChatPanel(host, {
        getSessionId: () => saSid,
        backend: hub.backend,
        openSession: openSessionForPanel,
        host: remoteHost,
        imagePicker: pickImages,
        onTitleChange: () => undefined,
      });
      attachChatA11y(host, saPanel);
    }
    saReady = true;
    // SA 对话复用现有 open-session/prompt/SSE 链路(注意:SA 有自己的 sid 过滤,不与当前 chat session 抢流)
    await saPanel.setSession(sessionId);
    // 面板可能在隐藏态完成加载(scrollHeight=0 白滚),可见后强制滚底
    requestAnimationFrame(() => saPanel?.notifyVisible());
  } catch (err) {
    host.innerHTML = `<div class="sa-loading">✦ 初始化失败<br /><span>${String(err)}</span></div>`;
  }
}

/** 分段切换(只剩 [看板 | 对话];回执并入看板) */
function applySaSeg(): void {
  localStorage.setItem(SA_SEG_KEY, saSeg);
  saView.querySelectorAll('.sa-seg button').forEach((x) =>
    x.classList.toggle('on', (x as HTMLElement).dataset.seg === saSeg),
  );
  $('sa-chat').hidden = saSeg !== 'chat';
  $('sa-tasks').hidden = saSeg !== 'tasks';
  $('sa-board').hidden = saSeg !== 'board';
  if (saSeg === 'board') void refreshSaBoard();
  if (saSeg === 'tasks') void refreshSaTasks();
  if (saSeg === 'chat') requestAnimationFrame(() => saPanel?.notifyVisible()); // 防隐藏态白滚停顶
  syncTfFab(); // FAB 只在任务段显示
}
saView.querySelectorAll('.sa-seg button').forEach((el) => {
  (el as HTMLButtonElement).addEventListener('click', () => {
    saSeg = (el as HTMLElement).dataset.seg as typeof saSeg;
    applySaSeg();
  });
});

/* 待你决策数徽标(看板 seg;TabBar 状态点由 refreshSaStatus 单独驱动) */
async function refreshSaBadge(): Promise<void> {
  try {
    const decisions = await getJson<SaDecision[]>('/api/sa/decisions');
    const n = decisions.length;
    for (const id of ['sa-seg-badge']) {
      const b = $(id);
      b.hidden = n === 0;
      b.textContent = n > 99 ? '99+' : String(n);
    }
  } catch {
    /* SA 未就绪静默 */
  }
}

/* ---------- SA Tab 状态点(#tab-sa-dot / #tab-sa-count,三态) ---------- */

type SaStatus = 'standby' | 'working' | 'decision';
let saStatusBusy = false;

function setSaStatus(state: SaStatus, n = 0): void {
  const dot = $('tab-sa-dot');
  const count = $('tab-sa-count');
  dot.classList.remove('work', 'decide');
  if (state === 'working') dot.classList.add('work');
  else if (state === 'decision') dot.classList.add('decide');
  dot.hidden = state === 'standby';
  count.hidden = state !== 'decision';
  if (state === 'decision') count.textContent = n > 99 ? '99+' : String(n);
}

/** 数据源:decisions(N>0 → 待你决策)> tasks(有在途 → 工作中)> 待命;sa 事件/60s/boot 驱动 */
async function refreshSaStatus(): Promise<void> {
  if (saStatusBusy) return;
  saStatusBusy = true;
  try {
    const [decisions, tasks] = await Promise.all([
      getJson<SaDecision[]>('/api/sa/decisions').catch(() => [] as SaDecision[]),
      getJson<SaTaskItem[]>('/api/sa/tasks').catch(() => [] as SaTaskItem[]),
    ]);
    if (decisions.length > 0) setSaStatus('decision', decisions.length);
    else if (tasks.some((t) => t.status === 'in_progress' || t.status === 'review')) setSaStatus('working');
    else setSaStatus('standby');
  } finally {
    saStatusBusy = false;
  }
}

let saStatusTick: ReturnType<typeof setInterval> | null = null;
function startSaStatusTick(): void {
  if (saStatusTick) return;
  void refreshSaStatus();
  saStatusTick = setInterval(() => void refreshSaStatus(), 60_000);
}

/* 看板:按状态分组(待你决策警示置顶/进行中/待验收/观察中/已完成折叠) */
const SA_SECTIONS: { status: SaTaskItem['status'] | 'done'; label: string }[] = [
  { status: 'decision', label: '待你决策' },
  { status: 'in_progress', label: '进行中' },
  { status: 'review', label: '待验收' },
  { status: 'watching', label: '观察中' },
  { status: 'done', label: '已完成' },
];
let saDoneOpen = false;

async function refreshSaBoard(): Promise<void> {
  const board = $('sa-board');
  let tasks: SaTaskItem[];
  try {
    tasks = await getJson<SaTaskItem[]>('/api/sa/tasks');
  } catch {
    if (saSeg === 'board') board.innerHTML = '<div class="sa-hint">任务加载失败</div>';
    return;
  }
  if (saSeg !== 'board') return;
  board.innerHTML = '';
  if (tasks.length === 0) {
    board.innerHTML = '<div class="sa-hint">还没有任务，去「对话」里跟 SA 说点什么。</div>';
    return;
  }
  for (const sec of SA_SECTIONS) {
    const list = tasks.filter((t) => t.status === sec.status);
    const isDone = sec.status === 'done';
    if (isDone && !saDoneOpen) {
      if (list.length > 0) {
        const toggle = document.createElement('button');
        toggle.className = 'sa-done-toggle';
        toggle.textContent = `▸ 已完成 ${list.length}`;
        toggle.addEventListener('click', () => {
          saDoneOpen = true;
          void refreshSaBoard();
        });
        board.appendChild(toggle);
      }
      continue;
    }
    const head = document.createElement('div');
    head.className = 'sa-sec-head' + (sec.status === 'decision' ? ' amber' : '');
    // 节头:12px muted 小标题 + 计数徽标
    const labelEl = document.createElement('span');
    labelEl.textContent = isDone ? `▾ 已完成` : sec.label;
    const countEl = document.createElement('span');
    countEl.className = 'sa-sec-count';
    countEl.textContent = String(list.length);
    head.append(labelEl, countEl);
    if (isDone) {
      head.classList.add('sa-done-head');
      head.addEventListener('click', () => {
        saDoneOpen = false;
        void refreshSaBoard();
      });
    }
    board.appendChild(head);
    for (const t of list) board.appendChild(makeSaCard(t));
  }

  // 回执区并入看板(状态分节下方)
  const inboxHead = document.createElement('div');
  inboxHead.className = 'sa-sec-head';
  inboxHead.textContent = '回执';
  const inboxList = document.createElement('div');
  inboxList.id = 'sa-inbox-list';
  inboxList.innerHTML = '<div class="sa-hint">加载中…</div>';
  board.append(inboxHead, inboxList);
  void refreshSaInbox();
}

/** 任务卡:decision/review 带 ✓通过 ✗打回(内联意见框);点卡片展开详情 */
function makeSaCard(t: SaTaskItem): HTMLElement {
  const el = document.createElement('div');
  el.className = 'sa-card' + (t.status === 'decision' ? ' amber' : '');

  const goal = document.createElement('div');
  goal.className = 'sa-card-goal';
  goal.textContent = t.goal || t.title || t.taskId;
  const meta = document.createElement('div');
  meta.className = 'sa-card-meta';
  const id = document.createElement('span');
  id.className = 'sa-card-id';
  id.textContent = t.taskId;
  meta.appendChild(id);
  const st = document.createElement('span');
  st.className = 'sa-card-status' + (t.status === 'decision' ? ' amber' : '');
  st.textContent = t.status === 'decision' ? '需要你拍板' : t.status === 'review' ? 'SA 验收中' : '';
  if (st.textContent) meta.appendChild(st);
  if (t.rounds > 0) {
    const rounds = document.createElement('span');
    rounds.className = 'sa-card-rounds';
    rounds.textContent = `已打回 ${t.rounds} 轮`;
    meta.appendChild(rounds);
  }
  el.append(goal, meta);
  // 3 轮:卡片顶部琥珀警告条
  if (t.rounds >= 3) {
    const warn = document.createElement('div');
    warn.className = 'sa-rounds-bar';
    warn.textContent = '已打回 3 轮，建议直接介入';
    el.appendChild(warn);
  }

  // 详情手风琴(点击非按钮区展开)
  const detail = document.createElement('div');
  detail.className = 'sa-card-detail';
  detail.hidden = true;
  const acc = document.createElement('div');
  acc.className = 'sa-card-acc';
  acc.textContent = t.acceptance || '(未填验收标准)';
  detail.appendChild(acc);
  if (t.lastVerdict) {
    const verdict = document.createElement('blockquote');
    verdict.className = 'sa-card-verdict';
    verdict.textContent = t.lastVerdict;
    detail.appendChild(verdict);
  }
  const time = document.createElement('div');
  time.className = 'sa-card-time';
  time.textContent = `更新 ${relTime(t.updatedAt)}`;
  detail.appendChild(time);
  el.appendChild(detail);

  if (t.status === 'decision' || t.status === 'review') {
    // footer:文字按钮(通过=accent 文字 / 打回=danger 文字),不再是色块按钮
    const actions = document.createElement('div');
    actions.className = 'sa-card-actions';
    const approve = document.createElement('button');
    approve.className = 'sa-act txt-ok';
    approve.textContent = '通过';
    const reject = document.createElement('button');
    reject.className = 'sa-act txt-no';
    reject.textContent = '打回';
    actions.append(approve, reject);
    el.appendChild(actions);

    const setBusy = (busy: boolean) => {
      approve.disabled = busy;
      reject.disabled = busy;
    };
    approve.addEventListener('click', (e) => {
      e.stopPropagation();
      setBusy(true);
      void post<{ ok: boolean; reason?: string }>('/api/sa/review', { taskId: t.taskId, action: 'approve' })
        .then((r) => {
          if (r.ok) {
            showToast('已通过，任务落入已完成');
            el.classList.add('leaving');
            setTimeout(() => void refreshSaBoard().then(refreshSaBadge), 240);
          } else if (r.reason === 'worker-gone') showToast('worker session 已不存在');
          else showToast(`通过失败:${r.reason ?? '未知原因'}`);
        })
        .catch((err) => showToast(`通过失败:${String(err)}`))
        .finally(() => setBusy(false));
    });
    reject.addEventListener('click', (e) => {
      e.stopPropagation();
      actions.remove();
      const form = document.createElement('div');
      form.className = 'sa-reject-form';
      const textarea = document.createElement('textarea');
      textarea.placeholder = '告诉 worker 哪里不对、怎么改';
      textarea.rows = 3;
      const row = document.createElement('div');
      row.className = 'sa-card-actions';
      const submit = document.createElement('button');
      submit.className = 'sa-act no';
      submit.textContent = '提交打回';
      const cancel = document.createElement('button');
      cancel.className = 'sa-act';
      cancel.textContent = '取消';
      row.append(submit, cancel);
      form.append(textarea, row);
      el.appendChild(form);
      textarea.focus();
      cancel.addEventListener('click', (ev) => {
        ev.stopPropagation();
        form.remove();
        el.appendChild(actions);
      });
      const doSubmit = () => {
        setBusy(true);
        submit.disabled = true;
        void post<{ ok: boolean; reason?: string }>('/api/sa/review', {
          taskId: t.taskId,
          action: 'reject',
          comment: textarea.value.trim() || undefined,
        })
          .then((r) => {
            if (r.ok) {
              showToast('已打回，worker 将收到修改意见');
              el.classList.add('leaving');
              setTimeout(() => void refreshSaBoard().then(refreshSaBadge), 240);
            } else if (r.reason === 'rounds-exceeded') showToast('已打回 3 轮，建议直接介入处理');
            else if (r.reason === 'worker-gone') showToast('worker session 已不存在');
            else showToast(`打回失败:${r.reason ?? '未知原因'}`);
          })
          .catch((err) => showToast(`打回失败:${String(err)}`))
          .finally(() => {
            setBusy(false);
            submit.disabled = false;
          });
      };
      submit.addEventListener('click', (ev) => {
        ev.stopPropagation();
        doSubmit();
      });
      textarea.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
          ev.preventDefault();
          doSubmit();
        }
      });
    });
  }

  el.addEventListener('click', () => {
    detail.hidden = !detail.hidden;
  });
  return el;
}

/* 回执流(并入看板 tab,状态分节下方) */
async function refreshSaInbox(): Promise<void> {
  const box = document.getElementById('sa-inbox-list');
  if (!box) return;
  let items: { file: string; taskId: string; at: number; preview: string }[];
  try {
    items = await getJson('/api/sa/inbox');
  } catch {
    box.innerHTML = '<div class="sa-hint">回执加载失败</div>';
    return;
  }
  box.innerHTML = '';
  if (items.length === 0) {
    box.innerHTML = '<div class="sa-hint">还没有回执。worker 完成任务后会投到 inbox/。</div>';
    return;
  }
  for (const it of items) {
    const row = document.createElement('button');
    row.className = 'sa-inbox-row';
    const head = document.createElement('span');
    head.className = 'sa-inbox-head';
    const id = document.createElement('span');
    id.className = 'sa-card-id';
    id.textContent = it.taskId || '(无 taskId)';
    const time = document.createElement('span');
    time.className = 'sa-inbox-time';
    time.textContent = relTime(it.at);
    head.append(id, time);
    const preview = document.createElement('span');
    preview.className = 'sa-inbox-preview';
    preview.textContent = it.preview;
    row.append(head, preview);
    row.addEventListener('click', () => void openSaInboxModal(it.file, it.taskId));
    box.appendChild(row);
  }
}

async function openSaInboxModal(file: string, taskId: string): Promise<void> {
  const modal = $('sa-modal');
  $('sa-modal-title').textContent = `回执 · ${taskId || file}`;
  const body = $('sa-modal-body');
  body.textContent = '加载中…';
  modal.classList.add('show');
  try {
    const { content } = await getJson<{ content: string }>(`/api/sa/inbox-file?file=${encodeURIComponent(file)}`);
    body.textContent = content ?? '(回执文件已被清理)';
  } catch (err) {
    body.textContent = `读取失败:${String(err)}`;
  }
}
$('sa-modal-close').addEventListener('click', () => $('sa-modal').classList.remove('show'));
$('sa-modal').addEventListener('click', (e) => {
  if (e.target === $('sa-modal')) $('sa-modal').classList.remove('show');
});

void refreshSaBadge();

// ---------- 语音(识别结果实时渲染进输入框;recognizer 优先,MediaRecorder 兜底) ----------

/** 语音渲染目标(moon 主输入 / chat·SA 工厂输入区共用一套实时渲染) */
interface VoiceTarget {
  /** interim:最终累计稿 + 中间稿实时入框(listening 灰字态由实现决定) */
  render(finalText: string, interim: string): void;
  /** final 落定:写入正式文本(恢复正常色) */
  commit(finalText: string): void;
  /** 结束清理(onend/onerror 收尾,去 listening 态) */
  done(): void;
  /** 录音起止的视觉开关(如语音钮变红) */
  setActive?(on: boolean): void;
}
let isRecording = false;
let useRecorder = false;
let voiceTarget: VoiceTarget | null = null;

async function startRecording(target: VoiceTarget): Promise<void> {
  if (isRecording) return;
  if (!window.isSecureContext) {
    openHttpsGuide();
    return;
  }
  if (!recognizer.available && !AudioRecorder.isSupported()) {
    showToast('当前浏览器不支持语音识别');
    return;
  }
  stopTts();
  isRecording = true;
  voiceTarget = target;
  target.setActive?.(true);
  useRecorder = !recognizer.available && AudioRecorder.isSupported();
  moon.setSpeaking(true);
  moonGlow.classList.add('active');
  background.classList.add('speaking');
  if (useRecorder) {
    showToast('使用录音兜底');
    void recorder.start();
  } else {
    recognizer.start();
  }
}

function stopRecording(): void {
  if (!isRecording) return;
  isRecording = false;
  voiceTarget?.setActive?.(false);
  clearAudioVisuals();
  if (useRecorder) recorder.stop();
  else recognizer.stop(); // onend → onResult(commit)→ onEnd(done)
}

recognizer.onResult = (text) => {
  voiceTarget?.commit(text); // final 直接落输入框,不再有确认弹窗
};
recognizer.onError = (err) => {
  isRecording = false;
  clearAudioVisuals();
  voiceTarget?.done();
  voiceTarget = null;
  if (err === 'no-match') showToast('没听清，请重试');
  else if (err !== 'aborted') showToast(`语音错误: ${err}`);
};
recognizer.onInterim = (finalText, interim) => {
  voiceTarget?.render(finalText, interim); // 实时稿入框
};
recognizer.onEnd = () => {
  isRecording = false; // 自然结束也要复位,否则后续 startRecording 全被挡
  clearAudioVisuals();
  voiceTarget?.done();
  voiceTarget = null;
};
recorder.onResult = (base64, format) => {
  // 兜底上传 ASR(契约:/api/asr 本期 501 占位)
  void post('/api/asr', { audio: base64, format })
    .then(() => showToast('识别完成'))
    .catch(() => showToast('语音兜底识别未就绪，请重说或打字'))
    .finally(() => {
      isRecording = false;
      clearAudioVisuals();
      voiceTarget?.done();
      voiceTarget = null;
    });
};
recorder.onError = (err) => {
  const messages: Record<string, string> = {
    not_supported: '浏览器不支持录音',
    mic_denied: '麦克风权限被拒绝',
    empty_recording: '录音为空',
  };
  showToast(messages[err] ?? `录音错误: ${err}`);
};

/* HTTPS 指引(非 secure context) */
function openHttpsGuide(): void {
  const httpsUrl = `https://${location.hostname}:8923${location.pathname}`;
  const steps = [
    '手机和电脑连同一局域网；桌面端已开启 HTTPS（默认端口 8923）。',
    `手机 Safari 打开 <code>${httpsUrl}ca.pem</code> 下载 CA 证书（也可在电脑上下载后隔空投送）。`,
    'iOS：设置 → 通用 → VPN与设备管理 → 安装该描述文件。',
    '设置 → 通用 → 关于本机 → 证书信任设置 → 对该证书启用完全信任。',
    `用 <code>${httpsUrl}</code> 重新打开本页，即可使用语音。`,
  ];
  $('guide-steps').innerHTML = steps.map((s) => `<li>${s}</li>`).join('');
  ($('guide-open') as HTMLAnchorElement).href = httpsUrl;
  guideModal.classList.add('show');
}
$('guide-close').addEventListener('click', () => guideModal.classList.remove('show'));
guideModal.addEventListener('click', (e) => {
  if (e.target === guideModal) guideModal.classList.remove('show');
});

// ---------- session 抽屉(底部抽屉式项目树) ----------

const collapsedGroups = new Set<string>();

function relTime(ts: number): string {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)}分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)}小时前`;
  return `${Math.floor(diff / 86400_000)}天前`;
}

async function loadTree(): Promise<void> {
  try {
    treeData = await getJson<TreeData>('/api/tree');
    // 首次:恢复上次选中;没有则选最近活跃
    if (!currentSession && treeData) {
      const all = treeData.projects.flatMap((p) => p.sessions);
      const lastId = localStorage.getItem(SESSION_KEY);
      const restored = all.find((s) => s.id === lastId) ?? all.sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (restored) {
        currentSession = restored;
        markSeen(restored.id); // 恢复选中视为已读
        syncTbLabel();
        hub.attachSession(restored.id);
        void panelSetSessionWithRetry(restored.id);
      } else {
        syncTbLabel();
      }
    }
    detectReview(); // 树刷新驱动「待检查」检测(tree-changed 每次 ~2s)
  } catch (err) {
    if (String(err) !== 'Error: unauthorized') showToast(`加载失败:${String(err)}`);
  }
}

// ---------- 抽屉三档(Pin / Project / Recent)+ 搜索 + 新建 ----------
interface ArchivedSession {
  id: string;
  title: string;
  updatedAt: number;
  lastPrompt: string;
  project: string;
}
let archivedSessions: ArchivedSession[] = [];
type DrawerTab = 'pin' | 'project' | 'recent' | 'archived';
let drawerTab: DrawerTab = (localStorage.getItem('kimi-drawer-tab') as DrawerTab | null) ?? 'project';
let drawerQuery = '';
const drawerSearch = $('drawer-search') as unknown as HTMLInputElement;
const drawerNew = $('drawer-new') as HTMLButtonElement;

function syncDrawerTabs(): void {
  document.querySelectorAll('.drawer-tabs button').forEach((el) =>
    el.classList.toggle('on', (el as HTMLElement).dataset.dtab === drawerTab),
  );
  const archBtn = document.querySelector('.drawer-tabs button[data-dtab="archived"]') as HTMLButtonElement | null;
  if (archBtn) archBtn.textContent = 'Archive'; // 与其他 tab 命名一致,不带计数
}
document.querySelectorAll('.drawer-tabs button').forEach((el) =>
  el.addEventListener('click', () => {
    drawerTab = (el as HTMLElement).dataset.dtab as DrawerTab;
    localStorage.setItem('kimi-drawer-tab', drawerTab);
    renderDrawer();
  }),
);
drawerSearch.addEventListener('input', () => {
  drawerQuery = drawerSearch.value.trim().toLowerCase();
  renderDrawer();
});

function renderDrawer(): void {
  syncDrawerTabs();
  drawerTree.innerHTML = '';
  if (!treeData || treeData.projects.length === 0) {
    drawerTree.innerHTML = '<div class="drawer-empty">还没有会话，在桌面端创建后刷新</div>';
    return;
  }
  const all = treeData.projects.flatMap((p) => p.sessions);
  // 搜索态:跨档统一结果列表(title/lastPrompt 过滤,updatedAt 倒序)
  if (drawerQuery && drawerTab === 'archived') {
    const hits = archivedSessions
      .filter((a) => a.title.toLowerCase().includes(drawerQuery) || (a.lastPrompt ?? '').toLowerCase().includes(drawerQuery))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 30);
    if (hits.length === 0) {
      drawerTree.innerHTML = '<div class="drawer-empty">没有匹配的会话</div>';
      return;
    }
    const head = document.createElement('div');
    head.className = 'drawer-proj-head static';
    head.textContent = `搜索 ${hits.length} 个结果`;
    drawerTree.appendChild(head);
    for (const a of hits) drawerTree.appendChild(makeArchivedRow(a));
    return;
  }
  if (drawerQuery) {
    const hits = all
      .filter((s) => sessLabel(s).toLowerCase().includes(drawerQuery) || (s.lastPrompt ?? '').toLowerCase().includes(drawerQuery))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 30);
    if (hits.length === 0) {
      drawerTree.innerHTML = '<div class="drawer-empty">没有匹配的会话</div>';
      return;
    }
    const head = document.createElement('div');
    head.className = 'drawer-proj-head static';
    head.textContent = `搜索 ${hits.length} 个结果`;
    drawerTree.appendChild(head);
    for (const s of hits) drawerTree.appendChild(makeDrawerRow(s));
    return;
  }
  if (drawerTab === 'archived') {
    if (archivedSessions.length === 0) {
      drawerTree.innerHTML = '<div class="drawer-empty">没有已归档的会话</div>';
      return;
    }
    const sorted = [...archivedSessions].sort((a, b) => b.updatedAt - a.updatedAt); // updatedAt 倒序
    for (const a of sorted) drawerTree.appendChild(makeArchivedRow(a));
    return;
  }
  if (drawerTab === 'pin') {
    const pins = all.filter((s) => s.pinned).sort((a, b) => b.updatedAt - a.updatedAt);
    if (pins.length === 0) {
      drawerTree.innerHTML = '<div class="drawer-empty">没有置顶会话，在桌面端置顶后显示在这里</div>';
    } else {
      for (const s of pins) drawerTree.appendChild(makeDrawerRow(s));
    }
    return;
  }
  if (drawerTab === 'recent') {
    // Recent:跨项目最近 20 条
    const recent = [...all].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 20);
    for (const s of recent) drawerTree.appendChild(makeDrawerRow(s));
    return;
  }
  // Project:项目树(hot 自动展开/折叠记忆;项目行右侧 ➕ 在此项目下新建)
  for (const p of treeData.projects) {
    const key = p.cwd || p.dirName;
    const hot = p.sessions.some((s) => s.busy || s.hasUpdate);
    const expanded = collapsedGroups.has(key) ? false : hot || !collapsedGroups.has(`!${key}`);
    const head = document.createElement('button');
    head.className = 'drawer-proj-head';
    const arrow = document.createElement('span');
    arrow.className = 'drawer-proj-arrow';
    arrow.textContent = expanded ? '∨' : '›';
    const glyph = document.createElement('span');
    glyph.className = 'drawer-glyph';
    glyph.innerHTML = DRAWER_FOLDER_SVG;
    const name = document.createElement('span');
    name.className = 'drawer-proj-name';
    name.textContent = p.name ?? p.dirName;
    const meta = document.createElement('span');
    meta.className = 'drawer-proj-meta';
    meta.textContent = `(${p.sessions.length})`;
    const add = document.createElement('span');
    add.className = 'drawer-proj-add';
    add.textContent = '＋';
    add.title = '在此项目下新建会话';
    add.addEventListener('click', (e) => {
      e.stopPropagation(); // 不触发折叠
      void createSessionInProject(p.cwd);
    });
    head.append(arrow, glyph, name, meta, add);
    drawerTree.appendChild(head);

    const listEl = document.createElement('div');
    listEl.style.display = expanded ? '' : 'none';
    for (const s of p.sessions) listEl.appendChild(makeDrawerRow(s));
    drawerTree.appendChild(listEl);

    head.addEventListener('click', () => {
      const nowExpanded = listEl.style.display !== 'none';
      listEl.style.display = nowExpanded ? 'none' : '';
      arrow.textContent = nowExpanded ? '›' : '∨';
      if (nowExpanded) collapsedGroups.add(key);
      else collapsedGroups.delete(key);
    });
  }
  const hint = document.createElement('div');
  hint.className = 'drawer-new-proj-hint';
  hint.textContent = '新项目请在桌面端创建';
  drawerTree.appendChild(hint);
}

const DRAWER_RESTORE_SVG =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg>';

function makeArchivedRow(a: ArchivedSession): HTMLElement {
  const row = document.createElement('div');
  row.className = 'drawer-sess';
  const glyph = document.createElement('span');
  glyph.className = 'drawer-glyph';
  glyph.innerHTML = DRAWER_BUBBLE_SVG;
  const main = document.createElement('div');
  main.className = 'drawer-sess-main';
  const title = document.createElement('div');
  title.className = 'drawer-sess-title';
  title.textContent = a.title || a.lastPrompt?.slice(0, 30) || a.id.slice(0, 12);
  const sub = document.createElement('div');
  sub.className = 'drawer-sess-excerpt';
  // 副行:项目名(小字);lastPrompt 与标题不同则附上
  sub.textContent =
    a.project + (a.lastPrompt && a.lastPrompt.slice(0, 30) !== title.textContent ? ` · ${a.lastPrompt.slice(0, 30)}` : '');
  main.append(title, sub);
  const meta = document.createElement('span');
  meta.className = 'drawer-sess-meta';
  const time = document.createElement('span');
  time.className = 'drawer-sess-time';
  time.textContent = relTime(a.updatedAt);
  meta.appendChild(time);
  row.append(glyph, main, meta);
  // 点行 = 只读打开查看(不自动恢复)
  row.addEventListener('click', () => {
    if (drSuppressClick) {
      drSuppressClick = false;
      return;
    }
    if (row.style.transform) return;
    closeDrawer();
    setSession({
      id: a.id,
      title: title.textContent ?? '',
      updatedAt: a.updatedAt,
      lastMessage: '',
      lastPrompt: a.lastPrompt ?? '',
      pinned: false,
      busy: false,
      hasUpdate: false,
    });
    setSpace('chat');
  });
  // 右滑恢复(归档手势同套;主色按钮)
  const wrap = document.createElement('div');
  wrap.className = 'dr-swipe-wrap';
  const bg = document.createElement('div');
  bg.className = 'dr-swipe-bg';
  const act = document.createElement('button');
  act.className = 'dr-archive-btn restore';
  act.innerHTML = `${DRAWER_RESTORE_SVG}<span>恢复</span>`;
  act.addEventListener('click', () => restoreSession(a, wrap));
  bg.appendChild(act);
  wrap.append(bg, row);
  let sx = 0;
  let sy = 0;
  let dx = 0;
  let mode: 'none' | 'h' | 'v' = 'none';
  const resetRow = (): void => {
    row.style.transition = 'transform .2s ease';
    row.style.transform = '';
    window.setTimeout(() => (row.style.transition = ''), 200);
  };
  row.addEventListener(
    'touchstart',
    (e) => {
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
      dx = 0;
      mode = 'none';
    },
    { passive: true },
  );
  row.addEventListener(
    'touchmove',
    (e) => {
      const tx = e.touches[0].clientX - sx;
      const ty = e.touches[0].clientY - sy;
      if (mode === 'none') mode = Math.abs(tx) > Math.abs(ty) ? 'h' : 'v';
      if (mode !== 'h' || tx <= 0) return;
      dx = tx;
      row.style.transform = `translateX(${Math.min(dx, 132)}px)`;
    },
    { passive: true },
  );
  row.addEventListener('touchend', () => {
    if (mode === 'h' && dx > 120) {
      restoreSession(a, wrap); // 宽滑直接恢复
      return;
    }
    if (mode === 'h' && dx > 60) {
      drSuppressClick = true;
      row.style.transition = 'transform .2s ease';
      row.style.transform = 'translateX(120px)';
      window.setTimeout(() => (row.style.transition = ''), 200);
    } else {
      if (Math.abs(dx) > 10) drSuppressClick = true;
      resetRow();
    }
    dx = 0;
    mode = 'none';
  });
  return wrap;
}

/** 恢复:收起动画移除 + archived:false + toast;N 即时减一,归零自动退回主列表 */
function restoreSession(a: ArchivedSession, wrap: HTMLElement): void {
  wrap.style.height = `${wrap.offsetHeight}px`;
  wrap.style.overflow = 'hidden';
  wrap.style.transition = 'height .25s ease, opacity .25s ease';
  requestAnimationFrame(() => {
    wrap.style.height = '0';
    wrap.style.opacity = '0';
  });
  void post('/api/sessions/archive', { sid: a.id, archived: false })
    .then(() => {
      showToast('已恢复', 2000);
      archivedSessions = archivedSessions.filter((x) => x.id !== a.id);
      void loadTree(); // 回树,三档列表同步
      if (drawerTab === 'archived') renderDrawer(); // 归档 tab 行移除 + N 减一
      else syncDrawerTabs(); // 其它 tab:只更新归档计数文案
    })
    .catch((err) => showToast(`恢复失败:${String(err)}`));
  window.setTimeout(() => wrap.remove(), 260);
}

// ---------- 新建 session(右上 ➕ 与项目行 ➕ 同一链路:零确认) ----------

let creatingSession = false;
async function createSessionInProject(cwd: string): Promise<void> {
  if (creatingSession || !cwd) return;
  creatingSession = true;
  drawerNew.classList.add('spinning'); // 转圈防抖
  try {
    const r = await post<{ sessionId: string }>('/api/new-session', { cwd });
    closeDrawer();
    const now = Date.now();
    setSession({
      id: r.sessionId,
      title: '',
      updatedAt: now,
      lastMessage: '',
      lastPrompt: '',
      pinned: false,
      busy: false,
      hasUpdate: false,
    });
    setSpace('chat');
    void loadTree();
  } catch (err) {
    showToast(`创建失败:${String(err)}`);
  } finally {
    creatingSession = false;
    drawerNew.classList.remove('spinning');
  }
}

drawerNew.addEventListener('click', () => {
  // 当前选中会话所在项目;没有选中会话时用第一个项目
  const cwd = currentProjectCwd() || treeData?.projects[0]?.cwd || '';
  void createSessionInProject(cwd);
});

const DRAWER_BUBBLE_SVG =
  '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-8 8H5l-2 2V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8z"/></svg>';
const DRAWER_FOLDER_SVG =
  '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/></svg>';

function makeDrawerRow(s: RemoteSession): HTMLElement {
  const row = document.createElement('div');
  row.className = 'drawer-sess' + (currentSession?.id === s.id ? ' current' : '');
  const glyph = document.createElement('span');
  glyph.className = 'drawer-glyph';
  glyph.innerHTML = DRAWER_BUBBLE_SVG;
  const main = document.createElement('div');
  main.className = 'drawer-sess-main';
  const title = document.createElement('div');
  title.className = 'drawer-sess-title';
  title.textContent = sessLabel(s);
  main.appendChild(title);
  // 副行:lastPrompt 与标题不同时才显示(单行截断)
  if (s.lastPrompt && s.lastPrompt.slice(0, 30) !== title.textContent) {
    const excerpt = document.createElement('div');
    excerpt.className = 'drawer-sess-excerpt';
    excerpt.textContent = s.lastPrompt.slice(0, 60);
    main.appendChild(excerpt);
  }
  const meta = document.createElement('span');
  meta.className = 'drawer-sess-meta';
  const time = document.createElement('span');
  time.className = 'drawer-sess-time';
  time.textContent = relTime(s.updatedAt);
  meta.appendChild(time);
  // 状态点克制化:busy=右侧绿点,hasUpdate=右侧 accent 点
  if (s.busy) {
    const run = document.createElement('span');
    run.className = 'drawer-run-dot';
    meta.appendChild(run);
  } else if (s.hasUpdate) {
    const upd = document.createElement('span');
    upd.className = 'drawer-upd-dot';
    meta.appendChild(upd);
  }
  row.append(glyph, main, meta);
  // 点行跳转;动作露出态先收拢不跳转
  row.addEventListener('click', () => {
    if (drSuppressClick) {
      drSuppressClick = false;
      return;
    }
    if (row.style.transform) {
      resetDrRow();
      return;
    }
    closeDrawer();
    setSession(s);
  });
  // 右滑归档(任务段同款:横向意图判定 |dx|>|dy| 才抢;跟手位移;阈值停靠,点按触发)
  const wrap = document.createElement('div');
  wrap.className = 'dr-swipe-wrap';
  wrap.dataset.tid = s.id;
  const bg = document.createElement('div');
  bg.className = 'dr-swipe-bg';
  const renameBtn = document.createElement('button');
  renameBtn.className = 'dr-archive-btn rename';
  renameBtn.innerHTML = `${DRAWER_RENAME_SVG}<span>改名</span>`;
  renameBtn.addEventListener('click', () => openRenameModal(s));
  const act = document.createElement('button');
  act.className = 'dr-archive-btn';
  act.innerHTML = `${DRAWER_ARCHIVE_SVG}<span>归档</span>`;
  act.addEventListener('click', () => archiveSession(s, wrap));
  bg.append(renameBtn, act);
  wrap.append(bg, row);
  let sx = 0;
  let sy = 0;
  let dx = 0;
  let mode: 'none' | 'h' | 'v' = 'none';
  const resetDrRow = (): void => {
    row.style.transition = 'transform .2s ease';
    row.style.transform = '';
    window.setTimeout(() => (row.style.transition = ''), 200);
  };
  row.addEventListener(
    'touchstart',
    (e) => {
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
      dx = 0;
      mode = 'none';
    },
    { passive: true },
  );
  row.addEventListener(
    'touchmove',
    (e) => {
      const tx = e.touches[0].clientX - sx;
      const ty = e.touches[0].clientY - sy;
      if (mode === 'none') mode = Math.abs(tx) > Math.abs(ty) ? 'h' : 'v';
      if (mode !== 'h' || tx <= 0) return;
      dx = tx;
      row.style.transform = `translateX(${Math.min(dx, 200)}px)`; // 右滑跟手(改名/归档露出)
    },
    { passive: true },
  );
  row.addEventListener('touchend', () => {
    if (mode === 'h' && dx > 60) {
      drSuppressClick = true;
      row.style.transition = 'transform .2s ease';
      row.style.transform = 'translateX(196px)'; // 停靠:露出「改名 / 归档」待点按
      window.setTimeout(() => (row.style.transition = ''), 200);
    } else {
      if (Math.abs(dx) > 10) drSuppressClick = true;
      resetDrRow(); // 不归档则回弹
    }
    dx = 0;
    mode = 'none';
  });
  return wrap;
}

// ---------- 右滑归档(撤销 = 唯一后悔药;恢复通道在桌面端右键菜单) ----------

const DRAWER_ARCHIVE_SVG =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9"/><path d="M10 13h4"/></svg>';
let drSuppressClick = false;

/** 归档:行高度收起动画 + 调端点 + undo 条(4s);失败回弹 */
function archiveSession(s: RemoteSession, wrap: HTMLElement): void {
  wrap.style.height = `${wrap.offsetHeight}px`;
  wrap.style.overflow = 'hidden';
  wrap.style.transition = 'height .25s ease, opacity .25s ease';
  requestAnimationFrame(() => {
    wrap.style.height = '0';
    wrap.style.opacity = '0';
  });
  void post('/api/sessions/archive', { sid: s.id, archived: true })
    .then(() => loadTree().then(() => renderDrawer())) // 拿新树后再重渲,防陈旧回魂
    .catch((err) => showToast(`归档失败:${String(err)}`));
  showDrawerUndo(s);
  window.setTimeout(() => wrap.remove(), 260); // 高度收起后移除节点(重渲前也有正确视觉)
}

const DRAWER_RENAME_SVG =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>';

/** 「修改名称」modal(底部弹层;预填当前标题,空标题禁用,保存 POST /api/sessions/rename) */
const drRename = $('dr-rename');
const drRenameInput = $('dr-rename-input') as unknown as HTMLInputElement;
const drRenameSave = $('dr-rename-save') as HTMLButtonElement;
let renameTarget: RemoteSession | null = null;

function openRenameModal(s: RemoteSession): void {
  renameTarget = s;
  drRenameInput.value = sessLabel(s);
  syncRenameSave();
  drRename.hidden = false;
  drRenameInput.focus();
  drRenameInput.select();
  // 贴键盘上方(与 tf-add-sheet 同款 visualViewport 适配)
  if (window.visualViewport) {
    const vv = window.visualViewport;
    const apply = (): void => {
      const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      (drRename.querySelector('.tf-sheet') as HTMLElement).style.bottom = `${kb}px`;
    };
    vv.addEventListener('resize', apply, { once: true });
    apply();
  }
}

function closeRenameModal(): void {
  drRename.hidden = true;
  renameTarget = null;
}

function syncRenameSave(): void {
  drRenameSave.disabled = drRenameInput.value.trim().length === 0; // 空标题不允许
}
drRenameInput.addEventListener('input', syncRenameSave);
drRenameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('dr-rename-save').click();
  if (e.key === 'Escape') closeRenameModal();
});
$('dr-rename-cancel').addEventListener('click', closeRenameModal);
drRename.addEventListener('click', (e) => {
  if (e.target === drRename) closeRenameModal(); // 点遮罩关闭
});

$('dr-rename-save').addEventListener('click', () => {
  const s = renameTarget;
  if (!s) return;
  const t = drRenameInput.value.trim();
  if (!t) return;
  closeRenameModal();
  // 乐观更新:行标题即时变;titleCustom 标记后服务端扫描不覆盖
  s.title = t;
  const nameEl = $('drawer-tree').querySelector(`[data-tid="${s.id}"] .drawer-sess-title`);
  if (nameEl) nameEl.textContent = t; // 行标题即时更新(changed 扫描不覆盖 titleCustom)
  void post('/api/sessions/rename', { sid: s.id, title: t })
    .then(() => {
      showToast('已改名', 2000);
      void loadTree();
    })
    .catch((err) => showToast(`改名失败:${String(err)}`));
});

const drUndo = $('dr-undo');
let drawerUndo: { sid: string; timer: number } | null = null;

function showDrawerUndo(s: RemoteSession): void {
  if (drawerUndo) window.clearTimeout(drawerUndo.timer);
  drawerUndo = {
    sid: s.id,
    timer: window.setTimeout(() => {
      drawerUndo = null;
      drUndo.hidden = true;
    }, 4000),
  };
  drUndo.hidden = false;
}

$('dr-undo-btn').addEventListener('click', () => {
  if (!drawerUndo) return;
  window.clearTimeout(drawerUndo.timer);
  const sid = drawerUndo.sid;
  drawerUndo = null;
  drUndo.hidden = true;
  void post('/api/sessions/archive', { sid, archived: false })
    .then(() => loadTree().then(renderDrawer))
    .catch(() => showToast('撤销失败'));
});

async function refreshArchived(): Promise<void> {
  try {
    const r = await getJson<{ sessions: ArchivedSession[] }>('/api/archived');
    archivedSessions = r.sessions;
  } catch {
    archivedSessions = [];
  }
  if (!sessionDrawer.classList.contains('show')) return;
  if (drawerTab === 'archived') renderDrawer();
  else syncDrawerTabs(); // 更新 tab 文案
}

function openDrawer(): void {
  void loadTree().then(renderDrawer);
  void refreshArchived();
  sessionDrawer.classList.add('show');
}
function closeDrawer(): void {
  sessionDrawer.classList.remove('show');
}
$('tb-list').addEventListener('click', openDrawer); // 统一顶栏左钮 = 共享会话抽屉(chat 同款修复:原 cv-float-left 从未接线)

// ---------- moon 空白点按:日期/月相信息 隐藏⇄显示(localStorage 记忆) ----------
const MOON_INFO_KEY = 'kimi-remote-moon-info';
function applyMoonInfo(): void {
  const hidden = space === 'moon' && localStorage.getItem(MOON_INFO_KEY) === '0';
  $('top-bar').classList.toggle('faded', hidden);
}
document.addEventListener('click', (e) => {
  if (space !== 'moon') return;
  const t = e.target as HTMLElement;
  // 控件/卡片/抽屉/输入区不触发(点它们保留原行为)
  if (t.closest('button, a, input, textarea, select, #dock, #topbar, #tb-panel, #result-card, #perm-card, #session-drawer, #menu-drawer, .modal-card')) return;
  localStorage.setItem(MOON_INFO_KEY, localStorage.getItem(MOON_INFO_KEY) === '0' ? '1' : '0');
  applyMoonInfo();
});

// 顶栏小球:复刻桌面悬浮球神韵(src/renderer/ball)——整眼跟随/眨眼 140ms/转头 ±10°/呼吸(CSS)
const tbBall = $('tb-ball');
const tbFace = $('tb-face');
const tbEyes = Array.from(tbFace.querySelectorAll<HTMLElement>('.tb-eye'));
const TB_MAX_EYE = 2.5; // px(50px 球,桌面 58px 球用 3px 等比)

/** 整眼朝向某个视口坐标(桌面:跟随鼠标;手机:跟随手指,无触摸时随机游移) */
function tbLookAt(clientX: number, clientY: number): void {
  const r = tbBall.getBoundingClientRect();
  const dx = clientX - (r.left + r.width / 2);
  const dy = clientY - (r.top + r.height / 2);
  const len = Math.hypot(dx, dy) || 1;
  const ox = (dx / len) * TB_MAX_EYE;
  const oy = (dy / len) * TB_MAX_EYE;
  for (const e of tbEyes) e.style.transform = `translate(${ox.toFixed(1)}px, ${oy.toFixed(1)}px)`;
}
window.addEventListener('pointermove', (e) => tbLookAt(e.clientX, e.clientY), { passive: true });
(function tbDriftLoop(): void {
  window.setTimeout(() => {
    const r = tbBall.getBoundingClientRect();
    const a = Math.random() * Math.PI * 2;
    tbLookAt(r.left + r.width / 2 + Math.cos(a) * 500, r.top + r.height / 2 + Math.sin(a) * 500);
    tbDriftLoop();
  }, 2400 + Math.random() * 1600);
})();
(function tbBlinkLoop(): void {
  window.setTimeout(() => {
    tbFace.classList.add('blink'); // CSS: 双眼 scaleY(0.1)
    window.setTimeout(() => tbFace.classList.remove('blink'), 140);
    tbBlinkLoop();
  }, 3000 + Math.random() * 3000);
})();
(function tbTiltLoop(): void {
  window.setTimeout(() => {
    const cls = Math.random() < 0.5 ? 'tilt-left' : 'tilt-right';
    tbFace.classList.add(cls);
    window.setTimeout(() => tbFace.classList.remove(cls), 900 + Math.random() * 800);
    tbTiltLoop();
  }, 8000 + Math.random() * 7000);
})();

// ---------- 小球管家(「待检查」汇总:turn 已完成且未再打开的 session) ----------
// 检测通道:桥的 chunk/turn-done 只发对应 sid 的会话通道,手机只 attach 当前 session;
// 非当前 session 的活动只能经全局通道 tree-changed(树含 busy/updatedAt/lastMessage)。
// 故语义落地为:!busy(turn 已完成)且 updatedAt > lastSeen(此后未打开)→ 记一条。
const REVIEW_KEY = 'kimi-remote-review';
const SEEN_KEY = 'kimi-remote-lastseen';
interface ReviewEntry {
  title: string;
  preview: string;
  doneAt: number;
}
const lastSeen = new Map<string, number>(
  JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]') as [string, number][],
);
const pendingReview = new Map<string, ReviewEntry>(
  JSON.parse(localStorage.getItem(REVIEW_KEY) ?? '[]') as [string, ReviewEntry][],
);
function persistSeen(): void {
  localStorage.setItem(SEEN_KEY, JSON.stringify([...lastSeen]));
}
function persistReview(): void {
  localStorage.setItem(REVIEW_KEY, JSON.stringify([...pendingReview]));
}

const tbBadge = $('tb-ball-badge');
const tbPanel = $('tb-panel');

function syncReviewBadge(): void {
  const n = pendingReview.size;
  tbBadge.hidden = n === 0;
  tbBadge.textContent = n > 9 ? '9+' : String(n);
}

/** 选中即已读:任何入口(抽屉/面板/横幅/恢复)打开 session 都经这里 */
function markSeen(sid: string): void {
  lastSeen.set(sid, Date.now());
  persistSeen();
  if (pendingReview.delete(sid)) persistReview();
  syncReviewBadge();
  if (!tbPanel.hidden) renderReviewPanel();
}

/** 树刷新驱动检测:!busy 且 updatedAt > lastSeen → 记/覆盖一条;首遇 session 建基线(已有状态视为已读) */
function detectReview(): void {
  if (!treeData) return;
  let changed = false;
  let bootstrapped = false;
  for (const p of treeData.projects) {
    for (const s of p.sessions) {
      if (s.id === currentSession?.id) continue; // 正在看的不计
      const seen = lastSeen.get(s.id);
      if (seen === undefined) {
        lastSeen.set(s.id, s.updatedAt); // 基线:只追此后新活动,防首次打开全员待检查
        bootstrapped = true;
        continue;
      }
      if (s.busy || s.updatedAt <= seen) continue; // 进行中不算「已完成」;无新活动跳过
      const entry: ReviewEntry = {
        title: sessLabel(s),
        preview: (s.lastMessage ?? '').slice(0, 60),
        doneAt: s.updatedAt,
      };
      const prev = pendingReview.get(s.id);
      if (!prev || prev.doneAt !== entry.doneAt || prev.preview !== entry.preview || prev.title !== entry.title) {
        pendingReview.set(s.id, entry); // 同 sid 覆盖,一次 turn 只留一条
        changed = true;
      }
    }
  }
  if (bootstrapped) persistSeen();
  if (changed) persistReview();
  if (changed || bootstrapped) syncReviewBadge();
}

function renderReviewPanel(): void {
  const list = $('tb-panel-list');
  list.innerHTML = '';
  const sorted = [...pendingReview].sort((a, b) => b[1].doneAt - a[1].doneAt); // doneAt 倒序
  $('tb-panel-title').textContent = `待检查 ${sorted.length} 项`;
  for (const [sid, e] of sorted) {
    const item = document.createElement('div');
    item.className = 'tb-review-item';
    const main = document.createElement('div');
    main.className = 'tb-review-main';
    const title = document.createElement('div');
    title.className = 'tb-review-title';
    title.textContent = e.title;
    const prev = document.createElement('div');
    prev.className = 'tb-review-preview';
    prev.textContent = e.preview || '(无文本输出)';
    const time = document.createElement('div');
    time.className = 'tb-review-time';
    time.textContent = relTime(e.doneAt);
    main.append(title, prev);
    item.append(main, time);
    item.addEventListener('click', () => {
      const found = treeData?.projects.flatMap((p) => p.sessions).find((s) => s.id === sid);
      closeReviewPanel();
      if (found) {
        setSession(found); // setSession 内 markSeen:清该条 + lastSeen 置 now
        setSpace('chat');
      }
    });
    list.appendChild(item);
  }
}

function openReviewPanel(): void {
  renderReviewPanel();
  tbPanel.hidden = false;
}
function closeReviewPanel(): void {
  tbPanel.hidden = true;
}
tbBall.addEventListener('click', (e) => {
  e.stopPropagation(); // 防 document 关闭监听即开即合
  if (tbPanel.hidden) openReviewPanel();
  else closeReviewPanel();
});
$('tb-panel-clear').addEventListener('click', (e) => {
  e.stopPropagation();
  pendingReview.clear();
  persistReview();
  // 「全部已读」必须把 lastSeen 也推到现在:只清 pending 的话,下一轮 detectReview
  // 按 updatedAt > lastSeen 判定会全部复活(用户实测:点完全部已读,切 session 红点又回来)
  for (const p of treeData?.projects ?? []) {
    for (const sess of p.sessions) lastSeen.set(sess.id, Date.now());
  }
  persistSeen();
  syncReviewBadge();
  closeReviewPanel();
});
document.addEventListener('click', (e) => {
  if (tbPanel.hidden) return;
  const t = e.target as HTMLElement;
  if (!t.closest('#tb-panel') && !t.closest('#tb-ball')) closeReviewPanel();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeReviewPanel();
});
syncReviewBadge(); // boot:恢复 localStorage 里的待检查
sessionDrawer.addEventListener('click', (e) => {
  if (e.target === sessionDrawer) closeDrawer();
});

// ---------- Today(X 式时间线:平铺行 + 发丝分割线,非卡片) ----------

interface NewsItem {
  id: string;
  title: string;
  summary: string;
  source: string;
  url: string;
  publishedAt: number | string; // 契约是 epoch ms,实测部分源给 ISO 串/缺省——newsTime 统一容错
  image?: string; // 条目自带题图(房源类雷达)
  tags: string[];
  read: boolean;
  favorite: boolean;
}
interface Radar {
  id: string;
  name: string;
  icon: string;
  items: NewsItem[];
  enabled: boolean;
  lastRunAt: number;
}

let radars: Radar[] | null = null;
let todayFilter = 'all';
const TODAY_VISIT_KEY = 'kimi-remote-today-visit';
const TODAY_PAGE = 20; // 懒加载批次:数据一次拉全,DOM 分批渲染

type TodayRow =
  | { kind: 'item'; radar: Radar; item: NewsItem }
  | { kind: 'divider' };
let todayRows: TodayRow[] = [];
let todayRendered = 0;
let todayObserver: IntersectionObserver | null = null;

/** publishedAt 容错:number 直用,ISO 串 Date.parse,空/非法 → 0(不显示时间,绝不 NaN) */
function newsTime(v: number | string): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const p = Date.parse(String(v ?? ''));
  return Number.isFinite(p) ? p : 0;
}

// ---------- Today 题图(16:9;懒加载 + 并发 3 + sessionStorage 缓存 + GitHub 捷径) ----------

const ogCache = {
  get(u: string): string | null | undefined {
    try {
      const v = sessionStorage.getItem(`kimi-og:${u}`);
      return v === null ? undefined : v === '__none__' ? null : v;
    } catch {
      return undefined;
    }
  },
  set(u: string, img: string | null): void {
    try {
      sessionStorage.setItem(`kimi-og:${u}`, img ?? '__none__');
    } catch {
      /* quota 满则降级为不缓存 */
    }
  },
};
const heroTried = new Set<string>(); // 本渲染批内不再重试
let ogInflight = 0;
const ogQueue: (() => void)[] = [];

function ogPump(): void {
  while (ogInflight < 3 && ogQueue.length > 0) {
    ogInflight++;
    ogQueue.shift()!();
  }
}
/** 并发上限 3 的轻量队列 */
function ogSchedule(job: () => Promise<void>): void {
  ogQueue.push(() => {
    void job().finally(() => {
      ogInflight--;
      ogPump();
    });
  });
  ogPump();
}

/** 通用占位 logo(arXiv 全站同一张 logo 图,渲染出来是纯噪声,按无图处理) */
const OG_GENERIC_DENY = ['arxiv-logo-fb.png'];

/** /api/og 拉取(10s 超时;null/超时/失败都标记「无图」不再重试) */
async function fetchOg(url: string): Promise<string | null> {
  const cached = ogCache.get(url);
  if (cached !== undefined) return cached;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  let img: string | null = null;
  try {
    const r = await fetch(`/api/og?url=${encodeURIComponent(url)}`, { signal: ctrl.signal });
    if (r.ok) img = ((await r.json()) as { image: string | null }).image ?? null;
    if (img && OG_GENERIC_DENY.some((x) => img!.includes(x))) img = null; // 通用 logo 按无图
  } catch {
    img = null;
  } finally {
    clearTimeout(timer);
  }
  ogCache.set(url, img);
  return img;
}

/** 图片预载探测(只有真的能加载才允许渲染题图区) */
function probeImage(url: string): Promise<boolean> {
  return new Promise((res) => {
    const im = new Image();
    im.onload = () => res(true);
    im.onerror = () => res(false);
    im.src = url;
  });
}

/** 行进视口后调用:拿到图才渲染 16:9 题图区(插入 meta 与标题之间) */
function loadTodayHero(radar: Radar, item: NewsItem, srcEl: HTMLElement): void {
  if (heroTried.has(item.id)) return;
  heroTried.add(item.id);
  ogSchedule(async () => {
    let img: string | null = null;
    // 条目自带题图(房源类雷达):经 /api/proxy 中转(图床防盗链,手机直连会被拦)
    if (item.image) {
      const via = `/api/proxy?url=${encodeURIComponent(item.image)}`;
      if (await probeImage(via)) img = via;
    }
    // GitHub 捷径:精确两段路径直接用 opengraph.githubassets.com,省一跳;失败回退 /api/og
    const gh = !img && item.url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/?#]+)\/?(?:[?#].*)?$/);
    if (!img) {
      if (gh) {
        const direct = `https://opengraph.githubassets.com/1/${gh[1]}/${gh[2]}`;
        img = (await probeImage(direct)) ? direct : await fetchOg(item.url);
      } else {
        img = await fetchOg(item.url);
      }
    }
    if (!img) return; // 无图:不预留空间,版式与原来完全一致
    if (!(await probeImage(img))) {
      ogCache.set(item.url, null);
      return;
    }
    const hero = document.createElement('div');
    hero.className = 'today-hero';
    const el = document.createElement('img');
    el.src = img;
    el.alt = '';
    hero.appendChild(el);
    srcEl.after(hero); // load 成功才插入(淡入由 CSS 承担)
  });
}

const heroIO = new IntersectionObserver(
  (es) => {
    for (const e of es) {
      if (!e.isIntersecting) continue;
      heroIO.unobserve(e.target);
      const el = e.target as HTMLElement & { __loadHero?: () => void };
      el.__loadHero?.(); // 进视口才请求
    }
  },
  { rootMargin: '200px' },
);

async function refreshToday(): Promise<void> {
  try {
    radars = await getJson<Radar[]>('/api/radar/list');
  } catch {
    radars = null;
  }
  renderToday();
}

/** 源头像底色:radar id 哈希取色环,稳定 */
function radarHue(id: string): number {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

function renderToday(): void {
  const tabsEl = $('today-tabs');
  const feed = $('today-feed');
  tabsEl.innerHTML = '';
  feed.innerHTML = '';
  todayObserver?.disconnect();
  todayRows = [];
  todayRendered = 0;
  heroTried.clear();
  if (!radars) {
    feed.innerHTML = '<div class="today-empty">信号加载失败，点右上角 ⟳ 重试</div>';
    return;
  }
  const mkTab = (id: string, label: string): void => {
    const b = document.createElement('button');
    b.className = 'today-tab' + (todayFilter === id ? ' on' : '');
    b.textContent = label;
    b.addEventListener('click', () => {
      todayFilter = id;
      renderToday(); // 切换筛选重置批次
    });
    tabsEl.appendChild(b);
  };
  const tabDefs: { id: string; label: string }[] = [
    { id: 'all', label: '全部' },
    { id: 'fav', label: '🔖 收藏' },
    ...radars.map((r) => ({ id: r.id, label: `${r.icon} ${r.name}` })),
    { id: 'uc', label: '✦ AI Usecase' },
  ];
  const order = readTodayTabOrder();
  const pos = (id: string): number => {
    const i = order.indexOf(id);
    return i === -1 ? order.length + tabDefs.findIndex((x) => x.id === id) : i; // 未记忆的追加在后
  };
  for (const t of [...tabDefs].sort((a, b) => pos(a.id) - pos(b.id))) mkTab(t.id, t.label);
  $('uc-filters').hidden = todayFilter !== 'uc'; // 筛选行仅 AI Usecase 档显示
  if (todayFilter === 'uc') {
    if (!ucFacets) void loadUcFacets();
    if (!ucFavsLoaded) void loadUcFavs().then(() => todayFilter === 'uc' && renderUc());
    renderUc();
    return;
  }
  if (todayFilter === 'fav' && !ucFavsLoaded) void loadUcFavs().then(() => todayFilter === 'fav' && renderToday());
  let all = radars
    .filter((r) => todayFilter === 'all' || todayFilter === 'fav' || r.id === todayFilter)
    .flatMap((r) => r.items.map((item) => ({ radar: r, item })));
  if (todayFilter === 'fav') {
    // 两分区:「信号收藏」(radar favorites)+「案例收藏」(UC favs)
    const radarFavs = all.filter((x) => x.item.favorite);
    feed.innerHTML = '';
    const mkHead = (label: string): void => {
      const h = document.createElement('div');
      h.className = 'uc-fav-head';
      h.textContent = label;
      feed.appendChild(h);
    };
    mkHead('信号收藏');
    if (radarFavs.length === 0) {
      const e = document.createElement('div');
      e.className = 'today-empty';
      e.textContent = '还没有信号收藏';
      feed.appendChild(e);
    } else {
      const unread = radarFavs.filter((x) => !x.item.read).sort((a, b) => newsTime(b.item.publishedAt) - newsTime(a.item.publishedAt));
      const read = radarFavs.filter((x) => x.item.read).sort((a, b) => newsTime(b.item.publishedAt) - newsTime(a.item.publishedAt));
      for (const x of [...unread, ...read]) feed.appendChild(makeTodayRow(x.radar, x.item));
    }
    mkHead('案例收藏');
    const ucFavs = [...ucFavItems.entries()]
      .map(([id, item]) => ({ id, item, at: ucFavAt.get(id) ?? 0 }))
      .sort((a, b) => b.at - a.at); // 收藏时间倒序
    if (ucFavs.length === 0) {
      const e = document.createElement('div');
      e.className = 'today-empty';
      e.textContent = '还没有案例收藏，去 AI Usecase 点心';
      feed.appendChild(e);
    } else {
      for (const f of ucFavs) feed.appendChild(makeUcFavRow(f.id, f.item));
    }
    return;
  }
  if (all.length === 0) {
    feed.innerHTML =
      todayFilter === 'fav'
        ? '<div class="today-empty">收藏的信号会汇总在这里</div>'
        : '<div class="today-empty">还没有信号，点右上角 ⟳ 刷新拉一波</div>';
    return;
  }
  // 「上次读到这里」:进入时刻即新基准;未读优先(倒序),已读沉底
  localStorage.setItem(TODAY_VISIT_KEY, String(Date.now()));
  const byTimeDesc = (a: { item: NewsItem }, b: { item: NewsItem }): number => newsTime(b.item.publishedAt) - newsTime(a.item.publishedAt);
  const unread = all.filter((x) => !x.item.read).sort(byTimeDesc);
  const read = all.filter((x) => x.item.read).sort(byTimeDesc);
  todayRows = [
    ...unread.map((x): TodayRow => ({ kind: 'item', radar: x.radar, item: x.item })),
    ...(unread.length > 0 && read.length > 0 ? [{ kind: 'divider' } as TodayRow] : []),
    ...read.map((x): TodayRow => ({ kind: 'item', radar: x.radar, item: x.item })),
  ];
  appendTodayBatch();
}

/** 增量渲染:追加一批(20 条);底部哨兵 + IntersectionObserver,进视口再追加 */
function appendTodayBatch(): void {
  const feed = $('today-feed');
  todayObserver?.disconnect();
  feed.querySelector('.today-sentinel')?.remove();
  const batch = todayRows.slice(todayRendered, todayRendered + TODAY_PAGE);
  for (const r of batch) {
    if (r.kind === 'divider') {
      const div = document.createElement('div');
      div.className = 'today-divider';
      div.textContent = '上次读到这里';
      feed.appendChild(div);
    } else {
      feed.appendChild(makeTodayRow(r.radar, r.item));
    }
  }
  todayRendered += batch.length;
  if (todayRendered < todayRows.length) {
    const sentinel = document.createElement('div');
    sentinel.className = 'today-sentinel';
    feed.appendChild(sentinel);
    todayObserver = new IntersectionObserver(
      (es) => {
        if (es.some((e) => e.isIntersecting)) appendTodayBatch();
      },
      { root: feed, rootMargin: '240px' },
    );
    todayObserver.observe(sentinel);
  }
}

const FAV_SVG =
  '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4.5L5 21V4a1 1 0 0 1 1-1z"/></svg>';
const FAV_SVG_ON =
  '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" stroke="none"><path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4.5L5 21V4a1 1 0 0 1 1-1z"/></svg>';
const ASSIGN_SVG =
  '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M3.4 20.4l17.5-8.4L3.4 3.6v6.5l12 1.9-12 1.9z"/></svg>';
let suppressRowClick = false; // 滑动松手后抑制一次行点击(防误开抽屉)

/** assign:该条信号作为上下文发给专属解读 session(复用,独立 today-inbox 项目),并跳到 Chat 看 agent 解读 */
async function assignNews(item: NewsItem): Promise<void> {
  try {
    const r = await post<{ sessionId: string; cwd: string }>('/api/inbox-session', {});
    const text = `这是一条我关注的信息，以此作为上下文:
标题:${item.title}
摘要:${item.summary}
链接:${item.url}

先帮我解读一下这条信息的价值。`;
    try {
      await post('/api/prompt', { sid: r.sessionId, text });
    } catch (err) {
      // 解读 session 忙(上一条还在跑):提示但不打断,用户稍后再派
      showToast('上一条还在解读中，稍等它跑完再派');
      return;
    }
    // 立跳:树里已有复用 session 就直接选中;没有(首次)构造最小条目,树随后台刷新自愈
    const now = Date.now();
    const existing = treeData?.projects.flatMap((p) => p.sessions).find((x) => x.id === r.sessionId);
    setSession(
      existing ?? {
        id: r.sessionId,
        title: '信号解读',
        updatedAt: now,
        lastMessage: '',
        lastPrompt: text.slice(0, 30),
        pinned: false,
        busy: true,
        hasUpdate: false,
      },
    );
    setSpace('chat');
    void loadTree();
  } catch (err) {
    showToast(`派出失败:${String(err)}`);
  }
}

/** 详情抽屉(底部滑上 92dvh;iframe 加载原文,遮罩/× 关闭,feed 原位不动) */
const todayDrawer = $('today-drawer');
const todaySheetFrame = $('today-sheet-frame') as unknown as HTMLIFrameElement;
let sheetLoadTimer = 0;
let sheetOriginalUrl = ''; // 兜底「在浏览器打开」用原始链接(frame.src 是代理地址)
function openTodaySheet(_radar: Radar, item: NewsItem): void {
  $('today-sheet-title').textContent = item.title;
  sheetOriginalUrl = item.url;
  const loading = $('today-sheet-loading');
  loading.textContent = '加载中…';
  loading.hidden = false;
  // 经服务端代理加载(主进程剥 XFO/CSP 并注入 <base>;仅放行 radar items 的 url;UC 卡片走直连)
  todaySheetFrame.src = `/api/proxy?url=${encodeURIComponent(item.url)}`;
  todayDrawer.hidden = false;
  // 代理多一跳:12s 超时给兜底指引(拒嵌场景 load 常不发)
  window.clearTimeout(sheetLoadTimer);
  sheetLoadTimer = window.setTimeout(() => {
    if (!loading.hidden) loading.textContent = '加载超时，点右上角 ↗ 在浏览器打开';
  }, 12000);
}
function closeTodaySheet(): void {
  todayDrawer.hidden = true;
  todaySheetFrame.src = 'about:blank'; // 停加载/停脚本
}
todaySheetFrame.addEventListener('load', () => {
  window.clearTimeout(sheetLoadTimer);
  $('today-sheet-loading').hidden = true;
});
$('today-sheet-close').addEventListener('click', closeTodaySheet);
todayDrawer.addEventListener('click', (e) => {
  if (e.target === todayDrawer) closeTodaySheet(); // 点遮罩关闭
});
$('today-sheet-refresh').addEventListener('click', () => {
  // 手动重载(加载失败/超时自救):重置 loading 与超时计时,重设 src 触发重新加载
  const loading = $('today-sheet-loading');
  loading.textContent = '加载中…';
  loading.hidden = false;
  window.clearTimeout(sheetLoadTimer);
  sheetLoadTimer = window.setTimeout(() => {
    if (!loading.hidden) loading.textContent = '加载超时，点右上角 ↗ 在浏览器打开';
  }, 12000);
  const src = todaySheetFrame.src;
  todaySheetFrame.src = 'about:blank';
  window.setTimeout(() => {
    todaySheetFrame.src = src;
  }, 30);
});
$('today-sheet-ext').addEventListener('click', () => {
  window.open(sheetOriginalUrl || todaySheetFrame.src, '_blank'); // iframe 被站点拒绝时的兜底(原始链接)
});

/** X 式平铺行:40px 圆头像 / 源名·时间 / 标题正文 / ✦摘要 / 图标操作行 */
function makeTodayRow(radar: Radar, item: NewsItem): HTMLElement {
  const row = document.createElement('div');
  row.className = 'today-row' + (item.read ? ' read' : '');
  const hue = radarHue(radar.id);
  const ava = document.createElement('span');
  ava.className = 'today-ava';
  ava.style.background = `hsl(${hue} 70% 42% / .25)`;
  ava.style.color = `hsl(${hue} 90% 70%)`;
  ava.textContent = radar.icon;
  const main = document.createElement('div');
  main.className = 'today-main';
  // 源名 ✓ · 时间(非法时间只显示源名)
  const src = document.createElement('div');
  src.className = 'today-src';
  const srcName = document.createElement('b');
  srcName.textContent = radar.name;
  src.appendChild(srcName);
  const ts = newsTime(item.publishedAt);
  if (ts > 0) {
    const srcTime = document.createElement('span');
    srcTime.className = 'today-time';
    srcTime.textContent = `· ${relTime(ts)}`;
    src.appendChild(srcTime);
  }
  // 标题正文(未读:题前小蓝点,X 通知未读点同款)
  const title = document.createElement('div');
  title.className = 'today-title';
  if (!item.read) {
    const dot = document.createElement('span');
    dot.className = 'today-unread-dot';
    title.appendChild(dot);
  }
  const kind = item.source === '房天下新房' ? '新房' : item.source === '房天下' ? '二手' : '';
  if (kind) {
    const chip = document.createElement('span');
    chip.className = 'today-kind' + (kind === '新房' ? ' new' : '');
    chip.textContent = kind;
    title.appendChild(chip);
  }
  title.appendChild(document.createTextNode(item.title));
  main.append(src, title);
  if (item.summary) {
    const sum = document.createElement('div');
    sum.className = 'today-summary';
    sum.textContent = `✦ ${item.summary}`;
    main.appendChild(sum);
  }
  // 图标操作行:书签(收藏) + assign(派给新 session);已读只走右滑
  const acts = document.createElement('div');
  acts.className = 'today-acts';
  const fav = document.createElement('button');
  fav.className = 'tact fav' + (item.favorite ? ' on' : '');
  fav.title = '收藏';
  fav.innerHTML = item.favorite ? FAV_SVG_ON : FAV_SVG;
  fav.addEventListener('click', (e) => {
    e.stopPropagation();
    item.favorite = !item.favorite;
    fav.classList.toggle('on', item.favorite);
    fav.innerHTML = item.favorite ? FAV_SVG_ON : FAV_SVG;
    void post('/api/radar/item', { radarId: radar.id, itemId: item.id, favorite: item.favorite }).catch(() => undefined);
  });
  const assign = document.createElement('button');
  assign.className = 'tact assign';
  assign.title = '派给 session 解读';
  assign.innerHTML = ASSIGN_SVG;
  assign.addEventListener('click', (e) => {
    e.stopPropagation();
    void assignNews(item);
  });
  acts.append(fav, assign);
  main.appendChild(acts);
  row.append(ava, main);
  // 题图:进视口才请求(有图才渲染,无图不占位)
  (row as HTMLElement & { __loadHero?: () => void }).__loadHero = () => loadTodayHero(radar, item, src);
  heroIO.observe(row);
  // 点行(非操作图标)开详情抽屉;滑动后抑制误触
  row.addEventListener('click', () => {
    if (suppressRowClick) {
      suppressRowClick = false;
      return;
    }
    openTodaySheet(radar, item);
  });
  // 右滑 = 已读(triage 手势:横向意图判定,竖滚/懒加载不抢;dx>80 触发)
  let sx = 0;
  let sy = 0;
  let dx = 0;
  let swipeMode: 'none' | 'h' | 'v' = 'none';
  row.addEventListener(
    'touchstart',
    (e) => {
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
      dx = 0;
      swipeMode = 'none';
    },
    { passive: true },
  );
  row.addEventListener(
    'touchmove',
    (e) => {
      const tx = e.touches[0].clientX - sx;
      const ty = e.touches[0].clientY - sy;
      if (swipeMode === 'none') swipeMode = Math.abs(tx) > Math.abs(ty) ? 'h' : 'v';
      if (swipeMode !== 'h' || tx <= 0) return;
      dx = tx;
      row.style.transform = `translateX(${dx}px)`; // 跟手位移
    },
    { passive: true },
  );
  row.addEventListener('touchend', () => {
    if (dx > 10) suppressRowClick = true;
    if (swipeMode === 'h' && dx > 80) {
      row.style.transition = 'transform .25s ease, opacity .25s ease';
      row.style.transform = 'translateX(110%)';
      row.style.opacity = '0';
      markNewsRead(radar, item, row);
    } else {
      row.style.transition = 'transform .2s ease';
      row.style.transform = '';
      window.setTimeout(() => (row.style.transition = ''), 200);
    }
    dx = 0;
    swipeMode = 'none';
  });
  return row;
}

/** 标已读:POST + 本地态(行降透明、未读点移除;不整页重渲,懒加载位置不跳) */
function markNewsRead(radar: Radar, item: NewsItem, row: HTMLElement): void {
  if (item.read) return;
  item.read = true;
  void post('/api/radar/item', { radarId: radar.id, itemId: item.id, read: true }).catch(() => undefined);
  window.setTimeout(() => {
    row.classList.add('read');
    row.style.transition = '';
    row.style.transform = '';
    row.style.opacity = '';
    row.querySelector('.today-unread-dot')?.remove();
  }, 180);
}

// ---------- AI Usecase(双列瀑布流;外部案例服务,与 radar 时间线完全独立) ----------

interface UcItem {
  id: string;
  source: 'x' | 'xhs';
  url: string;
  createdAt: number;
  media: string | null;
  mediaType: string;
  title: string;
  author: string;
  stats: { replies: number; reposts: number; likes: number };
  products: string[];
  scenes: string[];
  heat: number;
}

const UC_API = '/api/usecase'; // 同源代理(主进程转发 7788,http/https 都通;502 = 服务没起)
let ucItems: UcItem[] = [];
let ucQ = ''; // 搜索词(防抖 400ms)
let ucSource = ''; // '' = 全部 | 'x' | 'xhs'
let ucScene = '';
let ucProduct = '';
let ucSort: 'mix' | 'time' = (localStorage.getItem('kimi-uc-sort') as 'mix' | 'time' | null) ?? 'mix';
let ucFavIds = new Set<string>(); // 收藏 id 集(进 UC/收藏档时拉一次)
let ucFavItems = new Map<string, UcItem>(); // id → item 快照(收藏 tab 渲染用)
let ucFavAt = new Map<string, number>(); // id → 收藏时间(排序)
let ucFavsLoaded = false;

async function loadUcFavs(): Promise<void> {
  try {
    const r = await getJson<{ favs: { id: string; item: UcItem; at: number }[] }>('/api/usecase-favs');
    ucFavIds = new Set(r.favs.map((f) => f.id));
    ucFavItems = new Map(r.favs.map((f) => [f.id, f.item]));
    ucFavAt = new Map(r.favs.map((f) => [f.id, f.at]));
    ucFavsLoaded = true;
  } catch {
    ucFavsLoaded = false;
  }
}
let ucFacets: { scenes: string[]; products: string[] } | null = null;
let ucTotal = 0;
let ucLoading = false;
let ucFailed = false;
let ucLoaded = false; // 切走再切回保留已加载状态(内存缓存)

function fmtHeat(n: number): string {
  return n >= 10_000 ? `${(n / 10_000).toFixed(1)}万` : String(n);
}

// ---------- UC 筛选行(搜索防抖 + 来源/场景/产品下拉) ----------

async function loadUcFacets(): Promise<void> {
  try {
    ucFacets = await getJson<{ scenes: string[]; products: string[] }>('/api/usecase-facets');
  } catch {
    ucFacets = null; // 端点未上线时下拉仅「全部」
  }
  renderUcFilterCaps();
}

function syncUcFilterCaps(): void {
  ($('uc-f-source').querySelector('.uc-filter-v') as HTMLElement).textContent =
    ucSource === 'x' ? 'X' : ucSource === 'xhs' ? '小红书' : '来源';
  ($('uc-f-scene').querySelector('.uc-filter-v') as HTMLElement).textContent = ucScene || '场景';
  ($('uc-f-product').querySelector('.uc-filter-v') as HTMLElement).textContent = ucProduct || '产品';
  ($('uc-f-sort').querySelector('.uc-filter-v') as HTMLElement).textContent = ucSort === 'time' ? '创建时间' : '混排';
}
const renderUcFilterCaps = syncUcFilterCaps;

const ucSheet = $('uc-sheet');
function openUcSheet(
  title: string,
  options: { value: string; label: string }[],
  current: string,
  onPick: (value: string) => void,
): void {
  $('uc-sheet-title').textContent = title;
  const list = $('uc-sheet-list');
  list.innerHTML = '';
  for (const o of options) {
    const row = document.createElement('button');
    row.className = 'tf-fs-row' + (o.value === current ? ' on' : '');
    const name = document.createElement('span');
    name.textContent = o.label;
    const check = document.createElement('span');
    check.className = 'tf-fs-check';
    check.textContent = o.value === current ? '✓' : '';
    row.append(name, check);
    row.addEventListener('click', () => {
      onPick(o.value);
      ucSheet.hidden = true;
      syncUcFilterCaps();
      void loadUc(true); // 重拉 offset=0
    });
    list.appendChild(row);
  }
  ucSheet.hidden = false;
}
ucSheet.addEventListener('click', (e) => {
  if (e.target === ucSheet) ucSheet.hidden = true;
});

$('uc-f-source').addEventListener('click', () => {
  openUcSheet(
    '来源',
    [
      { value: '', label: '全部' },
      { value: 'x', label: 'X' },
      { value: 'xhs', label: '小红书' },
    ],
    ucSource,
    (v) => (ucSource = v),
  );
});
$('uc-f-scene').addEventListener('click', () => {
  const opts = [{ value: '', label: '全部' }, ...(ucFacets?.scenes ?? []).slice(0, 20).map((x) => ({ value: x, label: x }))];
  openUcSheet('场景', opts, ucScene, (v) => (ucScene = v));
});
$('uc-f-product').addEventListener('click', () => {
  const opts = [{ value: '', label: '全部' }, ...(ucFacets?.products ?? []).slice(0, 20).map((x) => ({ value: x, label: x }))];
  openUcSheet('产品', opts, ucProduct, (v) => (ucProduct = v));
});
$('uc-f-sort').addEventListener('click', () => {
  openUcSheet(
    '排序',
    [
      { value: 'mix', label: '混排' },
      { value: 'time', label: '创建时间' },
    ],
    ucSort,
    (v) => {
      ucSort = v as 'mix' | 'time';
      localStorage.setItem('kimi-uc-sort', ucSort); // 排序选择持久化
    },
  );
});

let ucQTimer: ReturnType<typeof setTimeout> | null = null;
$('uc-q').addEventListener('input', () => {
  if (ucQTimer) clearTimeout(ucQTimer);
  ucQTimer = setTimeout(() => {
    ucQ = ($('uc-q') as unknown as HTMLInputElement).value.trim(); // 防抖 400ms
    void loadUc(true);
  }, 400);
});

async function loadUc(reset: boolean): Promise<void> {
  if (ucLoading) return;
  ucLoading = true;
  if (reset) {
    ucItems = [];
    ucTotal = 0;
    ucFailed = false;
  }
  try {
    const params = new URLSearchParams({ offset: String(ucItems.length), limit: '50', sort: ucSort }); // 混排 mix / 创建时间 time
    if (ucQ) params.set('q', ucQ);
    if (ucSource) params.set('source', ucSource);
    if (ucScene) params.set('scene', ucScene);
    if (ucProduct) params.set('product', ucProduct);
    const r = await fetch(`${UC_API}?${params}`); // 桥透传 query 到 7788
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = (await r.json()) as { total: number; items: UcItem[] };
    ucTotal = j.total;
    ucItems = reset ? j.items : [...ucItems, ...j.items];
    ucLoaded = true;
  } catch {
    if (reset) ucFailed = true; // 服务挂了就空态;追加失败保留已加载
  } finally {
    ucLoading = false;
  }
  if (todayFilter === 'uc') renderUc();
}

function renderUc(): void {
  const feed = $('today-feed');
  todayObserver?.disconnect();
  feed.querySelector('.today-sentinel')?.remove();
  feed.innerHTML = '';
  if (ucFailed) {
    const empty = document.createElement('div');
    empty.className = 'today-empty';
    empty.textContent = '案例服务未启动，请在桌面启动 ai-case-platform';
    const retry = document.createElement('button');
    retry.className = 'kiki-add primary';
    retry.textContent = '重试';
    retry.addEventListener('click', () => void loadUc(true));
    empty.appendChild(retry);
    feed.appendChild(empty);
    return;
  }
  if (!ucLoaded) {
    feed.innerHTML = '<div class="today-empty">加载中…</div>';
    void loadUc(true);
    return;
  }
  if (ucItems.length === 0) {
    feed.innerHTML = '<div class="today-empty">还没有案例</div>';
    return;
  }
  const masonry = document.createElement('div');
  masonry.className = 'uc-masonry';
  for (const it of ucItems) masonry.appendChild(makeUcCard(it));
  feed.appendChild(masonry);
  if (ucItems.length < ucTotal) {
    const sentinel = document.createElement('div');
    sentinel.className = 'today-sentinel';
    feed.appendChild(sentinel);
    todayObserver = new IntersectionObserver(
      (es) => {
        if (es.some((e) => e.isIntersecting)) void loadUc(false); // offset+=50 直到 total
      },
      { root: feed, rootMargin: '240px' },
    );
    todayObserver.observe(sentinel);
  }
}

// ---------- UC 收藏(心形;乐观翻转 + 失败回滚;收藏 tab 两分区) ----------

const UC_HEART_OUT =
  '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21l7.8-7.6 1-1a5.5 5.5 0 0 0 0-7.8z"/></svg>';
const UC_HEART_FILL =
  '<svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor"><path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21l7.8-7.6 1-1a5.5 5.5 0 0 0 0-7.8z"/></svg>';

function makeUcHeart(it: UcItem, onClick?: () => void): HTMLButtonElement {
  const fav = ucFavIds.has(it.id);
  const btn = document.createElement('button');
  btn.className = 'uc-heart' + (fav ? ' on' : '');
  btn.title = fav ? '取消收藏' : '收藏';
  btn.innerHTML = fav ? UC_HEART_FILL : UC_HEART_OUT;
  btn.addEventListener('click', (e) => {
    e.stopPropagation(); // 不触发卡片跳 app
    if (onClick) onClick();
    else void toggleUcFav(it);
  });
  return btn;
}

/** 乐观翻转 + POST(fav=true 带完整 item 快照,fav=false 只带 id);失败回滚 + toast */
async function toggleUcFav(it: UcItem): Promise<void> {
  const fav = !ucFavIds.has(it.id);
  applyUcFavLocal(it.id, fav, fav ? it : undefined);
  syncUcHearts(it.id);
  try {
    await post('/api/usecase-fav', fav ? { id: it.id, item: it, fav: true } : { id: it.id, fav: false });
  } catch {
    applyUcFavLocal(it.id, !fav, !fav ? it : undefined); // 回滚
    syncUcHearts(it.id);
    showToast('收藏失败，请重试');
  }
}

function applyUcFavLocal(id: string, fav: boolean, snapshot?: UcItem): void {
  if (fav) {
    ucFavIds.add(id);
    if (snapshot) ucFavItems.set(id, snapshot);
    ucFavAt.set(id, Date.now());
  } else {
    ucFavIds.delete(id);
    ucFavItems.delete(id);
    ucFavAt.delete(id);
  }
}

/** 同步页面上该 id 的所有心形(瀑布流与收藏 tab 可能同时在场) */
function syncUcHearts(id: string): void {
  document.querySelectorAll<HTMLElement>(`.uc-heart[data-fid="${id}"]`).forEach((el) => {
    const on = ucFavIds.has(id);
    el.classList.toggle('on', on);
    el.innerHTML = on ? UC_HEART_FILL : UC_HEART_OUT;
  });
}

/** 收藏 tab 的 UC 收藏行(单行:左 64px 方图(有图时)+ 标题 2 行 + 来源/author + 实心心) */
function makeUcFavRow(id: string, it: UcItem): HTMLElement {
  const row = document.createElement('div');
  row.className = 'uc-fav-row';
  row.dataset.fid = id;
  if (it.media) {
    const img = document.createElement('img');
    img.className = 'uc-fav-thumb';
    img.referrerPolicy = 'no-referrer';
    img.loading = 'lazy';
    img.src = it.media;
    img.addEventListener('error', () => img.remove());
    row.appendChild(img);
  }
  const main = document.createElement('div');
  main.className = 'uc-fav-main';
  const title = document.createElement('div');
  title.className = 'uc-fav-title';
  title.textContent = it.title;
  const meta = document.createElement('div');
  meta.className = 'uc-fav-meta';
  meta.textContent = `${it.source === 'x' ? '𝕏' : '📕'} ${it.author}`;
  main.append(title, meta);
  const heartBtn = makeUcHeart(it, () => unfavWithUndo(id, it, row)); // 实心态,点击 = 取消收藏 + undo
  heartBtn.dataset.fid = id;
  const favNum = document.createElement('span');
  favNum.className = 'uc-likes-num';
  favNum.textContent = fmtHeat(it.stats.likes);
  const favUnit = document.createElement('span');
  favUnit.className = 'uc-heart-unit';
  favUnit.append(heartBtn, favNum);
  row.append(main, favUnit);
  row.addEventListener('click', () => openUcItem(it)); // 点行跳 app 链路
  return row;
}

/** 取消收藏:本地移除 + POST + 4s undo(撤销=重存快照) */
let ucUnfavUndo: { id: string; item: UcItem; timer: number } | null = null;
function unfavWithUndo(id: string, it: UcItem, row: HTMLElement): void {
  applyUcFavLocal(id, false);
  syncUcHearts(id);
  row.style.transition = 'opacity .2s ease, transform .2s ease';
  row.style.opacity = '0';
  row.style.transform = 'translateX(40px)';
  void post('/api/usecase-fav', { id, fav: false }).catch(() => showToast('操作失败'));
  window.setTimeout(() => renderToday(), 260);
  // undo 条
  const bar = $('today-undo');
  if (ucUnfavUndo) window.clearTimeout(ucUnfavUndo.timer);
  ucUnfavUndo = {
    id,
    item: it,
    timer: window.setTimeout(() => {
      ucUnfavUndo = null;
      bar.hidden = true;
    }, 4000),
  };
  $('today-undo-text').textContent = '已取消收藏 ·';
  bar.hidden = false;
}

$('today-undo-btn').addEventListener('click', () => {
  if (!ucUnfavUndo) return;
  window.clearTimeout(ucUnfavUndo.timer);
  const { id, item } = ucUnfavUndo;
  ucUnfavUndo = null;
  $('today-undo').hidden = true;
  applyUcFavLocal(id, true, item);
  syncUcHearts(id);
  void post('/api/usecase-fav', { id, item, fav: true }).catch(() => showToast('撤销失败'));
  renderToday();
});

function makeUcCard(it: UcItem): HTMLElement {
  const card = document.createElement('div');
  card.className = 'uc-card';
  if (it.media) {
    const img = document.createElement('img');
    img.className = 'uc-cover';
    img.referrerPolicy = 'no-referrer'; // xhscdn 防盗链,必须带
    img.loading = 'lazy';
    img.src = it.media; // 绝对外链直加,自适应真实图比例
    img.addEventListener('error', () => img.remove()); // 裂图隐藏图区,别留灰块
    card.appendChild(img);
  }
  const title = document.createElement('div');
  title.className = 'uc-title';
  title.textContent = it.title;
  const meta = document.createElement('div');
  meta.className = 'uc-meta';
  const src = document.createElement('span');
  src.className = 'uc-src';
  src.textContent = it.source === 'x' ? '𝕏' : '📕';
  const author = document.createElement('span');
  author.className = 'uc-author';
  author.textContent = it.author;
  // 单心形单元:icon(收藏开关)+ likes 数字(纯展示)
  const unit = document.createElement('span');
  unit.className = 'uc-heart-unit';
  const heart = makeUcHeart(it);
  heart.dataset.fid = it.id;
  const num = document.createElement('span');
  num.className = 'uc-likes-num';
  num.textContent = fmtHeat(it.stats.likes);
  unit.append(heart, num);
  meta.append(src, author, unit);
  card.append(title, meta);
  card.addEventListener('click', () => openUcItem(it));
  return card;
}

/** xhs note id 提取:search_result/<id>?xsec_token=… 或 /explore/<id> 或 /discovery/item/<id>,取路径最后一段 */
function extractXhsNoteId(url: string): string | null {
  const m = url.match(/xiaohongshu\.com\/(?:search_result|explore|discovery\/item)\/([A-Za-z0-9]+)/);
  return m ? m[1] : null;
}

/** 导航缝(<a> click 与 location.href 行为等价,但可被验收 hook;web 兜底加 _blank 防 Safari 非手势拦截) */
function ucNavigate(url: string, blank = false): void {
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  if (blank) a.target = '_blank';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** UC 卡片跳转:xhs 走 scheme 拉起(1.6s 拉不起 web 兜底),X 走 universal link 直接导航 */
function openUcItem(it: UcItem): void {
  if (it.source === 'xhs') {
    const id = extractXhsNoteId(it.url);
    if (!id) {
      ucNavigate(it.url, true); // id 提取失败直接 web 兜底
      return;
    }
    const t = Date.now();
    ucNavigate(`xhsdiscover://item/${id}`);
    window.setTimeout(() => {
      if (document.visibilityState === 'visible' && Date.now() - t < 2500) ucNavigate(it.url, true);
    }, 1600);
    return;
  }
  ucNavigate(it.url); // X:装 X 跳 app,没装进网页
}

// ---------- 设置抽屉(数据刷新 + 栏目排序) ----------

const TODAY_TAB_ORDER_KEY = 'kimi-today-tab-order';
function readTodayTabOrder(): string[] {
  try {
    return JSON.parse(localStorage.getItem(TODAY_TAB_ORDER_KEY) ?? '[]') as string[];
  } catch {
    return [];
  }
}

const todaySettings = $('today-settings');
function openTodaySettings(): void {
  renderOrderList();
  todaySettings.hidden = false;
}
function closeTodaySettings(): void {
  todaySettings.hidden = true;
  renderToday(); // 源筛选条立即按新顺序刷新
}
$('today-settings-btn').addEventListener('click', openTodaySettings);
$('today-settings-close').addEventListener('click', closeTodaySettings);
todaySettings.addEventListener('click', (e) => {
  if (e.target === todaySettings) closeTodaySettings();
});

/** 「刷新数据」:刷新当前选中 tab 的数据源(转圈反馈,完成 toast「已更新」) */
$('ts-refresh').addEventListener('click', () => {
  const btn = $('ts-refresh');
  if (btn.classList.contains('spinning')) return;
  btn.classList.add('spinning');
  const done = (): void => {
    btn.classList.remove('spinning');
    showToast('已更新', 2000);
    closeTodaySettings();
  };
  if (todayFilter === 'uc') {
    void loadUc(true).then(done, done);
    return;
  }
  void post<Radar[]>('/api/radar/refresh', {})
    .then((list) => {
      radars = list;
    })
    .catch(() => undefined)
    .finally(() => {
      renderToday();
      done();
    });
});

/** 栏目排序:≡ 拖拽柄 + tab 名;长按 400ms 拖拽换序(任务段同款),localStorage 持久化 */
function currentTabDefs(): { id: string; label: string }[] {
  const defs: { id: string; label: string }[] = [
    { id: 'all', label: '全部' },
    { id: 'fav', label: '🔖 收藏' },
    ...(radars ?? []).map((r) => ({ id: r.id, label: `${r.icon} ${r.name}` })),
    { id: 'uc', label: '✦ AI Usecase' },
  ];
  const order = readTodayTabOrder();
  const pos = (id: string): number => {
    const i = order.indexOf(id);
    return i === -1 ? order.length + defs.findIndex((x) => x.id === id) : i;
  };
  return defs.sort((a, b) => pos(a.id) - pos(b.id));
}

function renderOrderList(): void {
  const list = $('ts-order-list');
  list.innerHTML = '';
  for (const t of currentTabDefs()) {
    const row = document.createElement('div');
    row.className = 'ts-order-row';
    row.dataset.tid = t.id;
    const grip = document.createElement('span');
    grip.className = 'ts-grip';
    grip.textContent = '≡';
    const name = document.createElement('span');
    name.className = 'ts-name';
    name.textContent = t.label;
    row.append(grip, name);
    list.appendChild(row);
    attachOrderDrag(row, list);
  }
}

let tsDrag: { row: HTMLElement; startY: number; pressTimer: ReturnType<typeof setTimeout> | null } | null = null;

function attachOrderDrag(row: HTMLElement, list: HTMLElement): void {
  let pressTimer: ReturnType<typeof setTimeout> | null = null;
  let dragging = false;
  row.addEventListener(
    'touchstart',
    (e) => {
      pressTimer = setTimeout(() => {
        dragging = true;
        tsDrag = { row, startY: e.touches[0].clientY, pressTimer: null };
        row.classList.add('dragging');
        if (navigator.vibrate) navigator.vibrate(20);
      }, 400);
    },
    { passive: true },
  );
  row.addEventListener(
    'touchmove',
    (e) => {
      const y = e.touches[0].clientY;
      if (pressTimer) {
        clearTimeout(pressTimer);
        pressTimer = null;
      }
      if (!dragging || !tsDrag) return;
      e.preventDefault();
      row.style.transform = `translateY(${y - tsDrag.startY}px)`;
      // 越兄弟中点换位
      const siblings = [...list.querySelectorAll<HTMLElement>('.ts-order-row')].filter((r) => r !== row);
      for (const w of siblings) {
        const r = w.getBoundingClientRect();
        const mid = r.top + r.height / 2;
        const before = row.compareDocumentPosition(w) & Node.DOCUMENT_POSITION_FOLLOWING ? 'before' : 'after';
        if ((before === 'before' && y < mid) || (before === 'after' && y > mid)) {
          if (before === 'before') w.before(row);
          else w.after(row);
          break;
        }
      }
    },
    { passive: false },
  );
  row.addEventListener('touchend', () => {
    if (pressTimer) {
      clearTimeout(pressTimer);
      pressTimer = null;
    }
    if (!dragging) return;
    dragging = false;
    row.classList.remove('dragging');
    row.style.transition = 'transform .18s ease';
    row.style.transform = '';
    window.setTimeout(() => (row.style.transition = ''), 180);
    tsDrag = null;
    const ids = [...list.querySelectorAll<HTMLElement>('.ts-order-row')].map((r) => r.dataset.tid ?? '');
    localStorage.setItem(TODAY_TAB_ORDER_KEY, JSON.stringify(ids)); // 顺序持久化
  });
}

$('ts-order-reset').addEventListener('click', () => {
  localStorage.removeItem(TODAY_TAB_ORDER_KEY);
  renderOrderList();
  showToast('已恢复默认顺序', 2000);
});

// ---------- SA 任务段(Things 3 范式:今天/全部 + 解析添加 + 手势 + undo) ----------

interface TfTask {
  id: string;
  title: string;
  description: string;
  status: 'backlog' | 'todo' | 'in_progress' | 'done' | 'canceled';
  priority: 'urgent' | 'high' | 'medium' | 'low';
  dueDate?: string;
  completedAt?: number;
  notes: string;
  tags: string[];
  projectId?: string;
  createdAt: number;
  updatedAt: number;
}
interface TfProject {
  id: string;
  name: string;
  color?: string;
}

let tfTasks: TfTask[] = [];
let tfProjects: TfProject[] = [];
let tfView: 'today' | 'tomorrow' | 'week' | 'all' =
  (localStorage.getItem('kimi-sa-tf-view') as 'today' | 'tomorrow' | 'week' | 'all' | null) ?? 'today';
let tfDoneOpen = false; // 「已完成 N」折叠态(会话内记忆即可)

async function refreshSaTasks(): Promise<void> {
  try {
    const r = await getJson<{ tasks: TfTask[]; projects: TfProject[] }>('/api/tasks/list');
    tfTasks = r.tasks;
    tfProjects = r.projects;
  } catch {
    return; // 静默:SA 未就绪
  }
  if (saSeg === 'tasks') renderSaTasks();
}

/** YYYY-MM-DD(与现有 due 格式一致) */
function tfDayStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** dueDate(YYYY-MM-DD 或 ISO 串)人话化:今天/明天/周X/M月d日;过期红色 */
function humanDue(d: string): { text: string; overdue: boolean } {
  const day = d.slice(0, 10); // 兼容 ISO(2026-08-16T16:37:00.000Z)
  const t = new Date(`${day}T00:00:00`);
  if (Number.isNaN(t.getTime())) return { text: '', overdue: false };
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diff = Math.round((t.getTime() - today.getTime()) / 86_400_000);
  if (diff < 0) return { text: `${t.getMonth() + 1}月${t.getDate()}日`, overdue: true };
  if (diff === 0) return { text: '今天', overdue: false };
  if (diff === 1) return { text: '明天', overdue: false };
  if (diff < 7) return { text: `周${'日一二三四五六'[t.getDay()]}`, overdue: false };
  return { text: `${t.getMonth() + 1}月${t.getDate()}日`, overdue: false };
}

const tfViewsEl = document.querySelector('.tf-views') as HTMLElement;
function syncTfViews(): void {
  tfViewsEl.querySelectorAll('button').forEach((el) =>
    el.classList.toggle('on', (el as HTMLElement).dataset.view === tfView),
  );
}
tfViewsEl.querySelectorAll('button').forEach((el) =>
  el.addEventListener('click', () => {
    tfView = (el as HTMLElement).dataset.view as typeof tfView;
    localStorage.setItem('kimi-sa-tf-view', tfView);
    renderSaTasks();
  }),
);

// ---------- FAB + 添加抽屉(创建 / AI 拆解 / 语音输入) ----------

interface TfParse {
  title: string;
  dueDate?: string;
  priority?: string; // 端点实测返回 p1..p4(mapParsePriority 归一)
  projectName?: string | null;
}

/** parse 优先级归一化:端点实测返回 p1..p4,Task 语义是 urgent/high/medium/low */
function mapParsePriority(p?: string): TfTask['priority'] {
  const m: Record<string, TfTask['priority']> = {
    p1: 'urgent',
    p2: 'high',
    p3: 'medium',
    p4: 'low',
    urgent: 'urgent',
    high: 'high',
    medium: 'medium',
    low: 'low',
  };
  return m[(p ?? '').toLowerCase()] ?? 'medium';
}

const tfFab = $('tf-fab');
const tfAddSheet = $('tf-add-sheet');
const tfAInput = $('tf-a-input') as unknown as HTMLInputElement;
const tfAVoice = $('tf-a-voice') as HTMLButtonElement;
const tfACreate = $('tf-a-create') as HTMLButtonElement;
const tfAAi = $('tf-a-ai') as HTMLButtonElement;
const tfAChips = $('tf-a-chips');
let addParse: (TfParse & { removed: Set<string> }) | null = null;

/** FAB 只在 SA 任务段显示 */
function syncTfFab(): void {
  tfFab.hidden = !(space === 'sa' && saSeg === 'tasks');
}

function openAddSheet(): void {
  addParse = null;
  renderAddChips();
  tfAInput.value = '';
  syncCreateBtn();
  tfAddSheet.hidden = false;
  tfAInput.focus(); // 唤起键盘
}

function closeAddSheet(): void {
  if (isRecording && voiceTarget === addVoiceTarget) stopRecording();
  tfAddSheet.hidden = true;
  addParse = null;
  renderAddChips();
}

function syncCreateBtn(): void {
  tfACreate.disabled = tfAInput.value.trim().length === 0; // 空输入禁用
}
tfAInput.addEventListener('input', syncCreateBtn);

tfFab.addEventListener('click', openAddSheet);
$('tf-a-cancel').addEventListener('click', closeAddSheet);
tfAddSheet.addEventListener('click', (e) => {
  if (e.target === tfAddSheet) closeAddSheet(); // 点遮罩关闭
});

// 语音按钮:复用统一语音链路(interim 实时流进输入框)
let addVoiceBase = '';
const addVoiceTarget: VoiceTarget = {
  render(finalText, interim) {
    tfAInput.value = addVoiceBase + finalText + interim;
    tfAInput.classList.add('listening');
    syncCreateBtn();
  },
  commit(finalText) {
    tfAInput.value = addVoiceBase + finalText;
    tfAInput.classList.remove('listening');
    syncCreateBtn();
  },
  done() {
    tfAInput.classList.remove('listening');
    tfAVoice.classList.remove('recording');
  },
  setActive(on) {
    tfAVoice.classList.toggle('recording', on);
  },
};
tfAVoice.addEventListener('click', () => {
  if (isRecording) {
    stopRecording();
    return;
  }
  addVoiceBase = tfAInput.value;
  void startRecording(addVoiceTarget);
});

/** 解析结果 chips(标题回填输入框;日期/优先级/项目可 × 掉) */
function renderAddChips(): void {
  if (!addParse) {
    tfAChips.hidden = true;
    tfAChips.innerHTML = '';
    return;
  }
  tfAChips.hidden = false;
  tfAChips.innerHTML = '';
  const mk = (key: string, label: string): void => {
    if (addParse!.removed.has(key)) return;
    const chip = document.createElement('button');
    chip.className = 'tf-chip';
    chip.textContent = `${label} ×`;
    chip.addEventListener('click', () => {
      addParse!.removed.add(key);
      renderAddChips();
    });
    tfAChips.appendChild(chip);
  };
  if (addParse.dueDate) {
    const h = humanDue(addParse.dueDate);
    mk('due', `📅 ${h.text || addParse.dueDate}`);
  }
  if (addParse.priority) {
    const pv = mapParsePriority(addParse.priority);
    if (pv === 'urgent') mk('prio', '⚑ P1');
    else if (pv === 'high') mk('prio', '⚑ P2');
  }
  if (addParse.projectName) mk('proj', `📁 ${addParse.projectName}`);
}

// 创建:无解析=原文直存;有解析=带未被 × 掉的属性
$('tf-a-create').addEventListener('click', () => {
  const text = tfAInput.value.trim();
  if (!text) return;
  const now = Date.now();
  const p = addParse;
  const proj = p?.projectName && !p.removed.has('proj')
    ? tfProjects.find((x) => x.name.toLowerCase() === p.projectName!.toLowerCase())
    : undefined;
  const t: TfTask = {
    id: `tf-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    title: text,
    description: '',
    status: 'todo',
    priority: p ? (p.removed.has('prio') ? 'medium' : mapParsePriority(p.priority)) : 'medium',
    // 无日期默认落「今天」(必然出现在今天视图);解析给出日期的尊重解析;用户 × 掉日期 chip = 明确不要
    dueDate: p ? (p.removed.has('due') ? undefined : (p.dueDate ?? tfDayStr(new Date()))) : tfDayStr(new Date()),
    notes: '',
    tags: [],
    projectId: proj?.id,
    createdAt: now,
    updatedAt: now,
  };
  void addTaskSave(t);
});

// AI:解析(转圈;失败 toast 保留原文)
tfAAi.addEventListener('click', () => {
  const text = tfAInput.value.trim();
  if (!text) return;
  tfAAi.classList.add('spinning');
  tfAAi.disabled = true;
  void post<TfParse>('/api/tasks/parse', { text })
    .then((r) => {
      addParse = { ...r, title: r.title || text, removed: new Set() };
      tfAInput.value = addParse.title; // 标题回填
      renderAddChips();
      syncCreateBtn();
    })
    .catch(() => showToast('解析失败，可直接创建'))
    .finally(() => {
      tfAAi.classList.remove('spinning');
      tfAAi.disabled = false;
    });
});

tfAInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') tfACreate.click();
});

// 键盘适配:visualViewport 变化时把抽屉底边抬到键盘上方
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', () => {
    if (tfAddSheet.hidden) return;
    const vv = window.visualViewport!;
    const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    (tfAddSheet.querySelector('.tf-sheet') as HTMLElement).style.bottom = `calc(var(--dock-clear) + ${kb}px)`;
  });
}

/** 保存 → 关抽屉 → toast → 刷新;新行被当前视图/筛选项隐藏时自动切「全部」 */
async function addTaskSave(t: TfTask): Promise<void> {
  try {
    await post('/api/tasks/save', t);
  } catch (err) {
    showToast(`保存失败:${String(err)}`);
    return;
  }
  closeAddSheet();
  await refreshSaTasks();
  const todayStr = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();
  const inToday = t.status === 'in_progress' || (t.dueDate !== undefined && t.dueDate.slice(0, 10) <= todayStr);
  const inProj = !tfProjFilter || t.projectId === tfProjFilter;
  const hiddenByView = tfView === 'today' && !inToday;
  const hiddenByProj = !inProj;
  if (hiddenByView || hiddenByProj) {
    tfView = 'all';
    localStorage.setItem('kimi-sa-tf-view', 'all');
    tfProjFilter = '';
    localStorage.setItem('kimi-sa-tf-proj', '');
    syncTfFilterBtn();
    renderSaTasks();
    showToast('已添加(在「全部」里)', 2500);
  } else {
    renderSaTasks();
    showToast('已添加', 2000);
  }
}

// ---------- undo 撤销条(完成/删除共用;4s 窗口) ----------// ---------- undo 撤销条(完成/删除共用;4s 窗口) ----------

let pendingUndo: { type: 'complete' | 'delete'; task: TfTask; timer: number } | null = null;
const tfUndo = $('tf-undo');

function showUndo(type: 'complete' | 'delete', task: TfTask): void {
  if (pendingUndo) window.clearTimeout(pendingUndo.timer);
  pendingUndo = {
    type,
    task,
    timer: window.setTimeout(() => {
      if (pendingUndo?.type === 'delete') {
        // 真删延迟到撤销窗口结束
        void post('/api/tasks/delete', { id: pendingUndo.task.id }).catch(() => showToast('删除失败'));
      }
      pendingUndo = null;
      tfUndo.hidden = true;
    }, 4000),
  };
  $('tf-undo-text').textContent = type === 'complete' ? '已完成 ·' : '已删除 ·';
  tfUndo.hidden = false;
}

$('tf-undo-btn').addEventListener('click', () => {
  if (!pendingUndo) return;
  window.clearTimeout(pendingUndo.timer);
  const { type, task } = pendingUndo;
  pendingUndo = null;
  tfUndo.hidden = true;
  if (type === 'complete') {
    // 恢复原状态并重新 save
    const back: TfTask = { ...task, status: task.status === 'done' ? 'todo' : task.status, completedAt: undefined, updatedAt: Date.now() };
    void post('/api/tasks/save', back).then(refreshSaTasks).catch(() => showToast('撤销失败'));
  } else {
    void post('/api/tasks/save', task).then(refreshSaTasks).catch(() => showToast('撤销失败')); // 删除撤销 = 重新 save
  }
});

// ---------- 行操作 ----------

/** 完成(本地态先行:划线动画 + 挪入已完成,不整页重渲;然后 save) */
function completeTask(t: TfTask, row: HTMLElement): void {
  const done: TfTask = { ...t, status: 'done', completedAt: Date.now(), updatedAt: Date.now() };
  const idx = tfTasks.findIndex((x) => x.id === t.id);
  if (idx >= 0) tfTasks[idx] = done;
  row.classList.add('done');
  row.style.transition = 'transform .25s ease, opacity .25s ease';
  row.style.transform = '';
  row.style.opacity = '0.5';
  void post('/api/tasks/save', done).catch(() => showToast('保存失败'));
  showUndo('complete', { ...t }); // 撤销用完成前快照
  window.setTimeout(() => renderSaTasks(), 350); // 动画后归入「已完成」段(本地数据,无重拉)
}

/** 删除(本地移除 + undo 窗口;窗口结束才真删) */
function deleteTask(t: TfTask, wrap: HTMLElement): void {
  tfTasks = tfTasks.filter((x) => x.id !== t.id);
  wrap.style.transition = 'transform .2s ease, opacity .2s ease';
  wrap.style.transform = 'translateX(-110%)';
  wrap.style.opacity = '0';
  showUndo('delete', { ...t });
  window.setTimeout(() => renderSaTasks(), 260);
}

/** 交给 SA(/api/tasks/assign;ok 点亮「已派出」,busy 提示) */
function assignTask(t: TfTask, row: HTMLElement): void {
  void post<{ ok?: boolean; busy?: boolean }>('/api/tasks/assign', { id: t.id })
    .then((r) => {
      if (r.busy) {
        showToast('SA 正在忙，稍后再派');
        return;
      }
      const idx = tfTasks.findIndex((x) => x.id === t.id);
      if (idx >= 0 && !tfTasks[idx].tags.includes('sa-assigned')) tfTasks[idx].tags.push('sa-assigned');
      const chip = row.querySelector('.tf-sent');
      if (!chip) {
        const sent = document.createElement('span');
        sent.className = 'tf-sent';
        sent.textContent = '已派出';
        row.querySelector('.tf-chips')?.appendChild(sent); // 即时点亮
      }
      showToast('已派出，SA 处理中');
    })
    .catch(() => showToast('派出失败'));
}

// ---------- 渲染 ----------

function tfIsAssigned(t: TfTask): boolean {
  return t.tags.includes('sa-assigned') || t.tags.includes('已派出');
}

let tfSuppressClick = false; // 手势/拖拽后抑制一次行点击

/** 顺序持久化:kimi-sa-tf-order;不在 order 里的(新任务)按 updatedAt 倒序排在前面 */
const TF_ORDER_KEY = 'kimi-sa-tf-order';
function tfReadOrder(): string[] {
  try {
    return JSON.parse(localStorage.getItem(TF_ORDER_KEY) ?? '[]') as string[];
  } catch {
    return [];
  }
}
function sortByOrder(tasks: TfTask[]): TfTask[] {
  const order = tfReadOrder();
  const pos = new Map(order.map((id, i) => [id, i] as [string, number]));
  const fresh = tasks.filter((t) => !pos.has(t.id)).sort((a, b) => b.updatedAt - a.updatedAt);
  const known = tasks.filter((t) => pos.has(t.id)).sort((a, b) => pos.get(a.id)! - pos.get(b.id)!);
  return [...fresh, ...known];
}

function makeTfRow(t: TfTask): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'tf-swipe-wrap';
  wrap.dataset.tid = t.id;
  // 右滑完成 reveal(绿底 ✓)/ 左滑动作 reveal(交给 SA + 删除)
  const bgL = document.createElement('div');
  bgL.className = 'tf-swipe-bg left';
  bgL.textContent = '✓';
  const bgR = document.createElement('div');
  bgR.className = 'tf-swipe-bg right';
  const actAssign = document.createElement('button');
  actAssign.className = 'assign';
  actAssign.textContent = '交给 SA';
  actAssign.addEventListener('click', () => {
    resetRow();
    assignTask(t, row);
  });
  const actDel = document.createElement('button');
  actDel.className = 'danger';
  actDel.textContent = '删除';
  actDel.addEventListener('click', () => deleteTask(t, wrap));
  bgR.append(actAssign, actDel);
  const row = document.createElement('div');
  row.className = 'tf-row' + (t.status === 'done' ? ' done' : '');
  // 大圆 checkbox
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.className = 'tf-check';
  cb.checked = t.status === 'done';
  cb.addEventListener('click', (e) => e.stopPropagation()); // 不触发行点击详情
  cb.addEventListener('change', () => {
    if (cb.checked) completeTask(t, row);
    else {
      const back: TfTask = { ...t, status: 'todo', completedAt: undefined, updatedAt: Date.now() };
      const idx = tfTasks.findIndex((x) => x.id === t.id);
      if (idx >= 0) tfTasks[idx] = back;
      void post('/api/tasks/save', back).then(refreshSaTasks).catch(() => showToast('保存失败'));
    }
  });
  const title = document.createElement('span');
  title.className = 'tf-title';
  title.textContent = t.title;
  // 右侧小 chips:due 人话(过期红)/ P1 红旗 P2 橙旗 / 已派出
  const chips = document.createElement('span');
  chips.className = 'tf-chips';
  if (t.dueDate) {
    const h = humanDue(t.dueDate);
    if (h.text) {
      const due = document.createElement('span');
      due.className = 'tf-due' + (h.overdue ? ' overdue' : '');
      due.textContent = h.text;
      chips.appendChild(due);
    }
  }
  if (t.priority === 'urgent' || t.priority === 'high') {
    const flag = document.createElement('span');
    flag.className = 'tf-flag' + (t.priority === 'urgent' ? ' p1' : ' p2');
    flag.textContent = '⚑';
    chips.appendChild(flag);
  }
  if (tfIsAssigned(t)) {
    const sent = document.createElement('span');
    sent.className = 'tf-sent';
    sent.textContent = '已派出';
    chips.appendChild(sent);
  }
  row.append(cb, title, chips);
  wrap.append(bgL, bgR, row);
  // 点行开详情(手势/拖拽/动作露出态不触发)
  row.addEventListener('click', () => {
    if (tfSuppressClick) {
      tfSuppressClick = false;
      return;
    }
    if (row.style.transform) return; // 动作露出中
    openTfDetail(t);
  });
  // 手势:右滑完成 / 左滑露动作 / 长按 400ms 拖拽排序(横向意图判定,竖滚不抢)
  let sx = 0;
  let sy = 0;
  let dx = 0;
  let mode: 'none' | 'h' | 'v' = 'none';
  let pressTimer: ReturnType<typeof setTimeout> | null = null;
  const resetRow = (): void => {
    row.style.transition = 'transform .2s ease';
    row.style.transform = '';
    window.setTimeout(() => (row.style.transition = ''), 200);
  };
  row.addEventListener(
    'touchstart',
    (e) => {
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
      dx = 0;
      mode = 'none';
      pressTimer = setTimeout(() => enterTfDrag(wrap, row, sy), 400); // 长按进拖拽
    },
    { passive: true },
  );
  row.addEventListener(
    'touchmove',
    (e) => {
      const tx = e.touches[0].clientX - sx;
      const ty = e.touches[0].clientY - sy;
      if (tfDrag?.row === row) {
        e.preventDefault(); // 拖拽中接管滚动
        moveTfDrag(e.touches[0].clientY);
        return;
      }
      if (Math.hypot(tx, ty) > 10 && pressTimer) {
        clearTimeout(pressTimer); // 移动超阈值,放弃拖拽候选,回落到普通手势
        pressTimer = null;
      }
      if (mode === 'none') mode = Math.abs(tx) > Math.abs(ty) ? 'h' : 'v';
      if (mode !== 'h') return;
      dx = tx;
      if (dx > 0 && t.status !== 'done') {
        row.style.transform = `translateX(${Math.min(dx, 120)}px)`; // 右滑跟手(绿底 reveal)
      } else if (dx < 0) {
        row.style.transform = `translateX(${Math.max(dx, -152)}px)`; // 左滑露动作
      }
    },
    { passive: false },
  );
  row.addEventListener('touchend', () => {
    if (pressTimer) {
      clearTimeout(pressTimer);
      pressTimer = null;
    }
    if (tfDrag?.row === row) {
      endTfDrag(); // 拖拽落位,持久化顺序
      tfSuppressClick = true;
      return;
    }
    if (mode === 'h' && dx > 80 && t.status !== 'done') {
      tfSuppressClick = true;
      completeTask(t, row); // 松手划线动画 + 归入已完成
    } else if (mode === 'h' && dx < -60) {
      tfSuppressClick = true;
      row.style.transition = 'transform .2s ease';
      row.style.transform = 'translateX(-152px)'; // 停靠在动作露出位
      window.setTimeout(() => (row.style.transition = ''), 200);
    } else {
      if (Math.abs(dx) > 10) tfSuppressClick = true;
      resetRow();
    }
    dx = 0;
    mode = 'none';
  });
  row.addEventListener('touchcancel', () => {
    if (pressTimer) {
      clearTimeout(pressTimer);
      pressTimer = null;
    }
    if (tfDrag?.row === row) endTfDrag();
  });
  return wrap;
}

// ---------- 长按拖拽排序(400ms 进拖拽;FLIP 让位;落位持久化) ----------

interface TfDragState {
  wrap: HTMLElement;
  row: HTMLElement;
  startY: number;
  lastY: number;
  scrollDir: number; // -1 上 / 0 停 / 1 下
  scrollTimer: number;
}
let tfDrag: TfDragState | null = null;

function enterTfDrag(wrap: HTMLElement, row: HTMLElement, startY: number): void {
  if (tfDrag) return;
  tfDrag = { wrap, row, startY, lastY: startY, scrollDir: 0, scrollTimer: 0 };
  row.classList.add('dragging'); // 浮起:放大 1.02 + 阴影 + 提 z
  wrap.classList.add('drag-mode'); // 拖拽期间隐藏左右滑 reveal 底色
  if (navigator.vibrate) navigator.vibrate(20);
  // 近边缘自动滚动(手指停住也要持续滚)
  const pane = $('sa-tasks');
  tfDrag.scrollTimer = window.setInterval(() => {
    if (tfDrag) pane.scrollTop += tfDrag.scrollDir * 10;
  }, 50);
}

function moveTfDrag(y: number): void {
  if (!tfDrag) return;
  const { wrap, row, startY } = tfDrag;
  tfDrag.lastY = y;
  row.style.transform = `translateY(${y - startY}px) scale(1.02)`;
  // 边缘自动滚动方向
  const pane = $('sa-tasks');
  const pr = pane.getBoundingClientRect();
  tfDrag.scrollDir = y < pr.top + 60 ? -1 : y > pr.bottom - 60 ? 1 : 0;
  // 越过兄弟中点 → FLIP 换位置(其他行让位动画)
  const siblings = [...pane.querySelectorAll<HTMLElement>('.tf-swipe-wrap')].filter((w) => w !== wrap);
  for (const w of siblings) {
    const r = w.getBoundingClientRect();
    const mid = r.top + r.height / 2;
    const before = wrap.compareDocumentPosition(w) & Node.DOCUMENT_POSITION_FOLLOWING ? 'before' : 'after';
    if (before === 'before' && y < mid) {
      flipRows(() => w.before(wrap));
      break;
    }
    if (before === 'after' && y > mid) {
      flipRows(() => w.after(wrap));
      break;
    }
  }
}

/** FLIP:记录位移 → DOM 移动 → 反向补偿 → 过渡到 0(让位动画) */
function flipRows(mutate: () => void): void {
  const list = $('tf-list');
  const rows = [...list.querySelectorAll<HTMLElement>('.tf-swipe-wrap')];
  const tops = new Map(rows.map((r) => [r, r.getBoundingClientRect().top]));
  mutate();
  for (const r of rows) {
    const dy = (tops.get(r) ?? 0) - r.getBoundingClientRect().top;
    if (dy !== 0) {
      r.style.transition = 'none';
      r.style.transform = `translateY(${dy}px)`;
      requestAnimationFrame(() => {
        r.style.transition = 'transform .18s ease';
        r.style.transform = '';
      });
    }
  }
}

function endTfDrag(): void {
  if (!tfDrag) return;
  window.clearInterval(tfDrag.scrollTimer);
  tfDrag.row.classList.remove('dragging');
  tfDrag.wrap.classList.remove('drag-mode');
  tfDrag.row.style.transition = 'transform .18s ease';
  tfDrag.row.style.transform = '';
  tfDrag = null;
  // 持久化:可见顺序在前,未见的旧 id 保持相对顺序附后
  const ids = [...$('tf-list').querySelectorAll<HTMLElement>('.tf-swipe-wrap')].map((w) => w.dataset.tid ?? '');
  const rest = tfReadOrder().filter((id) => !ids.includes(id));
  localStorage.setItem(TF_ORDER_KEY, JSON.stringify([...ids, ...rest]));
}

// ---------- 详情/编辑抽屉(即时 save,乐观更新,不整页重渲) ----------

let detailTask: TfTask | null = null;
const tfDetail = $('tf-detail');
const tfDTitle = $('tf-d-title') as unknown as HTMLInputElement;
const tfDDate = $('tf-d-date') as unknown as HTMLInputElement;
const tfDNotes = $('tf-d-notes') as unknown as HTMLTextAreaElement;

/** 字段级保存:本地乐观更新 + 行内刷新(不整页重渲) */
function saveTaskField(t: TfTask, patch: Partial<TfTask>): void {
  const next: TfTask = { ...t, ...patch, updatedAt: Date.now() };
  const idx = tfTasks.findIndex((x) => x.id === t.id);
  if (idx >= 0) tfTasks[idx] = next;
  if (detailTask?.id === t.id) detailTask = next;
  void post('/api/tasks/save', next).catch(() => showToast('保存失败'));
  refreshRowForTask(next);
}

/** 只重渲染受影响的那一行(保持列表其余位置不动) */
function refreshRowForTask(t: TfTask): void {
  const old = $('tf-list').querySelector(`.tf-swipe-wrap[data-tid="${t.id}"]`);
  if (!old) return;
  const fresh = makeTfRow(t);
  old.replaceWith(fresh);
}

function openTfDetail(t: TfTask): void {
  detailTask = t;
  detailPrioPicked = null;
  tfDTitle.value = t.title;
  tfDNotes.value = t.notes ?? '';
  renderDetailDue();
  renderDetailPrio();
  renderDetailProj();
  // 「已派出」状态区
  const st = $('tf-d-status');
  st.innerHTML = '';
  const assigned = tfIsAssigned(t);
  st.hidden = !assigned && t.status !== 'done';
  if (assigned) {
    const chip = document.createElement('span');
    chip.className = 'tf-sent';
    chip.textContent = '已派出';
    st.appendChild(chip);
  }
  if (t.status === 'done') {
    const d = document.createElement('span');
    d.className = 'tf-d-done';
    d.textContent = '✓ 已完成';
    st.appendChild(d);
  }
  tfDetail.hidden = false;
}

function closeTfDetail(): void {
  tfDetail.hidden = true;
  detailTask = null;
}

/** 日期快选 chips:无日期/今天/明天/下周/自定义(date input) */
function renderDetailDue(): void {
  const t = detailTask!;
  const box = $('tf-d-due');
  box.innerHTML = '';
  const now = new Date();
  const fmt = (d: Date): string =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const today = fmt(now);
  const tomorrow = fmt(new Date(now.getTime() + 86_400_000));
  const nextWeek = fmt(new Date(now.getTime() + 7 * 86_400_000));
  const opts: { label: string; value?: string }[] = [
    { label: '无日期' },
    { label: '今天', value: today },
    { label: '明天', value: tomorrow },
    { label: '下周', value: nextWeek },
    { label: '自定义', value: 'custom' },
  ];
  const isCustom = t.dueDate !== undefined && ![today, tomorrow, nextWeek].includes(t.dueDate);
  for (const o of opts) {
    const chip = document.createElement('button');
    const selected = o.value === 'custom' ? isCustom : o.value === t.dueDate || (o.value === undefined && !t.dueDate);
    chip.className = 'tf-d-chip' + (selected ? ' on' : '');
    chip.textContent = o.label;
    chip.addEventListener('click', () => {
      if (o.value === 'custom') {
        tfDDate.hidden = false;
        tfDDate.value = t.dueDate ?? today;
        tfDDate.focus();
        chip.classList.add('on');
        return;
      }
      tfDDate.hidden = true;
      saveTaskField(t, { dueDate: o.value });
      renderDetailDue();
    });
    box.appendChild(chip);
  }
  tfDDate.hidden = !isCustom;
  if (t.dueDate) tfDDate.value = t.dueDate;
}

tfDDate.addEventListener('change', () => {
  if (!detailTask || !tfDDate.value) return;
  saveTaskField(detailTask, { dueDate: tfDDate.value });
  renderDetailDue();
});

/** 优先级五态:无 / P1 红 / P2 橙 / P3 蓝 / P4 灰(P3 与 无同映射 medium,选中态用瞬时记录区分) */
const TF_PRIO_OPTS: { label: string; value: TfTask['priority']; cls: string }[] = [
  { label: '无', value: 'medium', cls: '' },
  { label: 'P1', value: 'urgent', cls: 'p1' },
  { label: 'P2', value: 'high', cls: 'p2' },
  { label: 'P3', value: 'medium', cls: 'p3' },
  { label: 'P4', value: 'low', cls: 'p4' },
];
let detailPrioPicked: 'P3' | null = null; // 打开详情时重置;点 P3 后 P3 显示选中而非「无」
function renderDetailPrio(): void {
  const t = detailTask!;
  const box = $('tf-d-prio');
  box.innerHTML = '';
  for (const o of TF_PRIO_OPTS) {
    const chip = document.createElement('button');
    const selected =
      o.label === '无'
        ? t.priority === 'medium' && detailPrioPicked !== 'P3'
        : o.label === 'P3'
          ? t.priority === 'medium' && detailPrioPicked === 'P3'
          : o.value === t.priority;
    chip.className = `tf-d-chip ${o.cls}` + (selected ? ' on' : '');
    chip.textContent = o.label;
    chip.addEventListener('click', () => {
      detailPrioPicked = o.label === 'P3' ? 'P3' : null;
      saveTaskField(t, { priority: o.value });
      renderDetailPrio();
    });
    box.appendChild(chip);
  }
}

/** 项目单选(全部项目列出) */
function renderDetailProj(): void {
  const t = detailTask!;
  const box = $('tf-d-proj');
  box.innerHTML = '';
  if (tfProjects.length === 0) {
    box.innerHTML = '<span class="tf-d-none">还没有项目，桌面端可创建</span>';
    return;
  }
  for (const p of tfProjects) {
    const chip = document.createElement('button');
    chip.className = 'tf-d-chip' + (p.id === t.projectId ? ' on' : '');
    chip.textContent = p.name;
    chip.addEventListener('click', () => {
      saveTaskField(t, { projectId: p.id });
      renderDetailProj();
    });
    box.appendChild(chip);
  }
}

// 标题:失焦/回车即存
function commitDetailTitle(): void {
  if (!detailTask) return;
  const v = tfDTitle.value.trim();
  if (v && v !== detailTask.title) saveTaskField(detailTask, { title: v });
}
tfDTitle.addEventListener('blur', commitDetailTitle);
tfDTitle.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    commitDetailTitle();
    tfDTitle.blur();
  }
});

// 备注:防抖 800ms 自动存
let notesTimer: ReturnType<typeof setTimeout> | null = null;
tfDNotes.addEventListener('input', () => {
  if (notesTimer) clearTimeout(notesTimer);
  notesTimer = setTimeout(() => {
    if (detailTask && tfDNotes.value !== detailTask.notes) saveTaskField(detailTask, { notes: tfDNotes.value });
  }, 800);
});

$('tf-d-assign').addEventListener('click', () => {
  if (!detailTask) return;
  const t = detailTask;
  void post<{ ok?: boolean; busy?: boolean }>('/api/tasks/assign', { id: t.id })
    .then((r) => {
      if (r.busy) {
        showToast('SA 正在忙，稍后再派');
        return;
      }
      const idx = tfTasks.findIndex((x) => x.id === t.id);
      if (idx >= 0 && !tfTasks[idx].tags.includes('sa-assigned')) tfTasks[idx].tags.push('sa-assigned');
      refreshRowForTask(tfTasks[idx] ?? t);
      openTfDetail({ ...t, tags: tfTasks[idx]?.tags ?? t.tags }); // 状态区点亮「已派出」
      showToast('已派出，SA 处理中');
    })
    .catch(() => showToast('派出失败'));
});
$('tf-d-delete').addEventListener('click', () => {
  if (!detailTask) return;
  const t = detailTask;
  closeTfDetail();
  const wrap = $('tf-list').querySelector(`.tf-swipe-wrap[data-tid="${t.id}"]`) as HTMLElement | null;
  if (wrap) deleteTask(t, wrap);
  else {
    tfTasks = tfTasks.filter((x) => x.id !== t.id);
    showUndo('delete', { ...t });
    renderSaTasks();
  }
});
$('tf-detail-close').addEventListener('click', closeTfDetail);
tfDetail.addEventListener('click', (e) => {
  if (e.target === tfDetail) closeTfDetail(); // 点遮罩关闭
});

// ---------- 项目筛选下拉(两视图生效,localStorage 记忆) ----------

const TF_PROJ_KEY = 'kimi-sa-tf-proj';
let tfProjFilter = localStorage.getItem(TF_PROJ_KEY) ?? ''; // '' = 全部
const tfFilterSheet = $('tf-filter-sheet');

function syncTfFilterBtn(): void {
  $('tf-filter-name').textContent = tfProjFilter
    ? (tfProjects.find((p) => p.id === tfProjFilter)?.name ?? '全部')
    : '全部';
}

$('tf-filter-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  renderFilterSheet();
  tfFilterSheet.hidden = false;
});

function renderFilterSheet(): void {
  const list = $('tf-fs-list');
  list.innerHTML = '';
  const mk = (id: string, label: string): void => {
    const row = document.createElement('button');
    row.className = 'tf-fs-row' + (id === tfProjFilter ? ' on' : '');
    row.innerHTML = `<span>${label}</span><span class="tf-fs-check">${id === tfProjFilter ? '✓' : ''}</span>`;
    row.addEventListener('click', () => {
      tfProjFilter = id;
      localStorage.setItem(TF_PROJ_KEY, id);
      syncTfFilterBtn();
      tfFilterSheet.hidden = true;
      renderSaTasks();
    });
    list.appendChild(row);
  };
  mk('', '全部');
  for (const p of tfProjects) mk(p.id, p.name);
}

tfFilterSheet.addEventListener('click', (e) => {
  if (e.target === tfFilterSheet) tfFilterSheet.hidden = true;
});

function renderSaTasks(): void {
  syncTfViews();
  syncTfFilterBtn();
  const list = $('tf-list');
  list.innerHTML = '';
  const all0 = tfTasks.filter((t) => !tfProjFilter || t.projectId === tfProjFilter); // 项目筛选(两视图生效)
  const active = all0.filter((t) => t.status !== 'done' && t.status !== 'canceled');
  const done = all0.filter((t) => t.status === 'done');
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayStr = tfDayStr(today);
  const tomorrowStr = tfDayStr(new Date(today.getTime() + 86_400_000));
  // 本周日(周一为一周起点;getDay 周日=0)
  const weekEndStr = tfDayStr(new Date(today.getTime() + ((7 - today.getDay()) % 7) * 86_400_000));
  const dayOf = (t: TfTask): string => (t.dueDate ?? '').slice(0, 10); // ISO 串取日期段
  const EMPTY: Record<string, string> = {
    today: '今天没有事，记一条？',
    tomorrow: '明天没有事',
    week: '本周很空',
    all: '没有待办，记一条？',
  };
  let visible: TfTask[];
  if (tfView === 'today' || tfView === 'tomorrow' || tfView === 'week') {
    if (tfView === 'today') {
      // 今天:in_progress 或 dueDate≤今天(含过期),updatedAt 倒序
      visible = active
        .filter((t) => t.status === 'in_progress' || (t.dueDate !== undefined && dayOf(t) <= todayStr))
        .sort((a, b) => b.updatedAt - a.updatedAt);
    } else if (tfView === 'tomorrow') {
      // 明天:dueDate=明天
      visible = active.filter((t) => t.dueDate !== undefined && dayOf(t) === tomorrowStr);
    } else {
      // 本周:逾期置顶红标 → 今天→周日 dueDate 升序
      const overdue = active
        .filter((t) => t.dueDate !== undefined && dayOf(t) < todayStr)
        .sort((a, b) => dayOf(a).localeCompare(dayOf(b)));
      const inWeek = active
        .filter((t) => t.dueDate !== undefined && dayOf(t) >= todayStr && dayOf(t) <= weekEndStr)
        .sort((a, b) => dayOf(a).localeCompare(dayOf(b)));
      visible = [...overdue, ...inWeek];
    }
    if (visible.length === 0 && done.length === 0) {
      list.innerHTML = `<div class="tf-empty">${tfProjFilter ? '这个项目下没有待办' : EMPTY[tfView]}</div>`;
      return;
    }
    // 排序:今天档支持拖拽(走 order);明天/本周按规则排序,不走 order
    const rows = tfView === 'today' ? sortByOrder(visible) : visible;
    for (const t of rows) list.appendChild(makeTfRow(t));
  } else {
    // 全部:按项目分组(未分组归「未分组」)
    if (active.length === 0 && done.length === 0) {
      list.innerHTML = `<div class="tf-empty">${tfProjFilter ? '这个项目下没有待办' : EMPTY.all}</div>`;
      return;
    }
    const groups = new Map<string, TfTask[]>();
    for (const t of [...active].sort((a, b) => b.updatedAt - a.updatedAt)) {
      const k = t.projectId ?? '';
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(t);
    }
    for (const [pid, tasks] of groups) {
      const head = document.createElement('div');
      head.className = 'tf-group-head';
      head.textContent = tfProjects.find((p) => p.id === pid)?.name ?? '未分组';
      list.appendChild(head);
      for (const t of sortByOrder(tasks)) list.appendChild(makeTfRow(t));
    }
  }
  // 「已完成 N」沉底折叠
  if (done.length > 0) {
    const toggle = document.createElement('button');
    toggle.className = 'tf-done-toggle';
    toggle.textContent = `${tfDoneOpen ? '▾' : '▸'} 已完成 ${done.length}`;
    toggle.addEventListener('click', () => {
      tfDoneOpen = !tfDoneOpen;
      renderSaTasks();
    });
    list.appendChild(toggle);
    if (tfDoneOpen) {
      for (const t of [...done].sort((a, b) => b.updatedAt - a.updatedAt)) list.appendChild(makeTfRow(t));
    }
  }
}

// ---------- SSE 接线(hub 双通道 fan-out:工厂经 backend.on*,moon 侧经这里) ----------

hub.onSessionEvent((e: RemoteSseEvent) => {
  if (!currentSession || !('sessionId' in e) || e.sessionId !== currentSession.id) return;
  if (e.type === 'chunk') {
    if (e.kind === 'user') {
      if (lastSentText !== null && e.text === lastSentText) {
        lastSentText = null; // moon 侧自己刚发的,已乐观渲染
      } else {
        // 其他界面(桌面/工厂)发出的用户消息:进 moon 历史
        liveMessages.push({ role: 'user', text: e.text });
      }
      return;
    }
    if (e.kind === 'thought') return; // moon 美学:思考过程不展示
    // agent:累积进 result-card(chat 模式的流式渲染由工厂自理)
    currentAgentText += e.text;
    if (space === 'moon') showResultCard(mdToHtml(currentAgentText));
  } else if (e.type === 'tool') {
    setToolLine(e.title, e.status);
  } else if (e.type === 'turn-done') {
    const replyText = currentAgentText.trim();
    liveMessages.push({ role: 'agent', text: replyText });
    currentAgentText = '';
    setStreaming(false);
    setConnectionStatus('已连接');
    clearToolLine(); // turn 结束自动隐藏工具行
    scheduleResultHide();
    // TTS 单入口:工厂 host.ttsSpeak(turn-done 经 backend.onTurnDone 触发),此处不再 enqueue
  } else if (e.type === 'permission') {
    showPermCard(e.requestId, e.title, e.options ?? []);
  }
});

let treeRefreshTimer = 0;
hub.onGlobalEvent((e: RemoteSseEvent) => {
  if (e.type === 'tree-changed') {
    // 只刷树,绝不触发 open-session / session-config(scanner 在流式期间每 2s 推,
    // 任何联动加载都会形成重同步风暴)
    window.clearTimeout(treeRefreshTimer);
    treeRefreshTimer = window.setTimeout(() => void loadTree(), 1500);
  } else if (e.type === 'permission') {
    showPermCard(e.requestId, e.title, e.options ?? []);
  } else if (e.type === 'sa') {
    void refreshSaBadge();
    void refreshSaStatus(); // Tab SA 状态点实时跟随
    if (e.saKind === 'decision') {
      if (navigator.vibrate) navigator.vibrate([80, 40, 80]);
      showToast('🔔 SA 需要你拍板');
    }
    // SA 屏开着时刷新对应区(tasks/decision/inbox → 看板,回执已并入)
    if (saView.classList.contains('on')) {
      if (e.saKind === 'tasks' || e.saKind === 'decision' || e.saKind === 'inbox') void refreshSaBoard();
    }
  }
  // Today/任务 融合端点的变更推送(契约:{kind:'tasks-changed'|'radar-changed'})
  const kind = (e as unknown as { kind?: string }).kind;
  if (kind === 'radar-changed') void refreshToday();
  else if (kind === 'tasks-changed') void refreshSaTasks();
});

// ---------- 断线重连:visibility / online 立即重连 + 重同步(入口收敛) ----------

/** 当前 session 是否在流式中(live/busy):流由 SSE 覆盖,此间禁止 open-session */
function isSessionLive(): boolean {
  if (!currentSession) return false;
  if (streaming) return true; // moon 侧在飞
  if (currentSession.busy) return true; // 桌面端在干活(树数据,2s 级新鲜度)
  if (hub.lastLoad?.sid === currentSession.id && hub.lastLoad.live) return true; // 上次加载就是 live
  return false;
}

let resyncTimer = 0;
function resync(): void {
  if (resyncTimer) return; // visibility/online/SSE 多处同时触发时 500ms 内合并
  resyncTimer = window.setTimeout(() => {
    resyncTimer = 0;
    doResync();
  }, 500);
}

function doResync(): void {
  setConnectionStatus('重连中...');
  hub.reconnect();
  void loadTree();
  // 补拉只在「SSE 重连后 + 非流式」做,且只走 history 路径(busy 时 openSession 永不 load)
  if (currentSession && !isSessionLive()) void panelSetSessionWithRetry(currentSession.id);
  void catchUpLive(); // 流式中的断档补齐(锁屏回连场景)
}

// ---------- 锁屏回连补拉(live 会话的断档补齐;防风暴:真缺席才触发) ----------
let hiddenAt = 0; // 页面切后台的时刻(>3s 才算真缺席)
let sseDropped = false; // 全局 SSE 掉过线(hub onStatus 标记,补拉后消费)
const catchupAt = new Map<string, number>(); // sid → 上次补拉时刻(同 session 5s 节流)

/**
 * 回连补拉:当前 session 流式中 + 真缺席(锁屏 >3s / SSE 实断)→ open-session 整段重放。
 * 工厂 openSession 路径天然无双份(live=recent+buffered 前缀去重续流;期间 turn 结束=history 整段替换);
 * tree-changed 等周期性事件不进 resync,不会触发补拉(保持风暴修复)。
 */
function catchUpLive(): void {
  const s = currentSession;
  if (!s) return;
  const absent = (hiddenAt > 0 && Date.now() - hiddenAt > 3000) || sseDropped;
  if (!absent) return;
  hiddenAt = 0;
  if (!isSessionLive()) {
    sseDropped = false; // history 路径上面已补
    return;
  }
  const last = catchupAt.get(s.id) ?? 0;
  if (Date.now() - last < 5000) return;
  catchupAt.set(s.id, Date.now());
  sseDropped = false;
  void panelSetSessionWithRetry(s.id);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) hiddenAt = Date.now(); // 锁屏/切后台记时,回前台 resync 时评缺席
  else resync();
});
window.addEventListener('online', () => resync());

// ---------- 主输入统一(微信式:空输入显语音钮/有字显发送钮;浮于 TabBar 之上) ----------

const miText = $('mi-text') as unknown as HTMLTextAreaElement;
const miVoice = $('mi-voice') as HTMLButtonElement;
const miSend = $('mi-send') as HTMLButtonElement;

function syncMainInput(): void {
  const hasText = miText.value.trim().length > 0;
  miVoice.hidden = hasText || streaming; // 空输入显语音钮;有字/流式显发送(流式中为停止)
  miSend.hidden = !hasText && !streaming;
  miSend.textContent = streaming ? '⏹' : '➤';
}
miText.addEventListener('input', () => {
  miText.style.height = 'auto';
  miText.style.height = Math.min(miText.scrollHeight, 110) + 'px';
  syncMainInput();
});
miText.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    miSend.click();
  }
});
miSend.addEventListener('click', () => {
  if (streaming) {
    if (currentSession) {
      setConnectionStatus('已连接');
      void post('/api/cancel', { sid: currentSession.id }).catch(() => undefined);
      showToast('已停止', 2000);
    }
    return;
  }
  const t = miText.value.trim();
  if (!t) return;
  miText.value = '';
  miText.style.height = 'auto';
  syncMainInput();
  void sendText(t);
});
// moon 主输入语音目标:interim 实时渲染进输入框(listening 灰字),final 落定正式文本
let moonVoiceBase = '';
function autosizeMiText(): void {
  miText.style.height = 'auto';
  miText.style.height = Math.min(miText.scrollHeight, 110) + 'px';
}
const moonVoiceTarget: VoiceTarget = {
  render(finalText, interim) {
    miText.value = moonVoiceBase + finalText + interim;
    miText.classList.add('listening'); // 灰字「识别中…」
    autosizeMiText();
    syncMainInput();
  },
  commit(finalText) {
    miText.value = moonVoiceBase + finalText;
    miText.classList.remove('listening');
    autosizeMiText();
    syncMainInput();
  },
  done() {
    miText.classList.remove('listening');
    miVoice.classList.remove('recording');
  },
  setActive(on) {
    miVoice.classList.toggle('recording', on);
  },
};
miVoice.addEventListener('click', () => {
  if (isRecording) {
    stopRecording();
    return;
  }
  moonVoiceBase = miText.value; // 识别期间保留已输入文本,语音追加其后
  void startRecording(moonVoiceTarget); // 空态语音键:识别→实时入框(无确认弹窗)
});

/**
 * chat/SA 工厂输入区的「空态语音键」(宿主侧 shim,统一与 moon 一套交互):
 * 输入为空时显示 🎙(有字时隐藏,发送交给工厂发送键);点击开录,interim 实时入框。
 * 工厂(chat-panel)原生语音键落地后,删除此 shim 即可(不在工厂 DOM 里重复造键)。
 */


$('menu-bg-prev').addEventListener('click', () => bgSwitcher.prev());
$('menu-bg-next').addEventListener('click', () => bgSwitcher.next());

// ---------- Kiki(语义分组第四空间;不露文件名) ----------

interface KikiAgent {
  id: string;
  name: string;
  description: string;
  avatar: string;
}

const kikiView = $('kiki-view');
const KI_FILES = [
  { key: 'agents.md', label: '身份与边界' },
  { key: 'memory.md', label: '长期记忆' },
  { key: 'learning.md', label: '进化日志' },
  { key: 'tasks.md', label: '任务看板' },
] as const;

interface PromptMode {
  id: string;
  icon: string;
  name: string;
  prompt: string;
}
let kikiModes: PromptMode[] = [];

/** 模式编辑器(页内切换不新开弹层;防抖 800ms 自动保存;删除二次确认) */
function openModeEditor(body: HTMLElement, m: PromptMode): void {
  body.innerHTML = '';
  const back = document.createElement('button');
  back.className = 'kiki-add';
  back.textContent = '‹ 模式';
  back.addEventListener('click', () => void renderKiki());
  const label = document.createElement('div');
  label.className = 'kiki-group-title';
  label.textContent = '编辑模式';
  // icon(emoji 单字)+ 名称(单行)
  const head = document.createElement('div');
  head.className = 'kiki-mode-head';
  const iconInput = document.createElement('input');
  iconInput.className = 'kiki-mode-icon-input';
  iconInput.value = m.icon;
  iconInput.maxLength = 2;
  const nameInput = document.createElement('input');
  nameInput.className = 'kiki-text-input kiki-mode-name';
  nameInput.value = m.name;
  nameInput.placeholder = '模式名称';
  head.append(iconInput, nameInput);
  // 提示词(多行,自动增高)
  const promptInput = document.createElement('textarea');
  promptInput.className = 'kiki-editor kiki-mode-prompt';
  promptInput.value = m.prompt;
  promptInput.placeholder = '提示词:每次以该模式发起会话时,注入到系统提示的内容…';
  promptInput.rows = 4;
  const grow = (): void => {
    promptInput.style.height = 'auto';
    promptInput.style.height = `${promptInput.scrollHeight}px`;
  };
  promptInput.addEventListener('input', grow);
  grow();
  const status = document.createElement('div');
  status.className = 'kiki-editor-status';
  // 防抖 800ms 自动保存(save 返回最新列表,回写本地缓存)
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleSave = (): void => {
    status.textContent = '…';
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      status.textContent = '保存中…';
      void post<PromptMode[]>('/api/modes/save', {
        id: m.id,
        icon: iconInput.value.trim() || '✨',
        name: nameInput.value.trim() || '新模式',
        prompt: promptInput.value,
      })
        .then((list) => {
          kikiModes = list;
          status.textContent = '已保存 ✓';
          setTimeout(() => {
            if (status.textContent === '已保存 ✓') status.textContent = '';
          }, 2000);
        })
        .catch(() => {
          status.textContent = '保存失败';
        });
    }, 800);
  };
  for (const el of [iconInput, nameInput, promptInput]) el.addEventListener('input', scheduleSave);
  // 删除(红字,二次确认:点一次变「确认删除?」,3s 内再点执行)
  const del = document.createElement('button');
  del.className = 'kiki-add danger kiki-mode-del';
  del.textContent = '删除此模式';
  let armed = false;
  del.addEventListener('click', () => {
    if (!armed) {
      armed = true;
      del.textContent = '确认删除？再点一次';
      setTimeout(() => {
        armed = false;
        del.textContent = '删除此模式';
      }, 3000);
      return;
    }
    void post<PromptMode[]>('/api/modes/delete', { id: m.id }).then((list) => {
      kikiModes = list;
      void renderKiki(); // builtin 删除 = 服务端隐藏内置,无脑调端点
    }).catch((err) => showToast(`删除失败:${String(err)}`));
  });
  body.append(back, label, head, promptInput, status, del);
}

function kikiGroup(title: string): { wrap: HTMLElement; body: HTMLElement } {
  const wrap = document.createElement('div');
  wrap.className = 'kiki-group';
  const head = document.createElement('div');
  head.className = 'kiki-group-title';
  head.textContent = title;
  const body = document.createElement('div');
  body.className = 'kiki-card';
  wrap.append(head, body);
  return { wrap, body };
}

/** 文本行编辑(tasks.md 同款防抖 1s + 失焦自动保存) */
function makeKikiEditor(getContent: () => Promise<string>, save: (content: string) => Promise<void>): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'kiki-editor-wrap';
  const editor = document.createElement('textarea');
  editor.className = 'kiki-editor';
  editor.spellcheck = false;
  const status = document.createElement('div');
  status.className = 'kiki-editor-status';
  status.textContent = '加载中…';
  wrap.append(editor, status);
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!dirty) return;
    dirty = false;
    status.textContent = '保存中…';
    void save(editor.value)
      .then(() => {
        status.textContent = '已保存 ✓';
        setTimeout(() => (status.textContent = ''), 2000);
      })
      .catch((err) => {
        dirty = true;
        status.textContent = `保存失败:${String(err)}`;
      });
  };
  editor.addEventListener('input', () => {
    dirty = true;
    status.textContent = '…';
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, 1000);
  });
  editor.addEventListener('blur', flush);
  void getContent()
    .then((c) => {
      editor.value = c;
      status.textContent = '';
    })
    .catch(() => {
      status.textContent = '读取失败';
      editor.disabled = true;
    });
  return wrap;
}

async function renderKiki(): Promise<void> {
  const scroll = $('kiki-scroll');
  scroll.innerHTML = '<div class="kiki-loading">加载中…</div>';
  const [agents, memory, settings, modes] = await Promise.all([
    getJson<KikiAgent[]>('/api/agents').catch(() => null),
    getJson<{ content: string }>('/api/memory').catch(() => null),
    getJson<{ permissionMode: string; thinking: boolean; modelCurrent: string | null; modelOptions: { value: string; name: string }[] }>('/api/settings').catch(() => null),
    getJson<PromptMode[]>('/api/prompt-modes').catch(() => null),
  ]);
  if (modes) kikiModes = modes;
  scroll.innerHTML = '';

  // ---- 组 1:记忆(列表化 + 长按删除 + 添加) ----
  {
    const { wrap, body } = kikiGroup('记忆');
    const items = (memory?.content ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('- ') || l.startsWith('* '))
      .map((l) => l.slice(2).trim())
      .filter(Boolean);
    if (!memory) body.innerHTML = '<div class="kiki-empty">读取失败</div>';
    else if (items.length === 0) body.innerHTML = '<div class="kiki-empty">还没有记忆,点下面添加一条</div>';
    for (const [i, text] of items.entries()) {
      const row = document.createElement('div');
      row.className = 'kiki-memo';
      row.textContent = text;
      let pressTimer: ReturnType<typeof setTimeout> | null = null;
      const arm = () => {
        pressTimer = setTimeout(() => {
          if (!window.confirm(`删除这条记忆？\n${text}`)) return;
          const next = items.filter((_, j) => j !== i);
          void post('/api/memory', { content: next.map((t) => `- ${t}`).join('\n') + '\n' }).then(renderKiki);
        }, 550);
      };
      const disarm = () => {
        if (pressTimer) clearTimeout(pressTimer);
        pressTimer = null;
      };
      row.addEventListener('pointerdown', arm);
      row.addEventListener('pointerup', disarm);
      row.addEventListener('pointercancel', disarm);
      row.addEventListener('pointerleave', disarm);
      body.appendChild(row);
    }
    const add = document.createElement('button');
    add.className = 'kiki-add';
    add.textContent = '+ 添加一条';
    add.addEventListener('click', () => {
      const input = document.createElement('textarea');
      input.className = 'kiki-editor';
      input.rows = 2;
      input.placeholder = '值得长期记住的偏好、事实、约定…';
      const ok = document.createElement('button');
      ok.className = 'kiki-add primary';
      ok.textContent = '保存';
      body.append(input, ok);
      input.focus();
      ok.addEventListener('click', () => {
        const t = input.value.trim();
        if (!t) return;
        const next = [...items, t];
        void post('/api/memory', { content: next.map((x) => `- ${x}`).join('\n') + '\n' }).then(renderKiki);
      });
    });
    body.appendChild(add);
    scroll.appendChild(wrap);
  }

  // ---- 组:模式(预设提示词,与桌面悬浮窗同源;页内编辑) ----
  {
    const { wrap, body } = kikiGroup('模式');
    if (!modes) {
      body.innerHTML = '<div class="kiki-empty">模式列表加载失败</div>';
    } else {
      if (modes.length === 0) body.innerHTML = '<div class="kiki-empty">还没有模式，点下面新增一条</div>';
      for (const m of modes) {
        const row = document.createElement('button');
        row.className = 'kiki-file kiki-mode-row';
        const icon = document.createElement('span');
        icon.className = 'kiki-mode-icon';
        icon.textContent = m.icon;
        const main = document.createElement('span');
        main.className = 'kiki-mode-main';
        const name = document.createElement('b');
        name.textContent = m.name;
        const prev = document.createElement('i');
        prev.textContent = m.prompt.split('\n')[0] || '（空提示词）'; // 提示词首行截断
        main.append(name, prev);
        const chev = document.createElement('span');
        chev.className = 'kiki-chev';
        chev.textContent = '›';
        row.append(icon, main, chev);
        row.addEventListener('click', () => openModeEditor(body, m));
        body.appendChild(row);
      }
      const add = document.createElement('button');
      add.className = 'kiki-add';
      add.textContent = '＋ 新增模式';
      add.addEventListener('click', () => {
        // 与桌面 btn-add-mode 同构:随机 id + ✨ + 新模式 + 空 prompt
        const m: PromptMode = { id: `mode-${Date.now()}`, icon: '✨', name: '新模式', prompt: '' };
        void post<PromptMode[]>('/api/modes/save', m).then((list) => {
          kikiModes = list;
          openModeEditor(body, m);
        }).catch((err) => showToast(`创建失败:${String(err)}`));
      });
      body.appendChild(add);
    }
    scroll.appendChild(wrap);
  }

  // ---- 组 2:我的分身与团队(agent 列表 + SA 核心文件四行) ----
  {
    const { wrap, body } = kikiGroup('我的分身与团队');
    if (agents === null) {
      body.innerHTML = '<div class="kiki-empty">agent 列表加载失败</div>';
    } else {
      if (agents.length === 0) body.innerHTML = '<div class="kiki-empty">还没有常驻分身，桌面端可创建</div>';
      for (const a of agents) {
        const row = document.createElement('button');
        row.className = 'kiki-agent';
        row.innerHTML = `<span class="kiki-agent-ava">${a.avatar || '🤖'}</span><span class="kiki-agent-main"><b>${a.name}</b><i>${a.description || ''}</i></span><span class="kiki-chev">›</span>`;
        row.addEventListener('click', () => {
          body.innerHTML = '';
          const back = document.createElement('button');
          back.className = 'kiki-add';
          back.textContent = '‹ 返回列表';
          back.addEventListener('click', () => void renderKiki());
          const nameEl = document.createElement('div');
          nameEl.className = 'kiki-agent-edit-name';
          nameEl.textContent = `${a.avatar || '🤖'} ${a.name}`;
          const label = document.createElement('div');
          label.className = 'kiki-group-title';
          label.textContent = '能力定义';
          const editor = makeKikiEditor(
            () => getJson<{ content: string }>(`/api/agent-md?id=${encodeURIComponent(a.id)}`).then((r) => r.content),
            (content) => post('/api/agent-md', { id: a.id, content }).then(() => undefined),
          );
          body.append(back, nameEl, label, editor);
        });
        body.appendChild(row);
      }
    }
    const saFiles = document.createElement('div');
    saFiles.className = 'kiki-sa-files';
    const filesHead = document.createElement('div');
    filesHead.className = 'kiki-group-title';
    filesHead.textContent = 'Super Agent 的核心文件';
    saFiles.appendChild(filesHead);
    for (const f of KI_FILES) {
      const row = document.createElement('button');
      row.className = 'kiki-file';
      row.innerHTML = `<span>${f.label}</span><span class="kiki-chev">›</span>`;
      row.addEventListener('click', () => {
        body.innerHTML = '';
        const back = document.createElement('button');
        back.className = 'kiki-add';
        back.textContent = '‹ 返回';
        back.addEventListener('click', () => void renderKiki());
        const label = document.createElement('div');
        label.className = 'kiki-group-title';
        label.textContent = f.label;
        const editor = makeKikiEditor(
          () => getJson<{ content: string }>(`/api/sa/file?name=${encodeURIComponent(f.key)}`).then((r) => r.content),
          (content) => post('/api/sa/file', { name: f.key, content }).then(() => undefined),
        );
        body.append(back, label, editor);
      });
      saFiles.appendChild(row);
    }
    body.appendChild(saFiles);
    scroll.appendChild(wrap);
  }

  // ---- 组 3:偏好与配置 ----
  {
    const { wrap, body } = kikiGroup('偏好与配置');
    if (!settings) {
      body.innerHTML = '<div class="kiki-empty">配置加载失败</div>';
    } else {
      // 默认权限模式(常规/Auto/YOLO 三选)
      const modeRow = document.createElement('div');
      modeRow.className = 'kiki-pref-row';
      const modeLabel = document.createElement('span');
      modeLabel.textContent = '默认权限模式';
      const modeSeg = document.createElement('div');
      modeSeg.className = 'kiki-seg';
      for (const m of [
        { v: 'default', label: '常规' },
        { v: 'auto', label: 'Auto' },
        { v: 'yolo', label: 'YOLO' },
      ]) {
        const b = document.createElement('button');
        b.className = 'kiki-seg-item' + (settings.permissionMode === m.v ? ' on' : '');
        b.textContent = m.label;
        b.addEventListener('click', () => {
          void post('/api/settings', { permissionMode: m.v }).then(() => {
            settings.permissionMode = m.v;
            modeSeg.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
          });
        });
        modeSeg.appendChild(b);
      }
      modeRow.append(modeLabel, modeSeg);
      body.appendChild(modeRow);
      // 默认模型
      const modelRow = document.createElement('div');
      modelRow.className = 'kiki-pref-row';
      const modelLabel = document.createElement('span');
      modelLabel.textContent = '默认模型';
      const modelSel = document.createElement('select');
      modelSel.className = 'kiki-select';
      const nullOpt = document.createElement('option');
      nullOpt.value = '';
      nullOpt.textContent = '跟随 kimi 默认';
      modelSel.appendChild(nullOpt);
      for (const o of settings.modelOptions) {
        const opt = document.createElement('option');
        opt.value = o.value;
        opt.textContent = o.name;
        modelSel.appendChild(opt);
      }
      modelSel.value = settings.modelCurrent ?? '';
      modelSel.addEventListener('change', () => {
        void post('/api/settings', { modelCurrent: modelSel.value || null }).then(() => showToast('已保存', 2000));
      });
      modelRow.append(modelLabel, modelSel);
      body.appendChild(modelRow);
      // 默认思考深度(全局开关 on/off;级别由会话配置补)
      const thinkRow = document.createElement('div');
      thinkRow.className = 'kiki-pref-row';
      const thinkLabel = document.createElement('span');
      thinkLabel.textContent = '深度思考';
      const thinkCb = document.createElement('input');
      thinkCb.type = 'checkbox';
      thinkCb.checked = settings.thinking;
      thinkCb.addEventListener('change', () => {
        void post('/api/settings', { thinking: thinkCb.checked }).then(() => showToast('已保存', 2000));
      });
      thinkRow.append(thinkLabel, thinkCb);
      body.appendChild(thinkRow);
      // 语音播报开关(本地 kimi-remote-tts,与全局菜单同源)
      const ttsRow = document.createElement('div');
      ttsRow.className = 'kiki-pref-row';
      const ttsLabel = document.createElement('span');
      ttsLabel.textContent = '语音播报';
      const ttsCb = document.createElement('input');
      ttsCb.type = 'checkbox';
      ttsCb.checked = ttsEnabled;
      ttsCb.addEventListener('change', () => {
        ttsEnabled = ttsCb.checked;
        localStorage.setItem(TTS_KEY, ttsEnabled ? '1' : '0');
        if (!ttsEnabled) stopTts();
        syncTtsToggle();
      });
      ttsRow.append(ttsLabel, ttsCb);
      body.appendChild(ttsRow);
      // 播报音色(Qwen3-TTS 预置音色;设置存桌面端 settings,桌面/手机同源)
      const voiceRow = document.createElement('div');
      voiceRow.className = 'kiki-pref-row';
      const voiceLabel = document.createElement('span');
      voiceLabel.textContent = '播报音色';
      const voiceSel = document.createElement('select');
      voiceSel.className = 'kiki-text-input';
      void fetch('/api/tts-voices')
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { provider: string; voices: { id: string; label: string }[]; current: string } | null) => {
          if (!d) return;
          for (const v of d.voices) {
            const opt = document.createElement('option');
            opt.value = v.id;
            opt.textContent = v.label;
            voiceSel.appendChild(opt);
          }
          voiceSel.value = d.current;
          if (d.provider !== 'qwen') voiceLabel.textContent = '播报音色(桌面引擎未选 QWEN3,暂不生效)';
        })
        .catch(() => undefined);
      voiceSel.addEventListener('change', () => {
        void post('/api/tts-voice', { voice: voiceSel.value }).then(() => showToast('已保存', 2000));
      });
      voiceRow.append(voiceLabel, voiceSel);
      body.appendChild(voiceRow);
    }
    scroll.appendChild(wrap);
  }

  // ---- 组 4:设备与连接(免配对:设备名 / 局域网地址 / HTTPS 指引) ----
  {
    const { wrap, body } = kikiGroup('设备与连接');
    // 设备名(localStorage,可改;标识本机用)
    const nameRow = document.createElement('div');
    nameRow.className = 'kiki-pref-row';
    const nameLabel = document.createElement('span');
    nameLabel.textContent = '设备名';
    const nameInput = document.createElement('input');
    nameInput.className = 'kiki-text-input';
    nameInput.value = localStorage.getItem(DEVICE_KEY) ?? '我的手机';
    nameInput.addEventListener('change', () => {
      localStorage.setItem(DEVICE_KEY, nameInput.value.trim() || '我的手机');
      showToast('已保存', 2000);
    });
    nameRow.append(nameLabel, nameInput);
    body.appendChild(nameRow);
    // 局域网地址(当前连接地址;同一 Wi-Fi 下其他设备浏览器打开即用)
    const addrRow = document.createElement('div');
    addrRow.className = 'kiki-pref-row';
    const addrLabel = document.createElement('span');
    addrLabel.textContent = '局域网地址';
    const addrVal = document.createElement('span');
    addrVal.className = 'kiki-device-time';
    addrVal.textContent = location.origin;
    addrRow.append(addrLabel, addrVal);
    body.appendChild(addrRow);
    // HTTPS 指引(语音需要 secure context)
    const actions = document.createElement('div');
    actions.className = 'kiki-device-actions';
    const https = document.createElement('button');
    https.className = 'kiki-add';
    https.textContent = 'HTTPS 指引';
    https.addEventListener('click', openHttpsGuide);
    actions.append(https);
    body.appendChild(actions);
    scroll.appendChild(wrap);
  }
}

// ---------- PWA 提示(用 moon toast) ----------

function maybeShowPwaHint(): void {
  if (localStorage.getItem('kimi-remote-pwa-hint')) return;
  const standalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true;
  if (standalone) return;
  localStorage.setItem('kimi-remote-pwa-hint', '1');
  setTimeout(() => showToast('提示：Safari 底部分享 →「添加到主屏幕」体验更好', 6000), 3000);
}

// ---------- boot ----------

setSpace(space); // 恢复上次的空间(localStorage kimi-remote-space;旧 view-mode 键已迁移)

(async () => {
  try {
    await moon.init();
    updateDateAndPhase();
  } catch (err) {
    console.error('Moon init failed:', err);
    showToast('月球资源加载失败');
  }
  window.setInterval(updateDateAndPhase, 30 * 60_000); // 跨天自检:日期/月相文案 + tab 月相图标
  // 免配对:直接连(LAN 内打开即用)
  hub.reconnect();
  void loadTree();
  startSaStatusTick();
  maybeShowPwaHint();
})();
