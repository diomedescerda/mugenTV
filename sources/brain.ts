// 無限テレビ LLM Brain — cloud API with env key, dictionary fallback
import type { MediaItem } from "../types";
import { searchYouTube, getLiveNewsItem } from "./youtube";
import { searchBilibiliItems } from "./bilibili";
import { searchArchivePlayable } from "./archive";
import { pickLocalRandom, pickLocalRandomFrom, findLocalEpisode } from "./local";

export interface BrainPlan {
  /** What to play FIRST */
  immediate: MediaItem[];
  /** What to queue after */
  next: MediaItem[];
  /** Human-readable note about the plan */
  note: string;
}

const GEMINI_KEY = process.env.GEMINI_API_KEY || "";
const OPENROUTER_KEY = process.env.OPENROUTER_API_KEY || "";
const OPENAI_KEY = process.env.OPENAI_API_KEY || "";

// ---------------------------------------------------------------
// Fallback dictionary translator (no LLM needed)
// ---------------------------------------------------------------

const DICT: { re: RegExp; yt: string[]; bili: string[] }[] = [
  { re: /atarashii\s*gakko|ag !|新しい学校/i, yt: ["新しい学校のリーダーズ バラエティ 出演", "ATARASHII GAKKO テレビ番組"], bili: ["新しい学校のリーダーズ 生肉", "ATARASHII GAKKO 综艺"] },
  { re: /gaki|ダウンタウン|downtown/i, yt: ["ガキの使い 番組", "ダウンタウン バラエティ"], bili: ["ガキの使い 生肉", "ダウンタウン 番組"] },
  { re: /ippo|hajime no|はじめの一歩/i, yt: ["はじめの一歩 アニメ"], bili: ["はじめの一歩 アニメ"] },
  { re: /lain|シリアル/i, yt: ["serial experiments lain 日本語"], bili: ["lain アニメ 生肉"] },
  { re: /news|ニュース|live|生放送|tv/i, yt: [], bili: [] },
  { re: /90s?|九十|90年代/i, yt: ["90年代 日本映画 フル", "邦画 1990年代"], bili: ["90年代 日本电影 原声", "日本电影 高清 完整版"] },
  { re: /movie|映画|film|cinema/i, yt: ["日本映画 フル 映画", "邦画 名作"], bili: ["日本电影 高清 完整版", "日本映画 生肉"] },
  { re: /anime|アニメ/i, yt: ["アニメ 本編 日本語", "レトロアニメ"], bili: ["アニメ 生肉", "日本动漫 原声"] },
  { re: /city ?pop|シティポップ/i, yt: ["シティポップ プレイリスト", "city pop 80s"], bili: ["city pop 生肉", "シティポップ"] },
  { re: /j-?pop|アイドル|idol/i, yt: ["アイドル ライブ 日本", "J-POP MV"], bili: ["アイドル 生肉", "JPOP ライブ"] },
  { re: /variety|バラエティ|comedy|お笑い/i, yt: ["バラエティ 名作", "お笑い 番組"], bili: ["バラエティ 生肉 综艺", "日本综艺 生肉"] },
  { re: /weather|天気|気象/i, yt: [], bili: [] },
];

const NEG_YT = " -eng sub -english -dubbed -reaction -review";

function translateFallback(prompt: string): { yt: string[]; bili: string[]; filmMode: boolean; live: boolean } {
  const p = prompt.toLowerCase();
  let yt: string[] = [];
  let bili: string[] = [];
  let filmMode = false;
  let live = false;

  for (const d of DICT) {
    if (d.re.test(p)) {
      yt = yt.concat(d.yt);
      bili = bili.concat(d.bili);
      if (/movie|映画|film|90s|90年代/.test(p)) filmMode = true;
      if (/news|ニュース|live tv|生放送|weather|天気/.test(p)) live = true;
    }
  }
  if (!yt.length && !bili.length && !live) {
    // unknown topic: generic japanese search of the raw prompt
    yt = [`${prompt} 日本語`];
    bili = [`${prompt} 生肉`, `${prompt} 日本`];
  }
  return { yt, bili, filmMode, live };
}

// ---------------------------------------------------------------
// LLM planning (Gemini / OpenRouter / OpenAI)
// ---------------------------------------------------------------

interface LLMQueryPlan {
  youtube_queries?: string[];
  bilibili_queries?: string[];
  archive_queries?: string[];
  use_live_tv?: boolean;
  use_local_library?: boolean;
  film_mode?: boolean;
  min_duration_sec?: number;
  max_duration_sec?: number;
  note?: string;
}

const SYSTEM_PROMPT = `You are the director of 無限テレビ (Mugen TV), a 24/7 Japanese-only TV station.
The user asks (possibly in English/Spanish/Japanese) for something to watch. You NEVER search in English or Spanish.

Your ONLY job: output JSON with search query plans.
Rules:
- ALL queries must be in natural Japanese (kanji/kana) for YouTube, or Japanese+Chinese mix for Bilibili (add tags like 生肉=raw JP audio, 熟肉=JP audio with Chinese subs, 综艺=variety, 电影=movie, 动漫=anime, 原声=original audio).
- BLOCK any content with English/Spanish audio dubs or Eng/Esp subs. Chinese subs are OK. Never search for dubbed content.
- youtube_queries: 1-3 precise Japanese search phrases.
- bilibili_queries: 1-3 Japanese+Chinese search phrases.
- archive_queries: only for retro movies (use "japanese" + title words).
- use_live_tv: true ONLY if the user wants live news/weather/TV channel vibe.
- use_local_library: true if the request matches anime the user might own locally (attack names etc).
- film_mode: true when they want a full movie (so long durations are OK).
- min_duration_sec: skip shorter clips (e.g. 600 for normal, 2400 for movies). max_duration_sec: null unless they want short clips.
- note: 1 short sentence (in English) describing what you picked.
Respond with ONLY the JSON object.`;

async function callLLM(prompt: string): Promise<LLMQueryPlan | null> {
  const body = (model: string) => ({
    model,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: prompt },
    ],
    temperature: 0.4,
    max_tokens: 700,
  });

  const extract = (data: any): LLMQueryPlan | null => {
    try {
      const text =
        data.choices?.[0]?.message?.content ??
        data.candidates?.[0]?.content?.parts?.[0]?.text ?? null;
      if (!text) return null;
      const m = text.match(/\{[\s\S]*\}/);
      if (!m) return null;
      return JSON.parse(m[0]);
    } catch {
      return null;
    }
  };

  try {
    if (GEMINI_KEY) {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${GEMINI_KEY}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.4, maxOutputTokens: 700 },
          }),
        },
      );
      if (res.ok) return extract(await res.json());
    }
  } catch {}

  try {
    if (OPENROUTER_KEY) {
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${OPENROUTER_KEY}`,
        },
        body: JSON.stringify(body("google/gemini-2.0-flash-001")),
      });
      if (res.ok) return extract(await res.json());
    }
  } catch {}

  try {
    if (OPENAI_KEY) {
      const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${OPENAI_KEY}`,
        },
        body: JSON.stringify(body("gpt-4o-mini")),
      });
      if (res.ok) return extract(await res.json());
    }
  } catch {}

  return null;
}

// ---------------------------------------------------------------
// Main planner
// ---------------------------------------------------------------

function shuffle<T>(arr: T[]): T[] {
  return [...arr].sort(() => Math.random() - 0.5);
}

export async function planFromPrompt(prompt: string): Promise<BrainPlan> {
  let plan: LLMQueryPlan | null = await callLLM(prompt);
  let usedLLM = !!plan;

  if (!plan) {
    const fb = translateFallback(prompt);
    plan = {
      youtube_queries: fb.yt,
      bilibili_queries: fb.bili,
      archive_queries: fb.filmMode ? ["japanese cinema full movie"] : [],
      use_live_tv: fb.live,
      use_local_library: /anime|アニメ|ippo|lain|yuu yu|episode/.test(prompt.toLowerCase()),
      film_mode: fb.filmMode,
      min_duration_sec: fb.filmMode ? 2400 : 120,
      note: "dictionary fallback",
    };
  }

  const immediate: MediaItem[] = [];
  const next: MediaItem[] = [];
  const minDur = plan.min_duration_sec ?? (plan.film_mode ? 2400 : 90);
  const maxDur = plan.max_duration_sec ?? undefined;

  // 1) Live TV
  if (plan.use_live_tv) {
    const live = await getLiveNewsItem();
    if (live) immediate.push(live);
  }

  // 2) Local library
  if (plan.use_local_library) {
    const ep = findLocalEpisode(prompt);
    if (ep) immediate.push(ep);
    else {
      const animePool = pickLocalRandomFrom((f) => /anime|番組|season|e\d{2}/i.test(f));
      if (animePool) next.push(animePool);
    }
  }

  // 3) YouTube queries
  const ytQueries = plan.youtube_queries || [];
  if (ytQueries.length) {
    const q = ytQueries[Math.floor(Math.random() * ytQueries.length)] + NEG_YT;
    const items = await searchYouTube({ query: q, limit: 10, minDur, maxDur, shuffle: true });
    immediate.push(...items.slice(0, 3));
    next.push(...items.slice(3));
  }

  // 4) Bilibili queries
  const biliQueries = plan.bilibili_queries || [];
  if (biliQueries.length) {
    const q = biliQueries[Math.floor(Math.random() * biliQueries.length)];
    const items = await searchBilibiliItems(q, { limit: 10, minDur, maxDur, filmMode: plan.film_mode });
    next.push(...items);
  }

  // 5) Archive (movies only)
  if (plan.film_mode && plan.archive_queries?.length) {
    const q = plan.archive_queries[Math.floor(Math.random() * plan.archive_queries.length)];
    const items = await searchArchivePlayable(q, 4);
    next.push(...items);
  }

  // 6) If nothing found, pad with local random + generic search
  if (!immediate.length && !next.length) {
    const local = pickLocalRandom();
    if (local) immediate.push(local);
    const generic = await searchYouTube({ query: "バラエティ 番組 名作", limit: 6, shuffle: true });
    next.push(...generic);
  }

  // Shuffle `next` for variety
  return {
    immediate: immediate.slice(0, 4),
    next: shuffle(next).slice(0, 14),
    note: plan.note || (usedLLM ? "llm plan" : "dictionary plan"),
  };
}
