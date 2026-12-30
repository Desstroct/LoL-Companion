/**
 * Loads the plugin's real TypeScript files for tests, replacing only their dependencies.
 *
 *   const { numPref } = await loadTs("src/services/prefs.ts", { "@elgato/streamdeck": STREAMDECK });
 *
 * Each file is transpiled with the repo's own `typescript`. Relative imports of other source files are
 * compiled the same way (so the tested code is the real code); an import whose module name (the last path
 * segment, e.g. "data-dragon", or a package like "@elgato/streamdeck") has an entry in `stubs` is replaced by
 * that module source instead. Every call gets its own directory, so module-level state never leaks between
 * loads.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), "lolc-tests-"));
let counter = 0;
const DIAL_FIELDS = "export const openDial = () => {}; export const showDial = (a, view, fields) => a.setFeedback(fields);";

const IMPORT_RE = /^import\s+([\s\S]*?)\s+from\s+["']([^"']+)["'];?\s*$/gm;

function compile(srcAbs, stubs, dir, done) {
  if (done.has(srcAbs)) return done.get(srcAbs);
  const out = path.join(dir, `${path.basename(srcAbs, ".ts")}.mjs`);
  done.set(srcAbs, out);

  let js = ts.transpileModule(fs.readFileSync(srcAbs, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  js = js.replace(IMPORT_RE, (whole, clause, spec) => {
    const name = spec.startsWith(".") ? path.basename(spec) : spec;
    // The drawing of the dials is tested on its own: actions show the fields they send
    if (name === "dial-image" && stubs[name] === undefined) stubs = { ...stubs, [name]: DIAL_FIELDS };
    if (stubs[name] !== undefined) {
      const stubFile = path.join(dir, `stub-${name.replace(/[^\w.-]/g, "_")}-${counter++}.mjs`);
      fs.writeFileSync(stubFile, typeof stubs[name] === "function" ? stubs[name]() : stubs[name]);
      return `import ${clause} from ${JSON.stringify(pathToFileURL(stubFile).href)};`;
    }
    if (spec.startsWith(".")) {
      const dep = path.resolve(path.dirname(srcAbs), spec) + ".ts";
      if (!fs.existsSync(dep)) throw new Error(`Cannot resolve ${spec} imported by ${srcAbs}`);
      return `import ${clause} from ${JSON.stringify(pathToFileURL(compile(dep, stubs, dir, done)).href)};`;
    }
    return whole; // a real package (node:*, typescript...): leave it
  });
  fs.writeFileSync(out, js);
  return out;
}

/** Import a source file of the repo (path relative to the repo root) with its dependencies stubbed. */
export async function loadTs(srcRel, stubs = {}) {
  const dir = path.join(BASE, String(counter++));
  fs.mkdirSync(dir, { recursive: true });
  const file = compile(path.join(ROOT, srcRel), stubs, dir, new Map());
  return import(pathToFileURL(file).href);
}

export const fixture = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, "tests", "fixtures", name), "utf8"));
