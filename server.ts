import { broadcasterLoop, skip, hlsDir } from "./sources/broadcaster";
import {
  getState, handleRequest, clearQueue, setAutopilot, isAutopilot, fillQueue, stats,
} from "./sources/director";
import { refreshLibrary, librarySize } from "./sources/local";
import { CHANNELS } from "./types";
import { statSync } from "fs";
import path from "path";


const PORT = 8080;

console.log("無限テレビ starting...");
await refreshLibrary();
console.log(`library indexed: ${librarySize()} files`);

const server = Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;

    // CORS for HLS on LAN
    const CORS = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "*",
      "Access-Control-Expose-Headers": "*",
    };

    // API
    if (p === "/api/state") {
      return Response.json({ ...getState(), autopilot: isAutopilot(), channels: CHANNELS, stats: stats() }, { headers: CORS });
    }

    if (p === "/api/request") {
      const body = await req.json().catch(() => ({}));
      const prompt = String(body.prompt || "").trim();
      if (!prompt) return Response.json({ error: "prompt required" }, { status: 400, headers: CORS });
      console.log(`[request] "${prompt}"`);
      const state = await handleRequest(prompt);
      skip(); // cut to the new content
      return Response.json({ ok: true, ...state }, { headers: CORS });
    }

    if (p === "/api/skip") {
      skip();
      return Response.json({ ok: true }, { headers: CORS });
    }

    if (p === "/api/channel") {
      const body = await req.json().catch(() => ({}));
      const id = String(body.id || "");
      const ch = CHANNELS.find((c) => c.id === id);
      if (!ch) return Response.json({ error: "unknown channel" }, { status: 400, headers: CORS });
      setAutopilot(true);
      await handleRequest(ch.prompt);
      return Response.json({ ok: true, channel: ch }, { headers: CORS });
    }

    if (p === "/api/clear") {
      clearQueue();
      setAutopilot(true);
      fillQueue(6);
      skip();
      return Response.json({ ok: true }, { headers: CORS });
    }

    if (p === "/api/queue") {
      return Response.json(getState(), { headers: CORS });
    }

    // HLS files
    if (p === "/live.m3u8" || p === "/audio.m3u8" || /\.(ts|m3u8)$/.test(p)) {
      const fname = p === "/live.m3u8" ? "index.m3u8" : p === "/audio.m3u8" ? "audio.m3u8" : path.basename(p);
      const file = path.join(hlsDir(), fname);
      try {
        statSync(file);
        return new Response(Bun.file(file), {
          headers: {
            ...CORS,
            "Cache-Control": "no-cache, no-store",
            "Content-Type": p.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp2t",
          },
        });
      } catch {
        return new Response("wait for stream...\n", { status: 404, headers: CORS });
      }
    }

    // Web remote UI
    if (p === "/" || p === "/index.html") {
      return new Response(Bun.file(path.resolve(import.meta.dir, "public/index.html")), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    return new Response("not found", { status: 404 });
  },
});

console.log(`✅ 無限テレビ on http://localhost:${PORT}`);
console.log(`   LAN:  http://192.168.1.106:${PORT}`);
console.log(`   TS:   http://100.72.179.7:${PORT}`);
console.log(`   HLS:  http://localhost:${PORT}/live.m3u8`);

// Start the infinite broadcast
broadcasterLoop().catch((e) => {
  console.error("broadcaster crashed:", e);
  process.exit(1);
});
