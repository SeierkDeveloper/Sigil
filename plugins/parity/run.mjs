// Bundles vectors.ts with the Sigil core (esbuild) and runs it:
//   node plugins/parity/run.mjs make plugins/python/sigil-memory/tests/fixtures/js-vectors.json
//   node plugins/parity/run.mjs verify <file the Python tests wrote>
import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, ".build", "vectors.mjs");
mkdirSync(path.dirname(out), { recursive: true });
await build({
  entryPoints: [path.join(here, "vectors.ts")],
  outfile: out,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  logLevel: "warning",
  // Parts of the core this never calls, kept out of the bundle.
  external: ["onnxruntime-web", "@huggingface/tokenizers", "@aztec/bb.js", "@noir-lang/*", "@anthropic-ai/sdk"],
});
const { main } = await import(pathToFileURL(out).href);
const [mode, file] = process.argv.slice(2);
process.exitCode = await main(mode, path.resolve(file ?? ""));
