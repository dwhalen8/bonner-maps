// Copies the OCR engine out of node_modules into public/ocr so it is served from our own origin
// (no CDN, works offline once cached). Runs before dev and build. Output is gitignored.
import { copyFile, mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "public/ocr");
const files = [
  ["node_modules/tesseract.js/dist/worker.min.js", "worker.min.js"],
  ["node_modules/tesseract.js-core/tesseract-core-lstm.wasm.js", "tesseract-core-lstm.wasm.js"],
  ["node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js", "tesseract-core-simd-lstm.wasm.js"],
  ["node_modules/tesseract.js-core/tesseract-core-relaxedsimd-lstm.wasm.js", "tesseract-core-relaxedsimd-lstm.wasm.js"],
  ["node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz", "eng.traineddata.gz"],
];
await mkdir(out, { recursive: true });
for (const [from, to] of files) {
  const src = join(root, from);
  try {
    await stat(src);
  } catch {
    console.warn(`copy-ocr: missing ${from}; OCR of photographed plans will be unavailable`);
    continue;
  }
  await copyFile(src, join(out, to));
}
