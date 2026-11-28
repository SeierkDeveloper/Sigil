// Builds what the pages load at runtime for search by meaning and for voice,
// into public/vendor (not committed): the two model workers, each bundled with
// the tokenizer and the ONNX runtime, and the runtime's WebAssembly file. Everything is
// served from this site, so the content security policy can stay same-origin.

import { build } from "esbuild";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const web = path.resolve(import.meta.dirname, "..");
const out = path.join(web, "public", "vendor");
mkdirSync(out, { recursive: true });

for (const [entry, file] of [
  ["src/semantic/embed-worker.ts", "embed-worker.js"],
  // The speech model's worker: loaded only when someone turns voice on.
  ["src/voice/speech-worker.ts", "speech-worker.js"],
]) {
  await build({
    entryPoints: [path.join(web, entry)],
    outfile: path.join(out, file),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: true,
    legalComments: "none",
    logLevel: "warning",
  });
}

const require = createRequire(path.join(web, "package.json"));
// The package's "require" entry is dist/ort.min.js; the WebAssembly files sit next to it.
const ortDist = path.dirname(require.resolve("onnxruntime-web"));
for (const f of ["ort-wasm-simd-threaded.wasm", "ort-wasm-simd-threaded.mjs"]) copyFileSync(path.join(ortDist, f), path.join(out, f));
console.log("built public/vendor: embed-worker.js, speech-worker.js and the WebAssembly runtime");

// Zero-knowledge proofs: the worker that makes and checks them, bundled with
// Barretenberg and Noir's executor, and the files it fetches from this site:
// Barretenberg's single-threaded WebAssembly (taken out of the data URL the
// package ships it in, which the content security policy would not allow),
// Noir's two WebAssembly files and the setup's points. Each file name carries
// its version, so it can be kept for a year; the manifest says which is current.
{
  const zkOut = path.join(out, "zk");
  mkdirSync(zkOut, { recursive: true });
  // A package's own folder, found from its entry point (not every package exports its package.json).
  const pkgDir = (name) => {
    let dir = path.dirname(require.resolve(name));
    while (!existsSync(path.join(dir, "package.json")) || JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")).name !== name) {
      const up = path.dirname(dir);
      if (up === dir) throw new Error(`${name} was not found.`);
      dir = up;
    }
    return dir;
  };
  const bbBrowser = path.join(pkgDir("@aztec/bb.js"), "dest/browser/barretenberg_wasm/fetch_code/browser");
  await build({
    entryPoints: [path.join(web, "src/zk/zk-worker.ts")],
    outfile: path.join(out, "zk-worker.js"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: true,
    legalComments: "none",
    logLevel: "warning",
    plugins: [
      {
        // The WebAssembly is fetched from wasmPath; the copies inlined as data URLs are left out of the bundle.
        name: "bb-wasm-from-site",
        setup(b) {
          b.onResolve({ filter: /^\.\/barretenberg(-threads)?\.js$/ }, (args) => (args.resolveDir === bbBrowser ? { path: args.path, namespace: "bb-stub" } : undefined));
          b.onLoad({ filter: /.*/, namespace: "bb-stub" }, () => ({ contents: 'export default "";', loader: "js" }));
        },
      },
    ],
  });
  const version = (name) => JSON.parse(readFileSync(path.join(pkgDir(name), "package.json"), "utf8")).version;
  const dataUrl = readFileSync(path.join(bbBrowser, "barretenberg.js"), "utf8").match(/"data:application\/gzip;base64,([A-Za-z0-9+/=]+)"/);
  if (!dataUrl) throw new Error("Barretenberg's WebAssembly was not found in @aztec/bb.js.");
  const entries = {
    bb: [`bb-${version("@aztec/bb.js")}.wasm.gz`, Buffer.from(dataUrl[1], "base64")],
    acvm: [`acvm-${version("@noir-lang/acvm_js")}.wasm`, readFileSync(path.join(pkgDir("@noir-lang/acvm_js"), "web/acvm_js_bg.wasm"))],
    noirc: [`noirc-${version("@noir-lang/noirc_abi")}.wasm`, readFileSync(path.join(pkgDir("@noir-lang/noirc_abi"), "web/noirc_abi_wasm_bg.wasm"))],
  };
  const crs = readFileSync(path.join(web, "../packages/core/zk/crs-g1.dat"));
  entries.crs = [`crs-${createHash("sha256").update(crs).digest("hex").slice(0, 16)}.dat`, crs];
  const manifest = {};
  for (const [k, [file, bytes]] of Object.entries(entries)) {
    writeFileSync(path.join(zkOut, file), bytes);
    manifest[k] = { file, size: bytes.length };
  }
  writeFileSync(path.join(out, "zk-manifest.json"), JSON.stringify(manifest));
  console.log("built public/vendor: zk-worker.js and the prover's files");
}
