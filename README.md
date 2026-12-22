# dsh-multi-repo-git-bar

A read-only DSH Web plugin with one view: a **Git 仓库** section in the
Session panel (the right-side 环境 panel), listing each repository under the
current workspace with its branch and `+added −deleted` totals.

- Discovers every Git repository directly under the Session's workspace directory.
  If the workspace itself is a Git checkout, it shows that checkout instead.
- Shows each repository's checked-out branch and its uncommitted line totals
  (tracked changes against `HEAD`, including staged changes, plus untracked text files).
- Clean repositories still show `+0 −0`.
- Read-only: it runs `git symbolic-ref`, `git rev-parse`, `git diff --numstat`,
  `git ls-files --others` and reads untracked text files. It never stages, commits,
  checks out, pushes or changes any repository.
- Refreshes on panel open, window focus / visibility, Session change, and when the
  Agent's running state changes (for example when a turn finishes). A 30-second
  fallback poll runs only while the panel is open and the window is visible, so edits
  made outside DSH still show up; closing the panel stops it.
  Identical snapshots do not re-render.
- Repositories are read in parallel. Untracked files are counted accurately with a
  streaming line count, no size cap, and cached per file until its size or mtime changes.

## Install

```
dsh plugin --profile desktop add link:/Users/duoyun/work/idea/extensions/dsh-extensions/dsh-multi-repo-git-bar
```

Or use DSH **Plugins → Add plugin** with the absolute path to this directory.
