// Module names Lean writes in «» (server/project.ts, `moduleName`): a project whose libraries'
// modules are `«a-b».C`, in `a-b/C.lean`, and `«a.b».D`, in `a.b/D.lean`, which Lake builds as
// `a-b/C.olean` and `a.b/D.olean`, with the toolchain under test. Its default target, `--root
// «a-b».C` and the library `Dotted` are read by those names: the doctor finds their builds, the
// extractor and the usage pass read them, the view finds their files, the build status follows
// them, and an export reads what the doctor says is built. Needs lake.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { after, before, test } from "node:test";
import { doctor } from "../src/server/doctor.ts";
import { extract } from "../src/server/extract.ts";
import { prepare } from "../src/server/pipeline.ts";
import { openProject } from "../src/server/project.ts";
import { BuildTracker, importable, scanModules } from "../src/server/status.ts";
import { UsagePass } from "../src/server/usage.ts";
import type { ViewMeta } from "../src/shared/graph.ts";
import { fixtureToolchain } from "./fixturecopy.ts";
import { testDirs } from "./tmpdirs.ts";

let haveLake = true;
try {
  execFileSync("lake", ["--version"], { stdio: "ignore" });
} catch {
  haveLake = false;
}
const opts = { skip: !haveLake };
const quiet = () => {};

// the default target as issue #75 has it, a library whose roots are in «»; `Dotted` by a glob, its
// module imported by the target's, so built with it
const FILES: Record<string, string> = {
  "lakefile.lean": `import Lake
open Lake DSL

package «escaped-names»

@[default_target]
lean_lib «a-b» where
  roots := #[\`«a-b».C]

lean_lib Dotted where
  globs := #[.submodules \`«a.b»]
`,
  "a.b/D.lean": "/-- A definition in a module whose name's first part holds a dot. -/\ndef dotted : Nat := 1\n",
  "a-b/C.lean": "import «a.b».D\n\n/-- A definition in a module whose name's first part holds a hyphen. -/\ndef dashed : Nat := dotted + 1\n\ntheorem dashed_eq : dashed = 2 := rfl\n",
};

let tmp = "";
let dir = "";
/** the doctor's word on the build, for the roots asked for */
const built = (roots: string[]) => {
  const c = doctor({ path: dir, roots, site: join(tmp, "doctor-site"), cache: join(tmp, "doctor-cache"), run: () => null, node: process.versions.node }).checks.find((x) => /built/.test(x.what))!;
  return [c.level, c.what];
};
let unbuilt: string[];

before(() => {
  if (!haveLake) return;
  tmp = mkdtempSync(join(tmpdir(), "vp-names-"));
  dir = join(tmp, "project");
  for (const [f, text] of Object.entries({ ...FILES, "lean-toolchain": `${fixtureToolchain()}\n` })) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  unbuilt = built([]);
  execFileSync("lake", ["build"], { cwd: dir, stdio: "ignore" });
});
after(() => tmp && rmSync(tmp, { recursive: true, force: true }));

test("the doctor looks for the modules' builds where Lake writes them: a-b/C.olean for «a-b».C", opts, () => {
  assert.deepEqual(unbuilt, ["fail", "not built: «a-b».C (.lake/build/lib/lean/a-b/C.olean is missing; from lakefile.lean)"]);
  assert.ok(existsSync(join(dir, ".lake/build/lib/lean/a-b/C.olean")) && existsSync(join(dir, ".lake/build/lib/lean/a.b/D.olean")), "as Lake lays them out");
  assert.deepEqual(built([]), ["ok", "built: «a-b» (from lakefile.lean)"]);
  assert.deepEqual(built(["«a-b».C"]), ["ok", "built: «a-b».C (from --root)"]);
  // a library stands for its modules, by its roots or by its globs
  assert.deepEqual(built(["Dotted"]), ["ok", "built: Dotted (from --root)"]);
  assert.deepEqual(openProject(dir, ["Dotted"]).roots, ["«a.b».D"]);
  assert.deepEqual(openProject(dir, ["«a-b»"]).roots, ["«a-b».C"]);
});

test("the default target is read by its modules' names as Lean writes them: the extractor and the usage pass read them", opts, async () => {
  const project = openProject(dir, []);
  assert.deepEqual([project.targets, project.roots], [["«a-b»"], ["«a-b».C"]]);
  const dirs = testDirs(join(tmp, "state"));
  const ex = await extract(project, dirs, quiet);
  assert.deepEqual(ex.graph.roots, ["«a-b».C"]);
  assert.deepEqual(new Map(ex.graph.modules.map((m) => [m.name, m.imports])), new Map([["«a.b».D", []], ["«a-b».C", ["«a.b».D"]]]));
  assert.deepEqual(new Map(ex.graph.nodes.map((n) => [n.name, n.module])), new Map([["dotted", "«a.b».D"], ["dashed", "«a-b».C"], ["dashed_eq", "«a-b».C"]]));
  // the usage pass finds each module's file and build, and elaborates it by its name
  const pass = new UsagePass(project, dirs, 1, quiet);
  const plan = pass.plan(ex.graph);
  assert.deepEqual([[...plan.modules].sort(), plan.skipped, plan.todo.map((t) => [t.module, t.file]).sort()], [["«a-b».C", "«a.b».D"], [], [["«a-b».C", "a-b/C.lean"], ["«a.b».D", "a.b/D.lean"]]]);
  const results = await pass.run(plan);
  assert.deepEqual(pass.status.failed, []);
  assert.deepEqual([...results!.keys()].sort(), ["«a-b».C", "«a.b».D"]);
  // the view: each module with its file and the text it was compiled from
  const meta: ViewMeta = JSON.parse(gunzipSync((await prepare(project, dirs, null, quiet, { extraction: ex })).metaGz).toString("utf8"));
  assert.deepEqual(meta.modules.map((m) => [m.name, m.file, !!m.compiled]).sort(), [["«a-b».C", "a-b/C.lean", true], ["«a.b».D", "a.b/D.lean", true]]);
});

test("the build status follows the modules by their names: their files, imports and builds", opts, async () => {
  const project = openProject(dir, ["«a-b».C"]);
  const mods = scanModules(project);
  assert.deepEqual([...mods.values()].map((m) => [m.name, m.file, m.imports]).sort(), [["«a-b».C", "a-b/C.lean", ["«a.b».D"]], ["«a.b».D", "a.b/D.lean", []]]);
  const st = await new BuildTracker(project).status(mods);
  assert.deepEqual(st.files.map((f) => [f.module, f.state]).sort(), [["«a-b».C", "ok"], ["«a.b».D", "ok"]]);
  assert.deepEqual(importable(project, mods).sort(), ["«a-b».C", "«a.b».D"]);
});

test("an export reads what the doctor says is built: the default target, and --root «a-b».C as it is written", opts, () => {
  const main = join(import.meta.dirname, "..", "src", "server", "main.ts");
  for (const roots of [[], ["--root", "«a-b».C"]]) {
    const out = join(tmp, `export-${roots.length}.html`);
    const r = spawnSync(process.execPath, [main, "export", dir, ...roots, "-o", out, "--site", join(tmp, "site"), "--cache", join(tmp, "cache"), "--jobs", "0"], { encoding: "utf8", timeout: 300_000 });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(existsSync(out), `${out} written`);
  }
});
