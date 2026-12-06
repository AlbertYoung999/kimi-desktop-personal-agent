/**
 * 统一 TTS 播报(流式版):订阅主会话的流式输出,出句即推 SpeechHub,服务端流水线边播边合成。
 * 切句用 src/shared/speech-text.ts 的 SentenceStream(唯一实现,全端共用)。
 *
 * 规则:
 * - 硬边界出句(过短并入下句),首句放宽以压 TTFT;``` 围栏不入语音;thinking 不入语音
 * - 新一轮回合 → cancel 旧轮(即刻静音)+ begin 新轮;turnDone → flush 尾句 + end
 * - turnId 异步就绪前的句子在本地 queue 缓冲,就绪后顺序补发
 */

import { SentenceStream } from '../../../shared/speech-text';

let mainSid: string | null = null;
let queue: string[] = [];
let turnId: string | null = null;
let seq = 0;
let turnActive = false;
/** 播报门控缓存:总开关 && Zen 开关,每轮回合开始时刷一次(不逐句 invoke) */
let speakZen = true;

const streamer = new SentenceStream();

async function refreshSpeakGate(): Promise<void> {
  try {
    const s = await window.kimi.getSettings();
    speakZen = s.ttsEnabled !== false && s.ttsEnabledZen !== false;
  } catch {
    // 读取失败保留上次值
  }
}

function pump(): void {
  // fire-and-forget:出句即推服务端,流水线边播边合成,句间无缝;
  // 门控关闭则丢弃整轮队列
  if (!speakZen || turnId === null) {
    queue.length = 0;
    return;
  }
  while (queue.length > 0) {
    const sentence = queue.shift()!;
    window.kimi.speechAppend(turnId, seq++, sentence);
  }
}

function resetTurn(): void {
  streamer.flush();
  queue = [];
  turnId = null;
  seq = 0;
  window.kimi.speechCancel(); // barge-in:新输入动作立即静音
}

export function initVoice(): void {
  void refreshSpeakGate();
  void window.kimi
    .getSettings()
    .then((s) => {
      mainSid = s.mainSessionId ?? null;
    })
    .catch(() => undefined);
  // 主会话轮换时同步新 id(否则过滤失效,TTS 静默)
  window.kimi.onMainSession((p) => {
    mainSid = p.sessionId;
  });
  const isMain = (sid: string): boolean => mainSid == null || sid === mainSid;

  window.kimi.onChunk((e) => {
    if (!isMain(e.sessionId) || e.kind !== 'text') return;
    if (!turnActive) {
      // 新一轮回合开始:先 cancel 旧轮,再 begin 新轮(turnId 异步就绪,期间句子先在本地 queue 缓冲)
      resetTurn();
      turnActive = true;
      void refreshSpeakGate(); // 每轮回合刷一次门控缓存
      void window.kimi.speechBegin().then((t) => {
        if (turnActive && turnId === null) {
          turnId = t;
          pump(); // flush 缓冲的首批句子
        }
      });
    }
    for (const sentence of streamer.push(e.text)) queue.push(sentence);
    if (queue.length > 0 && turnId !== null) pump();
  });

  window.kimi.onTurnDone((e) => {
    if (!isMain(e.sessionId)) return;
    turnActive = false;
    // flush 尾句
    for (const tail of streamer.flush()) queue.push(tail);
    if (turnId !== null) {
      pump();
      window.kimi.speechEnd(turnId);
    }
    turnId = null;
  });
}
