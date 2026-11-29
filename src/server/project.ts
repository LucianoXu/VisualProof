// What the server knows about the codebase it shows, found by reading files only.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";

export interface Project {
  root: string;
  name: string;
  toolchain: string;
  /** modules the extractor imports; everything they reach inside the project is shown */
  roots: string[];
  /** what was asked for, as it was named: the default libraries of the lakefile, or the modules of
   *  `--root`; what says which the roots are, where a library stands for many modules (absent: the
   *  roots themselves) */
  targets?: string[];
  /** where Lake writes this package's .olean files */
  libDir: string;
  /** module name → source file, relative to root */
  files: Map<string, string>;
}

export class ProjectError extends Error {}

// Lean's identifiers (`isIdFirst`, `isIdRest` in Lean's Init/Meta): an ASCII letter, `_` or a
// letter-like character (Greek but λ, Π and Σ, Coptic, polytonic Greek, the Letterlike Symbols, the
// script, double-struck and Fraktur letters, Latin-1 letters but × and ÷, Latin Extended-A), then
// those, ASCII digits, `'`, `!`, `?` and subscripts
const LETTER_LIKE = String.raw`\u{3b1}-\u{3ba}\u{3bc}-\u{3c9}\u{391}-\u{39f}\u{3a1}-\u{3a2}\u{3a4}-\u{3a9}\u{3ca}-\u{3fb}\u{1f00}-\u{1ffe}\u{2100}-\u{214f}\u{1d49c}-\u{1d59f}\u{c0}-\u{d6}\u{d8}-\u{f6}\u{f8}-\u{ff}\u{100}-\u{17f}`;
const SUBSCRIPT = String.raw`\u{2080}-\u{2089}\u{2090}-\u{209c}\u{1d62}-\u{1d6a}\u{2c7c}`;
const IDENT = String.raw`[A-Za-z_${LETTER_LIKE}][A-Za-z0-9_'!?${LETTER_LIKE}${SUBSCRIPT}]*`;
const PLAIN_PART = new RegExp(`^${IDENT}$`, "u");
/** a name as `String.toName` reads one: parts in «», identifiers or numbers, joined by dots */
const LEAN_NAME = new RegExp(String.raw`^(?:«[^»]*»|${IDENT}|[0-9]+)(?:\.(?:«[^»]*»|${IDENT}|[0-9]+))*$`, "u");

/** A module's name from its parts, as Lean writes it (`Name.toString`): a part that is not an
 *  identifier in «» (`a-b` and `C`: `«a-b».C`, `a.b` and `C`: `«a.b».C`), so that Lean reads it back
 *  (`String.toName`), as the extractor and the usage pass do. A part that holds a » cannot be, and
 *  is written as it is, as Lean writes it. The graph's module names are Lean's. */
export function moduleName(parts: string[]): string {
  return parts.map((s) => (PLAIN_PART.test(s) || s.includes("»") ? s : `«${s}»`)).join(".");
}

/** A module name's parts, as Lean reads the name: what its dots separate, a part in «» to the first
 *  », its dots its own (`«a.b».C`: `a.b` and `C`); a part that is not an identifier is taken as it
 *  is written (`a-b.C`: `a-b` and `C`). */
export function moduleParts(name: string): string[] {
  const parts: string[] = [];
  let part = "";
  for (let i = 0; i < name.length; i++) {
    const end = name[i] === "«" ? name.indexOf("»", i + 1) : -1;
    if (end >= 0) {
      part += name.slice(i + 1, end);
      i = end;
    } else if (name[i] === ".") {
      parts.push(part);
      part = "";
    } else part += name[i];
  }
  parts.push(part);
  return parts;
}

/** A module name as Lean writes it, however it was given: `«a-b».C`, `a-b.C` and `«a-b».«C»` are
 *  `«a-b».C`. */
export const leanModule = (name: string): string => moduleName(moduleParts(name));

/** Where a module's files are in a folder of Lake's (`.lake/build/lib/lean`, a source folder): its
 *  parts as folders and a file, `«a.b».C` as `a.b/C`, as Lake lays them out; the extension is the
 *  caller's. */
export const moduleFile = (dir: string, module: string): string => join(dir, ...moduleParts(module));

/** A target's name in a lakefile.toml as Lake reads it (`stringToLegalOrSimpleName`): the name the
 *  string writes, else the string as one part (`"a-b"`: `«a-b»`). */
const tomlName = (s: string): string => (LEAN_NAME.test(s) ? leanModule(s) : moduleName([s]));

/** A library as its lakefile declares it: its name, its roots, its globs as Lake writes them in
 *  TOML (`A`: the module; `A.+`: its submodules; `A.*`: the module and its submodules); every name as
 *  Lean writes it (`moduleName`). */
export interface LeanLib {
  name: string;
  roots?: string[];
  globs?: string[];
  /** where its sources are, under the package's own (Lake's `srcDir`; absent: the package's) */
  srcDir?: string;
}

/** What a lakefile says of the package: its name, its default targets, its libraries; where its
 *  sources are and where Lake builds it, where it says (`srcDir`, `buildDir`: a package's own, read
 *  for the packages it depends on, whose sources the source window shows — server/outside.ts). */
export interface Lakefile {
  name?: string;
  defaultTargets?: string[];
  libs: LeanLib[];
  srcDir?: string;
  buildDir?: string;
}

/** `defaultTargets`, the package's name and its `[[lean_lib]]` tables from a lakefile.toml, without
 *  a TOML parser: the keys read are single-line strings or arrays of strings in every lakefile Lake
 *  writes, an array over several lines included. */
export function readLakefileToml(text: string): Lakefile {
  const out: Lakefile = { libs: [] };
  const strings = (v: string) => [...v.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  // a glob is a module name, its `.+` or `.*` after it
  const glob = (g: string) => {
    const m = /^(.*)\.([+*])$/.exec(g);
    return m ? `${leanModule(m[1])}.${m[2]}` : leanModule(g);
  };
  // only the part before the first table header is the package itself
  const head = text.split(/^\s*\[/m)[0];
  const name = head.match(/^\s*name\s*=\s*"([^"]+)"/m);
  if (name) out.name = name[1];
  const dt = head.match(/^\s*defaultTargets\s*=\s*\[([^\]]*)\]/m);
  if (dt) out.defaultTargets = strings(dt[1]).map(tomlName);
  const dir = (t: string, key: string) => t.match(new RegExp(String.raw`^\s*${key}\s*=\s*"([^"]*)"`, "m"))?.[1];
  const src = dir(head, "srcDir");
  if (src !== undefined) out.srcDir = src;
  const build = dir(head, "buildDir");
  if (build !== undefined) out.buildDir = build;
  for (const table of text.split(/^(?=\s*\[)/m)) {
    if (!/^\s*\[\[\s*lean_lib\s*\]\]/.test(table)) continue;
    const lib = table.match(/^\s*name\s*=\s*"([^"]+)"/m);
    if (!lib) continue;
    const roots = table.match(/^\s*roots\s*=\s*\[([^\]]*)\]/m);
    const globs = table.match(/^\s*globs\s*=\s*\[([^\]]*)\]/m);
    const libSrc = dir(table, "srcDir");
    out.libs.push({ name: tomlName(lib[1]), ...(roots ? { roots: strings(roots[1]).map(leanModule) } : {}), ...(globs ? { globs: strings(globs[1]).map(glob) } : {}), ...(libSrc !== undefined ? { srcDir: libSrc } : {}) });
  }
  return out;
}

/** The modules a library builds, as Lake decides them: its globs, by default one of each of its
 *  roots, by default its name; a glob of submodules matched against `known`, the modules there are.
 *  A module named alone is kept even unknown, so that what is missing is said. */
export function libModules(lib: LeanLib, known: Iterable<string>): string[] {
  const all = [...known].sort();
  const out = new Set<string>();
  for (const g of lib.globs ?? lib.roots ?? [lib.name]) {
    const glob = /^(.*)\.([+*])$/.exec(g);
    if (!glob) {
      out.add(g);
      continue;
    }
    const [, base, which] = glob;
    if (which === "*" && all.includes(base)) out.add(base);
    for (const m of all) if (m.startsWith(`${base}.`)) out.add(m);
  }
  return [...out];
}

/** The same from a lakefile.lean, read as text, never elaborated (Lake would write into the project
 *  and run its code): the package's name, its libraries with the `roots := #[…]` and
 *  `globs := #[…]` they give, and those marked `@[default_target]`. What a lakefile computes is not
 *  seen; `--root` says it then. */
export function readLakefileLean(text: string): Lakefile {
  const out: Lakefile = { libs: [] };
  const code = stripLeanComments(text);
  // a name: its parts, each plain or in «», joined by dots; a library's and a module's as Lean
  // writes them (`moduleName`), the package's without its «»
  const part = String.raw`(?:«[^»]+»|[A-Za-z_][\w'!?]*)`;
  const ident = String.raw`(${part}(?:\.${part})*)`;
  const unquote = (n: string) => n.replace(/[«»]/g, "");
  const name = code.match(new RegExp(String.raw`^package\s+${ident}`, "m"));
  if (name) out.name = unquote(name[1]);
  // a declaration runs to the next line that starts at the margin
  const blockAfter = (at: number) => {
    const rest = code.slice(at);
    return rest.slice(0, rest.search(/\n(?=\S)/) + 1 || rest.length);
  };
  const dir = (block: string, key: string) => block.match(new RegExp(String.raw`\b${key}\s*:=\s*"([^"]*)"`))?.[1];
  if (name) {
    const block = blockAfter(name.index! + name[0].length);
    const src = dir(block, "srcDir");
    if (src !== undefined) out.srcDir = src;
    const build = dir(block, "buildDir");
    if (build !== undefined) out.buildDir = build;
  }
  const targets: string[] = [];
  for (const m of code.matchAll(new RegExp(String.raw`(@\[[^\]]*\]\s*)?lean_lib\s+${ident}`, "g"))) {
    const block = blockAfter(m.index + m[0].length);
    const lib: LeanLib = { name: leanModule(m[2]) };
    const roots = block.match(/\broots\s*:=\s*#\[([^\]]*)\]/);
    if (roots) lib.roots = [...roots[1].matchAll(new RegExp("`" + ident, "g"))].map((r) => leanModule(r[1]));
    const globs = block.match(/\bglobs\s*:=\s*#\[([^\]]*)\]/);
    if (globs) {
      const kinds: Record<string, string> = { one: "", submodules: ".+", andSubmodules: ".*" };
      lib.globs = [...globs[1].matchAll(new RegExp(String.raw`(?:Glob)?\.(one|submodules|andSubmodules)\s+\x60` + ident, "g"))].map((g) => leanModule(g[2]) + kinds[g[1]]);
    }
    const libSrc = dir(block, "srcDir");
    if (libSrc !== undefined) lib.srcDir = libSrc;
    out.libs.push(lib);
    if (m[1] && /\bdefault_target\b/.test(m[1])) targets.push(lib.name);
  }
  if (targets.length) out.defaultTargets = targets;
  return out;
}

/** Lean source without its comments: `--` to the end of the line, `/- … -/` nested. Strings are
 *  not looked into: a lakefile's strings hold no comment marks that matter here. */
function stripLeanComments(text: string): string {
  let out = "";
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith("/-", i)) {
      depth++;
      i++;
    } else if (depth > 0 && text.startsWith("-/", i)) {
      depth--;
      i++;
    } else if (depth > 0) {
      if (text[i] === "\n") out += "\n";
    } else if (text.startsWith("--", i)) {
      const nl = text.indexOf("\n", i);
      if (nl < 0) break;
      i = nl - 1;
    } else out += text[i];
  }
  return out;
}

/** Every .lean file outside .lake, indexed by each module name it could be, as Lean writes it
 *  (`moduleName`: `a-b/C.lean` is `«a-b».C`): a file `ThirdParty/Vendored/X.lean` can be
 *  `ThirdParty.Vendored.X` or `Vendored.X` depending on the library's srcDir. The shortest path wins
 *  a tie, which is the usual layout. */
export function indexSources(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith(".") || ent.name === "node_modules") continue;
      const p = join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile() && ent.name.endsWith(".lean") && !ent.name.startsWith("lakefile")) {
        const rel = relative(root, p);
        const parts = rel.slice(0, -".lean".length).split(sep).map((s) => moduleName([s]));
        for (let i = 0; i < parts.length; i++) {
          const mod = parts.slice(i).join(".");
          const prev = files.get(mod);
          if (prev === undefined || prev.length > rel.length) files.set(mod, rel);
        }
      }
    }
  };
  walk(root);
  return files;
}

/** The project's modules a library's globs are matched against: those Lake built (an `.olean` in
 *  `libDir`) that have a source, and, for a project not built yet, those whose source sits where
 *  the module's name says, under the project's folder. */
function knownModules(libDir: string, files: Map<string, string>): Set<string> {
  const known = new Set<string>();
  for (const [mod, rel] of files) if (rel === join(...moduleParts(mod)) + ".lean") known.add(mod);
  const walk = (dir: string, prefix: string[]) => {
    if (!existsSync(dir)) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory()) walk(join(dir, ent.name), [...prefix, ent.name]);
      else if (ent.name.endsWith(".olean")) {
        const mod = moduleName([...prefix, ent.name.slice(0, -".olean".length)]);
        if (files.has(mod)) known.add(mod);
      }
    }
  };
  walk(libDir, []);
  return known;
}

/** What a project's modules to read are, in words: its targets, and how many modules they stand
 *  for where that is more. */
export function targetsInWords(p: Pick<Project, "roots" | "targets">): string {
  const t = p.targets ?? p.roots;
  return t.join(", ") + (p.roots.length > t.length ? `: ${p.roots.length} modules` : "");
}

export function openProject(path: string, rootsOverride: string[], requireBuild = true): Project {
  const root = resolve(path);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new ProjectError(`${root} is not a directory`);
  }
  const tcFile = join(root, "lean-toolchain");
  if (!existsSync(tcFile)) throw new ProjectError(`no lean-toolchain in ${root}: not a Lean project`);
  const toolchain = readFileSync(tcFile, "utf8").trim();

  let name = basename(root);
  // modules and libraries by their names as Lean writes them, as the lakefile's are read
  let roots = rootsOverride.map(leanModule);
  let targets = roots;
  const toml = join(root, "lakefile.toml");
  const lean = join(root, "lakefile.lean");
  const lf: Lakefile = existsSync(toml) ? readLakefileToml(readFileSync(toml, "utf8")) : existsSync(lean) ? readLakefileLean(readFileSync(lean, "utf8")) : { libs: [] };
  if (lf.name) name = lf.name;
  const libDir = join(root, ".lake", "build", "lib", "lean");
  const files = indexSources(root);
  // a target that is a library stands for the modules it builds; any other, for a module: the
  // default targets, or those `--root` names (a library or a module)
  if (roots.length === 0 && lf.defaultTargets) roots = targets = lf.defaultTargets;
  if (targets.some((t) => lf.libs.some((l) => l.name === t))) {
    const known = knownModules(libDir, files);
    const out = new Set<string>();
    for (const t of targets) {
      const lib = lf.libs.find((l) => l.name === t);
      const mods = lib ? libModules(lib, known) : [t];
      // a library with nothing built nor written is named, so that it is said to be unbuilt
      for (const m of mods.length ? mods : [t]) out.add(m);
    }
    roots = [...out];
  }
  if (roots.length === 0) {
    throw new ProjectError(
      "cannot tell which modules to read: pass --root <Module> (the lakefile names no default " +
        "library: no defaultTargets in lakefile.toml, no @[default_target] lean_lib in lakefile.lean)",
    );
  }
  for (const r of requireBuild ? roots : []) {
    const olean = moduleFile(libDir, r) + ".olean";
    if (!existsSync(olean)) {
      throw new ProjectError(
        `${r} has not been built (${relative(root, olean)} is missing). ` +
          "VisualProof reads what `lake build` produced and never builds itself.",
      );
    }
  }
  return { root, name, toolchain, roots, targets, libDir, files };
}
