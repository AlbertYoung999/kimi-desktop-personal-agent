import { execFile, type ChildProcess } from 'node:child_process';
import { getSettings, saveSettings } from './store.js';
import { DEFAULT_VOICE_EN, DEFAULT_VOICE_ZH, PIPER_CATALOG, piperSpeak, piperStop } from './tts/piper.js';
import { baseModelReady, DEFAULT_QWEN_VOICE, listCloneVoices, QWEN_VOICES, qwenPrepare, qwenSpeak, qwenStatus, qwenStop, qwenWarm } from './tts/qwen.js';

export { qwenWarm };

/** macOS `say`-based TTS. 按回复主语言选声（整段一个声音），声音/语速可配置。 */

let voices: string[] | null = null;
let current: ChildProcess | null = null;

const RATE_MAP: Record<string, number> = { slow: 140, normal: 175, fast: 210 };

function probeVoices(): Promise<string[]> {
  if (voices) return Promise.resolve(voices);
  return new Promise((resolve) => {
    execFile('say', ['-v', '?'], (err, stdout) => {
      voices = err ? [] : stdout.split('\n').map((l) => l.split(/\s{2,}/)[0]?.trim()).filter(Boolean);
      resolve(voices);
    });
  });
}

export async function listTtsVoices(): Promise<{
  voices: string[];
  selectedEn: string;
  selectedZh: string;
  rate: string;
  provider: string;
  piperVoices: { id: string; label: string; cjk: boolean }[];
  piperEn: string;
  piperZh: string;
  qwenVoices: { id: string; label: string }[];
  qwenVoice: string;
  qwenReady: boolean;
}> {
  const available = await probeVoices();
  const settings = getSettings();
  const qs = qwenStatus();
  return {
    voices: available,
    selectedEn: settings.ttsVoiceEn ?? 'Daniel',
    selectedZh: settings.ttsVoiceZh ?? 'Ting-Ting',
    rate: settings.ttsRate ?? 'normal',
    provider: settings.ttsProvider ?? 'piper',
    piperVoices: PIPER_CATALOG.map((d) => ({ id: d.id, label: d.label, cjk: d.cjk })),
    piperEn: settings.ttsPiperVoiceEn ?? DEFAULT_VOICE_EN,
    piperZh: settings.ttsPiperVoiceZh ?? DEFAULT_VOICE_ZH,
    qwenVoices: [...QWEN_VOICES, ...(baseModelReady() ? listCloneVoices().map((v) => ({ id: v.id, label: v.label })) : [])],
    qwenVoice: settings.ttsQwenVoice ?? DEFAULT_QWEN_VOICE,
    qwenReady: qs.venv && qs.model,
  };
}

export function setTtsVoice(en: string, zh: string, rate: string): void {
  saveSettings({ ttsVoiceEn: en, ttsVoiceZh: zh, ttsRate: rate });
}

export function setTtsProvider(provider: 'piper' | 'say' | 'qwen'): void {
  saveSettings({ ttsProvider: provider });
  if (provider === 'qwen') qwenWarm(getSettings().ttsQwenVoice ?? DEFAULT_QWEN_VOICE);
}

export function setTtsQwenVoice(voice: string): void {
  saveSettings({ ttsQwenVoice: voice });
}

/** 下载/安装 Qwen3-TTS 环境,进度回调给 IPC 层转发 */
export async function prepareQwen(onProgress: (msg: string, pct?: number) => void): Promise<void> {
  await qwenPrepare(onProgress);
}

export function setTtsPiperVoice(en: string, zh: string): void {
  saveSettings({ ttsPiperVoiceEn: en, ttsPiperVoiceZh: zh });
}

function resolveVoice(want: string | undefined, fallbacks: string[], available: string[]): string | null {
  if (want) {
    const hit = available.find((a) => a === want || a.startsWith(want));
    if (hit) return hit;
  }
  for (const v of fallbacks) {
    const hit = available.find((a) => a === v || a.startsWith(v));
    if (hit) return hit;
  }
  return null;
}

/** Strip markdown so the voice reads plain prose. */
export function toSpeechText(md: string): string {
  let t = md
    .replace(/```(\w*)[^\S\n]*\n[\s\S]*?```/g, (_m, lang: string) =>
      lang ? `贴了一段 ${lang} 代码,见屏幕。` : '贴了一段代码,见屏幕。',
    )
    .replace(/```[\s\S]*?```/g, '贴了一段代码,见屏幕。')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/[^\s)]+/g, '') // URL 整段移除,不念链接
    .replace(/\bwww\.[\w-]+\.[\w.\/~?=#%&+-]+/gi, '')
    .replace(/(?:^[ \t]*\|.*\|[ \t]*$\n?)+/gm, '表格见屏幕。') // 连续表格行压成一句
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`>|]/g, '')
    .replace(/\n{2,}/g, '。')
    .replace(/\n/g, ',')
    .replace(/ {2,}/g, ' ') // URL 移除后的双空格收口
    .replace(/。{2,}/g, '。')
    .replace(/。,/g, '。')
    .replace(/,。/g, '。')
    .trim();
  if (t.length > 1200) {
    // 按句截断:在最后一句完整处收尾,不硬切半句
    const cut = t.slice(0, 1200);
    const last = Math.max(
      cut.lastIndexOf('。'), cut.lastIndexOf('!'), cut.lastIndexOf('?'),
      cut.lastIndexOf('!'), cut.lastIndexOf('?'), cut.lastIndexOf('. '),
    );
    t = (last > 200 ? cut.slice(0, last + 1) : cut) + '先说这些,完整内容见屏幕。';
  }
  return t;
}

/** 按句切分:唯一实现在 src/shared/speech-text.ts(全端共用),import 本地用 + re-export 供 remote-bridge */
import { splitSpeechSentences } from '../shared/speech-text.js';
export { splitSpeechSentences };

/** 整段按主语言选声：CJK 占比超 30% 用中文声，否则英文声（不做句中切换） */
function isMostlyCjk(text: string): boolean {
  const letters = text.replace(/[\s\p{P}\p{S}]/gu, '');
  if (!letters) return false;
  const cjk = (letters.match(/[一-鿿]/g) ?? []).length;
  return cjk / letters.length > 0.3;
}

export async function speak(text: string, lang?: 'zh' | 'en'): Promise<void> {
  stopSpeaking();
  const plain = toSpeechText(text);
  if (!plain) return;
  const provider = getSettings().ttsProvider ?? 'piper';
  const cjk = lang ? lang === 'zh' : isMostlyCjk(plain);
  console.log(`[tts] provider=${provider} lang=${lang ?? 'auto'} cjk=${cjk}`);
  if (provider === 'qwen') {
    try {
      await qwenSpeak(splitSpeechSentences(plain), getSettings().ttsQwenVoice ?? DEFAULT_QWEN_VOICE);
      return;
    } catch (err) {
      console.warn('[tts] qwen failed, falling back to piper:', err);
      try {
        const { appendFileSync } = await import('node:fs');
        const { join } = await import('node:path');
        const { app } = await import('electron');
        appendFileSync(join(app.getPath('userData'), 'tts', 'debug.log'), `${new Date().toISOString()} qwen FAILED: ${String(err).slice(0, 300)}\n`);
      } catch { /* ignore */ }
    }
  }
  if (provider === 'piper' || provider === 'qwen') {
    try {
      const voice = cjk
        ? (getSettings().ttsPiperVoiceZh ?? DEFAULT_VOICE_ZH)
        : (getSettings().ttsPiperVoiceEn ?? DEFAULT_VOICE_EN);
      await piperSpeak(plain, voice);
      return;
    } catch (err) {
      console.warn('[tts] piper failed, falling back to say:', err);
    }
  }
  const available = await probeVoices();
  const settings = getSettings();
  const voice = cjk
    ? resolveVoice(settings.ttsVoiceZh, ['Ting-Ting', 'Eddy (中文（中国大陆）)', 'Flo (中文（中国大陆）)'], available)
    : resolveVoice(settings.ttsVoiceEn, ['Daniel', 'Eddy (英语（英国）)', 'Alex'], available);
  await speakRaw(plain, voice, RATE_MAP[settings.ttsRate ?? 'normal'] ?? 175);
}

function speakRaw(text: string, voice: string | null, rate?: number): Promise<void> {
  const args = voice ? ['-v', voice] : [];
  if (rate) args.push('-r', String(rate));
  args.push(text);
  return new Promise<void>((resolve) => {
    current = execFile('say', args, () => {
      current = null;
      resolve();
    });
  });
}

/** 试听某个声音(不改动配置);qwen 音色传 qwen:<id> */
export async function previewVoice(voice: string, sample: string): Promise<void> {
  stopSpeaking();
  if (voice.startsWith('qwen:')) {
    await qwenSpeak(splitSpeechSentences(sample), voice.slice(5));
    return;
  }
  await speakRaw(sample, voice, RATE_MAP.normal);
}

export function stopSpeaking(): void {
  qwenStop();
  piperStop();
  if (current) {
    current.kill();
    current = null;
  }
}
