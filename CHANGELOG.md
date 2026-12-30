# Changelog

All notable changes to this plugin are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

_Nothing yet._

## [0.2.2] - 2026-12-30

### Changed

- Supported DSH is now `>=0.4.0-rc.1 <0.5.0-0`: the 0.3 line and its
  compatibility fallbacks are gone, the model catalog is read only from
  `remote:models`, and the dev pin, lockfile and default check move to
  `0.4.0-rc.1`. The floor stays at `0.4.0-rc.1` rather than the
  just-released `0.4.0-rc.2` so plugins have time to catch up; the compat CI
  target is `0.4.1-alpha.1` (Cordis 4.3.1-alpha.1). The `0.4.0-rc.2` and
  `0.4.1-alpha.1` upgrade guides touch no other surface this plugin uses.
- `pnpm-workspace.yaml` records the `0.4.0-rc.1` pins that pnpm 12's 24-hour
  release-age gate would otherwise reject.

## [0.2.1] - 2026-12-28

- The compat CI target is now DSH `0.4.0-rc.1` (Cordis 4.3). The alpha.1 → rc.1
  upgrade guides touch no surface this plugin uses, so the sources and committed
  artifacts are unchanged; `engines.dsh` stays `>=0.3.0-rc.5 <0.5.0-0`, and the
  dev pins, lockfile and default check stay on `0.3.0-rc.5`.

## [0.2.0] - 2026-12-24

- Support DSH `0.4.0-alpha.1` from the same source and built files. 0.4 renamed the
  Cordis associated service key from `remote.models` to `remote:models`; the model
  catalog reader tries the new key first and still falls back to the dotted key of
  0.3. 0.4's summary path also sizes the summary output cap through
  `llm.resolveModelInfo`, so the installed-host suite's offline doubles now supply
  that lookup and `agent.model.current()`; the suite passes on both `0.3.0-rc.5`
  and `0.4.0-alpha.1`.
- Supported DSH is now `>=0.3.0-rc.5 <0.5.0-0` in `engines.dsh`. The
  `@deepseek-ai/dsh-session` peer range is
  `>=0.3.0-rc.5 <0.4.0-0 || >=0.4.0-0 <0.5.0-0`, because npm's default peer
  matching excludes a prerelease unless the comparator set names one in the same
  version tuple; the engine matcher includes prereleases. The 0.2 line is dropped,
  the floor is the latest 0.3 release, and the manifest also caps the line after
  0.4. The dev pin and lockfile are built against `0.3.0-rc.5`.
- Drop the 0.2-only compatibility shims. The compaction record writer comes only
  from `@deepseek-ai/dsh-session-store` (no `@deepseek-ai/dsh-session` fallback);
  the model catalog is read only from the `models` Remote namespace (no
  `session.modelCatalog`); and the installed-host suite creates a Session only
  through the store split introduced in 0.3.
- `pnpm-workspace.yaml` records the `0.3.0-rc.5` pins that pnpm 12's 24-hour
  release-age gate would otherwise reject, so a frozen install accepts them.
- Add a cleanup action to the rules table. **Clean up stale rules (N)** / 清理失效规则 (N) removes the
  rules whose provider and model neither the configured model list nor the live catalog lists. The
  count names what the button would remove; one click arms it for exactly that set and saved version,
  the second performs the removal, and any rule-content save, declaration change, catalog scan or five
  seconds disarms it. The confirmation lists the rules and the custom summary routes they would drop,
  so a rule that sent summaries to another provider is not removed silently. It waits until the configured list and a live catalog have both answered, and a catalog
  failure that names no provider suspends it, so a half-loaded page cannot offer to wipe rules whose
  route it has not seen yet. This is listing evidence, not proof that the Host refuses an unlisted
  route: a manually added rule can name a model neither source lists, and such rules are what the
  action targets. Surviving rules keep their enabled flag, threshold and summary route; the removed
  thresholds are not recoverable from the page, which is what the confirmation is for.

## [0.1.1] - 2026-12-15

- Support DSH `0.3.0-rc.2` alongside `0.2.2-rc.5`, which is now the oldest release the manifest
  accepts. 0.3.0 split the session packages: `appendPluginRecord` moved from
  `@deepseek-ai/dsh-session` to `@deepseek-ai/dsh-session-store`, so the record writer is resolved
  from the first of the two that the Host exports, still through `DSH_INSTALL_DIR`; without that the
  summary-route row silently disappeared on 0.3.0 while the guard itself kept working. 0.3.0 also
  moved the deployment model catalog from `remote.session.modelCatalog()` to
  `remote.models.catalog()`, so the settings page reads whichever namespace the running Client
  serves — otherwise family prefill and the summary-model/effort pickers fell back to the models
  declared in `llm-pi-ai` alone. The installed-DSH suite now creates its Session on either line
  (the session data service plus the projection registry on 0.3.0, `SessionStore.create` on 0.2.2)
  and runs green against both; a Client test covers the newer catalog namespace and its precedence.

- Fix the build on a CRLF checkout. `scripts/build.mjs` right-trimmed only `[ \t]`, so with
  `core.autocrlf=true` (the Git for Windows default) every line still ended in `\r`, the space
  an erased `as` clause left behind survived, and `pnpm build` left `index.js`, `logic.js` and
  `client.js` with a few bytes of whitespace that no build input explains: `pnpm check:artifacts`
  fails on Windows and every rebuild shows a diff. The trim now covers `\r` and the emitted file
  keeps the source's own line ending, so a rebuild reproduces the committed artifact on either
  platform.
- Cooperate with `dsh-summary-router` instead of rerouting the same summary twice. The summary
  call of a guard-started fold whose rule names a summary model now carries
  `Symbol.for('dsh.llm/stream.explicit-route')`, which a router version that honours the mark
  passes through, so its workspace chain can no longer replace the route the transaction
  committed to and make `compaction/summary` name a model that never ran (a router without that
  pass-through ignores the mark and behaves exactly as before). In the other direction the guard
  honours `dsh-summary-router.routed` on the attempts that router dispatches, so it never
  rewrites a chain attempt after the router chose it. A request already at the rule's target now
  keeps the effort its own caller set; the rule only fills an empty level, which is what DETAIL
  already described. The frozen-request warning is reported once per session and target instead
  of once per target for the whole process.
- Match a rerouted summary against the model the next request will use, not the header. DSH
  compacts for a model switch before the header advances, so the header still named the model
  being left behind and the summary followed the outgoing model's rule. The `modelSelection`
  projection's `next` (pending selection, else the last used route) now decides which rule
  applies, while the route the request was built on still decides whether it counts as
  un-routed; the transcript tracker copies the same route at `compaction/start`, so the row
  and the reroute agree. Without that projection the header is used as before.

## [0.1.0] - 2026-12-01

- Add an explicit `surchargeAtTokens` value for each provider and model.
- Configure rules under **Plugins → Surcharge guard**.
- Use the session's compaction backend with tool-pair-safe range selection and preserve the leading system message.
- Move each rule's summary reasoning effort above the note describing what the
  summary model covers. The two pickers now sit together, and the note reads as
  the footnote for both instead of splitting them.
- Tighten the compaction route row after review. Notes are now attached to the
  observed call they describe, so a retry cannot inherit an earlier attempt's
  `foreign`/`frozen` cause and a downstream rewrite suppresses a `routed` note;
  a durable summary route that no observed call carried is reported as
  unobserved instead of borrowing another route's effort. Drop the redundant
  `manual` and unused `compactionId` payload fields, render the rule target
  beside a mismatch so `expected` is not dead data, and resolve the rule once
  from the header copied at `compaction/start`. The payload builder lives in
  `logic.ts`, the test-only writer export is gone (an optional `apply` hook
  replaces it), and the installed suite merges its duplicate record test and
  polls for the record instead of sleeping.
- Show what each compaction actually used. With **Show the summary route under each compaction**
  on (the default), the guard appends one log-only `plugin:dsh-surcharge-guard/compaction` record
  per finished compaction and the Client draws a line under its marker with the requested summary
  model, reasoning effort, trigger, and whether they matched the rule. The route comes from the
  durable `compaction/summary` event; the effort is observed at the end of the `llm/stream`
  waterfall because DSH's summary event does not record one, so an unobserved call says "unknown"
  rather than assuming the model default. Mismatches name their cause — a frozen request, a route
  another component set, or an effort from another layer — and failed compactions report the error
  instead of a checkpoint row. `session/event` tracking covers every trigger: guard soft folds, the
  hard-line fallback, manual `/compact`, and DSH's own compaction. The record writer is resolved
  from `DSH_INSTALL_DIR`, because a linked plugin's own copy of `@deepseek-ai/dsh-session` brands
  `Session` differently and its `appendPluginRecord` rejects the Host's instance (a bare import
  remains the fallback). The line never enters a model request; turning it off stops new records
  and keeps old ones replayable. New config field `showSummaryRoute` (default `true`), a settings
  toggle, tests for the host tracker and Client row, and an installed-DSH check that writes through
  the real session package.
- Let a rule's summary model cover every compaction, not just the guard's own folds. Manual
  `/compact` and DSH's pressure/overflow compaction run through the preset's Basic backend,
  which keeps no route of its own and therefore summarized on the chat model even when the
  rule named a cheaper one. The `llm/stream` listener now rewrites an un-routed summary's
  provider and model (and the rule's reasoning effort) in place before dispatch; the request
  object is shared with the adapter, which resolves its provider after the waterfall, and
  Basic records the rewritten route on `compaction/summary`, so the durable event names the
  model that really ran. A summary already at the target, or one another component pointed
  at a different route, is left alone; a frozen request is reported and kept on its route.
  The guard marks its own in-flight transaction, so the session header's older rule cannot
  override the route that transaction chose after a model switch. Routing is independent of
  the attempt budget and the
  hard line, and the settings page now says so under the picker. An unsupported effort or an
  under-capacity route fails that manual/native compaction instead of falling back; docs and
  tests cover the manual path against the installed DSH.
- Move the sources to TypeScript. `src/logic.ts`, `src/index.ts` and `src/client.ts` are the
  sources of truth; `logic.js`, `index.js` and `client.js` stay committed runtime artifacts that
  the package `exports` point at, so a checkout still runs without a build step. `tsc --noEmit`
  is the type gate and sucrase emits by erasing type syntax only, which keeps the hand-written
  formatting and comments: the emitted `logic.js` and `index.js` are byte-identical to their
  previously committed versions, and `client.js` differs only by parentheses around three
  annotated callback parameters. Ambient runtime shapes live in `src/types.d.ts`, which never
  emits. `pnpm check` now type-gates, rebuilds, syntax-checks, and runs the locale check and
  tests; `pnpm build` rebuilds the artifacts.

- Enforce the surcharge line as a hard boundary. A fold cannot always lower the pressure (a
  failing summary, no safe range, a huge retained head), and the guard used to warn and send the
  request anyway, paying the higher rate. It now follows native context-overflow recovery: prune
  tool results without a model call, force one depth-zero fold that bypasses the attempt budget,
  and if the request is still priced at or above the line, refuse to dispatch the step. The turn
  ends with an error instead of the provider billing the whole request at 2x. A last gate on the
  `llm/stream` waterfall reprices the exact outgoing messages and tools, so growth after the
  pre-step cannot slip through; compaction summaries are exempt. On by default (`enforceLine`),
  and `maxAttempts: 0` disables it with the rest of the guard.
- Keep the adapter's real context window. Setting it to the surcharge line makes native compaction
  fold at `min(window x 0.8, window - maxTokens - 65536)`: a 272K window with a 128K output
  reservation and the default headroom leaves only 78,464 tokens, which is the repeated
  ~78K churn. The surcharge line is a billing boundary, not a model capacity.
- Re-arm the summary attempt budget on a fold that actually lowers the pressure. The limit used
  to be a per-turn counter that only advanced, so two failed (or two successful but later
  outgrown) folds silenced the guard for the rest of a long turn: a real session sat at 320K for
  six requests against a 272K–20K rule. Failures now count toward the limit, a helpful fold
  clears it. The hard line has its own forced fold, so a spent budget never disables protection.
- Calibrate the estimate against the provider's own count. `tokenMeter.measure()` reports the last
  provider count plus new content at four characters per token, so the safety margin was being
  spent by content the provider prices two to three times higher. The guard now reconstructs the
  heuristic price of the anchored history (`surfaceTokens − surfaceDeltaTokens`) and scales the
  surface delta and admitted messages by the observed provider/heuristic ratio, per route and per
  session. A larger observation applies immediately and a smaller one releases slowly.
- Report a spent budget once between attempts instead of on every step.
- Start new rules enabled, from both the family prefill and the manual form. A rule the user just
  configured should be in force; the prefilled threshold is documented as a suggestion to check, and
  a row can still be switched off or silenced with **Disable all**.
- Make a rule's on/off state visible where it is changed: the status column is now a switch with a
  coloured badge, a disabled rule dims its provider and model, and the table header carries one
  **Enable all / Disable all** button plus an enabled count.

- Stop folding the same step twice. The guard now runs one transaction per step and reports a residual gap instead of chasing it, because a second fold can only re-summarize the checkpoint the first one wrote. It also leaves a step alone when another middleware already replaced the surface: native pressure compaction runs in the same pre-step chain, so the guard was stacking a second summary on top of it.
- Choose the verbatim tail from the gap instead of a fixed fraction of the trigger. `retentionBudget` narrows the tail toward its floor when the recorded pressure sits far above the trigger, so one fold can land under the line; `foldFloor` prices the replacement checkpoint and the minimum reclaim that makes a fold worth a model call.
- Refuse folds that cannot pay for themselves: a span holding nothing but earlier checkpoints, or one whose reclaim does not cover its replacement, is now refused and reported rather than summarized. This is the "one record, ~2812 tokens" second row in the transcript.
- Report a refused fold once per turn. A refusal deliberately spends no attempt, so a persistent
  phantom pressure used to repeat the same warning on every step of the turn.
- Document the mechanism in [`docs/compact-twice-investigation.md`](docs/compact-twice-investigation.md): provider-usage pressure against heuristic thresholds, the tail that hides the foldable prefix, and the retry that rewrote the checkpoint.

- Document that raising a summary reasoning effort spends the summary's output cap, not a separate allowance, and that a small `maxTokens` plus a high effort fails as a truncated checkpoint rather than an unsupported level. No behaviour changes; the failure path is the backend's, and the guard's pre-flight cannot see it.
- Fix the comment on `withSummaryEffort`: schemastery passes unknown keys through, so the reason Basic cannot carry an effort is its own `resolveConfig` rejecting them, not the schema.
- Add an optional summary reasoning effort per rule. It applies only to a rule's chosen summary model, so the chat route, manual compaction and DSH's own summary settings keep their efforts. The effort is validated through `llm.resolveCallConfig` before a transaction opens: an unsupported level warns and that compaction never runs, without falling back and without spending an attempt. Because Basic cannot carry the field, the effort is bound to the isolated backend's `llm` service inside its per-transaction realm, leaving the shared service untouched. The settings page lists the levels the live catalog advertises for the chosen model and keeps a saved level that has left the catalog visible and flagged.
- Add an optional summary model per rule. A rule can name the provider and model that writes its summaries; the chat model, manual compaction and DSH's own policy keep their settings. The route runs through a separate Basic backend in its own `compaction` realm for that transaction, so concurrent sessions never share or overwrite it. A backend that does not take Basic's summary settings is reported instead of being replaced, and a failed route warns without falling back.
- Estimate pressure for the selected step route and the messages admitted by other pre-step middleware. Remeasure after summaries, warn about unresolved pressure, and leave the original step decision unchanged.
- Enforce a per-turn compaction attempt budget. Zero disables guard compaction, and an unavailable range does not spend an attempt.
- Preserve exact numeric settings, expose retention, and support manual rule entry.
- Distinguish catalog failures from an empty catalog and keep configured models available when a live provider is unavailable.
- Remove the unreachable bundle-list summary, browser test exports, and unused host family helpers. The `./logic` subpath still exposes normalization and range selection.
