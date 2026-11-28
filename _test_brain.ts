import { planFromPrompt } from "./sources/brain";

const prompt = process.argv.slice(2).join(" ") || "a movie from the 90s";
console.log("PROMPT:", prompt);
const plan = await planFromPrompt(prompt);
console.log("NOTE:", plan.note);
console.log("IMMEDIATE:");
plan.immediate.forEach((i) => console.log("  ▶", i.source, "|", i.title.slice(0, 60), "|", i.duration ?? "live"));
console.log("NEXT:");
plan.next.forEach((i) => console.log("  ·", i.source, "|", i.title.slice(0, 60), "|", i.duration ?? "live"));
