import type { MediaItem, PlaybackStatus } from "../types";
import { pickLocalRandom, localItem, libraryList } from "../sources/local";
import { getLiveNewsItem, searchYouTube } from "../sources/youtube";
import { searchBilibiliItems } from "../sources/bilibili";
import { planFromPrompt } from "../sources/brain";
import { CHANNELS } from "../types";
import { readFileSync, writeFileSync, mkdirSync } from "fs";
import path from "path";

// ---------------------------------------------------------------
// The Director: infinite queue + episode memory + history stack
// + jump-to-queue + pre-resolution hooks
// ---------------------------------------------------------------

const STATE_FILE = path.resolve(import.meta.dir, "../data/state.json");

interface WatchState {
  episodes: Record<string, string>;
  recentLocal: string[];
  recentIds: string[];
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

export interface DirectorState {
  now: MediaItem | null;
  queue: MediaItem[];
  history: MediaItem[];
  lastRequest?: { prompt: string; note: string; at: number };
  autopilot: boolean;
  playback?: PlaybackStatus;
}

const queue: MediaItem[] = [];
const historyStack: MediaItem[] = [];
let now: MediaItem | null = null;
let lastRequest: DirectorState["lastRequest"] | undefined;
let autopilot = true;
let filling = false;

export function getQueueRef(): MediaItem[] {
  return queue;
}

export function getState(playback?: PlaybackStatus): DirectorState {
  return {
    now,
    queue: [...queue],
    history: historyStack.slice(0, 10),
    lastRequest,
    autopilot,
    playback,
  };
}

export function setNowPlaying(item: MediaItem | null, pushPrevToHistory = true) {
  if (pushPrevToHistory && now && (!item || item.id !== now.id)) {
    // Store clean copy in history stack (resetting startOffsetSec)
    const prevCopy: MediaItem = { ...now, startOffsetSec: 0 };
    if (!historyStack.length || historyStack[0].id !== prevCopy.id) {
      historyStack.unshift(prevCopy);
      if (historyStack.length > 25) historyStack.length = 25;
    }
  }
  now = item;
  if (item) {
    state.stats.itemsPlayed++;
    state.recentIds = [item.id, ...state.recentIds.filter((id) => id !== item.id)].slice(0, 35);
    if (item.source === "local") {
      state.recentLocal = [item.url, ...state.recentLocal.filter((u) => u !== item.url)].slice(0, 15);
      const sk = showKeyOf(item.url);
      if (sk) state.episodes[sk] = item.url;
    }
    saveState();
  }
}

export function popNext(): MediaItem | null {
  return queue.shift() ?? null;
}

export function queueLength() {
  return queue.length;
}

export function enqueue(items: MediaItem[], front = false, allowRecent = false) {
  const filtered = allowRecent
    ? items
    : items.filter((it) => !state.recentIds.slice(0, 10).includes(it.id));
  const list = filtered.length ? filtered : items;
  if (front) {
    queue.unshift(...list);
  } else {
    queue.push(...list);
  }
}

/** Go back to the previously played video */
export function preparePrevious(): boolean {
  const prev = historyStack.shift();
  if (!prev) return false;
  if (now) {
    queue.unshift({ ...now, startOffsetSec: 0 });
  }
  queue.unshift({ ...prev, startOffsetSec: 0 });
  now = null;
  return true;
}

/** Jump directly to a specific index in the queue (0-based) */
export function jumpToQueueIndex(index: number): boolean {
  if (index < 0 || index >= queue.length) return false;
  if (index > 0) {
    queue.splice(0, index);
  }
  return true;
}

/** Remove an item from the queue without interrupting current playback */
export function removeFromQueue(index: number): boolean {
  if (index < 0 || index >= queue.length) return false;
  queue.splice(index, 1);
  return true;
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
  if (base === "番組" || /Season|\d{4}/i.test(base)) {
    const name = path.basename(file);
    return (
      name
        .split(/\s-\s/)[0]
        .replace(/^\[.*?\]\s*/, "")
        .trim() || null
    );
  }
  return base.replace(/^\[.*?\]\s*/, "").trim() || null;
}

export function pickNextEpisode(prefer?: string): MediaItem | null {
  const libraryFiles = libraryList();
  if (!libraryFiles.length) return null;

  if (prefer) {
    const candidates = libraryFiles.filter((f) =>
      path.basename(f).toLowerCase().includes(prefer.toLowerCase()),
    );
    if (candidates.length) {
      const sorted = [...candidates].sort();
      const nextUnwatched = sorted.find((f) => !state.recentLocal.includes(f)) ?? sorted[0];
      return localItem(nextUnwatched);
    }
  }

  const showKeys = Object.keys(state.episodes);
  if (showKeys.length) {
    const sk = showKeys[Math.floor(Math.random() * showKeys.length)];
    const last = state.episodes[sk];
    const idx = libraryFiles.indexOf(last);
    if (idx >= 0 && idx + 1 < libraryFiles.length) {
      const nxt = libraryFiles[idx + 1];
      if (showKeyOf(nxt) === sk) {
        return localItem(nxt);
      }
    }
  }

  return pickLocalRandom();
}

// ---------- autopilot ----------

const AUTOPILOT_MIX: (() => Promise<MediaItem[]>)[] = [
  async () => {
    const it = pickNextEpisode();
    return it ? [it] : [];
  },
  async () => {
    const queries = [
      "ガキの使い 生肉",
      "水曜日のダウンタウン 生肉",
      "探偵ナイトスクープ 生肉",
      "日本综艺 生肉",
      "アメトーーク",
    ];
    const q = queries[Math.floor(Math.random() * queries.length)];
    return searchBilibiliItems(q, { limit: 6, minDur: 300, maxDur: 7200 });
  },
  async () => {
    const queries = [
      "日本のテレビ番組 バラエティ",
      "お笑い 漫才 コント",
      "昭和 平成 レトロ テレビ",
      "新しい学校のリーダーズ",
    ];
    const q = queries[Math.floor(Math.random() * queries.length)] + " -english -reaction";
    return searchYouTube({ query: q, limit: 6, minDur: 180, maxDur: 5400, shuffle: true });
  },
  async () => {
    const queries = ["北野武 花火 1997", "日本电影 高清 完整版 日语", "岩井俊二 电影"];
    const q = queries[Math.floor(Math.random() * queries.length)];
    return searchBilibiliItems(q, { limit: 4, minDur: 2400, filmMode: true });
  },
  async () => {
    const live = await getLiveNewsItem();
    return live ? [live] : [];
  },
];

let mixCursor = 0;

export async function fillQueue(minLen = 5) {
  if (filling) return;
  filling = true;
  try {
    let guard = 0;
    while (queue.length < minLen && guard++ < 5) {
      const source = AUTOPILOT_MIX[mixCursor % AUTOPILOT_MIX.length];
      mixCursor++;
      try {
        const items = await source();
        const existingIds = new Set([now?.id, ...queue.map((q) => q.id), ...state.recentIds.slice(0, 12)]);
        const fresh = items.filter((i) => !existingIds.has(i.id));
        if (fresh.length) queue.push(...fresh.slice(0, 4));
      } catch (e) {
        console.error("[director] fill error:", e);
      }
      if (!queue.length) {
        const local = pickLocalRandom();
        if (local) queue.push(local);
      }
    }
    saveState();
  } finally {
    filling = false;
  }
}

export async function handleRequest(prompt: string): Promise<DirectorState> {
  state.stats.requests++;
  const plan = await planFromPrompt(prompt);

  clearQueue();
  enqueue(plan.immediate, false, true);
  enqueue(plan.next, false, false);

  lastRequest = { prompt, note: plan.note, at: Date.now() };
  autopilot = false;
  saveState();
  return getState();
}

export function stats() {
  return {
    ...state.stats,
    queueLen: queue.length,
    now: now?.title ?? null,
    uptimeMin: Math.round((Date.now() - state.stats.startedAt) / 60000),
  };
}
