/**
 * 流式切句器(唯一实现):LLM 流式输出 → 完整句序列。
 * 全端共用:Zen voice.ts、chat-panel 工厂、手机 app.ts、主进程 splitSpeechSentences。
 *
 * 规则(参照流式语音管线通行做法):
 * - 硬边界:。!?!?;… 与换行;凑够 minLen 才出句(过短并入下句,避免碎句断气)
 * - 首句激进:首句 minLen 放宽(firstMinLen),压 TTFT
 * - 软边界:,,;:、;超过 maxLen 仍未遇硬边界,从最后一个软边界切(防止长句无限等待)
 * - 保护:小数点(3.5)、URL/域名、英文缩写点不视为边界;``` 围栏内容丢弃
 * - 句内 markdown 符号由服务端 toSpeechText 清洗(切句器只管边界,保持单一职责)
 */

const HARD = /[。!?…;!?;\n]/;
const SOFT = /[,,;:、–—]/;
const HARD_CHAR = new Set(['。', '!', '?', '…', '!', '?', ';', '\n']);
const SOFT_CHAR = new Set([',', ',', ';', ':', '、', '–', '—']);

export interface SentenceStreamOpts {
  minLen?: number; // 常规句最小长度(默认 6)
  maxLen?: number; // 软切阈值(默认 100)
  firstMinLen?: number; // 首句最小长度(默认 8:首句约 1.5-2s 音频,撑住第二句合成时间,避免句间空窗;见 design/design-speech-hub.md §8.2)
}

export class SentenceStream {
  private buf = '';
  private fence = false;
  private emitted = 0;
  private readonly minLen: number;
  private readonly maxLen: number;
  private readonly firstMinLen: number;

  constructor(opts: SentenceStreamOpts = {}) {
    this.minLen = opts.minLen ?? 6;
    this.maxLen = opts.maxLen ?? 100;
    this.firstMinLen = opts.firstMinLen ?? 8;
  }

  private targetMin(): number {
    return this.emitted === 0 ? this.firstMinLen : this.minLen;
  }

  /** '.' 是否硬边界:小数(3.5)/缩略语/URL 中段不算 */
  private isDotBoundary(i: number): boolean {
    const prev = this.buf[i - 1];
    const next = this.buf[i + 1];
    if (prev && /\d/.test(prev) && next && /\d/.test(next)) return false; // 3.5
    return true;
  }

  private boundaryType(i: number): 'hard' | 'soft' | null {
    const ch = this.buf[i];
    if (ch === '.') return this.isDotBoundary(i) ? 'hard' : null;
    if (HARD_CHAR.has(ch)) return 'hard';
    if (SOFT_CHAR.has(ch)) return 'soft';
    return null;
  }

  /** 推入一段流式文本,返回本批就绪的完整句 */
  push(chunk: string): string[] {
    this.buf += chunk;
    const out: string[] = [];
    let acc = '';

    const emitReady = (): boolean => {
      const t = acc.trim();
      if (t.length >= this.targetMin()) {
        out.push(t);
        this.emitted += 1;
        acc = '';
        return true;
      }
      return false;
    };

    for (let i = 0; i < this.buf.length; i++) {
      if (this.buf.startsWith('```', i)) {
        this.fence = !this.fence;
        i += 2;
        continue;
      }
      if (this.fence) continue;
      acc += this.buf[i];
      const bt = this.boundaryType(i);
      if (bt === 'hard') {
        // 硬边界:长度够即出句;不够则继续累积(并入下句)
        if (acc.trim().length >= this.targetMin()) {
          out.push(acc.trim());
          this.emitted += 1;
          acc = '';
        }
      } else if (bt === 'soft' && acc.length > this.maxLen) {
        // 软切:只砍超额长尾,避免切碎正常句
        acc = acc.slice(0, acc.length);
        if (emitReady()) continue;
      }
    }
    this.buf = acc;
    return out;
  }

  /** 轮次结束冲刷尾句(≥2 字才发,避免孤立标点被念) */
  flush(): string[] {
    const t = this.buf.trim();
    this.buf = '';
    this.fence = false;
    if (t.length >= 2) {
      this.emitted += 1;
      return [t];
    }
    return [];
  }
}

/** 整段文本一次性切分(等价于 push + flush);主进程 /api/tts-prepare 用 */
export function splitSpeechSentences(text: string, opts?: SentenceStreamOpts): string[] {
  const s = new SentenceStream(opts);
  return [...s.push(text), ...s.flush()];
}

export { HARD, SOFT };
