// Git for the Source Control panel: thin wrappers over `git -C <root> …` run through shellApi.capture.
// Everything here is plain data in / data out so it can be exercised headlessly (see selftest.ts).
// Every path and user string goes through `sh()`; nothing is ever interpolated raw into the shell.

import { fsApi, sh, shellApi, type Captured } from "../../core/ipc";

/** A repository as seen from the workspace (the workspace may be a sub-folder of it). */
export type Repo = { root: string; gitDir: string };

export type FileKind = "M" | "A" | "D" | "R" | "C" | "T" | "U" | "?";
export type FileChange = {
  /** Path relative to the repository root. */
  path: string;
  /** For renames/copies: the old path. */
  orig?: string;
  /** Status letter shown in the list (staged lists use X, worktree lists use Y). */
  kind: FileKind;
};

export type Status = {
  branch: string | null; // null = detached HEAD
  oid: string | null; // null = no commits yet
  upstream: string | null;
  ahead: number;
  behind: number;
  stashes: number;
  staged: FileChange[];
  unstaged: FileChange[];
  untracked: FileChange[];
  conflicted: FileChange[];
};

export type Commit = { hash: string; short: string; author: string; when: string; refs: string[]; subject: string };
export type Branch = { name: string; current: boolean; upstream: string; remote: boolean; when: string };
export type Result = { ok: boolean; out: string; err: string };

/** Thrown for git failures; `message` is the trimmed stderr (what the user needs to see). */
export class GitError extends Error {}

// Network ops must never wait for a password prompt that nobody can see: fail fast instead.
const NO_PROMPT = `GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="\${GIT_SSH_COMMAND:-ssh -o BatchMode=yes -o ConnectTimeout=15}" `;
// Polling status must not take index.lock (would collide with the user's own git in a terminal).
const NO_LOCKS = "GIT_OPTIONAL_LOCKS=0 ";

const git = (root: string, args: string) => `git -C ${sh(root)} ${args}`;

const msgOf = (r: Captured) =>
  (r.timed_out ? "Timed out. " : "") + ((r.stderr || r.stdout).trim().replace(/^(error|fatal): /gm, "") || `git exited with code ${r.code}`);

async function run(cmd: string, timeoutMs = 15000): Promise<Result> {
  const r = await shellApi.capture(cmd, null, timeoutMs);
  return { ok: r.code === 0 && !r.timed_out, out: r.stdout, err: r.code === 0 && !r.timed_out ? r.stderr : msgOf(r) };
}
async function must(cmd: string, timeoutMs = 15000): Promise<string> {
  const r = await run(cmd, timeoutMs);
  if (!r.ok) throw new GitError(r.err);
  return r.out;
}

// ------------------------------------------------------------------ setup / discovery

/** null when git cannot run (not installed, or Apple's stub without Command Line Tools). */
export async function gitVersion(): Promise<string | null> {
  const r = await run("git --version 2>&1", 10000);
  const m = r.out.match(/git version (\S+)/);
  return r.ok && m ? m[1] : null;
}

/** The repository containing `workspace`, or null if it is not inside one. */
export async function findRepo(workspace: string): Promise<Repo | null> {
  const r = await run(git(workspace, "rev-parse --show-toplevel --absolute-git-dir"));
  if (!r.ok) return null;
  const [root, gitDir] = r.out.trim().split("\n");
  return root && gitDir ? { root, gitDir } : null;
}
export const isRepo = async (workspace: string) => (await findRepo(workspace)) !== null;

export async function init(workspace: string): Promise<Repo> {
  // -b needs git ≥ 2.28; fall back to the default branch name on older gits.
  const r = await run(git(workspace, "init -q -b main"));
  if (!r.ok) await must(git(workspace, "init -q"));
  const repo = await findRepo(workspace);
  if (!repo) throw new GitError("git init succeeded but the repository was not found");
  return repo;
}

/** What a drone project should not version: caches, venvs, SITL by-products. */
export const RECOMMENDED_IGNORES = [
  ".DS_Store",
  "__pycache__/",
  "*.pyc",
  ".venv/",
  "venv/",
  "node_modules/",
  ".env",
  "# ArduPilot SITL by-products",
  "eeprom.bin",
  "*.tlog",
  "*.tlog.raw",
  "logs/*.BIN",
  "terrain/",
];

/** Recommended .gitignore lines the workspace's .gitignore is missing (all of them if there is none). */
export async function missingIgnores(workspace: string): Promise<string[]> {
  const p = `${workspace}/.gitignore`;
  const have = (await fsApi.exists(p).catch(() => false)) ? await fsApi.read(p).catch(() => "") : "";
  const lines = new Set(have.split("\n").map((l) => l.trim()));
  return RECOMMENDED_IGNORES.filter((l) => !l.startsWith("#") && !lines.has(l));
}
export async function addIgnores(workspace: string, entries: string[]) {
  if (!entries.length) return;
  const p = `${workspace}/.gitignore`;
  const have = (await fsApi.exists(p).catch(() => false)) ? await fsApi.read(p) : "";
  const block = (have ? "\n# Added by Hangar\n" : "# Python / Hangar\n") + entries.join("\n") + "\n";
  await fsApi.write(p, (have && !have.endsWith("\n") ? have + "\n" : have) + block);
}

// ------------------------------------------------------------------ identity

export async function identity(root: string): Promise<{ name: string; email: string }> {
  const [n, e] = await Promise.all([run(git(root, "config user.name")), run(git(root, "config user.email"))]);
  return { name: n.out.trim(), email: e.out.trim() };
}
/** Set user.name / user.email for this repository only (not --global). */
export async function setIdentity(root: string, name: string, email: string) {
  await must(git(root, `config user.name ${sh(name.trim())}`));
  await must(git(root, `config user.email ${sh(email.trim())}`));
}

// ------------------------------------------------------------------ status

/** Parse `git status --porcelain=v2 --branch --show-stash -z`. Exported for tests. */
export function parseStatus(raw: string): Status {
  const s: Status = { branch: null, oid: null, upstream: null, ahead: 0, behind: 0, stashes: 0, staged: [], unstaged: [], untracked: [], conflicted: [] };
  const recs = raw.split("\0");
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i];
    if (!rec) continue;
    if (rec.startsWith("# ")) {
      const [key, ...rest] = rec.slice(2).split(" ");
      const val = rest.join(" ");
      if (key === "branch.oid") s.oid = val === "(initial)" ? null : val;
      else if (key === "branch.head") s.branch = val === "(detached)" ? null : val;
      else if (key === "branch.upstream") s.upstream = val;
      else if (key === "branch.ab") {
        const m = val.match(/\+(\d+) -(\d+)/);
        if (m) [s.ahead, s.behind] = [+m[1], +m[2]];
      } else if (key === "stash") s.stashes = +val || 0;
      continue;
    }
    const type = rec[0];
    if (type === "?") {
      s.untracked.push({ path: rec.slice(2), kind: "?" });
    } else if (type === "1" || type === "2") {
      // 1 XY sub mH mI mW hH hI path   |   2 XY sub mH mI mW hH hI Xscore path \0 origPath
      const nFields = type === "1" ? 8 : 9;
      const parts = rec.split(" ");
      const xy = parts[1];
      const path = parts.slice(nFields).join(" ");
      const orig = type === "2" ? recs[++i] : undefined;
      const x = xy[0] as FileKind | ".";
      const y = xy[1] as FileKind | ".";
      if (x !== ".") s.staged.push({ path, orig, kind: x });
      if (y !== ".") s.unstaged.push({ path, kind: y });
    } else if (type === "u") {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      s.conflicted.push({ path: rec.split(" ").slice(10).join(" "), kind: "U" });
    }
  }
  return s;
}

export async function status(root: string): Promise<Status> {
  const out = await must(NO_LOCKS + git(root, "status --porcelain=v2 --branch --show-stash -z"));
  return parseStatus(out);
}

// ------------------------------------------------------------------ contents & diffs

/** Unified diff text for one file (`staged` = index vs HEAD, else working tree vs index). */
export async function diffText(root: string, path: string, staged: boolean): Promise<string> {
  return must(git(root, `--no-pager diff --no-color --no-ext-diff ${staged ? "--staged " : ""}-- ${sh(path)}`), 20000);
}

/**
 * File content at a revision: rev "HEAD" (or any commit) → `git show HEAD:path`; rev "" → the index (`:path`).
 * Returns null when the file does not exist there (new file, unborn branch). run_capture keeps only the last 64 KB
 * of stdout, so large files are redirected into .git and read back with fsApi.
 */
export async function showFile(repo: Repo, rev: string, path: string): Promise<string | null> {
  const spec = sh(`${rev}:${path}`);
  const r = await run(git(repo.root, `show ${spec}`), 20000);
  if (!r.ok) return null;
  if (r.out.length < 60000) return r.out;
  const tmp = `${repo.gitDir}/HANGAR_SHOW_${Math.random().toString(36).slice(2, 8)}`;
  await must(`${git(repo.root, `show ${spec}`)} > ${sh(tmp)}`, 20000);
  try {
    return await fsApi.read(tmp);
  } finally {
    await run(`rm -f ${sh(tmp)}`);
  }
}

// ------------------------------------------------------------------ index

export const stage = (root: string, paths: string[]) => must(git(root, `add -A -- ${paths.map(sh).join(" ")}`)).then(() => undefined);
export const stageAll = (root: string) => must(git(root, "add -A")).then(() => undefined);

/** Unstage paths; on an unborn branch there is no HEAD to restore from, so drop them from the index instead. */
export async function unstage(root: string, paths: string[], hasCommits: boolean) {
  const ps = paths.map(sh).join(" ");
  await must(git(root, hasCommits ? `restore --staged -- ${ps}` : `rm -r -q --cached -- ${ps}`));
}
export async function unstageAll(root: string, hasCommits: boolean) {
  await must(git(root, hasCommits ? "reset -q" : "rm -r -q --cached --ignore-unmatch -- ."));
}

/**
 * Throw away working-tree changes. Irreversible — the UI must ask first.
 * Tracked files are restored from the index; untracked ones are deleted with `git clean`.
 */
export async function discard(root: string, change: FileChange) {
  if (change.kind === "?") await must(git(root, `clean -f -d -q -- ${sh(change.path)}`));
  else await must(git(root, `restore --worktree -- ${sh(change.path)}`));
}

// ------------------------------------------------------------------ commit / history

/** Commit what is staged. The message goes through a file in .git (capture has no stdin). */
export async function commit(repo: Repo, message: string, opts: { amend?: boolean } = {}): Promise<string> {
  const file = `${repo.gitDir}/HANGAR_COMMIT_MSG`;
  await fsApi.write(file, message.trim() + "\n");
  // Hooks (pre-commit, lint) may run here — give them time.
  const out = await must(git(repo.root, `commit -q ${opts.amend ? "--amend " : ""}-F ${sh(file)}`), 60000);
  return out.trim();
}

const US = "\x1f";
const RS = "\x1e";
/** Last `n` commits of HEAD; [] when there are no commits yet. */
export async function log(root: string, n = 50): Promise<Commit[]> {
  const r = await run(git(root, `--no-pager log -n ${n | 0} --format=${sh("%H%x1f%h%x1f%an%x1f%ar%x1f%D%x1f%s%x1e")}`));
  if (!r.ok) {
    if (/does not have any commits|bad default revision|unknown revision/i.test(r.err)) return [];
    throw new GitError(r.err);
  }
  return r.out
    .split(RS)
    .map((l) => l.replace(/^\n/, ""))
    .filter(Boolean)
    .map((l) => {
      const [hash, short, author, when, refs, subject] = l.split(US);
      return { hash, short, author, when, subject: subject ?? "", refs: refs ? refs.split(", ").filter(Boolean) : [] };
    });
}

// ------------------------------------------------------------------ branches

export async function branches(root: string): Promise<Branch[]> {
  const out = await must(
    git(root, `for-each-ref --sort=-committerdate --format=${sh("%(refname)%1f%(HEAD)%1f%(upstream:short)%1f%(committerdate:relative)")} refs/heads refs/remotes`),
  );
  return out
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [ref, head, upstream, when] = l.split(US);
      const remote = ref.startsWith("refs/remotes/");
      return { name: ref.replace(/^refs\/(heads|remotes)\//, ""), current: head === "*", upstream, remote, when };
    })
    .filter((b) => !(b.remote && b.name.endsWith("/HEAD")));
}

/** A branch name git will accept (checked by git itself, so the rules always match). */
export async function validBranchName(root: string, name: string) {
  return name.trim() !== "" && (await run(git(root, `check-ref-format --branch ${sh(name.trim())}`))).ok;
}
export const createBranch = (root: string, name: string) => must(git(root, `switch -q -c ${sh(name.trim())}`)).then(() => undefined);
/** Switch to a local branch, or to a remote one (`origin/x` → creates tracking branch `x`). */
export async function switchBranch(root: string, b: Pick<Branch, "name" | "remote">) {
  const name = b.remote ? b.name.replace(/^[^/]+\//, "") : b.name;
  await must(git(root, `switch -q ${b.remote ? "--track " + sh(b.name) + " -c " : ""}${sh(name)}`));
}

// ------------------------------------------------------------------ remotes

export async function remotes(root: string): Promise<string[]> {
  const r = await run(git(root, "remote"));
  return r.ok ? r.out.split("\n").filter(Boolean) : [];
}
export const addRemote = (root: string, url: string, name = "origin") => must(git(root, `remote add ${sh(name)} ${sh(url.trim())}`)).then(() => undefined);

const NET_MS = 60000;
export const fetchAll = (root: string) => must(NO_PROMPT + git(root, "fetch --prune --quiet"), NET_MS).then(() => undefined);

export async function pull(root: string): Promise<string> {
  // Without pull.rebase configured, modern git refuses divergent pulls; merge is the student-friendly default.
  const cfg = await run(git(root, "config --get pull.rebase"));
  const r = await run(NO_PROMPT + git(root, `pull --no-edit ${cfg.ok ? "" : "--no-rebase "}`), NET_MS);
  if (!r.ok) throw new GitError(r.err);
  return (r.out + r.err).trim();
}

/** Push the current branch; the first push of a branch sets its upstream on `origin` (or the only remote). */
export async function push(root: string, st: Pick<Status, "branch" | "upstream">): Promise<string> {
  if (!st.branch) throw new GitError("HEAD is detached — switch to a branch before pushing.");
  let args = "push";
  if (!st.upstream) {
    const rs = await remotes(root);
    if (!rs.length) throw new GitError("No remote configured. Add one (e.g. a GitHub repository URL) first.");
    args = `push -u ${sh(rs.includes("origin") ? "origin" : rs[0])} ${sh(st.branch)}`;
  }
  const r = await run(NO_PROMPT + git(root, args), NET_MS);
  if (!r.ok) throw new GitError(r.err);
  return (r.out + r.err).trim();
}

// ------------------------------------------------------------------ stash

export const stashSave = (root: string, message = "Hangar stash") =>
  must(git(root, `stash push -u -q -m ${sh(message)}`)).then(() => undefined);
export const stashPop = (root: string) => must(git(root, "stash pop -q")).then(() => undefined);

/** Make errors short and actionable for the toast. */
export function explain(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/Could not read from remote|Permission denied \(publickey\)|Host key verification failed/i.test(m))
    return "Cannot reach the remote: SSH key not set up or access denied. " + firstLine(m);
  if (/terminal prompts disabled|could not read Username|Authentication failed/i.test(m))
    return "The remote needs a login. Sign in once in a terminal (e.g. `gh auth login`) and try again.";
  if (/\[rejected\]|fetch first|non-fast-forward/i.test(m)) return "Push rejected: the remote has new commits. Pull first, then push.";
  if (/divergent branches/i.test(m)) return "Local and remote branches diverged. Pull with merge or rebase in a terminal.";
  if (/Please tell me who you are|empty ident/i.test(m)) return "Set your name and email for this repository first.";
  if (/nothing to commit|no changes added to commit/i.test(m)) return "Nothing staged to commit.";
  if (/would be overwritten/i.test(m)) return "Local changes would be overwritten. Commit or stash them first.";
  return m.length > 400 ? m.slice(0, 400) + "…" : m;
}
const firstLine = (s: string) => s.split("\n").find((l) => l.trim()) ?? "";
