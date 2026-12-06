import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { app } from 'electron';

/**
 * Qwen3-TTS(MLX)provider:常驻 python 子进程,stdin/stdout JSON 行协议,全局唯一实例复用。
 * 服务端三线程:reader(收指令)/ worker(生成交替处理 speak 与 synth,FIFO)/ player(直推声卡)。
 * speak 的音频块生成快于播放(RTF≈0.63),player 消费时后续句子已在预生成 → 句间无缝;
 * abort 用 epoch 递增使在途/待播块全部失效。设计:design/design-tts-cosyvoice.md。
 */

export interface QwenVoiceDef {
  id: string;
  label: string;
}

/** CustomVoice 9 个预置音色,每个都通吃中英等 10 种语言(中英文同一音色,不会「两个人」) */
export const QWEN_VOICES: QwenVoiceDef[] = [
  { id: 'serena', label: 'Serena(女声)' },
  { id: 'vivian', label: 'Vivian(女声)' },
  { id: 'ono_anna', label: 'Ono Anna(女声)' },
  { id: 'sohee', label: 'Sohee(女声)' },
  { id: 'ryan', label: 'Ryan(男声)' },
  { id: 'aiden', label: 'Aiden(男声)' },
  { id: 'uncle_fu', label: 'Uncle Fu(男声)' },
  { id: 'eric', label: 'Eric(川味男声)' },
  { id: 'dylan', label: 'Dylan(京味男声)' },
];

export const DEFAULT_QWEN_VOICE = 'serena';
const MODEL_REPO = 'mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit';
const READY_TIMEOUT_MS = 120_000;

function qwenDir(): string {
  const dir = path.join(app.getPath('userData'), 'tts');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const venvPython = () => path.join(qwenDir(), 'mlx-venv', 'bin', 'python');
const modelDir = () => path.join(qwenDir(), 'models', 'qwen3-tts-1.7b-customvoice-8bit');
const serverScript = () => path.join(qwenDir(), 'qwen_server.py');
const outDir = () => {
  const d = path.join(qwenDir(), 'qwen-out');
  fs.mkdirSync(d, { recursive: true });
  return d;
};

const baseModelDir = () => path.join(qwenDir(), 'models', 'qwen3-tts-base-8bit');
const voicesDir = () => path.join(qwenDir(), 'voices');

/** 自定义克隆音色:userData/tts/voices/<name>/{ref.wav, ref.txt},id 形如 clone:jarvis */
export interface CloneVoiceDef {
  id: string;
  label: string;
  refAudio: string;
  refText: string;
}

export function listCloneVoices(): CloneVoiceDef[] {
  try {
    return fs
      .readdirSync(voicesDir(), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .flatMap((d) => {
        const refAudio = path.join(voicesDir(), d.name, 'ref.wav');
        const refTxt = path.join(voicesDir(), d.name, 'ref.txt');
        if (!fs.existsSync(refAudio) || !fs.existsSync(refTxt)) return [];
        return [{ id: `clone:${d.name}`, label: `${d.name}(克隆)`, refAudio, refText: fs.readFileSync(refTxt, 'utf8').trim() }];
      });
  } catch {
    return [];
  }
}

export function findCloneVoice(voice: string): CloneVoiceDef | undefined {
  return voice.startsWith('clone:') ? listCloneVoices().find((v) => v.id === voice) : undefined;
}

export function baseModelReady(): boolean {
  return fs.existsSync(path.join(baseModelDir(), 'config.json'));
}

export function qwenStatus(): { venv: boolean; model: boolean } {
  return {
    venv: fs.existsSync(venvPython()),
    model: fs.existsSync(path.join(modelDir(), 'config.json')),
  };
}

/**
 * 常驻服务脚本。协议(均为 JSON 行):
 *  主→服 {cmd:'speak', req, sentences[], voice, out}  逐句生成→player 直推声卡,播完发 {req,type:'done'}
 *  主→服 {cmd:'synth', req, text, voice, out}         整段合成单 wav(不播放),发 {req,type:'file',path}
 *  主→服 {cmd:'abort'}                                epoch+1:speak 在途生成/待播块全部失效(synth 不受影响)
 *  服→主 {type:'ready'} / {req,type:'error',msg}
 *  sounddevice 缺失时 speak 退化:整句写 wav 发 {req,type:'chunk',path}* + {req,type:'gen-done'}(主进程 afplay 兜底)
 */
const SERVER_PY = `import sys, json, threading, queue
import numpy as np
import mlx.core as mx
import soundfile as sf
from mlx_audio.tts.utils import load_model

try:
    import sounddevice as sd
except Exception:
    sd = None

model = load_model(sys.argv[1])
SR = model.sample_rate
REF_AUDIO = sys.argv[2] if len(sys.argv) > 2 else None
REF_TEXT = sys.argv[3] if len(sys.argv) > 3 else None

try:
    if REF_AUDIO:
        for _ in model.generate(text='Okay.', ref_audio=REF_AUDIO, ref_text=REF_TEXT,
                                lang_code='auto', stream=True):
            pass
    else:
        for _ in model.generate(text='好', voice='serena', lang_code='auto', stream=True):
            pass
except Exception:
    pass

print(json.dumps({'type': 'ready'}), flush=True)

# ── v3 句级调度 ────────────────────────────────────────────────
# 协议(JSON 行):
#  {cmd:'speak', turn, seq, text, voice, ref_audio?, ref_text?, fanout?, out}  一句,speaker 通道
#  {cmd:'end', turn}      轮次结束:该 turn 句子全部生成/播完后发 {turn, type:'done'}
#  {cmd:'synth', req, text, voice, out, ref...}  一句,wav 通道(写文件返回,不播放)
#  {cmd:'cancel'}         speaker 通道 epoch+1:该通道在途与待播全部失效(wav 不受影响)
# 调度:worker 在两个句队列间轮转;speaker 播放队列满时不阻塞 wav 通道;
# 扇出:fanout=True 的句子同时写 fanout wav 文件发 {turn, seq, type:'follow', path}。

cmds = queue.Queue()
spkQ = queue.Queue()   # speaker 通道句任务 / ('end', turn) / ('quit', None)
wavQ = queue.Queue()   # wav 通道句任务(synth)
playq = queue.Queue(maxsize=32)  # 待播音频块 ~10s 音频背压
wakeup = threading.Event()
lock = threading.Lock()
state = {'epoch': 0, 'turns': {}}

def emit(o):
    print(json.dumps(o), flush=True)

def cur_epoch():
    with lock:
        return state['epoch']

def reader():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            c = json.loads(line)
        except Exception:
            continue
        cmd = c.get('cmd')
        if cmd == 'cancel':
            with lock:
                state['epoch'] += 1
            try:
                while True:
                    playq.get_nowait()
            except queue.Empty:
                pass
        elif cmd == 'speak':
            with lock:
                c['epoch'] = state['epoch']
                t = state['turns'].setdefault(c['turn'], {'pending': 0, 'end': False})
                t['pending'] += 1
            spkQ.put(('sent', c))
        elif cmd == 'end':
            with lock:
                t = state['turns'].setdefault(c['turn'], {'pending': 0, 'end': False})
                t['end'] = True
            spkQ.put(('end', c['turn']))
        elif cmd == 'synth':
            wavQ.put(c)
        elif cmd == 'quit':
            spkQ.put(('quit', None))
        wakeup.set()

def gen_kwargs(j):
    if j.get('ref_audio'):
        return {'ref_audio': j['ref_audio'], 'ref_text': j.get('ref_text', '')}
    return {'voice': j.get('voice', 'serena')}

def player():
    stream = None
    while True:
        item = playq.get()
        if item is None:
            break
        if item.get('type') == 'eos':
            if stream is not None:
                stream.stop()
                stream.close()
                stream = None
            if item.get('epoch') == cur_epoch():
                emit({'turn': item['turn'], 'type': 'done'})
            continue
        if item.get('epoch') != cur_epoch():
            continue  # 过期块丢弃
        if stream is None:
            stream = sd.OutputStream(samplerate=SR, channels=1, dtype='float32')
            stream.start()
        stream.write(item['audio'])  # 按播放速度阻塞,天然背压

def gen_speaker_sent(c):
    """生成一句:speaker 通道进 playq;fanout 时同步累积写文件。返回是否完成(未被打断)。"""
    ep = c['epoch']
    turn = c['turn']
    fanout_buf = [] if c.get('fanout') else None
    ok = True
    for r in model.generate(text=c['text'], lang_code='auto',
                            stream=True, streaming_interval=0.32, **gen_kwargs(c)):
        if ep != cur_epoch():
            ok = False
            break
        arr = np.asarray(r.audio, dtype=np.float32).reshape(-1, 1)
        playq.put({'epoch': ep, 'audio': arr})
        if fanout_buf is not None:
            fanout_buf.append(r.audio)
    if fanout_buf is not None and len(fanout_buf) > 0:
        pth = f"{c['out']}-f{c['seq']}.wav"
        sf.write(pth, mx.concatenate(fanout_buf), SR)
        emit({'turn': turn, 'seq': c['seq'], 'type': 'follow', 'path': pth})
    with lock:
        t = state['turns'].get(turn)
        if t is not None:
            t['pending'] -= 1
            if t['end'] and t['pending'] == 0:
                playq.put({'epoch': ep, 'type': 'eos', 'turn': turn})
                del state['turns'][turn]
    return ok

def gen_wav_job(c):
    try:
        buf = []
        for r in model.generate(text=c['text'], lang_code='auto',
                                stream=True, streaming_interval=2.0, **gen_kwargs(c)):
            buf.append(r.audio)
        p = f"{c['out']}.wav"
        sf.write(p, mx.concatenate(buf), SR)
        emit({'req': c['req'], 'type': 'file', 'path': p})
    except Exception as e:
        emit({'req': c['req'], 'type': 'error', 'msg': str(e)[:200]})

last_kind = {'v': None}

def worker():
    while True:
        job = None
        spk_ready = sd is not None and playq.qsize() < 16 and not spkQ.empty()
        wav_ready = not wavQ.empty()
        # 严格轮转:两端都就绪时优先另一端,避免 speaker 长期霸占导致手机合成挨饿
        prefer = None
        if spk_ready and wav_ready:
            prefer = 'wav' if last_kind['v'] == 'spk' else 'spk'
        elif spk_ready:
            prefer = 'spk'
        elif wav_ready:
            prefer = 'wav'
        if prefer == 'spk':
            try:
                job = ('spk', spkQ.get_nowait())
                last_kind['v'] = 'spk'
            except queue.Empty:
                pass
        elif prefer == 'wav':
            try:
                job = ('wav', wavQ.get_nowait())
                last_kind['v'] = 'wav'
            except queue.Empty:
                pass
        if job is None:
            if not spkQ.empty():
                time.sleep(0.02)  # speaker 背压期间小睡,wav 通道已被优先检查
                continue
            wakeup.clear()
            wakeup.wait(0.5)
            continue
        kind, payload = job
        if kind == 'spk':
            tag, c = payload
            if tag == 'quit':
                playq.put(None)
                break
            if tag == 'end':
                with lock:
                    t = state['turns'].get(c)
                    if t is not None and t['pending'] == 0:
                        playq.put({'epoch': cur_epoch(), 'type': 'eos', 'turn': c})
                        del state['turns'][c]
                continue
            if sd is None:
                emit({'turn': c['turn'], 'type': 'error', 'msg': 'sounddevice unavailable'})
                with lock:
                    t = state['turns'].get(c['turn'])
                    if t is not None:
                        t['pending'] -= 1
                        if t['end'] and t['pending'] == 0:
                            del state['turns'][c['turn']]
                continue
            if c['epoch'] != cur_epoch():
                with lock:  # 过期句子:直接扣 pending,保 eos 逻辑一致
                    t = state['turns'].get(c['turn'])
                    if t is not None:
                        t['pending'] -= 1
                        if t['end'] and t['pending'] == 0:
                            playq.put({'epoch': c['epoch'], 'type': 'eos', 'turn': c['turn']})
                            del state['turns'][c['turn']]
                continue
            try:
                gen_speaker_sent(c)
            except Exception as e:
                emit({'turn': c['turn'], 'type': 'error', 'msg': str(e)[:200]})
        else:
            gen_wav_job(payload)

import time
threading.Thread(target=reader, daemon=True).start()
if sd is not None:
    threading.Thread(target=player, daemon=True).start()
worker()
`;

let server: ChildProcess | null = null;
let serverKind: 'preset' | 'base' | null = null;
let serverReady = false;
let readyWaiters: ((ok: boolean) => void)[] = [];
let reqSeq = 0;
let turnSeq = 0;
const turnWaiters = new Map<string, (ok: boolean) => void>();
const followListeners = new Set<(path: string, turn: string, seq: number) => void>();
const synthWaiters = new Map<number, (path: string | null) => void>();

function dbg(msg: string): void {
  try {
    fs.appendFileSync(path.join(qwenDir(), 'debug.log'), `${new Date().toISOString()} ${msg}\n`);
  } catch {
    /* ignore */
  }
}

function send(o: unknown): void {
  dbg(`send ${JSON.stringify(o).slice(0, 160)}`);
  server?.stdin?.write(JSON.stringify(o) + '\n');
}

function settleTurn(turn: string, ok: boolean): void {
  const w = turnWaiters.get(turn);
  if (w) {
    turnWaiters.delete(turn);
    w(ok);
  }
}

function onServerLine(line: string): void {
  let msg: { type?: string; req?: number; turn?: string; seq?: number; path?: string; msg?: string };
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  dbg(`recv ${line.slice(0, 160)}`);
  if (msg.type === 'ready') {
    serverReady = true;
    readyWaiters.forEach((w) => w(true));
    readyWaiters = [];
    return;
  }
  if (msg.type === 'file' || (msg.type === 'error' && msg.turn === undefined && synthWaiters.has(msg.req ?? -1))) {
    const w = synthWaiters.get(msg.req ?? -1);
    if (w) {
      synthWaiters.delete(msg.req!);
      w(msg.type === 'file' ? (msg.path ?? null) : null);
    }
    return;
  }
  if (msg.type === 'follow' && msg.path) {
    followListeners.forEach((cb) => cb(msg.path!, msg.turn ?? '', msg.seq ?? 0));
    return;
  }
  if ((msg.type === 'done' || msg.type === 'error') && msg.turn) {
    settleTurn(msg.turn, msg.type === 'done');
  }
}

function killServer(): void {
  server?.kill();
  server = null;
  serverKind = null;
  serverReady = false;
}

async function ensureServer(kind: 'preset' | 'base' = 'preset'): Promise<void> {
  dbg(`ensureServer kind=${kind} hasServer=${!!server} serverKind=${serverKind} ready=${serverReady}`);
  if (server && serverKind !== kind) killServer(); // 模型种类切换:重启常驻进程
  if (server && serverReady) return;
  if (server && !serverReady) {
    // 正在启动,等 ready
    const ok = await new Promise<boolean>((resolve) => readyWaiters.push(resolve));
    if (!ok || !serverReady) throw new Error('qwen tts server failed to become ready');
    return;
  }
  const st = qwenStatus();
  if (!st.venv || !st.model) throw new Error('qwen tts not prepared');
  if (kind === 'base' && !baseModelReady()) throw new Error('qwen base model not prepared');
  fs.writeFileSync(serverScript(), SERVER_PY);
  const args = [serverScript(), kind === 'base' ? baseModelDir() : modelDir()];
  if (kind === 'base') {
    const clone = listCloneVoices()[0]; // 用首个克隆音色做预热参考
    if (clone) args.push(clone.refAudio, clone.refText);
  }
  dbg(`spawn ${args.join(' ').slice(0, 200)}`);
  const proc = spawn(venvPython(), args, { stdio: ['pipe', 'pipe', 'inherit'] });
  proc.on('exit', (code) => dbg(`server exit code=${code}`));
  server = proc;
  serverKind = kind;
  serverReady = false;
  proc.on('exit', () => {
    if (server !== proc) return; // 已被替换的旧进程:不得动新进程的 waiters(模型切换竞态修复)
    killServer();
    readyWaiters.forEach((w) => w(false));
    readyWaiters = [];
    synthWaiters.forEach((w) => w(null));
    synthWaiters.clear();
  });
  readline.createInterface({ input: proc.stdout! }).on('line', onServerLine);
  const ok = await new Promise<boolean>((resolve) => {
    const waiter = (v: boolean): void => resolve(v);
    readyWaiters.push(waiter);
    setTimeout(() => {
      readyWaiters = readyWaiters.filter((w) => w !== waiter);
      resolve(false);
    }, READY_TIMEOUT_MS);
  });
  if (!ok || server !== proc) {
    if (server === proc) killServer();
    throw new Error('qwen tts server failed to become ready');
  }
}

/* ── SpeechHub 引擎原语(v3 turn 协议) ──
   speaker 通道:begin(cancel 旧轮)→ append(句)→ end;cancel 只作用于 speaker,不影响 wav 通道。 */

let opsChain: Promise<unknown> = Promise.resolve(); // speaker 通道操作串行化,保证 begin 先于 append
let activeVoice: { voice: string; clone?: CloneVoiceDef } = { voice: DEFAULT_QWEN_VOICE };
const turnDone = new Map<string, Promise<boolean>>();

/** 订阅 fanout follow 事件(主进程转发 remote-bridge SSE 用);返回退订函数 */
export function onSpeechFollow(cb: (path: string, turn: string, seq: number) => void): () => void {
  followListeners.add(cb);
  return () => followListeners.delete(cb);
}

function settleAllTurns(): void {
  turnWaiters.forEach((w) => w(false));
  turnWaiters.clear();
  turnDone.clear();
}

export async function speechBegin(voice: string, fanout: boolean): Promise<string> {
  const clone = findCloneVoice(voice);
  activeVoice = { voice, clone };
  const run = opsChain.then(async () => {
    await ensureServer(clone ? 'base' : 'preset');
    send({ cmd: 'cancel' }); // barge-in:speaker 通道旧轮即刻静音(wav 通道不受影响)
    settleAllTurns();
  });
  opsChain = run;
  await run;
  const turn = `t${++turnSeq}`;
  turnDone.set(turn, new Promise<boolean>((resolve) => turnWaiters.set(turn, resolve)));
  return turn;
}

export function speechAppend(turn: string, seq: number, sentence: string, fanout: boolean): void {
  const { voice, clone } = activeVoice;
  const out = path.join(outDir(), `${turn}`);
  opsChain = opsChain.then(() => {
    send({ cmd: 'speak', turn, seq, text: sentence, voice, out, fanout, ...(clone ? { ref_audio: clone.refAudio, ref_text: clone.refText } : {}) });
  });
}

export function speechEnd(turn: string): void {
  opsChain = opsChain.then(() => {
    send({ cmd: 'end', turn });
  });
}

/** resolve 于该轮全部播完或被打断(ok=false 表示被打断/出错) */
export function speechWaitDone(turn: string): Promise<boolean> {
  return turnDone.get(turn) ?? Promise.resolve(false);
}

export function speechCancel(): void {
  send({ cmd: 'cancel' });
  settleAllTurns();
}

/** 合成 wav 返回 Buffer(不播放;RemoteBridge /api/tts 用)。wav 通道,与 speaker 互不干扰。 */
export async function qwenSynth(text: string, voice: string): Promise<Buffer> {
  const clone = findCloneVoice(voice);
  await ensureServer(clone ? 'base' : 'preset');
  const req = ++reqSeq;
  const out = path.join(outDir(), `s${req}`);
  const file = await new Promise<string | null>((resolve) => {
    synthWaiters.set(req, resolve);
    send({ cmd: 'synth', req, text, voice, out, ...(clone ? { ref_audio: clone.refAudio, ref_text: clone.refText } : {}) });
  });
  if (!file) throw new Error('qwen synth failed');
  try {
    return fs.readFileSync(file);
  } finally {
    fs.rm(file, { force: true }, () => {});
  }
}

/** 旧接口兼容:整段播报,resolve 于播完或被打断 */
export async function qwenSpeak(sentences: string[], voice: string): Promise<void> {
  const turn = await speechBegin(voice, false);
  sentences.forEach((s, i) => speechAppend(turn, i, s, false));
  speechEnd(turn);
  await speechWaitDone(turn);
}

export function qwenStop(): void {
  speechCancel();
}

/** 预热:provider 选中且环境就绪时,app 启动即拉起常驻进程。
 *  按配置音色选模型种类(克隆→base),避免首句触发「杀预置、起克隆」的 5-10s 热切换(TTFT 杀手) */
export function qwenWarm(voice?: string): void {
  const st = qwenStatus();
  if (!st.venv || !st.model) return;
  const kind = voice && findCloneVoice(voice) ? 'base' : 'preset';
  void ensureServer(kind).catch(() => undefined);
}

function run(cmd: string, args: string[], timeout: number, onLine?: (l: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const rl = readline.createInterface({ input: proc.stderr! });
    if (onLine) rl.on('line', onLine);
    const t = setTimeout(() => {
      proc.kill();
      reject(new Error(`${cmd} timeout`));
    }, timeout);
    proc.on('exit', (code) => {
      clearTimeout(t);
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited ${code}`));
    });
  });
}

/** 一次性准备:venv → pip install → 下载模型。进度经 onProgress 上报。 */
export async function qwenPrepare(onProgress: (msg: string, pct?: number) => void): Promise<void> {
  const st = qwenStatus();
  if (!st.venv) {
    onProgress('创建 Python 环境…');
    await run('python3', ['-m', 'venv', path.join(qwenDir(), 'mlx-venv')], 120_000);
    onProgress('安装 mlx-audio…');
    await run(venvPython(), ['-m', 'pip', 'install', '-q', 'mlx-audio', 'soundfile', 'sounddevice'], 900_000);
  }
  if (!qwenStatus().model) {
    onProgress('下载模型(约 2GB)…', 0);
    fs.mkdirSync(modelDir(), { recursive: true });
    const dl = `from huggingface_hub import snapshot_download; snapshot_download('${MODEL_REPO}', local_dir=r'''${modelDir()}''')`;
    await run(venvPython(), ['-c', dl], 3_600_000, (line) => {
      const m = line.match(/(\d{1,3})%/);
      if (m) onProgress(`下载模型(约 2GB)…`, Math.min(99, Number(m[1])));
    });
  }
  onProgress('加载模型…');
  await ensureServer();
  onProgress('就绪', 100);
}
