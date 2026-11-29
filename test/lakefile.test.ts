// A project's modules to read, as its lakefile names them (server/project.ts): the default targets,
// each library standing for the modules Lake builds of it, by its globs (`A`, `A.+` its
// submodules, `A.*` both), else its roots, else its name; matched against what was built.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { ProjectError, leanModule, libModules, moduleFile, moduleName, moduleParts, openProject, readLakefileLean, readLakefileToml, targetsInWords } from "../src/server/project.ts";

const tmp = mkdtempSync(join(tmpdir(), "vp-lakefile-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

test("a lakefile.toml's libraries: their names, roots and globs, an array over several lines too", () => {
  const toml = `name = "NavierStokesAndEuler"
version = "0.1.0"
defaultTargets = ["NavierStokes", "Euler", "ComparatorChallenges"]

[[require]]
name = "mathlib"
rev = "v4.34.0-rc2"

[[lean_lib]]
name = "NavierStokes"
globs = ["NavierStokes", "NavierStokes.+"]

[[lean_lib]]
name = "Euler"
leanOptions = { autoImplicit = false, warningAsError = true }
globs = ["Euler", "Euler.+"]

[[lean_lib]]
name = "ComparatorChallenges"
globs = [
  "ComparatorChallenges.+",
]

[[lean_lib]]
name = "Plain"
roots = ["Plain.A", "Plain.B"]

[[lean_exe]]
name = "tool"
root = "Main"
`;
  assert.deepEqual(readLakefileToml(toml), {
    name: "NavierStokesAndEuler",
    defaultTargets: ["NavierStokes", "Euler", "ComparatorChallenges"],
    libs: [
      { name: "NavierStokes", globs: ["NavierStokes", "NavierStokes.+"] },
      { name: "Euler", globs: ["Euler", "Euler.+"] },
      { name: "ComparatorChallenges", globs: ["ComparatorChallenges.+"] },
      { name: "Plain", roots: ["Plain.A", "Plain.B"] },
    ],
  });
});

test("a lakefile.lean's globs, in each way Lean writes them", () => {
  const lean = `import Lake
open Lake DSL

package proj

@[default_target]
lean_lib Proj where
  globs := #[.andSubmodules \`Proj, Glob.one \`Extra, .submodules \`«Odd Name»]

lean_lib Tests where
  globs := #[.submodules \`Tests]
`;
  assert.deepEqual(readLakefileLean(lean), {
    name: "proj",
    defaultTargets: ["Proj"],
    libs: [
      { name: "Proj", globs: ["Proj.*", "Extra", "«Odd Name».+"] },
      { name: "Tests", globs: ["Tests.+"] },
    ],
  });
});

test("the modules a library builds: its globs, else its roots, else its name", () => {
  const known = ["A", "A.B", "A.B.C", "AB.X", "Z"];
  assert.deepEqual(libModules({ name: "L", globs: ["A.+"] }, known), ["A.B", "A.B.C"], "submodules: not A, nor AB");
  assert.deepEqual(libModules({ name: "L", globs: ["A.*"] }, known), ["A", "A.B", "A.B.C"]);
  assert.deepEqual(libModules({ name: "L", globs: ["Q.*"] }, known), [], "nothing of it there");
  assert.deepEqual(libModules({ name: "L", globs: ["A", "Z", "A.+"] }, known), ["A", "Z", "A.B", "A.B.C"]);
  assert.deepEqual(libModules({ name: "L", roots: ["Z", "Missing"] }, known), ["Z", "Missing"], "a module named alone is kept, to be said missing");
  assert.deepEqual(libModules({ name: "Z" }, known), ["Z"]);
});

/** A project with these sources, and these of them built. */
function project(name: string, lakefile: string, sources: string[], built: string[]): string {
  const root = join(tmp, name);
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  write("lean-toolchain", "leanprover/lean4:v4.34.0-rc2\n");
  write(lakefile.startsWith("import") ? "lakefile.lean" : "lakefile.toml", lakefile);
  for (const m of sources) write(`${moduleFile("", m)}.lean`, "");
  for (const m of built) write(`${moduleFile(".lake/build/lib/lean", m)}.olean`, "");
  return root;
}

const nse = `name = "NSE"
defaultTargets = ["NavierStokes", "ComparatorChallenges"]

[[lean_lib]]
name = "NavierStokes"
globs = ["NavierStokes", "NavierStokes.+"]

[[lean_lib]]
name = "ComparatorChallenges"
globs = ["ComparatorChallenges.+"]
`;

test("a project whose libraries stand for their modules: every module they build is read", () => {
  const srcs = ["NavierStokes", "NavierStokes.Defs", "NavierStokes.Blowup.Main", "ComparatorChallenges.Torus", "ComparatorChallenges.Whole", "Scratch"];
  // a built module whose source is gone is not read again
  const root = project("nse", nse, srcs, [...srcs.filter((m) => m !== "Scratch"), "NavierStokes.Removed"]);
  const p = openProject(root, [], true);
  assert.deepEqual(p.targets, ["NavierStokes", "ComparatorChallenges"]);
  assert.deepEqual(p.roots, ["NavierStokes", "NavierStokes.Blowup.Main", "NavierStokes.Defs", "ComparatorChallenges.Torus", "ComparatorChallenges.Whole"]);
  assert.equal(targetsInWords(p), "NavierStokes, ComparatorChallenges: 5 modules");
  // --root still wins, and says what it reads
  const q = openProject(root, ["NavierStokes.Defs"], true);
  assert.deepEqual([q.roots, q.targets], [["NavierStokes.Defs"], ["NavierStokes.Defs"]]);
  assert.equal(targetsInWords(q), "NavierStokes.Defs");
});

test("a project not built yet: its libraries' modules from where their sources sit, each said missing", () => {
  const root = project("unbuilt", nse, ["NavierStokes", "NavierStokes.Defs", "ComparatorChallenges.Torus"], []);
  const p = openProject(root, [], false);
  assert.deepEqual(p.roots, ["NavierStokes", "NavierStokes.Defs", "ComparatorChallenges.Torus"]);
  assert.throws(() => openProject(root, [], true), (e: unknown) => e instanceof ProjectError && /NavierStokes has not been built/.test(e.message));
  // a library with nothing of it anywhere is still named, to be said unbuilt
  const bare = project("bare", nse, [], []);
  assert.deepEqual(openProject(bare, [], false).roots, ["NavierStokes", "ComparatorChallenges"]);
});

test("a default target that is no library is a module, as before", () => {
  const root = project("plain", 'name = "plain"\ndefaultTargets = ["Plain"]\n', ["Plain", "Plain.A"], ["Plain", "Plain.A"]);
  const p = openProject(root, [], true);
  assert.deepEqual([p.roots, p.targets, targetsInWords(p)], [["Plain"], ["Plain"], "Plain"]);
});

test("--root names a library or a module: a library stands for its modules, as a default target does", () => {
  const srcs = ["NavierStokes", "NavierStokes.Defs", "ComparatorChallenges.Torus"];
  const root = project("byroot", nse, srcs, srcs);
  const p = openProject(root, ["NavierStokes"], true);
  assert.deepEqual([p.targets, p.roots], [["NavierStokes"], ["NavierStokes", "NavierStokes.Defs"]]);
  const q = openProject(root, ["NavierStokes.Defs", "ComparatorChallenges"], true);
  assert.deepEqual(q.roots, ["NavierStokes.Defs", "ComparatorChallenges.Torus"]);
});

test("where a package's sources are and where it is built, as its lakefile says: the package's srcDir and buildDir, each library's srcDir", () => {
  // what the source window reads a dependency's sources by (server/outside.ts)
  assert.deepEqual(readLakefileToml(`name = "deep"\nsrcDir = "src"\nbuildDir = "out"\n\n[[lean_lib]]\nname = "Deep"\nsrcDir = "lib"\n\n[[lean_exe]]\nname = "x"\nsrcDir = "scripts"\n`), {
    name: "deep",
    srcDir: "src",
    buildDir: "out",
    libs: [{ name: "Deep", srcDir: "lib" }],
  });
  const lean = `import Lake\nopen Lake DSL\n\npackage deep where\n  srcDir := "src"\n  buildDir := "out"\n\nlean_lib Deep where\n  srcDir := "lib"\n\nlean_exe cache where\n  srcDir := "scripts"\n`;
  assert.deepEqual(readLakefileLean(lean), { name: "deep", srcDir: "src", buildDir: "out", libs: [{ name: "Deep", srcDir: "lib" }] });
  assert.deepEqual(readLakefileLean("package p\n\nlean_lib P\n"), { name: "p", libs: [{ name: "P" }] }, "none said: Lake's defaults");
});

test("a module's name as Lean writes it: a part that is no identifier in «», read back part by part, a dot in «» the part's own", () => {
  assert.equal(moduleName(["a-b", "C"]), "«a-b».C");
  assert.equal(moduleName(["a.b", "D"]), "«a.b».D");
  assert.equal(moduleName(["Odd Name", "2024", ""]), "«Odd Name».«2024».«»", "a part that starts with a digit, an empty one");
  assert.equal(moduleName(["Mathlib", "Algebra", "αβ'", "x₁!", "Ψ?"]), "Mathlib.Algebra.αβ'.x₁!.Ψ?", "Lean's identifiers as they are");
  assert.equal(moduleName(["λx", "Π", "Σ", "a×b"]), "«λx».«Π».«Σ».«a×b»", "λ, Π, Σ and × are no letters to Lean");
  assert.equal(moduleName(["a»b"]), "a»b", "a part that holds a » cannot be escaped, and Lean writes it as it is");
  assert.deepEqual(moduleParts("«a-b».C"), ["a-b", "C"]);
  assert.deepEqual(moduleParts("«a.b».«c.d».E"), ["a.b", "c.d", "E"]);
  assert.deepEqual(moduleParts("Mathlib.Data.Nat"), ["Mathlib", "Data", "Nat"]);
  assert.deepEqual(moduleParts("a-b.C"), ["a-b", "C"], "a part Lean would want in «» is read as it is written");
  for (const [given, lean] of [["«a-b».C", "«a-b».C"], ["a-b.C", "«a-b».C"], ["«Foo».«Bar»", "Foo.Bar"], ["«a.b».D", "«a.b».D"], ["Foo.Bar", "Foo.Bar"]]) assert.equal(leanModule(given), lean, given);
  // its files, where Lake writes them
  assert.equal(moduleFile("/p/.lake/build/lib/lean", "«a.b».«c d».E"), join("/p/.lake/build/lib/lean", "a.b", "c d", "E"));
});

test("a lakefile's names in «», read as Lean names them: a library's, its roots and globs, the default targets", () => {
  const toml = `name = "escaped"
defaultTargets = ["a-b", "Dotted"]

[[lean_lib]]
name = "a-b"
roots = ["«a-b».C", "«a-b».«D»"]

[[lean_lib]]
name = "Dotted"
globs = ["«a.b».+", "«x y».*", "«a.b».One"]
`;
  assert.deepEqual(readLakefileToml(toml), {
    name: "escaped",
    defaultTargets: ["«a-b»", "Dotted"],
    libs: [
      { name: "«a-b»", roots: ["«a-b».C", "«a-b».D"] },
      { name: "Dotted", globs: ["«a.b».+", "«x y».*", "«a.b».One"] },
    ],
  });
  // a name Lake does not read as one is a single part (`stringToLegalOrSimpleName`)
  assert.deepEqual(readLakefileToml(`name = "v"\ndefaultTargets = ["my-lib.v2"]\n\n[[lean_lib]]\nname = "my-lib.v2"\n`), { name: "v", defaultTargets: ["«my-lib.v2»"], libs: [{ name: "«my-lib.v2»" }] });
  const lean = `import Lake
open Lake DSL

package «foo-bar»

@[default_target]
lean_lib FooBar where
  roots := #[\`«Foo-Bar».Basic, \`«Foo-Bar».Main]

@[default_target]
lean_lib «a-b» where
  globs := #[.submodules \`«a.b», Glob.one \`«Plain».Name]
`;
  assert.deepEqual(readLakefileLean(lean), {
    name: "foo-bar",
    defaultTargets: ["FooBar", "«a-b»"],
    libs: [
      { name: "FooBar", roots: ["«Foo-Bar».Basic", "«Foo-Bar».Main"] },
      { name: "«a-b»", globs: ["«a.b».+", "Plain.Name"] },
    ],
  });
});

test("a project whose modules' names are in «»: its default targets, and --root as Lean writes a name or not, by the modules Lake built", () => {
  const escaped = `name = "escaped"
defaultTargets = ["a-b", "Dotted"]

[[lean_lib]]
name = "a-b"
roots = ["«a-b».C"]

[[lean_lib]]
name = "Dotted"
globs = ["«a.b».+"]
`;
  const srcs = ["«a-b».C", "«a.b».D", "«a.b».E"];
  // not built yet: said missing where Lake writes it
  const unbuilt = project("escaped-unbuilt", escaped, srcs, []);
  assert.throws(() => openProject(unbuilt, [], true), (e: unknown) => e instanceof ProjectError && e.message.startsWith("«a-b».C has not been built (.lake/build/lib/lean/a-b/C.olean is missing)"));
  const root = project("escaped", escaped, srcs, srcs);
  const p = openProject(root, [], true);
  assert.deepEqual([p.targets, p.roots], [["«a-b»", "Dotted"], ["«a-b».C", "«a.b».D", "«a.b».E"]]);
  assert.equal(p.files.get("«a.b».D"), join("a.b", "D.lean"));
  assert.equal(p.files.get("a.b.D"), undefined, "a.b.D would be the module D.lean in a/b/");
  for (const r of ["«a-b».C", "a-b.C"]) assert.deepEqual(openProject(root, [r], true).roots, ["«a-b».C"], r);
  assert.deepEqual(openProject(root, ["a-b"], true).roots, ["«a-b».C"], "the library, named as the lakefile names it");
});
