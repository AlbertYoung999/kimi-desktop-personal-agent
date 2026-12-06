/// <reference path="../api.d.ts" />
import type { ChatBackend, ChatHost, MentionGroup } from './chat-backend';

/**
 * Electron 桌面端适配器:把 window.kimi(preload 桥)原样包装为
 * ChatBackend + ChatHost,行为与工厂直连 window.kimi 逐点一致。
 */

/** speech hub turn 的桌面 host 适配:begin 异步拿 turnId,期间句子缓冲,顺序由 hub opsChain 保证 */
function createTtsStreamHost(): NonNullable<ChatHost['ttsStream']> {
  let turnId: string | null = null;
  let seq = 0;
  let buffered: string[] = [];
  return {
    begin() {
      turnId = null;
      seq = 0;
      buffered = [];
      void window.kimi.speechBegin().then((t) => {
        turnId = t;
        for (const s of buffered) window.kimi.speechAppend(t, seq++, s);
        buffered = [];
      });
    },
    sentence(text) {
      if (turnId === null) buffered.push(text);
      else window.kimi.speechAppend(turnId, seq++, text);
    },
    end() {
      if (turnId !== null) window.kimi.speechEnd(turnId);
      turnId = null;
    },
  };
}

export function createElectronBackend(): ChatBackend {
  return {
    loadSession: (sid) => window.kimi.loadSession(sid),
    newSession: () => window.kimi.newSession(),
    prompt: (sid, text, modeId, images, mentions) => window.kimi.prompt(sid, text, modeId, images, mentions ?? null),
    mentionScan: async (): Promise<MentionGroup[]> => {
      const tree = await window.kimi.ch.scan();
      return tree.projects.map((p) => ({
        project: p.name ?? p.dirName,
        path: p.cwd,
        sessions: p.sessions.map((s) => ({ sid: s.id, title: s.title, updatedAt: s.updatedAt, cwd: p.cwd })),
      }));
    },
    mentionGrant: (currentSid, m, action) => window.kimi.mention.grant(currentSid, m, action),
    cancel: (sid) => window.kimi.cancel(sid),
    respondPermission: (requestId, approved, remember, sessionId, optionId) =>
      window.kimi.respondPermission(requestId, approved, remember, sessionId, optionId),
    listModes: () => window.kimi.listModes(),
    getSessionMode: (sid) => window.kimi.ch.getSessionMode(sid),
    setSessionMode: (sid, mode) => window.kimi.ch.setSessionMode(sid, mode as 'default' | 'auto' | 'yolo' | 'plan' | null),
    getSessionModel: (sid) => window.kimi.ch.getSessionModel(sid),
    setSessionModel: (sid, model) => window.kimi.ch.setSessionModel(sid, model),
    getSessionThinking: (sid) => window.kimi.ch.getSessionThinking(sid),
    setSessionThinking: (sid, thinking) =>
      window.kimi.ch.setSessionThinking(sid, thinking as 'low' | 'high' | 'max' | null),
    modelOptions: () => window.kimi.ch.modelOptions(),
    onChunk: (cb) => window.kimi.onChunk(cb),
    onToolCall: (cb) => window.kimi.onToolCall(cb),
    onTurnDone: (cb) => window.kimi.onTurnDone(cb),
    onPermission: (cb) => window.kimi.onPermission(cb),
    onSessionMode: (cb) => window.kimi.onSessionMode(cb),
    onSessionModel: (cb) => window.kimi.onSessionModel(cb),
    onSessionThinking: (cb) => window.kimi.onSessionThinking(cb),
  };
}

export function createElectronHost(): ChatHost {
  return {
    captureRegion: () => window.kimi.captureRegion(),
    openExternal: (url) => window.kimi.openExternal(url),
    setBallState: (state) => window.kimi.setBallState(state as Parameters<typeof window.kimi.setBallState>[0]),
    ttsSpeak: (text, lang) => window.kimi.ttsSpeak(text, lang),
    ttsStream: createTtsStreamHost(),
    ttsStop: () => window.kimi.ttsStop(),
    getSettings: () => window.kimi.getSettings(),
    onOpenChat: (cb) => window.kimi.onOpenChat(cb),
    onImagePasted: (cb) => window.kimi.onImagePasted(cb),
  };
}
