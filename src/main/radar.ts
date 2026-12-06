// Info Radar — scheduled fetch + AI structuring for personalized intel feeds (PRD §3.5).
// Data lives in ~/.jarvis-workspace/radars/<id>.json, one file per radar.

import { net } from 'electron';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDb } from './db.js';
import type { NewsItem, Radar } from '../shared/workbench-types.js';
import { wbRoot } from './workbench.js';

const MAX_ITEMS = 200;
const MAX_NEW_PER_RUN = 30; // cap AI-structuring cost per run
const SUMMARY_BATCH = 10;

// ---------- storage (SQLite radar_items + radars) ----------

interface RadarRow {
  id: string; name: string; icon: string | null; query: string | null;
  sources: string; frequency_minutes: number; enabled: number; last_run_at: number | null;
}
interface ItemRow {
  id: string; radar_id: string; title: string; summary: string; source: string | null;
  url: string | null; published_at: string | null; image: string | null; tags: string; read: number; favorite: number;
}

function rowToItem(r: ItemRow): NewsItem {
  return {
    id: r.id, title: r.title, summary: r.summary, source: r.source ?? '', url: r.url ?? '',
    publishedAt: r.published_at ?? '', image: r.image ?? undefined, tags: JSON.parse(r.tags || '[]') as string[],
    read: r.read === 1, favorite: r.favorite === 1,
  };
}

function readRadar(id: string): Radar | null {
  const d = getDb();
  const row = d.prepare('SELECT * FROM radars WHERE id = ?').get(id) as RadarRow | undefined;
  if (!row) return null;
  const items = (d.prepare('SELECT * FROM radar_items WHERE radar_id = ? ORDER BY published_at DESC').all(id) as ItemRow[]).map(rowToItem);
  return {
    id: row.id, name: row.name, icon: row.icon ?? '', query: row.query ?? '',
    sources: JSON.parse(row.sources || '[]') as string[], frequencyMinutes: row.frequency_minutes,
    enabled: row.enabled === 1, lastRunAt: row.last_run_at,
    items,
  };
}

function writeRadarConfig(radar: Radar): void {
  getDb().prepare(`INSERT OR REPLACE INTO radars (id,name,icon,query,sources,frequency_minutes,enabled,last_run_at)
    VALUES (?,?,?,?,?,?,?,?)`).run(
    radar.id, radar.name, radar.icon, radar.query, JSON.stringify(radar.sources),
    radar.frequencyMinutes, radar.enabled ? 1 : 0, radar.lastRunAt,
  );
}

function insertItems(radarId: string, items: NewsItem[]): void {
  const d = getDb();
  // created_at 是 NOT NULL 无默认值,必须显式给——INSERT OR IGNORE 会把约束错误静默吞掉
  const ins = d.prepare(`INSERT OR IGNORE INTO radar_items (id,radar_id,title,summary,source,url,published_at,image,tags,read,favorite,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const tx = d.transaction(() => {
    for (const i of items) {
      ins.run(i.id, radarId, i.title, i.summary, i.source, i.url, i.publishedAt, i.image ?? null,
        JSON.stringify(i.tags), i.read ? 1 : 0, i.favorite ? 1 : 0, Date.now());
    }
  });
  tx();
}

/** 深圳楼市雷达(h316=按发布时间排序;a087=南山 a085=福田)。独立成常量:老库升级时按 id 补种。 */
function shenzhenHouseRadar(): Radar {
  return {
    id: 'radar-sz-house',
    name: '深圳楼市 · 南山/福田',
    icon: '🏠',
    query: '追踪深圳南山、福田两区房天下二手房新挂牌(按发布时间排序)及新房在售楼盘,每3小时更新',
    sources: [
      'https://sz.esf.fang.com/house-a087/h316/',
      'https://sz.esf.fang.com/house-a085/h316/',
      'https://m.fang.com/xf/sz_nanshan/',
      'https://m.fang.com/xf/sz_futian1/',
    ],
    frequencyMinutes: 180,
    items: [],
    enabled: true,
    lastRunAt: null,
  };
}

function defaultRadars(): Radar[] {
  return [
    shenzhenHouseRadar(),
    {
      id: 'radar-open-source',
      name: 'Open Source Radar',
      icon: '🚀',
      query: '追踪 GitHub 上过去一周最热门的新开源项目，每日更新',
      sources: ['https://api.github.com/search/repositories?q=created:%3E{WEEK_AGO}&sort=stars&order=desc&per_page=15'],
      frequencyMinutes: 24 * 60,
      items: [],
      enabled: true,
      lastRunAt: null,
    },
    {
      id: 'radar-academic',
      name: 'Academic Radar',
      icon: '📚',
      query: '追踪 arXiv cs.AI 分类最新论文，每日更新',
      sources: ['https://export.arxiv.org/api/query?search_query=cat:cs.AI&sortBy=submittedDate&sortOrder=descending&max_results=15'],
      frequencyMinutes: 24 * 60,
      items: [],
      enabled: true,
      lastRunAt: null,
    },
    {
      id: 'radar-ai-industry',
      name: 'AI Industry Radar',
      icon: '🤖',
      query: '追踪 HackerNews 首页 AI 相关动态，每小时更新',
      // search_by_date (not plain search) — the relevance-sorted endpoint returns all-time top stories
      sources: ['https://hn.algolia.com/api/v1/search_by_date?query=AI&tags=story&hitsPerPage=25'],
      frequencyMinutes: 60,
      items: [],
      enabled: true,
      lastRunAt: null,
    },
  ];
}

export function listRadars(): Radar[] {
  const d = getDb();
  const count = (d.prepare('SELECT COUNT(*) AS c FROM radars').get() as { c: number }).c;
  if (count === 0) {
    // first run: seed the built-in radars
    const seeds = defaultRadars();
    for (const r of seeds) writeRadarConfig(r);
    return seeds;
  }
  // 老库升级:补种后加的内置雷达。用 meta 表记墓碑,用户之后手动删掉也不会复活
  const seeded = d.prepare("SELECT value FROM meta WHERE key = 'radar_sz_house_seeded'").get() as { value: string } | undefined;
  if (!seeded) {
    const exists = d.prepare("SELECT 1 FROM radars WHERE id = 'radar-sz-house'").get();
    if (!exists) writeRadarConfig(shenzhenHouseRadar());
    d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('radar_sz_house_seeded', '1')").run();
  }
  const rows = d.prepare('SELECT id FROM radars').all() as { id: string }[];
  return rows.map((r) => readRadar(r.id)).filter((r): r is Radar => r !== null);
}

export function saveRadar(radar: Radar): Radar[] {
  writeRadarConfig(radar);
  // items 变更（已读/收藏等）按 id upsert
  insertItems(radar.id, radar.items);
  reschedule(radar);
  return listRadars();
}

export function deleteRadar(id: string): Radar[] {
  clearTimer(id);
  const d = getDb();
  d.prepare('DELETE FROM radars WHERE id = ?').run(id);
  d.prepare('DELETE FROM radar_items WHERE radar_id = ?').run(id);
  return listRadars();
}

export async function runRadarNow(id: string): Promise<Radar[]> {
  await runRadar(id);
  return listRadars();
}

/** 轻量项更新(移动端 Today:已读/稍后读单行改,不回写整个 radar) */
export function updateRadarItem(radarId: string, itemId: string, patch: { read?: boolean; favorite?: boolean }): void {
  const d = getDb();
  const cur = d.prepare('SELECT read, favorite FROM radar_items WHERE id = ? AND radar_id = ?').get(itemId, radarId) as
    | { read: number; favorite: number }
    | undefined;
  if (!cur) return;
  d.prepare('UPDATE radar_items SET read = ?, favorite = ? WHERE id = ? AND radar_id = ?').run(
    patch.read === undefined ? cur.read : patch.read ? 1 : 0,
    patch.favorite === undefined ? cur.favorite : patch.favorite ? 1 : 0,
    itemId,
    radarId,
  );
}

/** 并发刷新全部 enabled radar(移动端 ⟳ 手动刷新;单个失败不拖垮其他) */
export async function refreshEnabledRadars(): Promise<Radar[]> {
  const ids = listRadars().filter((r) => r.enabled).map((r) => r.id);
  await Promise.allSettled(ids.map((id) => runRadar(id)));
  return listRadars();
}

// ---------- fetching ----------

interface RawItem {
  title: string;
  url: string;
  publishedAt: string;
  source: string;
  blurb: string;
  image?: string;
}

function resolveSourceUrl(url: string): string {
  // {WEEK_AGO} → YYYY-MM-DD seven days back (keeps rolling queries fresh)
  const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  return url.replaceAll('{WEEK_AGO}', weekAgo);
}

async function fetchText(url: string): Promise<string> {
  // net.fetch = Chromium 网络栈,自动走系统代理(裸 Node fetch 在本机直连超时)
  const res = await net.fetch(resolveSourceUrl(url), {
    headers: { 'User-Agent': 'kimi-float-radar/1.0', Accept: 'application/json, application/atom+xml, text/xml, */*' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`fetch ${url} -> ${res.status}`);
  return res.text();
}

function unescapeXml(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

function tag(xml: string, name: string): string {
  const m = xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
  return m ? unescapeXml(m[1]) : '';
}

function parseGithub(json: string): RawItem[] {
  const data = JSON.parse(json) as { items?: Array<Record<string, unknown>> };
  return (data.items ?? []).map((r) => ({
    title: String(r.full_name ?? r.name ?? ''),
    url: String(r.html_url ?? ''),
    publishedAt: String(r.created_at ?? new Date().toISOString()),
    source: 'GitHub',
    blurb: `${String(r.description ?? '')} (★${String(r.stargazers_count ?? 0)}, ${String(r.language ?? 'n/a')})`,
  }));
}

function parseArxiv(xml: string): RawItem[] {
  const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) ?? [];
  return entries.map((e) => ({
    title: tag(e, 'title').replace(/\s+/g, ' '),
    url: tag(e, 'id'),
    publishedAt: tag(e, 'published') || new Date().toISOString(),
    source: 'arXiv',
    blurb: tag(e, 'summary').replace(/\s+/g, ' ').slice(0, 400),
  }));
}

function parseHn(json: string): RawItem[] {
  const data = JSON.parse(json) as { hits?: Array<Record<string, unknown>> };
  return (data.hits ?? [])
    .filter((h) => h.title)
    .map((h) => ({
      title: String(h.title),
      url: String(h.url ?? `https://news.ycombinator.com/item?id=${String(h.objectID ?? '')}`),
      publishedAt: String(h.created_at ?? new Date().toISOString()),
      source: 'HackerNews',
      blurb: `${String(h.points ?? 0)} points · ${String(h.num_comments ?? 0)} comments`,
    }));
}

const FANG_BASE = 'https://sz.esf.fang.com';

/** 房天下二手房列表(区域码 a087=南山 a085=福田,h316=按发布时间排序)。列表无单条发布时间,以抓取时间计。 */
function parseFangEsf(html: string): RawItem[] {
  const blocks = html.match(/<dl[^>]*class="clearfix[^"]*"[^>]*>[\s\S]*?<\/dl>/g) ?? [];
  const now = new Date().toISOString();
  const out: RawItem[] = [];
  for (const b of blocks) {
    const link = b.match(/href="(\/chushou\/[^"]+)"/);
    const title = b.match(/class="tit_shop">\s*([\s\S]*?)\s*<\/span>/);
    if (!link || !title) continue;
    const img = b.match(/data-src="(\/\/[^"]+)"/);
    const info = b.match(/class="tel_shop">([\s\S]*?)<\/p>/);
    const addr = b.match(/class="add_shop">([\s\S]*?)<\/p>/);
    const price = b.match(/<b>([\d.]+)<\/b>万/);
    const unit = b.match(/<span>([\d,]+元\/㎡)<\/span>/);
    const blurb = [
      info ? stripHtml(info[1]) : '',
      addr ? stripHtml(addr[1]) : '',
      [price ? `${price[1]}万` : '', unit ? unit[1] : ''].filter(Boolean).join(' · '),
    ].filter(Boolean).join(' | ');
    out.push({
      title: stripHtml(title[1]),
      url: FANG_BASE + link[1],
      publishedAt: now,
      source: '房天下',
      blurb,
      image: img ? 'https:' + img[1] : undefined,
    });
  }
  return out;
}

/** 房天下新房·移动版列表(m.fang.com/xf/sz_<区>/)。PC 站 newhouse.fang.com 有滑块风控,移动站匿名可抓。 */
function parseFangNewMobile(html: string): RawItem[] {
  const blocks = html.match(/<li class="(?:vip|)">[\s\S]*?<\/li>/g) ?? [];
  const now = new Date().toISOString();
  const out: RawItem[] = [];
  for (const b of blocks) {
    const code = b.match(/data-newcode="(\d+)"/);
    const name = b.match(/<h3>([\s\S]*?)<\/h3>/);
    if (!code || !name) continue;
    const img = b.match(/data-original="(\/\/[^"]+)"/);
    const price = b.match(/<div class="price">([\s\S]*?)<\/div>/);
    const region = b.match(/<p><span>([^<]+)<\/span>/);
    const tags = b.match(/<div class="stag">([\s\S]*?)<\/div>/);
    const blurb = [
      price ? stripHtml(price[1]) : '',
      region ? region[1] : '',
      tags ? stripHtml(tags[1]) : '',
    ].filter(Boolean).join(' | ');
    out.push({
      title: stripHtml(name[1]),
      url: `https://sz.newhouse.fang.com/loupan/${code[1]}.htm`,
      publishedAt: now,
      source: '房天下新房',
      blurb,
      image: img ? 'https:' + img[1] : undefined,
    });
  }
  return out;
}

/** 房天下新房楼盘列表(sz.newhouse.fang.com/house/s/<区>/)。 */
function parseFangNew(html: string): RawItem[] {
  const items = html.match(/<li id="lp_\d+"[^>]*>[\s\S]*?<\/li>/g) ?? [];
  const now = new Date().toISOString();
  const out: RawItem[] = [];
  for (const it of items) {
    const id = it.match(/<li id="lp_(\d+)"/);
    const name = it.match(/class="nlcd_name"[^>]*>[\s\S]*?>([^<]+)<\/a>/);
    if (!id || !name) continue;
    const price = it.match(/class="nhouse_price">\s*<span>([^<]+)<\/span>(?:<em>([^<]*)<\/em>)?/);
    const addr = it.match(/class="address"[^>]*>([\s\S]*?)<\/div>/);
    const types = it.match(/class="house_type clearfix"[^>]*>([\s\S]*?)<\/div>/);
    const img = it.match(/<img[^>]*src="(\/\/loupanw[^"]+)"/);
    const blurb = [
      price ? `${price[1].trim()}${price[2] ? price[2].trim() : ''}` : '',
      types ? stripHtml(types[1]) : '',
      addr ? stripHtml(addr[1]) : '',
    ].filter(Boolean).join(' | ');
    out.push({
      title: name[1].trim(),
      url: `https://sz.newhouse.fang.com/loupan/${id[1]}.htm`,
      publishedAt: now,
      source: '房天下新房',
      blurb,
      image: img ? 'https:' + img[1] : undefined,
    });
  }
  return out;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function stripHtml(s: string): string {
  return s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

/** generic RSS 2.0 fallback for user-added sources (settings panel allows any URL) */
function parseRss(xml: string, source: string): RawItem[] {
  const items = xml.match(/<item>[\s\S]*?<\/item>/g) ?? [];
  return items
    .map((e) => ({
      title: stripHtml(tag(e, 'title')),
      url: tag(e, 'link').trim(),
      publishedAt: tag(e, 'pubDate') || tag(e, 'date') || new Date().toISOString(),
      source,
      blurb: stripHtml(tag(e, 'description')).slice(0, 400),
    }))
    .filter((i) => i.title && i.url);
}

async function fetchSource(url: string): Promise<RawItem[]> {
  const body = await fetchText(url);
  if (url.includes('api.github.com')) return parseGithub(body);
  if (url.includes('arxiv.org')) return parseArxiv(body);
  if (url.includes('hn.algolia.com')) return parseHn(body);
  if (url.includes('esf.fang.com')) return parseFangEsf(body);
  if (url.includes('m.fang.com/xf/')) return parseFangNewMobile(body);
  if (url.includes('newhouse.fang.com')) return parseFangNew(body);
  // user-added feeds: sniff generic RSS / Atom so custom sources actually work
  if (body.includes('<item>')) return parseRss(body, hostOf(url));
  if (body.includes('<entry>')) return parseArxiv(body); // Atom shares the entry/title/id/published shape
  return [];
}

// ---------- AI structuring ----------

interface SummaryDeps {
  /** 雷达结构化(方案 A:每个 radar 一个常驻 session;scopeKey=radar:<id>,scopeLabel=雷达名) */
  askOnce: (text: string, scopeKey?: string, scopeLabel?: string) => Promise<string>;
  push: (radarId: string, newCount: number) => void;
}

let deps: SummaryDeps | null = null;

interface StructuredEntry {
  title?: string;
  summary?: string;
  tags?: string[];
  relevance?: number;
}

/** Ask the agent to structure a batch of raw items; tolerant JSON extraction ([ … ]). */
async function summarizeBatch(raw: RawItem[], radarId: string, radarName: string): Promise<StructuredEntry[]> {
  if (!deps) throw new Error('radar deps not initialized');
  const prompt = [
    '你是情报结构化助手。下面是从信息源抓取的原始条目（JSON 数组）。',
    '请为每条生成结构化结果，只返回一个 JSON 数组，不要输出任何其他文字。',
    '每个元素格式：{"title": "润色后的标题", "summary": "100字以内的中文摘要", "tags": ["1到3个标签"], "relevance": 0到1的相关度}',
    '原始条目：',
    JSON.stringify(raw.map((r) => ({ title: r.title, url: r.url, time: r.publishedAt, hint: r.blurb }))),
  ].join('\n');
  const reply = await deps.askOnce(prompt, `radar:${radarId}`, radarName);
  const start = reply.indexOf('[');
  const end = reply.lastIndexOf(']');
  if (start < 0 || end <= start) throw new Error('no JSON array in reply');
  const parsed = JSON.parse(reply.slice(start, end + 1)) as unknown;
  if (!Array.isArray(parsed)) throw new Error('reply is not an array');
  return parsed as StructuredEntry[];
}

function fallbackItem(raw: RawItem): NewsItem {
  return {
    id: randomUUID(),
    title: raw.title,
    summary: raw.blurb || raw.title,
    source: raw.source,
    url: raw.url,
    publishedAt: raw.publishedAt,
    image: raw.image,
    tags: [],
    read: false,
    favorite: false,
  };
}

async function structureItems(raw: RawItem[], radarId: string, radarName: string): Promise<NewsItem[]> {
  const capped = raw.slice(0, MAX_NEW_PER_RUN);
  const rest = raw.slice(MAX_NEW_PER_RUN).map(fallbackItem);
  const out: NewsItem[] = [];
  for (let i = 0; i < capped.length; i += SUMMARY_BATCH) {
    const batch = capped.slice(i, i + SUMMARY_BATCH);
    try {
      const structured = await summarizeBatch(batch, radarId, radarName);
      batch.forEach((r, j) => {
        const s = structured[j] ?? {};
        out.push({
          ...fallbackItem(r),
          title: typeof s.title === 'string' && s.title ? s.title : r.title,
          summary: typeof s.summary === 'string' && s.summary ? s.summary : r.blurb || r.title,
          tags: Array.isArray(s.tags) ? s.tags.filter((t): t is string => typeof t === 'string').slice(0, 4) : [],
        });
      });
    } catch {
      // AI unavailable / unparseable — keep raw items so the feed still updates
      out.push(...batch.map(fallbackItem));
    }
  }
  return [...out, ...rest];
}

// ---------- run + scheduling ----------

const timers = new Map<string, NodeJS.Timeout>();

function clearTimer(id: string): void {
  const t = timers.get(id);
  if (t) clearInterval(t);
  timers.delete(id);
}

async function runRadar(id: string): Promise<number> {
  const radar = readRadar(id);
  if (!radar) return 0;
  let newCount = 0;
  try {
    const rawLists = await Promise.all(radar.sources.map((s) => fetchSource(s).catch((e) => {
      console.warn(`[radar] ${id} 源抓取失败 ${s.slice(0, 80)}:`, e instanceof Error ? e.message : e);
      return [] as RawItem[];
    })));
    const knownRows = getDb().prepare('SELECT url FROM radar_items WHERE radar_id = ?').all(id) as { url: string }[];
    const known = new Set(knownRows.map((r) => r.url));
    const fresh = rawLists.flat().filter((r) => r.url && !known.has(r.url));
    if (fresh.length > 0) {
      const structured = await structureItems(fresh, radar.id, radar.name);
      structured.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
      insertItems(id, structured.slice(0, MAX_ITEMS));
      newCount = structured.length;
    }
  } catch (e) {
    /* keep old items; still record the attempt below */
    console.warn(`[radar] ${id} 本轮运行失败:`, e instanceof Error ? e.message : e);
  }
  radar.lastRunAt = Date.now();
  writeRadarConfig(radar);
  if (newCount > 0) deps?.push(radar.id, newCount);
  return newCount;
}

function schedule(radar: Radar, staggerMs = 0): void {
  clearTimer(radar.id);
  if (!radar.enabled) return;
  const ms = Math.max(5, radar.frequencyMinutes) * 60_000;
  const timer = setInterval(() => void runRadar(radar.id), ms);
  timer.unref?.();
  timers.set(radar.id, timer);
  // never-run radar: do an initial fetch shortly after startup (staggered)
  if (!radar.lastRunAt && radar.items.length === 0) {
    const first = setTimeout(() => void runRadar(radar.id), 8_000 + staggerMs);
    first.unref?.();
  }
}

function reschedule(radar: Radar): void {
  if (deps) schedule(radar);
}

export function startRadarSchedulers(d: SummaryDeps): void {
  deps = d;
  listRadars().forEach((radar, i) => schedule(radar, i * 5_000));
}

export function stopRadarSchedulers(): void {
  for (const id of [...timers.keys()]) clearTimer(id);
  deps = null;
}
