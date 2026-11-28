import type { MediaItem } from "../types";
import { pickLocalRandom, refreshLibrary, localItem, libraryList } from "../sources/local";
import { getLiveNewsItem, searchYouTube } from "../sources/youtube";
import { searchBilibiliItems } from "../sources/bilibili";
import { planFromPrompt } from "../sources/brain";
import { CHANNELS, type Channel } from "../types";
import { readFileSync, writeFileSync, mkdirSync } from "fs";
import path from "path";

// ---------------------------------------------------------------
// The Director: infinite queue + episode memory + watchdog filler
// ---------------------------------------------------------------

const STATE_FILE = path.resolve(import.meta.dir, "../data/state.json");

interface WatchState {
  /** Progress per show key: "show-name" -> next episode file path */
  episodes: Record<string, string>;
  /** Recently played local files (avoid repeats) */
  recentLocal: string[];
  /** recently played item ids (any source) */
  recentIds: string[];
  /** Counters */
  stats: { itemsPlayed: number; startedAt: number; requests: number };
}

let state: WatchState = loadState();

function loadState(): WatchState {
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {
      episodes: {},
      recentLocal: [],
      recentIds: [],
      stats: { itemsPlayed: 0, startedAt: Date.now(), requests: 0 },
    };
  }
}

function saveState() {
  try {
    mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch {}
}

// ---------- queue ----------

export interface DirectorState {
  now: MediaItem | null;
  queue: MediaItem[];
  lastRequest?: { prompt: string; note: string; at: number };
  autopilot: boolean;
}

const queue: MediaItem[] = [];
let now: MediaItem | null = null;
let lastRequest: DirectorState["lastRequest"] | undefined;
let autopilot = true;

export function getState(): DirectorState {
  return { now, queue: [...queue], lastRequest, autopilot };
}

export function setNowPlaying(item: MediaItem | null) {
  now = item;
  if (item) {
    state.stats.itemsPlayed++;
    state.recentIds.unshift(item.id);
    state.recentIds = state.recentIds.slice(0, 30);
    if (item.source === "local") {
      state.recentLocal.unshift(item.url);
      state.recentLocal = state.recentLocal.slice(0, 12);
    }
    saveState();
  }
}

export function popNext(): MediaItem | null {
  const next = queue.shift();
  return next ?? null;
}

export function queueLength() {
  return queue.length;
}

export function enqueue(items: MediaItem[], front = false) {
  for (const it of items) {
    if (state.recentIds.includes(it.id)) continue; // skip super-recent replays
    if (front) queue.unshift(it);
    else queue.push(it);
  }
  autopilot = false;
}

export function clearQueue() {
  queue.length = 0;
}

export function setAutopilot(v: boolean) {
  autopilot = v;
}

export function isAutopilot() {
  return autopilot;
}

// ---------- episode memory ----------

function showKeyOf(file: string): string | null {
  const base = path.basename(path.dirname(file));
  // If direct parent is 番組 itself, use file name prefix
  if (base === "番組" || /Season|\d{4}/.test(base)) {
    const name = path.basename(file);
    return name.split(/\s-\s/)[0].replace(/^\[.*?\]\s*/, "").trim() || null;
  }
  return base.replace(/^\[.*?\]\s*/, "").trim() || null;
}

/** Pick the NEXT episode of a series we've been watching (or a fresh one) */
export function pickNextEpisode(prefer?: string): MediaItem | null {
  const libraryFiles = libraryList();
  if (!libraryFiles.length) return null;
  const key = prefer ?? null;

  // find candidate files of a show
  let candidates: string[] = [];
  if (key) candidates = libraryFiles.filter((f) => path.basename(f).toLowerCase().includes(key.toLowerCase()));
  if (!candidates.length) {
    // pick any show with known progress
    for (const [sk, last] of Object.entries(state.episodes)) {
      const idx = libraryFiles.indexOf(last);
      if (idx >= 0 && idx + 1 < libraryFiles.length) {
        const nxt = libraryFiles[idx + 1];
        if (showKeyOf(nxt) === sk) {
          state.episodes[sk] = nxt;
          saveState();
          return localItem(nxt);
        }
      }
    }
    const local = pickLocalRandom();
    if (local) {
      const sk = showKeyOf(local.url);
      if (sk) {
        state.episodes[sk] = local.url;
        saveState();
      }
    }
    return local;
  }

  // continue the requested series
  const sorted = [...candidates].sort();
  const watched = sorted.filter((f) => state.recentLocal.includes(f));
  const nextUnwatched = sorted.find((f) => !watched.includes(f)) ?? sorted[0];
  const sk = showKeyOf(nextUnwatched);
  if (sk) {
    state.episodes[sk] = nextUnwatched;
    saveState();
  }
  return localItem(nextUnwatched);
}

// ---------- autopilot ----------

const AUTOPILOT_MIX: (() => Promise<MediaItem[]>)[] = [
  async () => {
    // local anime/episodes
    const it = pickNextEpisode();
    return it ? [it] : [];
  },
  async () => {
    // bilibili variety discovery
    const queries = ["バラエティ 生肉 综艺", "日本综艺 生肉 搞笑", "ガキの使い 生肉", "水曜日のダウンタウン 生肉", "探偵ナイトスクープ 生肉"];
    const q = queries[Math.floor(Math.random() * queries.length)];
    return searchBilibiliItems(q, { limit: 6, minDur: 400, maxDur: 7200 });
  },
  async () => {
    // youtube variety / retro tv
    const queries = ["バラエティ 番組 名作", "お笑い ネタ 90年代", "レトロ バラエティ", "日本のテレビ番組 アーカイブ"];
    const q = queries[Math.floor(Math.random() * queries.length)] + " -english -reaction";
    return searchYouTube({ query: q, limit: 6, minDur: 300, maxDur: 7200, shuffle: true });
  },
  async () => {
    // 90s movies from bilibili
    const queries = ["日本电影 高清 完整版", "90年代 日本电影 原声", "北野武 电影", "邦画 映画"];
    const q = queries[Math.floor(Math.random() * queries.length)];
    return searchBilibiliItems(q, { limit: 4, minDur: 2400, filmMode: true });
  },
  async () => {
    // live tv news
    const live = await getLiveNewsItem();
    return live ? [live] : [];
  },
];

let mixCursor = 0;

/** Keep the queue alive: called periodically by the broadcaster */
export async function fillQueue(minLen = 5) {
  let guard = 0;
  while (queue.length < minLen && guard++ < 6) {
    const source = AUTOPILOT_MIX[mixCursor % AUTOPILOT_MIX.length];
    mixCursor++;
    try {
      const items = await source();
      const fresh = items.filter((i) => !state.recentIds.includes(i.id));
      if (fresh.length) queue.push(...fresh.slice(0, 6));
    } catch (e) {
      console.error("[director] fill error:", e);
    }
    // if queue still empty after trying all mix sources, hard fallback: local random
    if (!queue.length) {
      const local = pickLocalRandom();
      if (local) queue.push(local);
    }
  }
  saveState();
}

export async function handleRequest(prompt: string): Promise<DirectorState> {
  state.stats.requests++;
  const plan = await planFromPrompt(prompt);

  // If first immediate item matches a local episode request, use episode memory
  clearQueue();
  enqueue(plan.immediate, true);
  enqueue(plan.next);

  lastRequest = { prompt, note: plan.note, at: Date.now() };
  autopilot = false;
  saveState();
  return getState();
}

export function channelPrompt(channelId: string): string | null {
  const ch = CHANNELS.find((c) => c.id === channelId);
  return ch ? ch.prompt : null;
}

export function stats() {
  return {
    ...state.stats,
    queueLen: queue.length,
    now: now?.title ?? null,
    uptimeMin: Math.round((Date.now() - state.stats.startedAt) / 60000),
  };
}
