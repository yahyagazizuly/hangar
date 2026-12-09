// @ts-nocheck — Node-only script; the app tsconfig has no @types/node. Type-checked parts live in git.ts.
// Headless check of git.ts against a throwaway repository (never the Hangar repo itself).
// Run:  npx tsx src/features/git/selftest.ts [scratch-dir]
// shellApi / fsApi are shimmed with Node so no Tauri runtime is needed.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fsApi, shellApi, type Captured } from "../../core/ipc";
import * as g from "./git";

// ---- shims (same contract as src-tauri/src/shell.rs run_capture: zsh -lc, 64 KB stdout tail)
shellApi.capture = (cmd: string, cwd: string | null = null, timeoutMs = 15000) =>
  new Promise<Captured>((resolve) => {
    const p = spawn(process.env.SHELL || "/bin/zsh", ["-lc", cmd], { cwd: cwd || undefined, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let timed = false;
    const t = setTimeout(() => ((timed = true), p.kill()), timeoutMs);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => {
      clearTimeout(t);
      const cap = (s: string) => (s.length > 64000 ? s.slice(-64000) : s);
      resolve({ code, stdout: cap(out), stderr: cap(err), timed_out: timed });
    });
  });
fsApi.read = async (p) => readFileSync(p, "utf8");
fsApi.write = async (p, c) => writeFileSync(p, c);
fsApi.exists = async (p) => existsSync(p);

// ---- tiny assert harness
let fails = 0;
const ok = (cond: unknown, what: string) => {
  console.log(`${cond ? "  ok  " : "  FAIL"} ${what}`);
  if (!cond) fails++;
};

const dir = process.argv[2] || "/private/tmp/claude-501/s/823984576468/scratchpad/gitselftest";
if (!dir.includes("scratchpad") && !dir.includes("/tmp/")) throw new Error("refusing to run outside a scratch dir");

async function main() {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  ok(await g.gitVersion(), "git is installed");
  ok(!(await g.isRepo(dir)), "fresh dir is not a repo");
  ok((await g.missingIgnores(dir)).includes("__pycache__/"), "missing .gitignore entries reported");

  const repo = await g.init(dir);
  ok(repo.root.endsWith("gitselftest") && repo.gitDir.endsWith(".git"), `init → ${repo.root}`);
  await g.addIgnores(dir, await g.missingIgnores(dir));
  ok((await g.missingIgnores(dir)).length === 0, ".gitignore written with all entries");

  // identity: set locally so the test never depends on (or touches) the global config
  await g.setIdentity(repo.root, "Self Test", "selftest@example.invalid");
  const id = await g.identity(repo.root);
  ok(id.name === "Self Test" && id.email === "selftest@example.invalid", "identity set for this repo");

  let st = await g.status(repo.root);
  ok(st.oid === null && st.branch === "main", `unborn branch: ${st.branch}, no commits`);
  ok(st.untracked.some((f) => f.path === ".gitignore"), "untracked .gitignore listed");
  ok((await g.log(repo.root)).length === 0, "log on unborn branch is []");

  writeFileSync(`${dir}/a.py`, "print('a')\n");
  writeFileSync(`${dir}/with space.txt`, "x\n");
  mkdirSync(`${dir}/__pycache__`);
  writeFileSync(`${dir}/__pycache__/a.pyc`, "junk");
  await g.stage(repo.root, ["a.py", "with space.txt"]);
  st = await g.status(repo.root);
  ok(st.staged.map((f) => f.path + f.kind).sort().join() === "a.pyA,with space.txtA", "staged: a.py + 'with space.txt' as A");
  ok(!st.untracked.some((f) => f.path.includes("__pycache__")), "__pycache__ ignored");

  await g.unstage(repo.root, ["with space.txt"], false);
  st = await g.status(repo.root);
  ok(st.staged.length === 1 && st.untracked.some((f) => f.path === "with space.txt"), "unstage on unborn branch");

  await g.stageAll(repo.root);
  const nl = await g.commit(repo, "Initial commit\n\nBody line with 'quotes' and $dollar");
  void nl;
  const l1 = await g.log(repo.root);
  ok(l1.length === 1 && l1[0].subject === "Initial commit" && l1[0].refs.some((r) => r.includes("main")), `commit + log: ${JSON.stringify(l1[0])}`);
  const body = (await shellApi.capture(`git -C '${dir}' log -1 --format=%B`)).stdout;
  ok(body.includes("'quotes' and $dollar"), "commit message preserved verbatim (file, not shell)");

  // modify + diff + show
  writeFileSync(`${dir}/a.py`, "print('a')\nprint('b')\n");
  st = await g.status(repo.root);
  ok(st.unstaged.length === 1 && st.unstaged[0].kind === "M", "worktree modification detected");
  const d = await g.diffText(repo.root, "a.py", false);
  ok(d.includes("+print('b')"), "unstaged diff text");
  ok((await g.showFile(repo, "HEAD", "a.py")) === "print('a')\n", "show HEAD:a.py");
  ok((await g.showFile(repo, "HEAD", "nope.py")) === null, "show of missing file → null");
  await g.stage(repo.root, ["a.py"]);
  ok((await g.diffText(repo.root, "a.py", true)).includes("+print('b')"), "staged diff text");
  ok((await g.showFile(repo, "", "a.py"))?.includes("print('b')"), "show :a.py (index)");
  await g.unstage(repo.root, ["a.py"], true);
  st = await g.status(repo.root);
  ok(st.staged.length === 0 && st.unstaged.length === 1, "unstage with HEAD (restore --staged)");

  // large file goes through the temp-file path
  const big = Array.from({ length: 5000 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n") + "\n";
  writeFileSync(`${dir}/big.txt`, big);
  await g.stage(repo.root, ["big.txt"]);
  ok((await g.showFile(repo, "", "big.txt")) === big, `show of ${big.length} B file is complete`);

  // rename
  await g.commit(repo, "Add big");
  await shellApi.capture(`git -C '${dir}' mv big.txt renamed.txt`);
  st = await g.status(repo.root);
  const ren = st.staged.find((f) => f.kind === "R");
  ok(ren?.path === "renamed.txt" && ren.orig === "big.txt", `rename parsed: ${JSON.stringify(ren)}`);
  await g.commit(repo, "Rename");

  // discard: tracked and untracked
  writeFileSync(`${dir}/new.txt`, "tmp\n");
  st = await g.status(repo.root);
  await g.discard(repo.root, st.unstaged.find((f) => f.path === "a.py")!);
  await g.discard(repo.root, st.untracked.find((f) => f.path === "new.txt")!);
  st = await g.status(repo.root);
  ok(readFileSync(`${dir}/a.py`, "utf8") === "print('a')\n" && !existsSync(`${dir}/new.txt`), "discard restores tracked, cleans untracked");

  // stash
  writeFileSync(`${dir}/a.py`, "changed\n");
  await g.stashSave(repo.root);
  st = await g.status(repo.root);
  ok(st.stashes === 1 && st.unstaged.length === 0, "stash save");
  await g.stashPop(repo.root);
  st = await g.status(repo.root);
  ok(st.stashes === 0 && st.unstaged.length === 1, "stash pop");

  // branches
  ok(await g.validBranchName(repo.root, "feature/x"), "valid branch name");
  ok(!(await g.validBranchName(repo.root, "bad..name")), "invalid branch name rejected");
  await g.createBranch(repo.root, "feature/x");
  let bs = await g.branches(repo.root);
  ok(bs.find((b) => b.current)?.name === "feature/x" && bs.some((b) => b.name === "main"), "create + list branches");
  await g.switchBranch(repo.root, { name: "main", remote: false });
  bs = await g.branches(repo.root);
  ok(bs.find((b) => b.current)?.name === "main", "switch branch (changes carried)");

  // remote round trip with a local bare repo: push sets upstream, ahead/behind, pull
  const bare = `${dir}-remote.git`;
  rmSync(bare, { recursive: true, force: true });
  await shellApi.capture(`git init -q --bare '${bare}'`);
  try {
    await g.push(repo.root, await g.status(repo.root));
    ok(false, "push without remote should fail");
  } catch (e) {
    ok(/No remote/.test(g.explain(e)), "push without remote → clear error");
  }
  await g.addRemote(repo.root, bare);
  await g.stageAll(repo.root);
  await g.commit(repo, "Local change");
  await g.push(repo.root, await g.status(repo.root));
  st = await g.status(repo.root);
  ok(st.upstream === "origin/main" && st.ahead === 0 && st.behind === 0, "first push sets upstream");
  // second clone pushes a commit → we are behind → pull
  const other = `${dir}-other`;
  rmSync(other, { recursive: true, force: true });
  await shellApi.capture(`git clone -q '${bare}' '${other}' && cd '${other}' && git -c user.name=O -c user.email=o@x.invalid commit -q --allow-empty -m remote && git push -q`);
  await g.fetchAll(repo.root);
  st = await g.status(repo.root);
  ok(st.behind === 1, `behind after fetch: ${st.behind}`);
  await g.pull(repo.root);
  st = await g.status(repo.root);
  ok(st.behind === 0 && (await g.log(repo.root))[0].subject === "remote", "pull fast-forwards");

  // conflict
  await shellApi.capture(`cd '${other}' && git pull -q && echo theirs > a.py && git -c user.name=O -c user.email=o@x.invalid commit -qam theirs && git push -q`);
  writeFileSync(`${dir}/a.py`, "ours\n");
  await g.stageAll(repo.root);
  await g.commit(repo, "ours");
  try {
    await g.pull(repo.root);
  } catch {
    /* conflict expected */
  }
  st = await g.status(repo.root);
  ok(st.conflicted.length === 1 && st.conflicted[0].path === "a.py", "merge conflict listed");

  try {
    await g.commit(repo, "");
  } catch (e) {
    ok(g.explain(e).length > 0, `error surfaced: ${g.explain(e).split("\n")[0]}`);
  }

  console.log(fails ? `\n${fails} FAILED` : "\nall passed");
  process.exit(fails ? 1 : 0);
}

main().catch((e) => {
  console.error("crashed:", e);
  process.exit(1);
});
