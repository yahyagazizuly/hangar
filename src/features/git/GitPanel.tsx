import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import * as g from "./git";
import type { Branch, Commit, FileChange, Repo, Status } from "./git";
import {
  IconAdd,
  IconArrowDown,
  IconArrowUp,
  IconBranch,
  IconCaret,
  IconDiff,
  IconDiscard,
  IconOpenFile,
  IconRemove,
  IconSparkle,
  IconStash,
  IconSync,
  IconUnstash,
} from "./icons";
import "./git.css";

export type GitPanelProps = {
  workspace: string;
  /** Absolute path; staged = index vs HEAD, otherwise working tree vs index. */
  onOpenDiff: (path: string, staged: boolean) => void;
  /** Absolute path. */
  onOpenFile: (path: string) => void;
  flash: (text: string, err?: boolean) => void;
  onAskClaude: (prompt: string) => void;
  /** Bump to force a refresh (e.g. after a file was saved). */
  refreshToken?: number;
};

type Phase = "loading" | "nogit" | "norepo" | "repo";
type Confirm = { text: ReactNode; label: string; run: () => Promise<void> };

const POLL_MS = 5000;

const CLAUDE_COMMIT_PROMPT =
  "Look at the staged changes in this repository (`git diff --staged`; if nothing is staged, use `git status` and `git diff`) " +
  "and propose a commit message: an imperative summary line of at most 72 characters, then a blank line and a short body " +
  "explaining what changed and why (skip the body for trivial changes). Do NOT stage, commit or push anything — only print " +
  "the proposed message in a code block so I can paste it into Hangar's commit box.";

const split = (p: string) => {
  const clean = p.replace(/\/$/, "");
  const i = clean.lastIndexOf("/");
  return { name: clean.slice(i + 1) + (p.endsWith("/") ? "/" : ""), dir: i > 0 ? clean.slice(0, i) : "" };
};

/** Sidebar: Source Control (git) — branch & sync, commit box, staged / changes / untracked / conflicts, history. */
export function GitPanel({ workspace, onOpenDiff, onOpenFile, flash, onAskClaude, refreshToken }: GitPanelProps) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [repo, setRepo] = useState<Repo | null>(null);
  const [st, setSt] = useState<Status | null>(null);
  const [ident, setIdent] = useState<{ name: string; email: string } | null>(null);
  const [remotes, setRemotes] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [msg, setMsg] = useState("");
  const [open, setOpen] = useState({ conflicts: true, staged: true, changes: true, untracked: true, history: false });
  const [history, setHistory] = useState<Commit[] | null>(null);
  const [branchMenu, setBranchMenu] = useState<Branch[] | null>(null);
  const [newBranch, setNewBranch] = useState("");
  const [remoteForm, setRemoteForm] = useState(false);
  const [remoteUrl, setRemoteUrl] = useState("");
  const [ignoreMissing, setIgnoreMissing] = useState<string[]>([]);
  const [withIgnore, setWithIgnore] = useState(true);
  const [idForm, setIdForm] = useState({ name: "", email: "" });

  const inflight = useRef(false);
  const repoRef = useRef<Repo | null>(null);
  repoRef.current = repo;

  // ---- discovery: git installed? repo? identity?
  const discover = useCallback(async () => {
    setError(null);
    if (!(await g.gitVersion())) return setPhase("nogit");
    const r = await g.findRepo(workspace);
    setRepo(r);
    if (!r) {
      setIgnoreMissing(await g.missingIgnores(workspace).catch(() => []));
      return setPhase("norepo");
    }
    const [s, id, rs] = await Promise.all([g.status(r.root), g.identity(r.root), g.remotes(r.root)]);
    setSt(s);
    setIdent(id);
    setIdForm(id);
    setRemotes(rs);
    setPhase("repo");
  }, [workspace]);

  useEffect(() => {
    setPhase("loading");
    setHistory(null);
    setBranchMenu(null);
    setConfirm(null);
    void discover().catch((e) => {
      setError(g.explain(e));
      setPhase("norepo");
    });
  }, [discover]);

  /** Cheap refresh: one `git status` call. Skipped while another refresh or an operation runs. */
  const refresh = useCallback(async () => {
    const r = repoRef.current;
    if (!r || inflight.current) return;
    inflight.current = true;
    try {
      const s = await g.status(r.root);
      setSt((old) => {
        if (old && old.oid !== s.oid) setHistory((h) => (h ? null : h)); // HEAD moved: reload history lazily
        return s;
      });
    } catch {
      // repo deleted / moved under us — rediscover
      void discover();
    } finally {
      inflight.current = false;
    }
  }, [discover]);

  useEffect(() => {
    if (refreshToken) void refresh();
  }, [refreshToken, refresh]);

  // Auto-refresh on window focus and every 5 s while the window is visible.
  useEffect(() => {
    if (phase !== "repo") return;
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    const t = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, POLL_MS);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.clearInterval(t);
    };
  }, [phase, refresh]);

  // History is loaded only while the section is open.
  useEffect(() => {
    if (phase !== "repo" || !open.history || history || !repo) return;
    g.log(repo.root, 50).then(setHistory, (e) => setError(g.explain(e)));
  }, [phase, open.history, history, repo]);

  /** Run a git operation with a busy label; errors are shown both as a toast and inline. */
  const op = async (label: string, fn: () => Promise<unknown>, done?: string) => {
    if (busy) return;
    setBusy(label);
    setError(null);
    try {
      await fn();
      if (done) flash(done);
    } catch (e) {
      const m = g.explain(e);
      setError(m);
      flash(m.split("\n")[0], true);
    } finally {
      setBusy(null);
      inflight.current = false;
      await refresh();
    }
  };

  // ------------------------------------------------------------------ not ready states

  const head = (extra?: ReactNode) => (
    <div className="side-head">
      <span>Source control</span>
      <span className="grow" />
      {extra}
      <button className="tb-btn" title="Refresh" onClick={() => void (phase === "repo" ? refresh() : discover())}>
        <IconSync size={13} />
      </button>
    </div>
  );

  if (phase === "loading")
    return (
      <>
        {head()}
        <div className="side-scroll">
          <div className="note" style={{ paddingTop: 10 }}>Reading repository…</div>
        </div>
      </>
    );

  if (phase === "nogit")
    return (
      <>
        {head()}
        <div className="side-scroll">
          <div className="section-title">Git is not installed</div>
          <div className="note">
            Hangar uses the <b>git</b> command. On macOS install Apple's Command Line Tools by running <code>xcode-select --install</code> in a
            terminal, then press refresh.
          </div>
        </div>
      </>
    );

  if (phase === "norepo" || !repo || !st) {
    const initRepo = () =>
      op("init", async () => {
        await g.init(workspace);
        if (withIgnore) await g.addIgnores(workspace, ignoreMissing);
        await discover();
      }, "Repository initialised");
    return (
      <>
        {head()}
        <div className="side-scroll">
          <div className="section-title">No repository</div>
          <div className="note">
            This project folder is not under version control yet. A git repository keeps the history of every change and lets the team share the
            code (e.g. through GitHub).
          </div>
          {ignoreMissing.length > 0 && (
            <label className="note" style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
              <input type="checkbox" checked={withIgnore} onChange={(e) => setWithIgnore(e.target.checked)} style={{ marginTop: 2 }} />
              <span>
                Also add a <b>.gitignore</b> for Python caches, virtualenvs and SITL by-products ({ignoreMissing.length} entries).
              </span>
            </label>
          )}
          <button className="btn primary block" disabled={!!busy} onClick={() => void initRepo()}>
            {busy ? "Initialising…" : "Initialize repository"}
          </button>
          {error && <div className="gp-err">{error}</div>}
        </div>
      </>
    );
  }

  // ------------------------------------------------------------------ repo

  const root = repo.root;
  const abs = (p: string) => `${root}/${p.replace(/\/$/, "")}`;
  const hasCommits = st.oid !== null;
  const needIdentity = !!ident && (!ident.name || !ident.email);
  const changeCount = st.unstaged.length + st.untracked.length;

  const doCommit = () => {
    const message = msg.trim();
    if (!message) return flash("Write a commit message first.", true);
    if (needIdentity) return flash("Set your name and email first.", true);
    if (st.conflicted.length) return flash("Resolve the conflicts and stage the files first.", true);
    const all = st.staged.length === 0;
    if (all && changeCount === 0) return flash("Nothing to commit.", true);
    void op(
      "commit",
      async () => {
        if (all) await g.stageAll(root);
        await g.commit(repo, message);
        setMsg("");
        setHistory(null);
      },
      all ? "Committed all changes" : `Committed ${st.staged.length} file${st.staged.length === 1 ? "" : "s"}`,
    );
  };

  const askDiscard = (f: FileChange) => {
    const untracked = f.kind === "?";
    setConfirm({
      text: untracked ? (
        <>
          Delete untracked <b>{f.path}</b>? It is not in git, so it cannot be recovered.
        </>
      ) : (
        <>
          Discard changes in <b>{f.path}</b>? Your edits since the last stage/commit are lost.
        </>
      ),
      label: untracked ? "Delete" : "Discard",
      run: () => g.discard(root, f),
    });
  };

  const sync = async (kind: "pull" | "push" | "fetch") => {
    if (kind === "push" && !remotes.length) return setRemoteForm(true);
    await op(
      kind,
      async () => {
        if (kind === "fetch") await g.fetchAll(root);
        else if (kind === "pull") await g.pull(root);
        else await g.push(root, st);
      },
      kind === "pull" ? "Pulled" : kind === "push" ? "Pushed" : "Fetched",
    );
    if (kind === "pull") setHistory(null);
  };

  const openBranches = async () => {
    if (branchMenu) return setBranchMenu(null);
    try {
      setBranchMenu(await g.branches(root));
    } catch (e) {
      flash(g.explain(e), true);
    }
  };

  const createBranch = async () => {
    const name = newBranch.trim();
    if (!(await g.validBranchName(root, name))) return flash(`"${name}" is not a valid branch name.`, true);
    await op("branch", () => g.createBranch(root, name), `Switched to new branch ${name}`);
    setNewBranch("");
    setBranchMenu(null);
    setHistory(null);
  };

  const rowActions = (f: FileChange, list: "staged" | "changes" | "untracked" | "conflicts") => {
    const isDir = f.path.endsWith("/");
    const stop = (fn: () => void) => (e: MouseEvent) => {
      e.stopPropagation();
      fn();
    };
    return (
      <span className="gp-acts">
        {!isDir && f.kind !== "D" && (
          <button className="gp-icon" title="Open file" onClick={stop(() => onOpenFile(abs(f.path)))}>
            <IconOpenFile size={13} />
          </button>
        )}
        {(list === "staged" || list === "changes") && (
          <button className="gp-icon" title="Open diff" onClick={stop(() => onOpenDiff(abs(f.path), list === "staged"))}>
            <IconDiff size={13} />
          </button>
        )}
        {(list === "changes" || list === "untracked") && (
          <button className="gp-icon" title={f.kind === "?" ? "Delete file…" : "Discard changes…"} onClick={stop(() => askDiscard(f))}>
            <IconDiscard size={13} />
          </button>
        )}
        {list === "staged" ? (
          <button
            className="gp-icon"
            title="Unstage"
            onClick={stop(() => void op("unstage", () => g.unstage(root, f.orig ? [f.path, f.orig] : [f.path], hasCommits)))}
          >
            <IconRemove size={13} />
          </button>
        ) : (
          <button
            className="gp-icon"
            title={list === "conflicts" ? "Mark as resolved (stage)" : "Stage"}
            onClick={stop(() => void op("stage", () => g.stage(root, [f.path])))}
          >
            <IconAdd size={13} />
          </button>
        )}
      </span>
    );
  };

  const MAX_ROWS = 300;
  const fileList = (files: FileChange[], list: "staged" | "changes" | "untracked" | "conflicts") => (
    <>
      {files.slice(0, MAX_ROWS).map((f) => {
        const { name, dir } = split(f.path);
        const click = () => {
          if (list === "staged" || list === "changes") onOpenDiff(abs(f.path), list === "staged");
          else if (!f.path.endsWith("/")) onOpenFile(abs(f.path));
        };
        return (
          <div key={list + f.path} className="gp-row" onClick={click} title={f.orig ? `${f.orig} → ${f.path}` : f.path}>
            <span className={`nm ${f.kind}`}>{name}</span>
            <span className="dir">{f.orig ? `← ${split(f.orig).name}` : dir}</span>
            {rowActions(f, list)}
            <span className={`gp-k ${f.kind}`}>{f.kind === "?" ? "U" : f.kind === "U" ? "!" : f.kind}</span>
          </div>
        );
      })}
      {files.length > MAX_ROWS && <div className="gp-more">…and {files.length - MAX_ROWS} more (add a .gitignore?)</div>}
    </>
  );

  const section = (key: keyof typeof open, title: string, files: FileChange[], list: "staged" | "changes" | "untracked" | "conflicts", acts?: ReactNode) =>
    files.length > 0 && (
      <>
        <div className="gp-sec" role="button" onClick={() => setOpen((o) => ({ ...o, [key]: !o[key] }))}>
          <IconCaret open={open[key]} size={12} />
          {title}
          <span className="n">{files.length}</span>
          <span className="grow" />
          {acts && (
            <span className="gp-acts" onClick={(e) => e.stopPropagation()}>
              {acts}
            </span>
          )}
        </div>
        {open[key] && fileList(files, list)}
      </>
    );

  const clean = !st.staged.length && !changeCount && !st.conflicted.length;
  const commitLabel = busy === "commit" ? "Committing…" : st.staged.length || !changeCount ? "Commit" : "Commit all";

  return (
    <>
      {head(
        <>
          <button className="tb-btn" title="Stash all changes (incl. untracked)" disabled={!!busy || clean} onClick={() => void op("stash", () => g.stashSave(root), "Changes stashed")}>
            <IconStash size={13} />
          </button>
          <button
            className="tb-btn"
            title={st.stashes ? `Pop the latest stash (${st.stashes} saved)` : "No stashes"}
            disabled={!!busy || !st.stashes}
            onClick={() => void op("pop", () => g.stashPop(root), "Stash applied")}
          >
            <IconUnstash size={13} />
          </button>
        </>,
      )}
      <div className="side-scroll">
        {/* branch + sync */}
        <div className="gp-bar">
          <button className="gp-branch" title="Switch or create branch" onClick={() => void openBranches()}>
            <IconBranch size={14} />
            <span>{st.branch ?? `detached ${st.oid?.slice(0, 7) ?? ""}`}</span>
          </button>
          {!hasCommits && <span className="gp-dim">no commits yet</span>}
          {st.upstream && (st.ahead > 0 || st.behind > 0) && (
            <span className="gp-ab" title={`${st.ahead} to push, ${st.behind} to pull (${st.upstream})`}>
              {st.behind > 0 && (
                <>
                  {st.behind}
                  <IconArrowDown size={11} />
                </>
              )}
              {st.ahead > 0 && (
                <>
                  {st.ahead}
                  <IconArrowUp size={11} />
                </>
              )}
            </span>
          )}
          <span className="grow" />
          <button className="gp-icon" title="Fetch from remote" disabled={!!busy || !remotes.length} onClick={() => void sync("fetch")}>
            <IconSync size={13} />
          </button>
          <button className="gp-icon" title={st.upstream ? `Pull from ${st.upstream}` : "No upstream branch to pull from"} disabled={!!busy || !st.upstream} onClick={() => void sync("pull")}>
            <IconArrowDown size={14} />
          </button>
          <button
            className="gp-icon"
            title={!remotes.length ? "Add a remote to push" : st.upstream ? `Push to ${st.upstream}` : "Publish branch"}
            disabled={!!busy || !hasCommits}
            onClick={() => void sync("push")}
          >
            <IconArrowUp size={14} />
          </button>
        </div>
        {busy && ["pull", "push", "fetch"].includes(busy) && <div className="note">{busy === "push" ? "Pushing…" : busy === "pull" ? "Pulling…" : "Fetching…"}</div>}
        {!remotes.length && !remoteForm && (
          <div className="note">
            Local only.{" "}
            <a href="#" onClick={(e) => (e.preventDefault(), setRemoteForm(true))} style={{ color: "var(--accent-fg)" }}>
              Add a remote…
            </a>
          </div>
        )}
        {remoteForm && (
          <div className="gp-form">
            <input
              className="gp-input"
              placeholder="https://github.com/team/drone.git"
              value={remoteUrl}
              autoFocus
              onChange={(e) => setRemoteUrl(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && setRemoteForm(false)}
            />
            <div className="btn-row" style={{ display: "flex", gap: 6 }}>
              <button
                className="btn primary"
                disabled={!remoteUrl.trim() || !!busy}
                onClick={() =>
                  void op("remote", async () => {
                    await g.addRemote(root, remoteUrl);
                    setRemotes(await g.remotes(root));
                    setRemoteForm(false);
                    setRemoteUrl("");
                  }, "Remote origin added — push to publish")
                }
              >
                Add origin
              </button>
              <button className="btn" onClick={() => setRemoteForm(false)}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {branchMenu && (
          <div className="gp-pop">
            <input
              className="gp-input"
              placeholder="New branch name, Enter to create"
              value={newBranch}
              autoFocus
              onChange={(e) => setNewBranch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && newBranch.trim()) void createBranch();
                if (e.key === "Escape") setBranchMenu(null);
              }}
            />
            <div className="gp-pop-list">
              {!branchMenu.length && <div className="gp-pop-h">No branches yet — make the first commit</div>}
              {[false, true].map((remote) => {
                const bs = branchMenu.filter((b) => b.remote === remote);
                return (
                  bs.length > 0 && (
                    <div key={String(remote)}>
                      <div className="gp-pop-h">{remote ? "Remote" : "Local"}</div>
                      {bs.map((b) => (
                        <button
                          key={b.name}
                          className={`gp-pop-item${b.current ? " on" : ""}`}
                          disabled={b.current || !!busy}
                          onClick={() => {
                            setBranchMenu(null);
                            setHistory(null);
                            void op("switch", () => g.switchBranch(root, b), `Switched to ${b.remote ? b.name.replace(/^[^/]+\//, "") : b.name}`);
                          }}
                        >
                          <IconBranch size={12} />
                          <span className="nm">{b.name}</span>
                          <span className="gp-dim">{b.current ? "current" : b.when}</span>
                        </button>
                      ))}
                    </div>
                  )
                );
              })}
            </div>
          </div>
        )}

        {/* identity */}
        {needIdentity && (
          <>
            <div className="section-title">Who is committing?</div>
            <div className="note">Git records an author on every commit. This is saved for this repository only.</div>
            <div className="gp-form">
              <input className="gp-input" placeholder="Your name" value={idForm.name} onChange={(e) => setIdForm({ ...idForm, name: e.target.value })} />
              <input className="gp-input" placeholder="Email (as on GitHub)" value={idForm.email} onChange={(e) => setIdForm({ ...idForm, email: e.target.value })} />
              <button
                className="btn primary"
                disabled={!idForm.name.trim() || !/.+@.+/.test(idForm.email) || !!busy}
                onClick={() =>
                  void op("identity", async () => {
                    await g.setIdentity(root, idForm.name, idForm.email);
                    setIdent(await g.identity(root));
                  }, "Identity saved for this repository")
                }
              >
                Save
              </button>
            </div>
          </>
        )}

        {/* commit box */}
        <div className="gp-commit">
          <textarea
            className="gp-msg"
            placeholder={`Message (⌘↵ to commit on "${st.branch ?? "HEAD"}")`}
            value={msg}
            spellCheck
            onChange={(e) => setMsg(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                doCommit();
              }
            }}
          />
          <div className="gp-commit-row">
            <button
              className="btn primary"
              disabled={!!busy || !msg.trim() || (clean && hasCommits) || st.conflicted.length > 0}
              onClick={doCommit}
              title={st.staged.length ? "Commit the staged changes (⌘↵)" : "Stage everything and commit (⌘↵)"}
            >
              {commitLabel}
            </button>
            <button className="btn" title="Generate message with Claude" disabled={clean} onClick={() => onAskClaude(CLAUDE_COMMIT_PROMPT)}>
              <IconSparkle size={14} />
            </button>
          </div>
        </div>

        {confirm && (
          <div className="gp-confirm">
            {confirm.text}
            <div className="row">
              <button className="btn" onClick={() => setConfirm(null)} autoFocus>
                Cancel
              </button>
              <button
                className="btn danger"
                onClick={() => {
                  const c = confirm;
                  setConfirm(null);
                  void op("discard", c.run, `${c.label === "Delete" ? "Deleted" : "Discarded"}`);
                }}
              >
                {confirm.label}
              </button>
            </div>
          </div>
        )}
        {error && (
          <div className="gp-err" onClick={() => setError(null)} title="Click to dismiss">
            {error}
          </div>
        )}

        {st.conflicted.length > 0 && (
          <div className="gp-hint">
            Merge conflicts: open each file, keep the right lines between the <code>&lt;&lt;&lt;&lt;&lt;&lt;&lt;</code> / <code>&gt;&gt;&gt;&gt;&gt;&gt;&gt;</code> markers, then
            stage it (+) and commit.
          </div>
        )}
        {section("conflicts", "Merge conflicts", st.conflicted, "conflicts")}
        {section(
          "staged",
          "Staged changes",
          st.staged,
          "staged",
          <button className="gp-icon" title="Unstage all" disabled={!!busy} onClick={() => void op("unstage", () => g.unstageAll(root, hasCommits))}>
            <IconRemove size={13} />
          </button>,
        )}
        {section(
          "changes",
          "Changes",
          st.unstaged,
          "changes",
          <button className="gp-icon" title="Stage all changes" disabled={!!busy} onClick={() => void op("stage", () => g.stage(root, st.unstaged.map((f) => f.path)))}>
            <IconAdd size={13} />
          </button>,
        )}
        {section(
          "untracked",
          "Untracked",
          st.untracked,
          "untracked",
          <button className="gp-icon" title="Stage all untracked" disabled={!!busy} onClick={() => void op("stage", () => g.stage(root, st.untracked.map((f) => f.path)))}>
            <IconAdd size={13} />
          </button>,
        )}
        {clean && <div className="note" style={{ paddingTop: 6 }}>{hasCommits ? "No changes — working tree is clean." : "Create or add files, then make the first commit."}</div>}

        {/* history */}
        {hasCommits && (
          <>
            <div className="gp-sec" role="button" onClick={() => setOpen((o) => ({ ...o, history: !o.history }))} style={{ marginTop: 6 }}>
              <IconCaret open={open.history} size={12} />
              History
            </div>
            {open.history && !history && <div className="gp-more">Loading…</div>}
            {open.history &&
              history?.map((c) => (
                <div
                  key={c.hash}
                  className="gp-commit-item"
                  title={`${c.hash}\nClick to copy the hash`}
                  onClick={() => void navigator.clipboard?.writeText(c.hash).then(() => flash(`Copied ${c.short}`), () => undefined)}
                >
                  <div className="s">{c.subject}</div>
                  <div className="m">
                    <span className="h">{c.short}</span>
                    {c.refs.map((r) => (
                      <span key={r} className="gp-ref">
                        {r.replace(/^HEAD -> /, "")}
                      </span>
                    ))}
                    <span>{c.author}</span>
                    <span>{c.when}</span>
                  </div>
                </div>
              ))}
            {open.history && history?.length === 50 && <div className="gp-more">Showing the last 50 commits.</div>}
          </>
        )}
      </div>
    </>
  );
}

export default GitPanel;
