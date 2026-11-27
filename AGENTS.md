# AGENTS.md

## Where work runs

Development runs in the local smolvm machine: `mise run vm:up`, then `m <task>`.
`smolvm machine exec` is a local VM, not a remote host. The Mac keeps the editor, jj/git and the
deploy; `mise run deploy*` is orchestrated from the Mac but the image builds in the local
`acta-build` smolvm, and the ssh part stays on the Mac. `stats:install`, `restore` and `map:*` stay
on the Mac and, where they use ssh, still need the explicit instruction below.

The machine mounts the repo read-write and `.git`/`.jj` read-only. `data/` and `tiles/` are shared
with the Mac; do not run a Mac-side service against the same `data/` while the machine is up.

## Local servers: the user's, not the agent's

The user runs `m dev` on 5174 (Vite) and 8080 (service). Never start, restart or kill it, and never
bind those ports. For a scratch service, use another port and `ACTA_DATA_DIR=/tmp/acta-agent`.

## Version control: read-only

This repository is version-controlled with **Jujutsu (`jj`)**, colocated with Git.

**Never perform any mutable version-control operation.** The user owns all history changes and commits.

Forbidden — including, but not limited to:

- `git`: `commit`, `add`, `stage`, `rm`, `mv`, `checkout`, `switch`, `restore`, `reset`, `revert`, `stash`,
  `merge`, `rebase`, `cherry-pick`, `push`, `pull`, `fetch`, `tag`, `branch`, `remote`, `init`, `gc`, `clean`
- `jj`: `commit`, `describe`, `new`, `edit`, `squash`, `split`, `abandon`, `rebase`, `bookmark`, `git`, `undo`,
  `restore`, `op`, `squash`
- Any command that writes to `.git/` or `.jj/`

Allowed — reading is always fine:

- `git log`, `git show`, `git diff`, `git status`, `git blame`, `git ls-files`
- `jj log`, `jj diff`, `jj status`, `jj show`, `jj file list`

If a change seems to warrant a commit, make the file edits and tell the user; do not commit.

## Remote access: explicit instruction only

**Never run an SSH command — or anything that opens a connection to another host — without an explicit instruction
from the user in that turn.** This includes `ssh`, `scp`, `rsync` to a remote target, `podman --remote`, and any task
that wraps them: `mise run deploy`, `deploy:secrets`, `deploy:tiles`, `deploy:seed`.

Remote hosts are reached through the 1Password SSH agent, so even a read-only probe pops an authorization dialog in
the user's face. Ask first, or hand the user the command to run.

Local, read-only inspection is always fine.

## Design docs

`design/*.md` and `PLAN.md` describe the system at a high level. **Keep them in sync with the application.** When a
change alters something a doc describes — schema, storage layout, API, query rules, dashboards, URL scheme, phases —
update the relevant doc in the same piece of work.

Keep doc edits crisp and high-level. State what the system does and why, not implementation detail the code already
holds. Prefer correcting or trimming existing text over adding new sections.
