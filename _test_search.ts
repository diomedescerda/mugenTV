import { searchYouTube } from "./sources/youtube";
import { searchBilibili } from "./sources/bilibili";

// quick sanity tests of the search sources
const yq = process.argv[2] || "新しい学校のリーダーズ バラエティ";
const bq = process.argv[3] || "新しい学校のリーダーズ 生肉 综艺";

console.log("--- YouTube:", yq);
const yres = await searchYouTube({ query: yq, limit: 5 });
for (const it of yres) console.log(`  [YT] ${it.title} (${it.channel}) ${it.duration ? it.duration + "s" : ""}`);

console.log("--- Bilibili:", bq);
const bres = await searchBilibili({ query: bq, limit: 5 });
for (const it of bres) console.log(`  [BL] ${it.title} (${it.channel}) ${it.duration ? it.duration + "s" : ""}`);
