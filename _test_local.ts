import { refreshLibrary, pickLocalRandom, librarySize } from "./sources/local";

await refreshLibrary();
console.log("library size:", librarySize());
const it = pickLocalRandom();
console.log("sample item:", it?.title, "| dur:", it?.duration, "| args:", it?.inputArgs.join(" "));
