# Contributing google-analytics-axi to the AXI catalog

This directory holds everything needed to list google-analytics-axi in the
community catalog on <https://axi.md/>. **Not submitted yet** - do this only
after the package is published to npm and the GitHub repo is public, because
the catalog links to both. The contributor rules live in
<https://github.com/kunchenguid/axi/blob/main/CONTRIBUTING.md>; they are
summarized below with the exact entry to add.

## Preconditions

- [ ] `google-analytics-axi` published on npm and installable via
      `npx -y google-analytics-axi@latest --version`
- [ ] Public repo live at <https://github.com/brycehamrick/google-analytics-axi>
- [ ] The skill installs:
      `npx -y skills@latest add brycehamrick/google-analytics-axi --skill google-analytics-axi -g`
- [ ] Node 24 + pnpm available for the axi repo toolchain (CI uses Node 24)
- [ ] Read the current CONTRIBUTING.md: as of this writing it requires
      human-authored PRs targeting `main` to be raised through
      [`no-mistakes`](https://github.com/kunchenguid/no-mistakes) (v1.30.1+
      for fork-based contributions) - a GitHub Actions check rejects PRs
      without its signature. Confirm the tooling you want to use before
      starting; the catalog edit itself is three generated files.

## Steps

```sh
# 1. Fork kunchenguid/axi on GitHub, then clone the parent repo and point
#    origin at it (per CONTRIBUTING.md):
git clone git@github.com:kunchenguid/axi.git
cd axi
git remote set-url origin git@github.com:kunchenguid/axi.git
git switch -c add-google-analytics-axi

# 2. Append the entry from catalog-entry.yaml to the END of the `community:`
#    list in catalog.yaml (the list is chronological, not alphabetical).

# 3. Regenerate the docs tables (Node 24 + pnpm, matching CI):
pnpm install --frozen-lockfile
pnpm run docs:gen

# 4. Run the same gates CI runs:
pnpm run format:check
pnpm run lint
pnpm --dir packages/axi-sdk-js run build
pnpm --dir packages/axi-sdk-js test

# 5. Commit exactly the three generated files with a conventional message:
git add catalog.yaml README.md docs/index.html
git commit -m "feat: add google-analytics-axi to community catalog"

# 6. Open the PR against kunchenguid/axi following the workflow CONTRIBUTING.md
#    requires at the time (currently: through the no-mistakes gate, pushing to
#    your fork with `git push no-mistakes` after `no-mistakes init --fork-url ...`).
```

## Notes

- Do NOT hand-edit the generated table regions in README.md / docs/index.html
  - the `docs-check` CI job fails on drift; only `pnpm run docs:gen` output is
  committed.
- Do NOT touch `packages/axi-sdk-js/CHANGELOG.md` or
  `.release-please-manifest.json`; release-please owns them and CI fails PRs
  that edit them.
- Keep the description free of account-specific details (property ids,
  account ids, client ids, service account emails). `catalog-entry.yaml`
  uses none.
- Questions: open an issue at <https://github.com/kunchenguid/axi/issues> or
  use the Discord linked in CONTRIBUTING.md.
