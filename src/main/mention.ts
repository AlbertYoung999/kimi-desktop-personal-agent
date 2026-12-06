import fs from 'node:fs';
import path from 'node:path';
import type { MentionToken } from '../shared/types.js';
import { sessionsRoot } from './session-scanner.js';

/**
 * @ Mention resolver(design/design-at-mention.md §3/§4):
 * 每个 mention 产出一个文本块(头部摘要 + 最近消息最多 5 条 + 引导语),拼成 contextText。
 * 雷区:读历史绝不可用 loadSession(杀 turn);wire.jsonl 是只读文件操作,大文件只读尾部。
 */

export interface MentionDeps {
  digest(sid: string): Promise<string>;
  recentMessages(sid: string): { role: 'user' | 'agent'; text: string; at: number }[];
  isBusy(sid: string): boolean;
}

interface WireMessage {
  role: 'user' | 'agent';
  text: string;
  at: number;
}

const MAX_BLOCK_CHARS = 6000;
const MAX_MSGS = 5;
const WIRE_TAIL_BYTES = 1024 * 1024;

function wireFileOf(sid: string): string | null {
  const root = sessionsRoot();
  try {
    for (const wd of fs.readdirSync(root)) {
      if (!wd.startsWith('wd_')) continue;
      const f = path.join(root, wd, sid, 'agents', 'main', 'wire.jsonl');
      if (fs.existsSync(f)) return f;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function readWireTail(file: string, max: number): WireMessage[] {
  let buf: Buffer;
  try {
    const stat = fs.statSync(file);
    const size = Math.min(stat.size, WIRE_TAIL_BYTES);
    const fd = fs.openSync(file, 'r');
    buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, stat.size - size);
    fs.closeSync(fd);
  } catch {
    return [];
  }
  const lines = buf.toString('utf8').split('\n').filter((l) => l.trim());
  const msgs: WireMessage[] = [];
  for (let i = lines.length - 1; i >= 0 && msgs.length < max; i--) {
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(lines[i]) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = rec.type as string | undefined;
    const at = typeof rec.time === 'number' ? (rec.time as number) : 0;
    if (type === 'context.append_message') {
      const message = rec.message as { role?: string; content?: { type?: string; text?: string }[] } | undefined;
      const text = (message?.content ?? [])
        .filter((c) => c?.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text!)
        .join('')
        .trim();
      if (message?.role === 'user' && text) msgs.unshift({ role: 'user', text, at });
    } else if (type === 'context.append_loop_event') {
      const event = rec.event as { type?: string; part?: { type?: string; text?: string } } | undefined;
      if (event?.type === 'content.part' && event.part?.type === 'text' && event.part.text?.trim()) {
        msgs.unshift({ role: 'agent', text: event.part.text.trim(), at });
      }
    }
  }
  return msgs;
}

async function buildBlock(token: MentionToken, deps: MentionDeps): Promise<string> {
  let digestText = '';
  let msgs: WireMessage[] = deps.recentMessages(token.sid);
  let source = '内存缓冲';

  try {
    digestText = await deps.digest(token.sid);
  } catch {
    digestText = '(session 已不存在)';
  }

  if (msgs.length < MAX_MSGS) {
    const wire = wireFileOf(token.sid);
    if (wire) {
      const deep = readWireTail(wire, MAX_MSGS);
      if (deep.length > msgs.length) {
        msgs = deep;
        source = '磁盘深档(wire.jsonl)';
      }
    }
  }

  const head: string[] = [];
  head.push(`title: ${token.title || token.sid.slice(0, 16)}`);
  head.push(`cwd: ${token.cwd || '(未知)'}`);
  head.push(`busy: ${deps.isBusy(token.sid) ? 'true(正在执行,以下是稍早快照)' : 'false'}`);
  head.push(digestText);

  const lines: string[] = [`<mention-session sid="${token.sid}">`, ...head, '', `最近消息(来源:${source},最多 ${MAX_MSGS} 条):`];
  for (const m of msgs.slice(-MAX_MSGS)) {
    lines.push(`[${m.role === 'user' ? 'user' : 'agent'}] ${m.text}`);
  }
  if (msgs.length === 0) lines.push('(无记录)');
  lines.push('', '以上为 @ 引用的 session 快照;如需更多历史或最新进展,可调用 session_digest 工具查询(sid 已授权)。', '</mention-session>');

  const full = lines.join('\n');
  if (full.length <= MAX_BLOCK_CHARS) return full;
  const headLen = Math.floor(MAX_BLOCK_CHARS / 3);
  const tailLen = MAX_BLOCK_CHARS - headLen - 32;
  return `${full.slice(0, headLen)}\n…[截断]…\n${full.slice(-tailLen)}`;
}

export async function resolveMentions(currentSid: string, mentions: MentionToken[], deps: MentionDeps): Promise<string> {
  const blocks = await Promise.all(mentions.map((t) => buildBlock(t, deps)));
  return blocks.join('\n\n');
}
