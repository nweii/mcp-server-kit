<!--
Open with one or two sentences: what changes, why, and who or what it affects.
A reviewer who stops after them should know what they are approving.
Title: Conventional Commits form, naming the changed behavior.
-->

<!--
Evidence a reviewer checks before merging: the commands you ran and what they showed,
or before/after results for a bug fix. Say where each check ran, and what was not tested.
-->

- [ ] `bun run typecheck`, `bun run lint`, and `bun run test` pass
- [ ] This PR bumps the version and adds its `CHANGELOG.md` section, or the change is invisible to servers using the kit

<details>
<summary>Written by <!-- agent, model, effort --></summary>

## Why

<!-- The problem and the resulting behavior, in one short paragraph. -->

## What changed

<!-- The main changes, grouped by behavior. A small diff sketch or call tree when prose isn't enough. -->

## More evidence

<!-- Results that support the explanation but would crowd the top. Link long logs. -->

## Scope and risk

<!-- Limits, which servers are affected, what a consumer must change, rollback cost, untested behavior. -->

</details>

<!-- Review note, outside the block. After the maintainer reviews the current diff:
Written with an AI agent on behalf of @nweii. @nweii has reviewed it. -->
