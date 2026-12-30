[中文](README.md)

# dsh-surcharge-guard

Set a long-context surcharge threshold per provider and model in DeepSeek Harness (DSH). The guard compacts history near that threshold and refuses to dispatch a request that could be billed at the higher rate, without changing the model's context window.

## Installation

Supports DSH `0.4.0-rc.1` through `0.4.1-alpha.1`; earlier releases (including the 0.3 line) are no longer supported, and building and testing need Node.js `>= 22.19.0`.

The DSH support window covers the 0.4 line (`0.4.0-rc.1` and later 0.4 releases) and the newest build of the next line (`0.4.1-alpha.1`), i.e. `engines.dsh` = `>=0.4.0-rc.1 <0.5.0-0`. The floor stays at `0.4.0-rc.1` because `0.4.0-rc.2` just shipped and plugins are still catching up; the 0.3 line is no longer supported.

Install from npm:

```sh
dsh plugin --profile <profile> add dsh-surcharge-guard
```

Or install straight from GitHub:

```sh
dsh plugin --profile <profile> add github:GT-610/dsh-surcharge-guard
```

Or clone and install the local directory:

```sh
git clone https://github.com/GT-610/dsh-surcharge-guard
dsh plugin --profile <profile> add /path/to/dsh-surcharge-guard
```

## Usage

After enabling the plugin, open **Plugins → Surcharge guard**:

1. Use “Prefill GPT rules”, “Prefill Gemini rules”, or another family button to add suggestions, or enter the provider and model IDs manually. New rules start enabled.
2. Check the surcharge threshold against the specific provider's pricing and edit it where they differ. Prefills are not verified provider rates.
3. Keep the master switch on. “Triggers at” shows the surcharge threshold minus the safety margin, with a minimum of one token.
4. New rules start enabled, so a rule takes effect as soon as it is added; the prefilled threshold is only a suggestion, so check it against the provider's pricing. The status column is a switch beside an **Enabled / Off** badge, the header shows how many rules are on, and **Enable all / Disable all** handles the whole table. **Clean up stale rules (n)** in the same header removes the rules that neither the configured model list nor the live catalog lists, after a second confirming click; the confirmation names the rules and any custom summary routes they would drop. It is disabled while the configured list is empty or unavailable, or the live catalog is unavailable, still loading or has failed. The check is about listing, not proof that the Host refuses an unlisted route: manually added rules are exactly what this action targets.

| Goal | Action |
|---|---|
| Compact earlier | Raise the safety margin; this may spend more on summaries |
| Keep more recent history | Raise the retain ratio within `0.01–0.9`; it is a ceiling, and a large gap folds deeper |
| Treat the line as a hard boundary | Keep **Hard surcharge line** on (the default). Tool results are pruned, a deep fold is forced, and a step that still prices over the line is blocked instead of sent |
| Bound repeated summaries | Set the summary attempt limit, default `2`. It counts attempts that failed or did not lower the pressure; a helpful fold re-arms it. `0` disables guard compaction and the hard line; one step folds at most once |
| Write summaries with a cheaper model | Pick a provider and model under the rule's **Summary model**; choose **Use existing summary settings** to restore the default |
| Spend less on summary reasoning | After choosing a summary model, pick one of its **Summary reasoning effort** levels; **Use the model default** overrides nothing |
| Check that summaries used the chosen model and level | Keep **Show the summary route under each compaction** on; each compaction gains a line with the requested model, effort, trigger, and whether it matched the rule |
| Pause protection without removing rules | Turn the master switch off |

Thresholds and margins accept values such as `272000`, `272K`, and `1.05M`. Changes apply to subsequent steps without restarting the plugin.

## How one fold is chosen

- **One fold per step, with one exception.** Repeating the same fold in a step can only re-summarize the checkpoint the first one wrote: it buys almost nothing and pays for another model call, so a residual gap is reported instead. At the surcharge line the forced fallback may fold once more in the same step, and only to get the request under the line.
- **A helpful fold re-arms protection.** The summary attempt limit counts attempts that failed or did not lower the pressure. A fold that really lowers it resets the count, so a long turn that keeps growing back over the trigger stays protected instead of going quiet for the rest of the turn.
- **Depth follows the gap.** The retain ratio is a ceiling for the verbatim tail, not a fixed budget. When the recorded pressure sits far above the trigger and the tail would keep everything worth folding, the tail shrinks toward its floor so one fold can actually land under the line.
- **The estimate is calibrated per route.** `measure()` reports the last provider count plus new content priced at four characters per token. The guard scales that new part by the ratio observed between provider counts and the heuristic price on the same route, so a fixed denominator cannot quietly consume the safety margin. The ratio only moves up immediately and is released slowly.
- **The surcharge line is a hard boundary.** When a soft-trigger fold leaves the estimate at or above the line, the guard follows native context-overflow recovery: prune tool results without a model call, force one depth-zero fold, and if the request is still over, **refuse to dispatch that step**. The turn ends with an error instead of sending a request that would be billed at the higher rate. A last gate before dispatch reprices the exact messages and tool schemas, covering growth after the pre-step (a refreshed system prompt, late context).
- **No summary of a summary.** A candidate span that holds nothing but the checkpoints earlier folds wrote, or whose reclaim cannot cover the replacement, is not compacted at all.
- **No duplicate fold with native compaction.** If another middleware already replaced this step's surface, the guard does not add a second transaction.

The summary model covers compactions for that rule by default: folds the guard starts, manual `/compact`, and DSH's own pressure and overflow compaction. Before dispatch the guard rewrites a summary that is still on the session's own route, so a fold it did not start is billed to the chosen model too; the chat model stays the same. If you choose another provider, it receives the selected history and the prompts and tool definitions in that summary request. A request another component already pointed at a different route is left alone; a frozen request cannot be rewritten in place, so the guard keeps its route and reports that once, and that compaction is not guaranteed to use the chosen model. A request already at the target keeps the effort its own caller chose: the rule fills an empty level and never overwrites one.

With `dsh-summary-router` installed the two never reroute the same summary back and forth. The summary call of a guard-started fold **whose rule names a summary model** carries `Symbol.for('dsh.llm/stream.explicit-route')`; a router version **that honours this mark** passes it through (that pass-through needs the companion change on the router side; a version without it ignores the mark and behaves exactly as before), and each attempt the router dispatches carries its own `dsh-summary-router.routed` mark, which the guard honours. That precedence only applies to compactions the guard did not start and that carry no such mark: when one falls on the router's workspace chain whose first provider differs from the rule's target, the chain serves it and the rule's summary model does not apply — intentionally. With a router version that honours the mark, a guard-started fold with a summary model is never affected by a chain and always runs on the model the rule chose; an older router can still reroute such a fold through its workspace chain. A rule without a summary model folds through the session route, which the chain may still take over.

The reasoning effort belongs to the summary model: it appears only once a custom summary model is chosen, and switching models returns to that model's own default. Levels come from the live catalog; while it is loading, after it fails to load, or when the model is not listed, no levels are shown and only the model default is available. A saved level the catalog no longer offers stays visible and flagged rather than being silently rewritten.

### What a compaction actually used

With **Show the summary route under each compaction** on (the default), every compaction marker gains one line with the summary model the request carried, the requested reasoning effort, the trigger, and whether they matched the current rule. The trigger distinguishes the guard's own soft fold, its hard-line fallback, manual `/compact`, and DSH's automatic compaction. A mismatch names its cause — a frozen request that could not be rewritten, a route another component already set, or an effort that differs from the rule — and shows the route and effort the rule asked for. A compaction that failed after sending its summary request reports the error; one that failed before any request has no route to check and shows no row.

The model comes first from the durable `compaction/summary` event DSH writes, so it is the route that really rewrote the history; a transaction that failed before that event falls back to the request observed at the waterfall. The effort is not part of the event; it is the field observed at the end of the `llm/stream` waterfall before the adapter receives the request. When the call was not observed, the row says **unknown (request not observed)** instead of presenting the model default as fact. "Requested effort" is what the adapter was asked for; the provider still decides how to interpret it. The line is log-only and never enters a model request; turning the switch off stops new records, while existing ones keep replaying with the session. If the plugin cannot load the running session package, the record degrades to a warning and compaction itself is unaffected.

Guard-started folds validate the level first: if the route cannot serve it at run time, the guard logs a warning and does not run that compaction — no marker is written, no other level is substituted, and the attempt does not count against the summary attempt limit, so one mistyped level cannot disable the rest of the turn. Manual `/compact` and DSH's own compaction have no such pre-flight: they ask for the configured level, and an unsupported level fails that compaction instead of falling back to the chat model. The step continues while the estimate stays below the line and can still cross it; at the line the hard line blocks it.

## Limitations

- The hard line guarantees that **the guard never dispatches a request it prices at or above the line**; it cannot guarantee the provider counts it below 272K. The estimate can still undercount: a tokenizer change, tool definitions or attachments expanded at request time, retries, and provider counts can differ, and the calibration comes from requests that already happened. A request the guard prices below the line can therefore still be sent and billed at the higher rate. When the guard does block a step (`SurchargeLineError`), run `/compact`, shorten the input, or raise the threshold and continue.
- This is **best-effort protection, not a billing cap**. The guard estimates committed history and messages admitted for the step, and calibrates the new part against the ratio recently observed between provider counts and the heuristic.
- If there is no safe range, summarization fails, or the estimate remains above the trigger but below the line, the original request is not blocked; the guard warns. At the line it applies the hard line above (prune, forced fold, then block). Compaction runs through the session's DSH backend and its summary request may incur charges. The attempt limit does not cap DSH's built-in compaction or internal backend retries, and it never folds the same step twice. When nothing is worth folding, that refusal is reported once per turn rather than on every step.
- A custom summary model needs DSH's Basic compaction backend and enough context capacity; manual `/compact` and DSH's own compaction also replay the pending prefix into it, and fail when it does not fit. Switching models usually cannot reuse the chat model's prefix cache, so the summary itself may be slower or cost more. If the selected route fails there is no fallback to the chat model: a guard fold logs a warning and is skipped, while manual `/compact` and DSH's own compaction end with that route's error. The step continues while the estimate stays below the line and can still cross it, and at the line the hard line blocks it.
- A summary reasoning effort applies only to the chosen summary model; the chat route and DSH's own summary settings keep theirs. Manual `/compact` and DSH's own compaction also use it. Effort names are provider-defined, so the same name need not mean the same thinking budget across models.
- Raising the effort spends part of the summary's output cap rather than a separate allowance. Basic's `maxTokens` covers provider-counted reasoning tokens, and a `max-tokens` finish is treated as a truncated, incomplete checkpoint. The guard inherits that cap from the guarded model's policy, so a small cap combined with a high effort can spend the whole budget on thinking and never finish the summary: that compaction fails, the attempt is still spent, and the step continues uncompacted only while the estimate stays below the line; at the line it is blocked. The failure reports `truncated at the token cap` rather than blaming the level, and validation cannot catch it because the level is supported — there is simply not enough room left to emit it. Leaving the cap comfortably above the effort's thinking budget avoids it, and the default headroom usually does.

## Development

Sources live in `src/*.ts`; the compiled `index.js`, `logic.js` and `client.js` are committed and stay what the package `exports` point at, so a checkout runs as-is:

```sh
pnpm install
pnpm check      # tsc type gate → sucrase rebuild → syntax checks → locale consistency → tests
pnpm build      # rebuild the compiled artifacts only
pnpm typecheck  # type gate only
```

The artifacts are produced by erasing type syntax only, which keeps the sources' formatting and comments; after editing `src/*.ts`, rebuild, and `git diff` shows exactly the changes beyond the added annotations. Tests cover host decisions, range selection, and rendering from the registered settings entry. An installed DSH can also exercise the real compaction transaction with an offline summarizer. Run this from the DSH Desktop terminal:

```sh
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/installed-host.test.mjs
```

## License

[MIT](LICENSE)
