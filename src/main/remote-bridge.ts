import { app, net } from 'electron';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ChannelTree,
  ChunkEvent,
  OpenSessionResult,
  PermissionRequest,
  RemoteInfo,
  ToolCallEvent,
  TurnDoneEvent,
  MentionToken,
} from '../shared/types.js';
import { IPC } from '../shared/types.js';
import { deleteUcFav, getRemoteDeviceByHash, insertRemoteDevice, listRemoteDevices, listUcFavs, revokeRemoteDevice, setChannelArchived, setUcFav, touchRemoteDevice, type RemoteDeviceRow } from './db.js';
import { ensureRemoteCerts, type RemoteCerts } from './remote-certs.js';
import { recordSignal } from './signals.js';
import { deleteMode, findMode, getSessionIndex, getSettings, listModes, saveMode, saveSettings, upsertSession } from './store.js';
import { readSaFile, writeSaFile } from './super-agent.js';
import { listAgents, readAgentMd, writeAgentMd, createAgent, updateAgent, deleteAgent } from './agent-library.js';
import { deleteTask, listProjects, listTasks, readMemory, saveTask, wbRoot, writeMemory } from './workbench.js';
import { deleteRadar, listRadars, refreshEnabledRadars, runRadarNow, saveRadar, updateRadarItem } from './radar.js';
import { DEFAULT_VOICE_ZH, piperSynth } from './tts/piper.js';
import { splitSpeechSentences, toSpeechText } from './tts.js';
import { baseModelReady, DEFAULT_QWEN_VOICE, listCloneVoices, QWEN_VOICES, qwenSynth } from './tts/qwen.js';
import { SentenceStream } from '../shared/speech-text.js';

/**
 * RemoteBridge(prd/PRD-mobile-remote.md §2):手机网页在局域网内访问/操作桌面 session。
 * 原生 node:http(对齐 mcpserver 先例,零新依赖),REST + SSE,绑定 0.0.0.0。
 * 鉴权:6 位配对码(内存态 5 分钟、一次性)→ 长期 token(db 只存 sha256);
 * 除 /api/pair 与静态资源外一律要 token,ACP 铁律不下桥(busy 409 / held 423)。
 * 桥层不暴露任何 fs 读写(§4.2 安全基线)。
 */

/** RemoteBridge 需要的 ACP 能力(结构化接口,冒烟可注入 stub) */
export interface RemoteAcp {
  openSession(sessionId: string): Promise<OpenSessionResult>;
  prompt(sessionId: string, text: string, modePrompt: string | null, images: { data: string; mimeType: string }[] | null): Promise<void>;
  cancel(sessionId: string): Promise<void>;
  isBusy(sessionId: string): boolean;
  isHeld(sessionId: string): boolean;
  respondPermission(requestId: string, approved: boolean, remember: boolean, sessionId: string, optionId?: string): void;
  addListener(cb: (channel: string, payload: unknown) => void): () => void;
  getModelOptions(): { value: string; name: string }[];
  getSessionMode(sessionId: string): { mode: string; source: 'session' | 'global' };
  setSessionMode(sessionId: string, mode: 'default' | 'auto' | 'yolo' | 'plan' | null): Promise<void>;
  getSessionModel(sessionId: string): { model: string | null; source: 'session' | 'default' };
  setSessionModel(sessionId: string, model: string | null): Promise<void>;
  getSessionThinking(sessionId: string): { thinking: string; source: 'session' | 'global' };
  setSessionThinking(sessionId: string, thinking: 'low' | 'high' | 'max' | null): Promise<void>;
  newChannelSession(opts: { cwd: string; agentId?: string }): Promise<{ sessionId: string }>;
  /** @ mention 授权(grant store 在 acp.ts;design/design-at-mention.md) */
  grantMention(currentSid: string, token: MentionToken): void;
  revokeMention(currentSid: string, token: MentionToken): void;
  getMentionGrants(currentSid: string): string[];
  /** quick add 自然语言解析(与雷达结构化同款 utility session,序列化不新建) */
  askOnce(text: string, timeoutMs?: number): Promise<string>;
}

export interface RemoteBridgeDeps {
  acp: RemoteAcp;
  /** channel 项目树(同 ch:scan;归档组在这里滤掉) */
  scan: () => ChannelTree;
  /** 手机客户端静态目录(dist/renderer/remote,并行 agent 产物) */
  staticDir: string;
  /** @ mention resolver(index.ts 注入,与 IPC.prompt 共用同一实现) */
  resolveMentions(currentSid: string, mentions: MentionToken[]): Promise<string>;
  /** Super Agent 端点(镜像 super-agent.ts 现有函数,index.ts 注入) */
  sa: {
    getSession(): Promise<string>;
    listTasks(): unknown;
    listDecisions(): unknown;
    reviewTask(taskId: string, action: 'approve' | 'reject', comment?: string): Promise<{ ok: boolean; reason?: string }>;
    listInbox(): unknown;
    readInboxFile(file: string): string | null;
    getPatrolConfig(): unknown;
    setPatrolConfig(patch: { enabled?: boolean; intervalMin?: number }): unknown;
  };
}

interface SseClient {
  res: http.ServerResponse;
  /** null = 全局通道(tree-changed + 全局 permission) */
  sid: string | null;
}

const PAIR_CODE_TTL_MS = 5 * 60_000;
const PAIR_RATE_LIMIT = 10; // 每 IP 每分钟配对尝试上限
const HEARTBEAT_MS = 25_000;
const MAX_BODY = 50 * 1024 * 1024; // JSON body 上限(多图 prompt 场景,base64 体积大)
const MAX_PROMPT_IMAGES = 10; // 与 acp.ts 上限一致,超限直接 400

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sha256(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

export class RemoteBridge {
  private server: http.Server | null = null;
  private httpsServer: https.Server | null = null;
  private certs: RemoteCerts | null = null;
  private actualPort = 0;
  private actualHttpsPort = 0;
  private pair: { code: string; expiresAt: number } | null = null;
  private pairAttempts = new Map<string, number[]>(); // ip → 尝试时间戳(配对限流)
  private sseClients = new Set<SseClient>();

  // ---------- 手机流式播报(SSE tts-frame:复用既有会话通道,base64 wav 帧按序下发) ----------
  private ttsTurns = new Map<string, { streamer: SentenceStream; chain: Promise<unknown>; epoch: number }>();

  /** 逐句合成 → SSE 广播 {type:'tts-frame'};链式串行保证帧序;epoch 识别作废帧 */
  private ttsStreamPushSentence(sid: string, st: { chain: Promise<unknown>; epoch: number }, sentence: string): void {
    const epoch = st.epoch;
    st.chain = st.chain
      .then(async () => {
        const settings = getSettings();
        const provider = settings.ttsProvider ?? 'piper';
        const wav =
          provider === 'qwen'
            ? await qwenSynth(sentence, settings.ttsQwenVoice ?? DEFAULT_QWEN_VOICE)
            : await piperSynth(sentence, settings.ttsPiperVoiceZh ?? DEFAULT_VOICE_ZH);
        if (st.epoch !== epoch) return; // 已被新 turn 作废
        this.broadcast(sid, { type: 'tts-frame', sessionId: sid, data: wav.toString('base64') });
      })
      .catch(() => undefined);
  }

  /** 新 turn:作废在途合成(epoch 递增)+ 切句器重置,旧句子不再下发 */
  private ttsStreamCancelTurn(sid: string): void {
    const st = this.ttsTurns.get(sid);
    if (st) {
      st.epoch += 1;
      st.streamer = new SentenceStream();
    }
  }

  /** chunk/turn-done 喂流式播报(挂在 wireEvents 的总线上) */
  private ttsStreamFeed(sid: string, kind: string, text: string): void {
    if (getSettings().ttsEnabledRemote === false) return;
    if (kind === 'turn-done') {
      const st = this.ttsTurns.get(sid);
      if (!st) return;
      for (const tail of st.streamer.flush()) {
        const clean = toSpeechText(tail);
        if (clean) this.ttsStreamPushSentence(sid, st, clean);
      }
      this.ttsTurns.delete(sid); // 轮次结束,状态随之下轮重建
      return;
    }
    if (kind !== 'text') return;
    const st = this.ttsTurns.get(sid) ?? { streamer: new SentenceStream(), chain: Promise.resolve(), epoch: 0 };
    this.ttsTurns.set(sid, st);
    for (const sentence of st.streamer.push(text)) {
      const clean = toSpeechText(sentence);
      if (clean) this.ttsStreamPushSentence(sid, st, clean);
    }
  }

  /** 是否有手机客户端在线(P2 扇出跟随:无人时跳过 wav 合成,不浪费) */
  hasClients(): boolean {
    return this.sseClients.size > 0;
  }

  /** 桌面播报 fanout 出的句子 wav 推给手机(SSE speech-follow 事件) */
  broadcastSpeechFollow(file: string, turn: string, seq: number): void {
    this.broadcast(null, { type: 'speech-follow', file, turn, seq });
  }
  private unsubscribe: (() => void) | null = null;
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(private deps: RemoteBridgeDeps) {}

  isEnabled(): boolean {
    return getSettings().remoteEnabled !== false; // 默认开
  }

  configuredPort(): number {
    return getSettings().remotePort ?? 8922;
  }

  /** HTTPS 基准端口(契约:= HTTP 端口 + 1) */
  configuredHttpsPort(): number {
    return this.configuredPort() + 1;
  }

  /** 幂等;enabled=false 时直接返回。端口冲突自动 +1(最多 +10) */
  async start(): Promise<void> {
    if (this.server || !this.isEnabled()) return;
    const base = this.configuredPort();
    for (let port = base; port < base + 10; port++) {
      const ok = await this.tryListen(port);
      if (ok) {
        this.actualPort = port;
        this.wireEvents();
        this.heartbeat = setInterval(() => {
          for (const c of this.sseClients) c.res.write(': ping\n\n');
        }, HEARTBEAT_MS);
        this.heartbeat.unref();
        console.log(`[remote] 移动访问地址 ${this.lanIps().map((ip) => `http://${ip}:${port}`).join('  ')}`);
        break;
      }
    }
    if (!this.server) {
      console.warn(`[remote] 端口 ${base}~${base + 9} 全部占用,RemoteBridge 未启动`);
      return;
    }
    // HTTPS 双栈(语音前置:iOS Web Speech 需 secure context);证书失败只关 HTTPS,HTTP 不受影响
    try {
      this.certs = await ensureRemoteCerts(this.certIps());
      const baseHttps = this.configuredHttpsPort();
      for (let port = baseHttps; port < baseHttps + 10; port++) {
        if (await this.tryListenHttps(port)) {
          this.actualHttpsPort = port;
          console.log(
            `[remote] HTTPS ${this.lanIps().map((ip) => `https://${ip}:${port}`).join('  ')}\n[remote] CA 指纹 SHA256:${this.certs.caFingerprint}`,
          );
          break;
        }
      }
      if (!this.httpsServer) console.warn(`[remote] HTTPS 端口 ${baseHttps}~${baseHttps + 9} 全部占用(仅 HTTP 可用)`);
    } catch (err) {
      this.certs = null;
      console.warn('[remote] HTTPS 证书生成失败(仅 HTTP 可用):', err);
    }
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const c of this.sseClients) c.res.end();
    this.sseClients.clear();
    this.server?.close();
    this.server = null;
    this.actualPort = 0;
    this.httpsServer?.close();
    this.httpsServer = null;
    this.actualHttpsPort = 0;
  }

  private tryListen(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        this.handle(req, res).catch((err) => {
          if (!res.headersSent) this.sendJson(res, 500, { error: String(err) });
          else res.end();
        });
      });
      server.once('error', () => resolve(false)); // EADDRINUSE 等 → 换下一个端口
      server.listen(port, '0.0.0.0', () => {
        this.server = server;
        resolve(true);
      });
    });
  }

  private tryListenHttps(port: number): Promise<boolean> {
    if (!this.certs) return Promise.resolve(false);
    const { key, cert } = this.certs;
    return new Promise((resolve) => {
      const server = https.createServer({ key, cert }, (req, res) => {
        this.handle(req, res).catch((err) => {
          if (!res.headersSent) this.sendJson(res, 500, { error: String(err) });
          else res.end();
        });
      });
      server.once('error', () => resolve(false));
      server.listen(port, '0.0.0.0', () => {
        this.httpsServer = server;
        resolve(true);
      });
    });
  }

  lanIps(): string[] {
    const ips: string[] = [];
    for (const infos of Object.values(os.networkInterfaces())) {
      for (const info of infos ?? []) {
        if (info.family === 'IPv4' && !info.internal) ips.push(info.address);
      }
    }
    return ips;
  }

  /**
   * 证书 SAN 候选 IP:在线接口 + tailnet IPv4(`tailscale ip -4`)。
   * Tailscale 未连接时接口枚举拿不到 100.x,但 CLI 仍能返回本机 tailnet IP,
   * 保证重启 App 时 Tailscale 未开也不会签出缺 tailnet IP 的证书。
   */
  certIps(): string[] {
    const ips = new Set(this.lanIps());
    for (const bin of ['tailscale', '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']) {
      try {
        const out = execFileSync(bin, ['ip', '-4'], { timeout: 3000, encoding: 'utf8' });
        for (const line of out.split('\n')) {
          const ip = line.trim();
          if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) ips.add(ip);
        }
        break;
      } catch {
        // 该路径不存在或未登录,试下一个
      }
    }
    return [...ips];
  }

  // ---------- 配对码 ----------

  /** 当前有效码(没有/过期则新生成);供 rm:get-info 与 /api/pair 校验共用 */
  ensurePairCode(): { code: string; ttl: number } {
    if (!this.pair || this.pair.expiresAt <= Date.now()) {
      this.pair = { code: String(crypto.randomInt(0, 1_000_000)).padStart(6, '0'), expiresAt: Date.now() + PAIR_CODE_TTL_MS };
    }
    return { code: this.pair.code, ttl: Math.max(0, Math.round((this.pair.expiresAt - Date.now()) / 1000)) };
  }

  /** rm:regenerate-code:强制换新(旧码即废) */
  regeneratePairCode(): { pairCode: string; ttl: number } {
    this.pair = null;
    const { code, ttl } = this.ensurePairCode();
    return { pairCode: code, ttl };
  }

  // ---------- 管理面(rm:* IPC 用) ----------

  getInfo(): RemoteInfo {
    const { code, ttl } = this.ensurePairCode();
    return {
      enabled: this.isEnabled(),
      port: this.actualPort || this.configuredPort(),
      httpsPort: this.actualHttpsPort,
      ips: this.lanIps(),
      pairCode: code,
      pairCodeTtl: ttl,
      caAvailable: this.certs !== null,
      caPath: this.certs?.caPath ?? '',
    };
  }

  listDevices(): { id: string; name: string; createdAt: number; lastSeen: number | null }[] {
    return listRemoteDevices().map((d) => ({ id: d.id, name: d.name, createdAt: d.created_at, lastSeen: d.last_seen }));
  }

  revokeDevice(id: string): void {
    revokeRemoteDevice(id);
    recordSignal('remote', `撤销配对设备 ${id}`);
  }

  /** scanner 变化时由 index.ts 调用(ch:changed 同款信号 → 全局 SSE 通道) */
  notifyTreeChanged(): void {
    this.broadcast(null, { type: 'tree-changed' });
  }

  /** sa:event 转发到手机端全局 SSE 通道(契约:{type:'sa', saKind, taskId?, at?}) */
  notifySaEvent(payload: { kind: 'inbox' | 'patrol' | 'decision' | 'tasks'; taskId?: string; at?: number }): void {
    this.broadcast(null, { type: 'sa', saKind: payload.kind, taskId: payload.taskId, at: payload.at });
  }

  /** tasks/radar 数据变更轻量通知(移动端自己重拉;design/design-mobile-today-sa.md) */
  notifyDataChanged(kind: 'tasks-changed' | 'radar-changed'): void {
    this.broadcast(null, { type: kind });
  }

  // ---------- 鉴权 ----------

  private auth(req: http.IncomingMessage): RemoteDeviceRow | null {
    // 2026-11-26 用户拍板:配对体系移除,LAN 内打开即用(安全边界 = 仅局域网绑定)。
    // 带 token 的老设备照旧识别(审计可溯源);无 token 给个虚拟设备放行。
    const url = new URL(req.url ?? '/', 'http://localhost');
    let token = '';
    const header = req.headers.authorization;
    if (header?.startsWith('Bearer ')) token = header.slice(7).trim();
    if (!token) token = url.searchParams.get('token') ?? ''; // SSE 方便(EventSource 不能带 header)
    if (!token) {
      return { id: 'lan-guest', token_hash: '', name: 'lan-guest', created_at: 0, last_seen: null, revoked: 0 };
    }
    const device = getRemoteDeviceByHash(sha256(token));
    if (device) touchRemoteDevice(device.id);
    return device;
  }

  // ---------- 事件桥(ACP emit → SSE) ----------

  private wireEvents(): void {
    this.unsubscribe = this.deps.acp.addListener((channel, payload) => {
      switch (channel) {
        case IPC.evChunk: {
          const p = payload as ChunkEvent;
          this.broadcast(p.sessionId, {
            type: 'chunk',
            sessionId: p.sessionId,
            kind: p.kind === 'text' ? 'agent' : p.kind, // 契约:user | agent | thought
            text: p.text,
          });
          break;
        }
        case IPC.evToolCall: {
          const p = payload as ToolCallEvent;
          this.broadcast(p.sessionId, { type: 'tool', sessionId: p.sessionId, toolCallId: p.toolCallId, title: p.title, status: p.status });
          break;
        }
        case IPC.evTurnDone: {
          const p = payload as TurnDoneEvent;
          this.broadcast(p.sessionId, { type: 'turn-done', sessionId: p.sessionId, stopReason: p.stopReason });
          break;
        }
        case IPC.evPermission: {
          const p = payload as PermissionRequest;
          const event = {
            type: 'permission',
            sessionId: p.sessionId,
            requestId: p.requestId,
            title: p.title,
            description: p.description,
            options: p.options ?? [],
          };
          this.broadcast(p.sessionId, event); // 会话通道
          this.broadcast(null, event); // 全局通道(手机不在看某 session 时也要能批)
          break;
        }
        // 配置回传(TUI/桌面端改的,手机同步):只发全局通道(契约)
        case IPC.evSessionMode: {
          const p = payload as { sessionId: string; modeId: string };
          this.broadcast(null, { type: 'session-mode', sessionId: p.sessionId, modeId: p.modeId });
          break;
        }
        case IPC.evSessionModel: {
          const p = payload as { sessionId: string; model: string };
          this.broadcast(null, { type: 'session-model', sessionId: p.sessionId, model: p.model });
          break;
        }
        case IPC.evSessionThinking: {
          const p = payload as { sessionId: string; thinking: string };
          this.broadcast(null, { type: 'session-thinking', sessionId: p.sessionId, thinking: p.thinking });
          break;
        }
        default:
          break;
      }
    });
  }

  private broadcast(sid: string | null, event: unknown): void {
    const data = `data: ${JSON.stringify(event)}\n\n`;
    for (const c of this.sseClients) {
      if (c.sid === sid) c.res.write(data);
    }
  }

  // ---------- HTTP ----------

  /** GET/POST /api/session-config 的响应结构(契约) */
  private sessionConfigPayload(sid: string): {
    mode: { value: string; source: string };
    model: { value: string | null; source: string };
    thinking: { value: string; source: string };
    promptModes: { id: string; icon: string; name: string }[];
  } {
    const mode = this.deps.acp.getSessionMode(sid);
    const model = this.deps.acp.getSessionModel(sid);
    const thinking = this.deps.acp.getSessionThinking(sid);
    return {
      mode: { value: mode.mode, source: mode.source },
      model: { value: model.model, source: model.source },
      thinking: { value: thinking.thinking, source: thinking.source },
      // 提示词预设(悬浮窗 chips 同款,settings modes 模块)
      promptModes: listModes().map((m) => ({ id: m.id, icon: m.icon, name: m.name })),
    };
  }

  /** radar items 的 url 白名单集合(每次调用现算,简单可靠);条目题图(image)一并放行,手机端经 /api/proxy 加载 */
  private radarAllowedUrls(): Set<string> {
    const urls = new Set<string>();
    for (const r of listRadars()) {
      for (const item of r.items) {
        if (item.url) urls.add(item.url);
        if (item.image) urls.add(item.image);
      }
    }
    return urls;
  }

  /** 详情抽屉代理:仅代理 radar items 里的 url;HTML 剥 XFO/CSP + 注 <base>,非 HTML 透传 */
  /** og:image 解析缓存(Today 信息流卡片图;负结果也缓存避免重复抓取) */
  private ogCache = new Map<string, string | null>();

  /** GET /api/og?url= → {image} | {image:null};仅放行 radar items 白名单(与 /api/proxy 同闸) */
  private async handleOgImage(url: URL, res: http.ServerResponse): Promise<void> {
    const target = url.searchParams.get('url') ?? '';
    if (!/^https?:\/\//i.test(target)) return this.sendJson(res, 400, { error: 'invalid url' });
    if (!this.radarAllowedUrls().has(target)) return this.sendJson(res, 403, { error: 'url 不在 radar items 白名单内' });
    if (this.ogCache.has(target)) return this.sendJson(res, 200, { image: this.ogCache.get(target) });
    let image: string | null = null;
    try {
      const r = await net.fetch(target, {
        headers: { 'User-Agent': 'kimi-float-radar/1.0', Accept: 'text/html' },
        signal: AbortSignal.timeout(8_000),
      });
      const html = (await r.text()).slice(0, 512 * 1024);
      const m =
        /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i.exec(html) ??
        /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i.exec(html) ??
        /<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i.exec(html);
      if (m?.[1]) image = new URL(m[1], target).toString(); // 相对路径按页面 URL 解析
    } catch {
      image = null; // 抓取失败按无图处理,缓存负结果
    }
    if (this.ogCache.size > 500) this.ogCache.delete(this.ogCache.keys().next().value!);
    this.ogCache.set(target, image);
    return this.sendJson(res, 200, { image });
  }

  private async handleProxy(url: URL, res: http.ServerResponse, deviceName: string): Promise<void> {
    const target = url.searchParams.get('url') ?? '';
    if (!/^https?:\/\//i.test(target)) return this.sendJson(res, 400, { error: 'invalid url(仅 http/https)' });
    if (!this.radarAllowedUrls().has(target)) return this.sendJson(res, 403, { error: 'url 不在 radar items 白名单内' });

    const MAX_BODY = 8 * 1024 * 1024;
    let current = target;
    try {
      // net.fetch = Chromium 网络栈,自动尊重系统代理(裸 Node fetch 直连超时根因);
      // 重定向用默认 follow(manual 在 Chromium 下返回 opaque-redirect,读不到 Location);
      // r.url 是重定向后的最终 URL,供 <base> 使用
      const r = await net.fetch(current, {
        headers: { 'User-Agent': 'kimi-float-radar/1.0', Accept: 'text/html,application/pdf,image/*,*/*' },
        signal: AbortSignal.timeout(10_000),
      });
      const finalRes: Response = r;
      if (r.url) current = r.url;
      const contentType = finalRes.headers.get('content-type') ?? 'application/octet-stream';
      const buf = Buffer.from(await finalRes.arrayBuffer());
      const body = buf.length > MAX_BODY ? buf.subarray(0, MAX_BODY) : buf;
      recordSignal('remote', `[${deviceName}] 代理 ${target.slice(0, 80)} → ${finalRes.status}`);

      const headers: Record<string, string | number> = { 'Content-Length': body.length };
      if (contentType.includes('text/html')) {
        let html = body.toString('utf8');
        // 移除 CSP meta 标签(XFO 只在响应头,代理天然不过)
        html = html.replace(/<meta\s+http-equiv=["']?Content-Security-Policy["']?[^>]*>/gi, '');
        // <head> 后注 <base> 保相对路径资源(用重定向后的最终 URL)
        const baseTag = `<base href="${current.replace(/"/g, '&quot;')}">`;
        if (/<head[^>]*>/i.test(html)) html = html.replace(/<head[^>]*>/i, (m) => `${m}${baseTag}`);
        else html = baseTag + html;
        headers['Content-Type'] = 'text/html; charset=utf-8';
        const htmlBuf = Buffer.from(html, 'utf8');
        headers['Content-Length'] = htmlBuf.length;
        res.writeHead(finalRes.status, headers as never);
        res.end(htmlBuf);
      } else {
        // 非 HTML(pdf/图片等):透传 content-type 与 body
        headers['Content-Type'] = contentType;
        res.writeHead(finalRes.status, headers as never);
        res.end(body);
      }
    } catch (err) {
      recordSignal('remote', `[${deviceName}] 代理失败 ${target.slice(0, 60)}: ${String(err).slice(0, 80)}`);
      return this.sendJson(res, 502, { error: '目标不可达' });
    }
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data) });
    res.end(data);
  }

  private readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY) {
          reject(new Error('body too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          resolve(chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {});
        } catch {
          reject(new Error('invalid json'));
        }
      });
      req.on('error', reject);
    });
  }

  /** 读原始二进制 body(/api/asr 音频用;上限 20MB) */
  private readRawBody(req: http.IncomingMessage, limit = 20 * 1024 * 1024): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) {
          reject(new Error('body too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  private clientIp(req: http.IncomingMessage): string {
    return req.socket.remoteAddress ?? 'unknown';
  }

  /** 配对码错误尝试限流:每 IP 每分钟 10 次,超了返回 false */
  private pairRateOk(ip: string): boolean {
    const now = Date.now();
    const list = (this.pairAttempts.get(ip) ?? []).filter((t) => now - t < 60_000);
    if (list.length >= PAIR_RATE_LIMIT) {
      this.pairAttempts.set(ip, list);
      return false;
    }
    list.push(now);
    this.pairAttempts.set(ip, list);
    return true;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';

    // ---- 配对(唯一免 token 的 API;错误尝试限流) ----
    if (url.pathname === '/api/pair' && method === 'POST') {
      if (!this.pairRateOk(this.clientIp(req))) return this.sendJson(res, 429, { error: 'rate_limited' });
      const body = await this.readBody(req);
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (!this.pair || code !== this.pair.code) return this.sendJson(res, 401, { error: 'invalid_code' });
      if (this.pair.expiresAt <= Date.now()) return this.sendJson(res, 410, { error: 'code_expired' });
      // 一次性:用掉即作废
      this.pair = null;
      const token = crypto.randomBytes(32).toString('hex');
      const deviceName = typeof body.deviceName === 'string' && body.deviceName.trim() ? body.deviceName.trim().slice(0, 60) : '未命名设备';
      insertRemoteDevice({
        id: `dev-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
        token_hash: sha256(token),
        name: deviceName,
        created_at: Date.now(),
      });
      recordSignal('remote', `新设备配对:${deviceName}`);
      return this.sendJson(res, 200, { token });
    }

    // ---- CA 证书下发(免 token:手机浏览器打开即下载安装,语音 HTTPS 前置) ----
    if (url.pathname === '/ca.pem' && method === 'GET') {
      if (!this.certs) return this.sendJson(res, 404, { error: 'ca_not_available' });
      res.writeHead(200, {
        'Content-Type': 'application/x-x509-ca-cert',
        'Content-Disposition': 'attachment; filename="kimi-remote-ca.pem"',
        'Content-Length': this.certs.caPem.length,
      });
      res.end(this.certs.caPem);
      return;
    }

    // ---- 静态资源(手机客户端,免 token——页面本身不含数据,API 全要 token) ----
    if (!url.pathname.startsWith('/api/')) return this.serveStatic(url.pathname, res);

    // ---- 以下全部要 token ----
    const device = this.auth(req);
    if (!device) return this.sendJson(res, 401, { error: 'unauthorized' });

    // 设备管理(管理端/已配对设备可用)
    if (url.pathname === '/api/devices' && method === 'GET') return this.sendJson(res, 200, this.listDevices());
    if (url.pathname === '/api/devices/revoke' && method === 'POST') {
      const body = await this.readBody(req);
      if (typeof body.id === 'string') this.revokeDevice(body.id);
      return this.sendJson(res, 200, { ok: true });
    }

    // ---- AI Usecase 收藏(外部案例服务的本地收藏状态) ----
    if (url.pathname === '/api/usecase-favs' && method === 'GET') {
      const favs = listUcFavs().map((r) => ({ id: r.id, item: r.item ? JSON.parse(r.item) : null, at: r.at }));
      return this.sendJson(res, 200, { favs });
    }
    if (url.pathname === '/api/usecase-fav' && method === 'POST') {
      const body = await this.readBody(req);
      const id = String(body.id ?? '');
      if (!id) return this.sendJson(res, 400, { error: 'missing id' });
      if (body.fav === true) {
        setUcFav(id, body.item ?? null);
        recordSignal('remote', `[${device.name}] 收藏 UC:${id.slice(0, 30)}`);
      } else if (body.fav === false) {
        deleteUcFav(id);
        recordSignal('remote', `[${device.name}] 取消收藏 UC:${id.slice(0, 30)}`);
      } else {
        return this.sendJson(res, 400, { error: 'fav must be boolean' });
      }
      return this.sendJson(res, 200, { ok: true });
    }

    // ---- 详情抽屉代理(design/design-mobile-today-sa.md:HN/arXiv 发 XFO,iframe 被拦) ----
    if (url.pathname === '/api/proxy' && method === 'GET') {
      return this.handleProxy(url, res, device.name);
    }

    // Today 信息流卡片图:og:image 解析(同 proxy 白名单)
    if (url.pathname === '/api/og' && method === 'GET') {
      return this.handleOgImage(url, res);
    }

    // AI Usecase 案例流代理(手机 https 页面直连 http:7788 会被混合内容拦截,必须同源转发)
    if (url.pathname === '/api/usecase' && method === 'GET') {
      try {
        const upstream = await net.fetch(`http://127.0.0.1:7788/api/cases${url.search}`, {
          headers: { 'User-Agent': 'kimi-float-radar/1.0' },
          signal: AbortSignal.timeout(15_000),
        });
        const body = await upstream.text();
        res.writeHead(upstream.status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
        return;
      } catch {
        return this.sendJson(res, 502, { error: '案例服务未启动,请在桌面启动 ai-case-platform' });
      }
    }

    // AI Usecase facets 代理(场景/产品筛选项;与 /api/usecase 同款转发 + 502 兜底)
    if (url.pathname === '/api/usecase-facets' && method === 'GET') {
      try {
        const upstream = await net.fetch('http://127.0.0.1:7788/api/cases/facets', {
          headers: { 'User-Agent': 'kimi-float-radar/1.0' },
          signal: AbortSignal.timeout(15_000),
        });
        const body = await upstream.text();
        res.writeHead(upstream.status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
        return;
      } catch {
        return this.sendJson(res, 502, { error: '案例服务未启动,请在桌面启动 ai-case-platform' });
      }
    }

    // 已归档会话列表(抽屉底部「已归档」入口;恢复走 /api/sessions/archive archived:false)
    if (url.pathname === '/api/archived' && method === 'GET') {
      const tree = this.deps.scan();
      const sessions = tree.projects
        .filter((p) => p.bucket === 'archive')
        .flatMap((p) => p.sessions.map((s) => ({ ...s, project: p.name ?? p.dirName })));
      return this.sendJson(res, 200, { sessions });
    }

    if (url.pathname === '/api/tree' && method === 'GET') {
      const tree = this.deps.scan();
      // 归档组不下发给手机(§P1 只看活跃)
      return this.sendJson(res, 200, { projects: tree.projects.filter((p) => p.bucket !== 'archive') });
    }

    if (url.pathname === '/api/open-session' && method === 'POST') {
      const body = await this.readBody(req);
      const sid = String(body.sid ?? '');
      if (!sid) return this.sendJson(res, 400, { error: 'missing sid' });
      return this.sendJson(res, 200, await this.deps.acp.openSession(sid)); // 铁律:永不 load 忙中 session
    }

    if (url.pathname === '/api/prompt' && method === 'POST') {
      const body = await this.readBody(req);
      const sid = String(body.sid ?? '');
      this.ttsStreamCancelTurn(sid); // barge-in:新 prompt 作废该会话在途播报
      const text = String(body.text ?? '');
      if (!sid || !text.trim()) return this.sendJson(res, 400, { error: 'missing sid/text' });
      if (this.deps.acp.isHeld(sid)) return this.sendJson(res, 423, { error: 'held' }); // 铁律:终端接管中
      if (this.deps.acp.isBusy(sid)) return this.sendJson(res, 409, { error: 'busy' }); // kimi 同 session 不并发
      // modeId(提示词预设 chips):按 id 从 settings modes 取 prompt 文本注入(同悬浮窗路径)
      const modeId = typeof body.modeId === 'string' ? body.modeId : null;
      let modePrompt = modeId ? (findMode(modeId)?.prompt ?? null) : null;
      if (modeId && !modePrompt) return this.sendJson(res, 400, { error: `unknown modeId: ${modeId}` });
      // @ Mention(可选):先确保授权,再注入上下文(与桌面 IPC.prompt 同一管线)
      const mentions = Array.isArray(body.mentions) ? (body.mentions as MentionToken[]) : null;
      if (mentions && mentions.length > 0) {
        for (const t of mentions) {
          if (typeof t?.sid !== 'string' || typeof t?.cwd !== 'string') return this.sendJson(res, 400, { error: 'invalid mention item(need {sid,title,cwd})' });
          this.deps.acp.grantMention(sid, t);
        }
        const contextText = await this.deps.resolveMentions(sid, mentions);
        modePrompt = modePrompt ? `${modePrompt}

${contextText}` : contextText;
      }
      // images(base64 多图):校验结构,上限 10(acp.ts 侧另有截断兜底)
      let images: { data: string; mimeType: string }[] | null = null;
      if (body.images !== undefined) {
        if (!Array.isArray(body.images) || body.images.length > MAX_PROMPT_IMAGES) {
          return this.sendJson(res, 400, { error: `images must be array(≤${MAX_PROMPT_IMAGES})` });
        }
        images = [];
        for (const img of body.images as { data?: unknown; mimeType?: unknown }[]) {
          if (typeof img?.data !== 'string' || typeof img?.mimeType !== 'string' || !img.data) {
            return this.sendJson(res, 400, { error: 'invalid image item(need {data,mimeType})' });
          }
          images.push({ data: img.data, mimeType: img.mimeType });
        }
      }
      void this.deps.acp.prompt(sid, text, modePrompt, images).catch((err) => {
        console.warn('[remote] prompt failed:', err);
        this.broadcast(sid, { type: 'error', sessionId: sid, error: String(err) });
      });
      recordSignal(
        'remote',
        `[${device.name}] prompt → ${sid.slice(0, 20)}${modeId ? ` (预设:${modeId})` : ''}${images?.length ? ` (图:${images.length})` : ''}: ${text.slice(0, 60)}`,
      );
      return this.sendJson(res, 200, { ok: true });
    }

    if (url.pathname === '/api/cancel' && method === 'POST') {
      const body = await this.readBody(req);
      const sid = String(body.sid ?? '');
      if (!sid) return this.sendJson(res, 400, { error: 'missing sid' });
      await this.deps.acp.cancel(sid);
      return this.sendJson(res, 200, { ok: true });
    }

    // 新建会话(手机与桌面平权:工厂 ensureSession 路径;cwd 必填,为当前项目目录)
    // Today assign 的专属解读 session:独立 today-inbox 项目目录,复用不新建(design/design-mobile-today-sa.md)
    if (url.pathname === '/api/inbox-session' && method === 'POST') {
      const cwd = path.join(wbRoot(), 'today-inbox');
      fs.mkdirSync(cwd, { recursive: true });
      const known = new Set<string>();
      for (const proj of this.deps.scan().projects) for (const sess of proj.sessions) known.add(sess.id);
      let sid = getSettings().inboxSessionId ?? '';
      if (!sid || !known.has(sid)) {
        const r = await this.deps.acp.newChannelSession({ cwd });
        sid = r.sessionId;
        saveSettings({ inboxSessionId: sid });
        recordSignal('remote', `[${device.name}] 创建信号解读 session ${sid.slice(0, 20)}`);
      }
      return this.sendJson(res, 200, { sessionId: sid, cwd });
    }

    // 会话改名(手机端;与桌面 ch:rename-session 同源 upsert)
    if (url.pathname === '/api/sessions/rename' && method === 'POST') {
      const body = await this.readBody(req);
      const sid = String(body.sid ?? '');
      const title = String(body.title ?? '').trim();
      if (!sid || !title) return this.sendJson(res, 400, { error: 'missing sid/title' });
      const prev = getSessionIndex().find((x) => x.sessionId === sid);
      upsertSession({
        sessionId: sid,
        title,
        cwd: prev?.cwd ?? '',
        createdAt: prev?.createdAt ?? Date.now(),
        updatedAt: Date.now(),
        kind: prev?.kind,
        titleCustom: true,
      });
      recordSignal('remote', `[${device!.name}] 改名 ${sid.slice(0, 12)} → ${title.slice(0, 30)}`);
      return this.sendJson(res, 200, { ok: true });
    }

    // 会话归档/恢复(手机端右滑归档;归档组本来就不下发,树重拉即隐藏)
    if (url.pathname === '/api/sessions/archive' && method === 'POST') {
      const body = await this.readBody(req);
      const sid = String(body.sid ?? '');
      if (!sid) return this.sendJson(res, 400, { error: 'missing sid' });
      setChannelArchived(sid, body.archived !== false);
      recordSignal('remote', `[${device.name}] ${body.archived === false ? '恢复' : '归档'}会话 ${sid.slice(0, 20)}`);
      return this.sendJson(res, 200, { ok: true });
    }

    if (url.pathname === '/api/new-session' && method === 'POST') {
      const body = await this.readBody(req);
      const cwd = String(body.cwd ?? '');
      if (!cwd) return this.sendJson(res, 400, { error: 'missing cwd' });
      const agentId = typeof body.agentId === 'string' ? body.agentId : undefined;
      const r = await this.deps.acp.newChannelSession({ cwd, agentId });
      recordSignal('remote', `[${device.name}] 新会话 ${r.sessionId.slice(0, 20)} @ ${cwd}`);
      return this.sendJson(res, 200, r);
    }

    if (url.pathname === '/api/model-options' && method === 'GET') {
      return this.sendJson(res, 200, this.deps.acp.getModelOptions());
    }

    // 提示词预设完整清单(带 prompt 文本,渲染层只读;session-config 里的精简版保留兼容)
    if (url.pathname === '/api/prompt-modes' && method === 'GET') {
      return this.sendJson(res, 200, listModes().map((m) => ({ id: m.id, icon: m.icon, name: m.name, prompt: m.prompt })));
    }

    // 模式配置(Kiki 与悬浮窗设置同源:saveMode/deleteMode 复用 store)
    if (url.pathname === '/api/modes/save' && method === 'POST') {
      const body = await this.readBody(req);
      return this.sendJson(res, 200, saveMode(body as unknown as Parameters<typeof saveMode>[0]));
    }
    if (url.pathname === '/api/modes/delete' && method === 'POST') {
      const body = await this.readBody(req);
      const id = String(body.id ?? '');
      if (!id) return this.sendJson(res, 400, { error: 'missing id' });
      recordSignal('remote', `[${device!.name}] 删除模式 ${id}`);
      return this.sendJson(res, 200, deleteMode(id));
    }

    if (url.pathname === '/api/session-config' && method === 'GET') {
      const sid = url.searchParams.get('sid') ?? '';
      if (!sid) return this.sendJson(res, 400, { error: 'missing sid' });
      return this.sendJson(res, 200, this.sessionConfigPayload(sid));
    }

    if (url.pathname === '/api/session-config' && method === 'POST') {
      const body = await this.readBody(req);
      const sid = String(body.sid ?? '');
      if (!sid) return this.sendJson(res, 400, { error: 'missing sid' });
      // 20261121 决策变更:手机与桌面平权,不再拦截 yolo(仅审计日志标注)
      const changes: string[] = [];
      if (body.mode !== undefined) {
        const mode = body.mode === null ? null : String(body.mode);
        if (mode !== null && !['default', 'auto', 'yolo', 'plan'].includes(mode)) {
          return this.sendJson(res, 400, { error: `invalid mode: ${mode}` });
        }
        await this.deps.acp.setSessionMode(sid, mode as 'default' | 'auto' | 'yolo' | 'plan' | null);
        changes.push(mode === 'yolo' ? 'mode=yolo(remote-yolo)' : `mode=${mode ?? '(清除)'}`);
      }
      if (body.model !== undefined) {
        await this.deps.acp.setSessionModel(sid, body.model === null ? null : String(body.model));
        changes.push(`model=${body.model ?? '(清除)'}`);
      }
      if (body.thinking !== undefined) {
        const thinking = body.thinking === null ? null : String(body.thinking);
        if (thinking !== null && !['low', 'high', 'max'].includes(thinking)) {
          return this.sendJson(res, 400, { error: `invalid thinking: ${thinking}` });
        }
        await this.deps.acp.setSessionThinking(sid, thinking as 'low' | 'high' | 'max' | null);
        changes.push(`thinking=${thinking ?? '(清除)'}`);
      }
      if (changes.length > 0) recordSignal('remote', `[${device.name}] 配置 ${sid.slice(0, 20)}: ${changes.join(' ')}`);
      return this.sendJson(res, 200, this.sessionConfigPayload(sid));
    }

    if (url.pathname === '/api/permission-respond' && method === 'POST') {
      const body = await this.readBody(req);
      const requestId = String(body.requestId ?? '');
      const optionId = String(body.optionId ?? '');
      if (!requestId || !optionId) return this.sendJson(res, 400, { error: 'missing requestId/optionId' });
      this.deps.acp.respondPermission(requestId, true, false, '', optionId);
      recordSignal('remote', `[${device.name}] 权限批准 ${requestId} → ${optionId}`);
      return this.sendJson(res, 200, { ok: true });
    }

    // ---- TTS 音色配置(Kiki 设置页用;qwen 音色全局生效,桌面/手机同源) ----
    if (url.pathname === '/api/tts-voices' && method === 'GET') {
      return this.sendJson(res, 200, {
        provider: getSettings().ttsProvider ?? 'piper',
        voices: [...QWEN_VOICES, ...(baseModelReady() ? listCloneVoices().map((v) => ({ id: v.id, label: v.label })) : [])],
        current: getSettings().ttsQwenVoice ?? DEFAULT_QWEN_VOICE,
      });
    }
    if (url.pathname === '/api/tts-voice' && method === 'POST') {
      const body = await this.readBody(req);
      const voice = String(body.voice ?? '');
      const known = QWEN_VOICES.some((v) => v.id === voice) || listCloneVoices().some((v) => v.id === voice);
      if (!known) return this.sendJson(res, 400, { error: 'unknown voice' });
      saveSettings({ ttsQwenVoice: voice });
      return this.sendJson(res, 200, { ok: true });
    }

    // ---- 桌面播报扇出的句子 wav(P2 跟随):一次性取读后删除 ----
    if (url.pathname === '/api/tts-follow' && method === 'GET') {
      const file = url.searchParams.get('file') ?? '';
      if (!/^[\w.-]+\.wav$/.test(file)) return this.sendJson(res, 400, { error: 'bad file' });
      const full = path.join(app.getPath('userData'), 'tts', 'qwen-out', file);
      try {
        const buf = fs.readFileSync(full);
        fs.rm(full, { force: true }, () => undefined);
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': buf.length });
        res.end(buf);
      } catch {
        return this.sendJson(res, 404, { error: 'gone' });
      }
      return;
    }

    // ---- TTS 预处理:清洗 + 分句(与桌面 speak 同一套),手机端拿句列表逐句预取消耗 ----
    if (url.pathname === '/api/tts-prepare' && method === 'POST') {
      if (getSettings().ttsEnabledRemote === false) return this.sendJson(res, 503, { error: 'remote-tts-disabled' });
      const body = await this.readBody(req);
      const text = toSpeechText(String(body.text ?? '').slice(0, 2000));
      return this.sendJson(res, 200, { sentences: text.trim() ? splitSpeechSentences(text) : [] });
    }

    // ---- TTS 语音回复(本地合成;契约:audio/wav | 503);provider=qwen 走 Qwen3-TTS,否则 piper ----
    if (url.pathname === '/api/tts' && method === 'POST') {
      if (getSettings().ttsEnabledRemote === false) return this.sendJson(res, 503, { error: 'remote-tts-disabled' });
      const body = await this.readBody(req);
      const text = toSpeechText(String(body.text ?? '').slice(0, 2000)); // 统一清洗(与桌面同源)
      if (!text.trim()) return this.sendJson(res, 400, { error: 'missing text' });
      try {
        let wav: Buffer;
        if (getSettings().ttsProvider === 'qwen') {
          wav = await qwenSynth(text, getSettings().ttsQwenVoice ?? DEFAULT_QWEN_VOICE);
        } else {
          const voiceId =
            (typeof body.voiceId === 'string' && body.voiceId) || getSettings().ttsPiperVoiceZh || DEFAULT_VOICE_ZH;
          wav = await piperSynth(text, voiceId);
        }
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wav.length });
        res.end(wav);
      } catch (err) {
        // 模型未下载 / venv 未就绪等
        return this.sendJson(res, 503, { error: String(err).slice(0, 300) });
      }
      return;
    }

    // ---- ASR 语音转写(P1 占位:whisper-api 需要 openai key,现有 settings 无该字段,一律 501) ----
    if (url.pathname === '/api/asr' && method === 'POST') {
      await this.readRawBody(req).catch(() => Buffer.alloc(0)); // 排空 body 防 socket 悬挂
      return this.sendJson(res, 501, { error: 'asr-not-configured' });
    }

    // ---- Super Agent 端点(design/design-super-agent.md;镜像 super-agent.ts 现有函数) ----
    if (url.pathname === '/api/sa/session' && method === 'GET') {
      // 首次会等引导注入(数秒~几十秒),前端有创建中态
      return this.sendJson(res, 200, { sessionId: await this.deps.sa.getSession() });
    }
    if (url.pathname === '/api/sa/tasks' && method === 'GET') {
      return this.sendJson(res, 200, this.deps.sa.listTasks());
    }
    if (url.pathname === '/api/sa/decisions' && method === 'GET') {
      return this.sendJson(res, 200, this.deps.sa.listDecisions());
    }
    if (url.pathname === '/api/sa/review' && method === 'POST') {
      const body = await this.readBody(req);
      const taskId = String(body.taskId ?? '');
      const action = String(body.action ?? '');
      if (!taskId || (action !== 'approve' && action !== 'reject')) {
        return this.sendJson(res, 400, { error: "missing taskId / action('approve'|'reject')" });
      }
      const result = await this.deps.sa.reviewTask(taskId, action, typeof body.comment === 'string' ? body.comment : undefined);
      recordSignal('remote', `[${device.name}] SA 验收 ${taskId} → ${action}${result.ok ? '' : `(${result.reason})`}`);
      return this.sendJson(res, 200, result);
    }
    if (url.pathname === '/api/sa/inbox' && method === 'GET') {
      return this.sendJson(res, 200, this.deps.sa.listInbox());
    }
    if (url.pathname === '/api/sa/inbox-file' && method === 'GET') {
      const file = url.searchParams.get('file') ?? '';
      const content = this.deps.sa.readInboxFile(file); // basename 防穿越在 super-agent 侧
      if (content === null) return this.sendJson(res, 404, { error: 'not_found' });
      return this.sendJson(res, 200, { content });
    }
    if (url.pathname === '/api/sa/patrol' && method === 'GET') {
      return this.sendJson(res, 200, this.deps.sa.getPatrolConfig());
    }
    if (url.pathname === '/api/sa/patrol' && method === 'POST') {
      const body = await this.readBody(req);
      try {
        const cfg = this.deps.sa.setPatrolConfig({
          enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
          intervalMin: typeof body.intervalMin === 'number' ? body.intervalMin : undefined,
        });
        return this.sendJson(res, 200, cfg);
      } catch (err) {
        return this.sendJson(res, 400, { error: String(err) }); // intervalMin 越界等
      }
    }

    // ---- Kiki 镜像(薄路由,直调主进程现成函数;约束里「缺的小补 preload 镜像」) ----
    // 分身文件(白名单由 super-agent 侧 readSaFile/writeSaFile 强制:agents/memory/learning/tasks.md)
    if (url.pathname === '/api/sa/file' && method === 'GET') {
      const name = String(url.searchParams.get('name') ?? '');
      const content = readSaFile(name);
      if (content === null) return this.sendJson(res, 404, { error: 'unknown file' });
      return this.sendJson(res, 200, { content });
    }
    if (url.pathname === '/api/sa/file' && method === 'POST') {
      const body = await this.readBody(req);
      const name = String(body.name ?? '');
      if (!writeSaFile(name, String(body.content ?? ''))) return this.sendJson(res, 400, { error: 'unknown file' });
      recordSignal('remote', `[${device.name}] SA 文件写入:${name}`);
      return this.sendJson(res, 200, { ok: true });
    }
    // agent 库(avatar/简介/能力定义)
    if (url.pathname === '/api/agents' && method === 'GET') {
      return this.sendJson(res, 200, listAgents());
    }
    if (url.pathname === '/api/agent-md' && method === 'GET') {
      const id = String(url.searchParams.get('id') ?? '');
      try {
        return this.sendJson(res, 200, { content: readAgentMd(id) });
      } catch {
        return this.sendJson(res, 404, { error: 'not_found' });
      }
    }
    if (url.pathname === '/api/agent-md' && method === 'POST') {
      const body = await this.readBody(req);
      writeAgentMd(String(body.id ?? ''), String(body.content ?? ''));
      return this.sendJson(res, 200, { ok: true });
    }
    if (url.pathname === '/api/agent' && method === 'POST') {
      const body = await this.readBody(req);
      if (typeof body.id === 'string' && body.id) {
        const updated = updateAgent(body.id, {
          description: typeof body.description === 'string' ? body.description : undefined,
          avatar: typeof body.avatar === 'string' ? body.avatar : undefined,
        });
        return this.sendJson(res, 200, updated ?? { error: 'not_found' });
      }
      const name = String(body.name ?? '').trim();
      if (!name) return this.sendJson(res, 400, { error: 'missing name' });
      return this.sendJson(res, 200, createAgent(name, typeof body.description === 'string' ? body.description : ''));
    }
    if (url.pathname === '/api/agent-delete' && method === 'POST') {
      const body = await this.readBody(req);
      deleteAgent(String(body.id ?? ''));
      return this.sendJson(res, 200, { ok: true });
    }
    // 长期记忆(memory.md)
    if (url.pathname === '/api/memory' && method === 'GET') {
      return this.sendJson(res, 200, { content: readMemory(1_000_000) });
    }
    if (url.pathname === '/api/memory' && method === 'POST') {
      const body = await this.readBody(req);
      writeMemory(String(body.content ?? ''));
      return this.sendJson(res, 200, { ok: true });
    }
    // 全局配置(偏好与配置组)
    if (url.pathname === '/api/settings' && method === 'GET') {
      const s = getSettings();
      return this.sendJson(res, 200, {
        permissionMode: s.permissionMode,
        thinking: s.thinking ?? false,
        modelCurrent: s.modelCurrent ?? null,
        modelOptions: s.modelOptions ?? [],
        ttsEnabled: s.ttsEnabled !== false,
      });
    }
    if (url.pathname === '/api/settings' && method === 'POST') {
      const body = await this.readBody(req);
      const patch: Record<string, unknown> = {};
      if (['default', 'auto', 'yolo'].includes(String(body.permissionMode))) patch.permissionMode = body.permissionMode;
      if (typeof body.thinking === 'boolean') patch.thinking = body.thinking;
      if (typeof body.modelCurrent === 'string' || body.modelCurrent === null) patch.modelCurrent = body.modelCurrent;
      const s = saveSettings(patch as Parameters<typeof saveSettings>[0]);
      recordSignal('remote', `[${device.name}] 全局配置变更:${Object.keys(patch).join(',')}`);
      return this.sendJson(res, 200, {
        permissionMode: s.permissionMode,
        thinking: s.thinking ?? false,
        modelCurrent: s.modelCurrent ?? null,
        modelOptions: s.modelOptions ?? [],
        ttsEnabled: s.ttsEnabled !== false,
      });
    }

    // ---- Today tab:radar(design/design-mobile-today-sa.md §1) ----
    if (url.pathname === '/api/radar/list' && method === 'GET') {
      // items 全量返回,未读优先排序移动端自己做
      return this.sendJson(res, 200, listRadars());
    }
    // radar 配置管理(移动端调频率/删源;对齐桌面 wbRadarSave/wbRadarDelete)
    if (url.pathname === '/api/radar/save' && method === 'POST') {
      const body = await this.readBody(req);
      return this.sendJson(res, 200, { radars: saveRadar(body as unknown as Parameters<typeof saveRadar>[0]) });
    }
    if (url.pathname === '/api/radar/delete' && method === 'POST') {
      const body = await this.readBody(req);
      const id = String(body.id ?? '');
      if (!id) return this.sendJson(res, 400, { error: 'missing id' });
      recordSignal('remote', `[${device.name}] 删除 radar ${id}`);
      return this.sendJson(res, 200, { radars: deleteRadar(id) });
    }

    if (url.pathname === '/api/radar/refresh' && method === 'POST') {
      const body = (await this.readBody(req).catch(() => ({}))) as { id?: string };
      const id = typeof body.id === 'string' ? body.id : null;
      const result = id ? await runRadarNow(id) : await refreshEnabledRadars();
      recordSignal('remote', `[${device.name}] 雷达刷新${id ? `(${id})` : '(全部)'}`);
      this.notifyDataChanged('radar-changed');
      return this.sendJson(res, 200, result);
    }
    if (url.pathname === '/api/radar/item' && method === 'POST') {
      const body = await this.readBody(req);
      const radarId = String(body.radarId ?? '');
      const itemId = String(body.itemId ?? '');
      if (!radarId || !itemId) return this.sendJson(res, 400, { error: 'missing radarId/itemId' });
      const patch: { read?: boolean; favorite?: boolean } = {};
      if (typeof body.read === 'boolean') patch.read = body.read;
      if (typeof body.favorite === 'boolean') patch.favorite = body.favorite;
      if (patch.read === undefined && patch.favorite === undefined) return this.sendJson(res, 400, { error: 'nothing to update(read/favorite)' });
      updateRadarItem(radarId, itemId, patch);
      this.notifyDataChanged('radar-changed');
      return this.sendJson(res, 200, { ok: true });
    }

    // ---- Today tab:tasks(task-flow 数据层,与桌面同一份) ----
    if (url.pathname === '/api/tasks/list' && method === 'GET') {
      return this.sendJson(res, 200, { tasks: listTasks(), projects: listProjects() });
    }
    if (url.pathname === '/api/tasks/save' && method === 'POST') {
      const body = await this.readBody(req);
      if (!body || typeof body.title !== 'string' || !body.title.trim()) return this.sendJson(res, 400, { error: 'missing task.title' });
      const tasks = saveTask(body as unknown as Parameters<typeof saveTask>[0]);
      recordSignal('remote', `[${device.name}] 保存任务:${body.title.slice(0, 40)}`);
      this.notifyDataChanged('tasks-changed');
      return this.sendJson(res, 200, tasks);
    }
    if (url.pathname === '/api/tasks/delete' && method === 'POST') {
      const body = await this.readBody(req);
      const id = String(body.id ?? '');
      if (!id) return this.sendJson(res, 400, { error: 'missing id' });
      const tasks = deleteTask(id);
      recordSignal('remote', `[${device.name}] 删除任务 ${id}`);
      this.notifyDataChanged('tasks-changed');
      return this.sendJson(res, 200, tasks);
    }

    // quick add 自然语言解析(雷达结构化同款管线,utility session 复用不新建)
    if (url.pathname === '/api/tasks/parse' && method === 'POST') {
      const body = await this.readBody(req);
      const text = String(body.text ?? '').trim();
      if (!text) return this.sendJson(res, 400, { error: 'missing text' });
      const today = new Date();
      const weekday = ['日', '一', '二', '三', '四', '五', '六'][today.getDay()];
      const dateStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      const projNames = listProjects().map((p) => p.name);
      const prompt = [
        `今天是 ${dateStr} 周${weekday}。用户快速记录了一条待办:「${text.slice(0, 500)}」`,
        '请解析为一个 JSON 对象,只输出 JSON,不要输出任何其他文字:',
        '{"title": string, "dueDate": string|null, "priority": string|null, "projectName": string|null}',
        '规则:',
        '- 今天/明天/后天/周X(周一~周日)/具体日期(如 12月5日、12/5)→ dueDate 转 ISO(YYYY-MM-DD);「今天」默认今天。无时间信息 → null。',
        "- p1/!最高/最高/紧急/urgent → 'p1';p2/!高/高/high → 'p2';p3/!中/中/medium → 'p3';p4/!低/低/low → 'p4';无 → null。",
        '- #xx → projectName(xx 原文)。现有项目名列表:' + JSON.stringify(projNames) + ';若可匹配请用列表中的精确名字,匹配不上也原样返回。',
        '- title 为去除时间/优先级标记后的待办内容(保留 #项目名)。',
        '只返回这个 JSON 对象。',
      ].join('\n');
      const fallback = { title: text, dueDate: null, priority: null, projectName: null };
      try {
        const reply = await this.deps.acp.askOnce(prompt, 60_000);
        const fence = reply.match(/```(?:json)?\s*([\s\S]*?)```/);
        const candidate = (fence ? fence[1] : reply).trim();
        const parsed = JSON.parse(candidate) as { title?: unknown; dueDate?: unknown; priority?: unknown; projectName?: unknown };
        const out = {
          title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim().slice(0, 300) : fallback.title,
          dueDate: typeof parsed.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.dueDate) ? parsed.dueDate : null,
          priority: typeof parsed.priority === 'string' && ['p1', 'p2', 'p3', 'p4'].includes(parsed.priority) ? parsed.priority : null,
          projectName: typeof parsed.projectName === 'string' && parsed.projectName.trim() ? parsed.projectName.trim() : null,
        };
        return this.sendJson(res, 200, out);
      } catch {
        return this.sendJson(res, 200, fallback); // 解析失败兜底:原文标题
      }
    }

    // 交给 SA(服务端组装指派;design-mobile-today-sa §2)
    if (url.pathname === '/api/tasks/assign' && method === 'POST') {
      const body = await this.readBody(req);
      const id = String(body.id ?? '');
      if (!id) return this.sendJson(res, 400, { error: 'missing id' });
      const task = listTasks().find((t) => t.id === id);
      if (!task) return this.sendJson(res, 404, { error: '任务不存在' });
      const saSid = await this.deps.sa.getSession();
      if (this.deps.acp.isBusy(saSid)) return this.sendJson(res, 200, { ok: false, busy: true });
      const projName = task.projectId ? (listProjects().find((p) => p.id === task.projectId)?.name ?? task.projectId) : '(无项目)';
      const assignPrompt = `【老板指派·todo】${task.title}(项目:${projName},todo_id:${task.id})。请处理这条待办;完成后调用 todo_done 工具回勾。`;
      this.deps.acp.prompt(saSid, assignPrompt, null, null).catch((err) => {
        console.warn('[remote] assign prompt failed:', err);
        this.broadcast(saSid, { type: 'error', sessionId: saSid, error: String(err) });
      });
      // 已派出标记(tags + sa-assigned,幂等去重)
      const tags = [...(task.tags ?? [])];
      if (!tags.includes('sa-assigned')) tags.push('sa-assigned');
      saveTask({ ...task, tags });
      recordSignal('remote', `[${device.name}] 指派 todo:${task.title.slice(0, 40)} → SA`);
      this.notifyDataChanged('tasks-changed');
      return this.sendJson(res, 200, { ok: true });
    }

    // @ Mention 授权(design/design-at-mention.md)
    if (url.pathname === '/api/mentions/grant' && method === 'POST') {
      const body = await this.readBody(req);
      const currentSid = String(body.currentSid ?? '');
      const token = body.token as MentionToken | undefined;
      const action = String(body.action ?? '');
      if (!currentSid || !token || typeof token.sid !== 'string' || typeof token.cwd !== 'string') {
        return this.sendJson(res, 400, { error: 'missing currentSid/token{sid,cwd}' });
      }
      if (action === 'revoke') this.deps.acp.revokeMention(currentSid, token);
      else if (action === 'grant') this.deps.acp.grantMention(currentSid, token);
      else return this.sendJson(res, 400, { error: "action must be 'grant'|'revoke'" });
      recordSignal('remote', `[${device.name}] @ ${action === 'revoke' ? '撤销授权' : '授权'} ${token.sid.slice(0, 16)} → ${currentSid.slice(0, 16)}`);
      return this.sendJson(res, 200, { ok: true });
    }
    if (url.pathname === '/api/mentions/grants' && method === 'GET') {
      const sid = url.searchParams.get('sid') ?? '';
      if (!sid) return this.sendJson(res, 400, { error: 'missing sid' });
      return this.sendJson(res, 200, this.deps.acp.getMentionGrants(sid));
    }

    if (url.pathname === '/api/events' && method === 'GET') {
      const sid = url.searchParams.get('sid');
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no', // 反代/隧道下禁缓冲
      });
      res.write(': connected\n\n');
      const client: SseClient = { res, sid: sid || null };
      this.sseClients.add(client);
      req.on('close', () => this.sseClients.delete(client)); // 断开注销
      return;
    }

    this.sendJson(res, 404, { error: 'not_found' });
  }

  private serveStatic(pathname: string, res: http.ServerResponse): void {
    const root = this.deps.staticDir;
    if (!fs.existsSync(root)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><meta charset="utf-8"><title>RemoteBridge</title>' +
          '<body style="font-family:monospace;background:#0b0e14;color:#9fb3c8;display:grid;place-items:center;height:100vh;margin:0">' +
          '<div style="text-align:center"><h2>RemoteBridge 运行中</h2><p>手机客户端尚未构建(dist/renderer/remote 不存在)。</p></div></body>',
      );
      return;
    }
    const rel = pathname === '/' ? '/index.html' : pathname;
    let file = path.resolve(root, `.${rel}`);
    if (file !== root && !file.startsWith(root + path.sep)) {
      res.writeHead(403).end(); // 路径穿越
      return;
    }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      // SPA 兜底:无扩展名的路径回退 index.html
      if (!path.extname(file)) file = path.join(root, 'index.html');
      if (!fs.existsSync(file)) {
        res.writeHead(404).end('not found');
        return;
      }
    }
    const data = fs.readFileSync(file);
    // no-cache:手机端旧 app.js 缓存曾导致「按钮无反应」类陈旧 bug 长期残留(agent-4 联调发现)
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  }
}
