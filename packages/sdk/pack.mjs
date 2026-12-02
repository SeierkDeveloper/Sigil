// Makes the npm package sigil-memory in packages/sdk/publish: the bundled ES
// module, its types (the SDK's and the core types it names), the README and a
// package.json of its own. Publish it with `npm publish` from that folder.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const here = path.dirname(new URL(import.meta.url).pathname);
const out = path.join(here, "publish");
const own = JSON.parse(readFileSync(path.join(here, "package.json"), "utf8"));

rmSync(out, { recursive: true, force: true });
mkdirSync(path.join(out, "types", "core"), { recursive: true });

execFileSync("node", [path.join(here, "build.mjs")], { stdio: "inherit" });
cpSync(path.join(here, "dist", "sigil.js"), path.join(out, "sigil.js"));
cpSync(path.join(here, "README.md"), path.join(out, "README.md"));
cpSync(path.join(here, "..", "..", "LICENSE"), path.join(out, "LICENSE"));

const tsc = path.join(here, "..", "..", "node_modules", ".bin", "tsc");
const flags = ["--declaration", "--emitDeclarationOnly", "--target", "ES2022", "--module", "ESNext", "--moduleResolution", "Bundler", "--lib", "ES2022,DOM,DOM.Iterable", "--strict", "--skipLibCheck", "--types", "node"];
execFileSync(tsc, [...flags, "--outDir", path.join(out, "types", "core"), path.join(here, "..", "core", "src", "index.ts")], { stdio: "inherit" });
const tmp = path.join(out, ".sdk-types");
execFileSync(tsc, [...flags, "--outDir", tmp, path.join(here, "src", "index.ts")], { stdio: "inherit" });
cpSync(path.join(tmp, "index.d.ts"), path.join(out, "types", "index.d.ts"));
rmSync(tmp, { recursive: true, force: true });

// Relative imports get their .js, and the core is found next to the SDK's own types.
function fix(file, coreFrom) {
  let text = readFileSync(file, "utf8");
  if (coreFrom) text = text.replaceAll('"@sigil/core"', `"${coreFrom}"`);
  text = text.replace(/(from |import\()"(\.\.?\/[^"]+?)"/g, (m, lead, spec) => (spec.endsWith(".js") ? m : `${lead}"${spec}.js"`));
  // The zip library is bundled into sigil.js; its one type the core names is written out here instead.
  text = text.replace('import { type UnzipFileInfo } from "fflate";', "type UnzipFileInfo = { name: string; size: number; originalSize: number; compression: number };");
  const outside = /^(?:import|export)\b[^\n]*\bfrom "([^".][^"]*)";|\bimport\("([^".][^"]*)"\)/m.exec(text);
  if (outside) throw new Error(`${file} names the package ${outside[1] ?? outside[2]}`);
  if (/@sigil\/core/.test(text)) throw new Error(`${file} still names @sigil/core`);
  writeFileSync(file, text);
}
fix(path.join(out, "types", "index.d.ts"), "./core/index");
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const f = path.join(dir, name);
    if (statSync(f).isDirectory()) walk(f);
    else if (f.endsWith(".d.ts")) fix(f, null);
  }
}
walk(path.join(out, "types", "core"));

const pkg = {
  name: "sigil-memory",
  version: own.version,
  description: own.description,
  keywords: ["memory", "ai", "agents", "llm", "encryption", "privacy", "sign-in", "zero-knowledge", "sigil"],
  homepage: "https://sigilvault.fun/memory",
  bugs: { url: "https://github.com/SeierkDeveloper/Sigil/issues" },
  repository: { type: "git", url: "git+https://github.com/SeierkDeveloper/Sigil.git", directory: "packages/sdk" },
  license: "MIT",
  type: "module",
  main: "./sigil.js",
  module: "./sigil.js",
  types: "./types/index.d.ts",
  exports: { ".": { types: "./types/index.d.ts", import: "./sigil.js", default: "./sigil.js" } },
  files: ["sigil.js", "types", "README.md", "LICENSE"],
  sideEffects: false,
  engines: { node: ">=20" },
};
writeFileSync(path.join(out, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
console.log(`made ${pkg.name}@${pkg.version} in ${path.relative(process.cwd(), out) || "."}`);
