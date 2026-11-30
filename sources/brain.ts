// 無限テレビ Smart Brain — Cloud LLM API + Google GTX Japanese/Chinese translator + Curated Intent Router
import type { MediaItem } from "../types";
import { searchYouTube, getLiveNewsItem, looksJapanese } from "./youtube";
import { searchBilibiliItems } from "./bilibili";
import { searchArchivePlayable } from "./archive";
import { pickLocalRandom, findLocalEpisodes } from "./local";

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
// Free Instant English/Spanish -> Japanese & Chinese Translator
// ---------------------------------------------------------------

async function gtxTranslate(text: string, targetLang: "ja" | "zh-CN"): Promise<string> {
  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${targetLang}&dt=t&q=${encodeURIComponent(text)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return text;
    const j = await res.json();
    const out = (j?.[0] || []).map((x: any) => x?.[0] || "").join("").trim();
    return out || text;
  } catch {
    return text;
  }
}

// ---------------------------------------------------------------
// Curated 90s / Classic Japanese Cinema & Show Knowledge Base
// ---------------------------------------------------------------

const MOVIES_90S_BILI = [
  "北野武 花火 1997",
  "北野武 奏鸣曲 1993",
  "北野武 菊次郎的夏天 1999",
  "北野武 那年夏天 宁静的海",
  "岩井俊二 情书 1995 日语",
  "岩井俊二 燕尾蝶 1996",
  "黑泽清 治愈 1997",
  "是枝裕和 下一站天国 1998",
  "周防正行 谈谈情跳跳舞 1996",
  "今敏 未麻的部屋 1997",
  "攻壳机动队 1995 日语",
];

const MOVIES_90S_YT = [
  "1990年代 日本映画 フル 邦画",
  "90年代 邦画 名作 フル",
  "北野武 映画 フル",
];

const ENTITY_MAP: { re: RegExp; jpName: string; zhName: string }[] = [
  { re: /atarashii\s*gakko|ag!|新しい学校/i, jpName: "新しい学校のリーダーズ", zhName: "新しい学校のリーダーズ" },
  { re: /gaki(\s*no\s*tsukai)?|ガキの使い|batsu/i, jpName: "ガキの使い", zhName: "ガキの使い 生肉" },
  { re: /wednesday\s*downtown|水曜日のダウンタウン/i, jpName: "水曜日のダウンタウン", zhName: "水曜日のダウンタウン 生肉" },
  { re: /knight\s*scoop|ナイトスクープ/i, jpName: "探偵ナイトスクープ", zhName: "探偵ナイトスクープ 生肉" },
  { re: /downtown|ダウンタウン|matsumoto|hamada/i, jpName: "ダウンタウン トーク", zhName: "ダウンタウン 生肉" },
  { re: /takeshi'?s?\s*castle|風雲たけし城/i, jpName: "風雲たけし城", zhName: "風雲たけし城" },
  { re: /kitano|北野武|beat\s*takeshi/i, jpName: "北野武 映画", zhName: "北野武 电影 原声" },
  { re: /iwai|岩井俊二/i, jpName: "岩井俊二 映画", zhName: "岩井俊二 电影 日语" },
  { re: /kurosawa|黒沢|黑泽/i, jpName: "黒沢明 黒沢清 映画", zhName: "黑泽明 电影 原声" },
  { re: /kore-?eda|是枝裕和/i, jpName: "是枝裕和 映画", zhName: "是枝裕和 电影 日语" },
];

function pickRandom<T>(arr: T[], count: number): T[] {
  return [...arr].sort(() => Math.random() - 0.5).slice(0, count);
}

interface SmartQueryPlan {
  youtube_queries: string[];
  bilibili_queries: string[];
  archive_queries: string[];
  use_live_tv: boolean;
  use_local_library: boolean;
  film_mode: boolean;
  prefer_bilibili: boolean;
  min_duration_sec: number;
  max_duration_sec?: number;
  note: string;
}

async function buildSmartPlan(prompt: string): Promise<SmartQueryPlan> {
  const p = prompt.trim();
  const low = p.toLowerCase();

  // Check if it's a local anime library request
  const isLocalShow = /yuu?\s*yuu?|hakusho|幽遊白書|ippo|hajime|はじめの一歩|lain|serial experiments|レイン|local anime/i.test(low);
  if (isLocalShow) {
    return {
      youtube_queries: [],
      bilibili_queries: [],
      archive_queries: [],
      use_live_tv: false,
      use_local_library: true,
      film_mode: false,
      prefer_bilibili: false,
      min_duration_sec: 60,
      note: "Local library anime episodes (Japanese audio locked, Eng/Esp subs stripped)",
    };
  }

  // Check if it's a Live TV / News / Weather request
  const isLiveReq = /\b(live\s*tv|live\s*news|news|ニュース|生放送|weather|天気|ウェザーニュース)\b/i.test(low) && !/appearance|idol|gakko|music/i.test(low);
  if (isLiveReq) {
    return {
      youtube_queries: ["ニュース ライブ 日本", "報道 ライブ"],
      bilibili_queries: [],
      archive_queries: [],
      use_live_tv: true,
      use_local_library: false,
      film_mode: false,
      prefer_bilibili: false,
      min_duration_sec: 0,
      note: "24/7 Live Japanese News & Weather broadcast",
    };
  }

  // Check if it's a 90s movie request ("movie from the 90s", "90s film", "pelicula de los 90")
  const is90sMovie = /(90s?|1990s?|90年代|九十年代|noventa).*(movie|film|cinema|pel[ií]cula|映画|邦画)|(movie|film|cinema|pel[ií]cula|映画|邦画).*(90s?|1990s?|90年代|九十年代|noventa)/i.test(low);
  if (is90sMovie) {
    return {
      youtube_queries: pickRandom(MOVIES_90S_YT, 2),
      bilibili_queries: pickRandom(MOVIES_90S_BILI, 3),
      archive_queries: ["japanese movie 1990s"],
      use_live_tv: false,
      use_local_library: false,
      film_mode: true,
      prefer_bilibili: true,
      min_duration_sec: 2700, // 45+ minutes = actual full movies
      note: "1990s Japanese cinema full features (Kitano, Iwai, Kurosawa, Kore-eda)",
    };
  }

  // Check if it's a general movie request
  const isMovie = /\b(movie|movies|film|cinema|pel[ií]cula|映画|邦画)\b/i.test(low);

  // Check if it mentions TV appearance / variety show
  const isTvAppearance = /\b(appearance|appearances|on\s*tv|in\s*tv|television|テレビ出演|出演|番組|バラエティ|variety|talk\s*show)\b/i.test(low);

  // Match known entity or translate the subject into Japanese & Chinese
  let matchedEntity = ENTITY_MAP.find((e) => e.re.test(low));

  if (matchedEntity) {
    const jp = matchedEntity.jpName;
    const zh = matchedEntity.zhName;
    if (isTvAppearance) {
      return {
        youtube_queries: [`${jp} テレビ 出演 トーク`, `${jp} バラエティ 番組`, `${jp} 関内デビル`],
        bilibili_queries: [`${zh} テレビ 出演`, `${zh} 综艺 生肉`, `${zh} 番組`],
        archive_queries: [],
        use_live_tv: false,
        use_local_library: false,
        film_mode: false,
        prefer_bilibili: false,
        min_duration_sec: 90,
        max_duration_sec: 5400,
        note: `${jp} — Japanese TV & variety show appearances`,
      };
    }
    if (isMovie) {
      return {
        youtube_queries: [`${jp} フル`, `${jp} 名作`],
        bilibili_queries: [`${zh} 完整版`, `${jp}`],
        archive_queries: [],
        use_live_tv: false,
        use_local_library: false,
        film_mode: true,
        prefer_bilibili: true,
        min_duration_sec: 2400,
        note: `${jp} — Full Japanese movies`,
      };
    }
    return {
      youtube_queries: [`${jp} 番組`, `${jp}`],
      bilibili_queries: [`${zh}`, `${jp} 生肉`],
      archive_queries: [],
      use_live_tv: false,
      use_local_library: false,
      film_mode: false,
      prefer_bilibili: false,
      min_duration_sec: 90,
      note: `${jp} — Japanese videos & broadcasts`,
    };
  }

  // General movie request (not specific 90s or entity)
  if (isMovie) {
    const cleanTopic = p.replace(/\b(a|an|the|play|watch|i\s*want|to\s*see|japanese)\b/gi, "").trim();
    const [jaTopic, zhTopic] = await Promise.all([
      looksJapanese(cleanTopic) ? cleanTopic : gtxTranslate(cleanTopic, "ja"),
      gtxTranslate(cleanTopic, "zh-CN"),
    ]);
    return {
      youtube_queries: [`${jaTopic} 日本映画 フル`, "邦画 名作 フル 映画"],
      bilibili_queries: [`${zhTopic} 日本电影 完整版`, "日本电影 高清 完整版 日语", ...pickRandom(MOVIES_90S_BILI, 1)],
      archive_queries: ["japanese cinema full movie"],
      use_live_tv: false,
      use_local_library: false,
      film_mode: true,
      prefer_bilibili: true,
      min_duration_sec: 2700,
      note: `Japanese cinema search: ${jaTopic} / ${zhTopic}`,
    };
  }

  // Free-form natural language prompt: translate to native Japanese & Chinese!
  const cleaned = p
    .replace(/\b(i\s*want\s*to\s*see|i\s*want|show\s*me|play\s*some|put\s*on|an?\s*|in\s*japanese|japanese)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim() || p;

  const [jaQuery, zhQuery] = await Promise.all([
    looksJapanese(cleaned) ? cleaned : gtxTranslate(cleaned, "ja"),
    looksJapanese(cleaned) ? cleaned : gtxTranslate(cleaned, "zh-CN"),
  ]);

  const ytQueries = isTvAppearance
    ? [`${jaQuery} テレビ 出演 番組`, `${jaQuery} バラエティ`]
    : [`${jaQuery}`, `${jaQuery} 番組`];

  const biliQueries = isTvAppearance
    ? [`${jaQuery} 综艺 生肉`, `${zhQuery} 日本 节目 生肉`]
    : [`${jaQuery} 生肉`, `${zhQuery} 日语 生肉`];

  return {
    youtube_queries: ytQueries,
    bilibili_queries: biliQueries,
    archive_queries: [],
    use_live_tv: false,
    use_local_library: /anime|アニメ/i.test(low),
    film_mode: false,
    prefer_bilibili: false,
    min_duration_sec: 90,
    note: `Translated → JP:「${jaQuery}」/ Bili:「${zhQuery}」`,
  };
}

// ---------------------------------------------------------------
// Optional Cloud LLM Planner (Gemini / OpenRouter / OpenAI)
// ---------------------------------------------------------------

const SYSTEM_PROMPT = `You are the director of 無限テレビ (Mugen TV), a 24/7 Japanese-only TV station.
Output ONLY a JSON object with search query plans for the user's request:
{
  "youtube_queries": ["1-3 natural Japanese search queries"],
  "bilibili_queries": ["1-3 Japanese/Chinese Bilibili queries (include 生肉/原声/完整版/综艺 as appropriate)"],
  "use_live_tv": false,
  "use_local_library": false,
  "film_mode": false,
  "prefer_bilibili": false,
  "min_duration_sec": 120,
  "note": "short description"
}`;

async function callLLM(prompt: string): Promise<Partial<SmartQueryPlan> | null> {
  if (!GEMINI_KEY && !OPENROUTER_KEY && !OPENAI_KEY) return null;

  const extract = (data: any): Partial<SmartQueryPlan> | null => {
    try {
      const text =
        data.choices?.[0]?.message?.content ??
        data.candidates?.[0]?.content?.parts?.[0]?.text ??
        null;
      if (!text) return null;
      const m = text.match(/\{[\s\S]*\}/);
      return m ? JSON.parse(m[0]) : null;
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
            generationConfig: { temperature: 0.3, maxOutputTokens: 500 },
          }),
        },
      );
      if (res.ok) return extract(await res.json());
    }
    if (OPENROUTER_KEY) {
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${OPENROUTER_KEY}` },
        body: JSON.stringify({
          model: "google/gemini-2.0-flash-001",
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: prompt },
          ],
        }),
      });
      if (res.ok) return extract(await res.json());
    }
    if (OPENAI_KEY) {
      const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${OPENAI_KEY}` },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: prompt },
          ],
        }),
      });
      if (res.ok) return extract(await res.json());
    }
  } catch {}
  return null;
}

const NEG_YT = " -english -dubbed -reaction -review";

// ---------------------------------------------------------------
// Main Planner (Parallel Multi-Source Execution)
// ---------------------------------------------------------------

export async function planFromPrompt(prompt: string): Promise<BrainPlan> {
  const basePlan = await buildSmartPlan(prompt);
  const llmOverride = await callLLM(prompt);
  const plan: SmartQueryPlan = { ...basePlan, ...llmOverride };

  const minDur = plan.min_duration_sec ?? (plan.film_mode ? 2400 : 90);
  const maxDur = plan.max_duration_sec;

  // Run all configured sources in PARALLEL for fast response
  const [liveItem, localItems, ytResults, biliResults, archiveResults] = await Promise.all([
    plan.use_live_tv ? getLiveNewsItem() : Promise.resolve(null),
    plan.use_local_library ? Promise.resolve(findLocalEpisodes(prompt, 6)) : Promise.resolve([]),
    (async () => {
      if (!plan.youtube_queries?.length) return [];
      const results = await Promise.all(
        plan.youtube_queries.slice(0, 2).map((q) =>
          searchYouTube({ query: q + NEG_YT, limit: 8, minDur, maxDur }),
        ),
      );
      return results.flat();
    })(),
    (async () => {
      if (!plan.bilibili_queries?.length) return [];
      const results = await Promise.all(
        plan.bilibili_queries.slice(0, 2).map((q) =>
          searchBilibiliItems(q, { limit: 8, minDur, maxDur, filmMode: plan.film_mode }),
        ),
      );
      return results.flat();
    })(),
    plan.film_mode && plan.archive_queries?.length
      ? searchArchivePlayable(plan.archive_queries[0], 3)
      : Promise.resolve([]),
  ]);

  // Deduplicate by id
  const seen = new Set<string>();
  const dedup = (arr: MediaItem[]) =>
    arr.filter((it) => {
      if (seen.has(it.id)) return false;
      seen.add(it.id);
      return true;
    });

  const immediate: MediaItem[] = [];
  const next: MediaItem[] = [];

  if (liveItem) immediate.push(liveItem);
  if (localItems.length) {
    immediate.push(localItems[0]);
    next.push(...localItems.slice(1));
  }

  if (plan.prefer_bilibili) {
    // Movies: Bilibili has full feature films, put them first!
    immediate.push(...biliResults.slice(0, 3));
    immediate.push(...ytResults.slice(0, 1));
    next.push(...biliResults.slice(3), ...ytResults.slice(1), ...archiveResults);
  } else {
    // Interleave top YouTube and Bilibili results so both sources shine immediately
    const maxLen = Math.max(ytResults.length, biliResults.length);
    const interleaved: MediaItem[] = [];
    for (let i = 0; i < maxLen; i++) {
      if (i < ytResults.length) interleaved.push(ytResults[i]);
      if (i < biliResults.length) interleaved.push(biliResults[i]);
    }
    immediate.push(...interleaved.slice(0, 4));
    next.push(...interleaved.slice(4));
  }

  const cleanImmediate = dedup(immediate);
  const cleanNext = dedup(next);

  // Fallback if a super-specific query returned 0 results
  if (!cleanImmediate.length && !cleanNext.length) {
    const local = pickLocalRandom();
    if (local) cleanImmediate.push(local);
  }

  return {
    immediate: cleanImmediate.slice(0, 4),
    next: cleanNext.slice(0, 16),
    note: plan.note,
  };
}
