# mcp-server-kit

[README.md](README.md) and the module guides in `docs/` cover what the kit is for, its public API, and how servers adopt it. This file holds what an agent changing the kit needs beyond that.

## Commands

```bash
bun install
bun run typecheck
bun run lint
bun run test
bun run audit
bun run fixture   # a sample server built from the kit
```

There is no CI; the one workflow publishes releases. Run typecheck, lint, and tests before opening a pull request, and paste the results into it.

## Conventions

- Bun + TypeScript, no build step. Consumers import `src/` directly.
- Each source file opens with a comment saying what it owns. Keep comments evergreen: describe the code as it is.
- Lint is Oxlint with Cloudflare's preset plus three vendored anti-slop rules ([oxlint.config.ts](oxlint.config.ts), [tools/oxlint/anti-slop/UPSTREAM.md](tools/oxlint/anti-slop/UPSTREAM.md)). Keep a reason beside every rule the config turns off. Typecheck stays a separate step.
- The repository is public. Code, fixtures, commits, and PRs never name a machine, hostname, network, or vault from anyone's own setup.

## Changelog and releases

When a pull request changes something consumers can notice, release it in that same pull request: record the change in `CHANGELOG.md`, and bump the version as described below. A change consumers cannot notice, such as a dev dependency update, needs neither. Follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/): group entries under Added, Changed, Deprecated, Removed, Fixed, or Security, one plain-language bullet each, saying what a server using the kit gets or must do. Leave out file lists and internal refactors.

To release, set `version` in `package.json` and put the entries, with anything left under `Unreleased`, under a `## <version> - <date>` heading. If another release lands first, rebase and take the next version. When a change breaks consumers, open the section with a line saying how a server moves across. Version by [Semantic Versioning](https://semver.org/): while the kit is below 1.0, a breaking change bumps the minor version and everything else the patch.

Run `scripts/release.sh --check` before merging. It fails when the changelog has no section for the version, and prints the release notes otherwise. Once the commit lands on `main`, the Release workflow creates the tag `v<version>` and a GitHub release whose notes are that changelog section. Never create the tag by hand.

## Install policy

`bunfig.toml` gates installs. Keep it.

- A package version younger than 3 days is not eligible, which defends against a malicious publish.
- `frozenLockfile = true`, so commit `bun.lock`. To add a package, set it to `false` for that one `bun add`, then restore it in the same diff.
- `exact = true`: `bun add <pkg>` saves the version without a caret.

## Factory

Read [the factory guide](docs/agents/factory.md) before taking on work, reviewing, or merging, and follow its workflow. When changing how work is checked or merged, update that guide in the same change.
