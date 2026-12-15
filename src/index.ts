/** Host-side surcharge protection: compact early, enforce the line as a hard boundary. */
import z from '@deepseek-ai/schemastery'
import {
  DEFAULTS, attemptPolicy, blendRatio, calibratedPressure, compactionRecord, estimateToolsTokens,
  foldFloor, normalizeConfig, observedRatio, retentionBudget, ruleFor, selectRange,
} from './logic.js'

/** Log-only record per finished compaction; the transcript row reads it. */
const COMPACTION_RECORD = 'plugin:dsh-surcharge-guard/compaction'

/** The record writer both session packages export under the same name. */
type RecordWriter = (session: unknown, type: string, data: unknown) => unknown

/** What one candidate package may export; either package may omit the writer. */
type RecordModule = { appendPluginRecord?: RecordWriter }

/**
 * Packages that export `appendPluginRecord`, newest first.
 *
 * DSH 0.3.0 split the session packages: the writer moved from
 * `@deepseek-ai/dsh-session` to `@deepseek-ai/dsh-session-store`, and the
 * supported 0.2.2 line still exports it from the former. Both spell the same
 * call, so the first package that resolves and exports the function wins.
 */
const RECORD_WRITER_PACKAGES = ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session'] as const

/**
 * Cached `appendPluginRecord`, imported lazily.
 *
 * The Client transcript row reads this log-only record. Keeping the import
 * lazy means the Host half still loads where the session package resolves
 * differently, with that row simply missing.
 */
let appendRecordWriter: RecordWriter | undefined

/** Append one compaction record; a failure is reported, never fatal to the step. */
async function appendCompactionRecord(ctx: Context, session: unknown, data: Record<string, unknown>): Promise<void> {
  try {
    appendRecordWriter ??= await loadPluginRecordWriter()
    appendRecordWriter(session, COMPACTION_RECORD, data)
  } catch (error) {
    ctx.logger.warn(`surcharge guard: could not record the compaction route (${error instanceof Error ? error.message : String(error)})`)
  }
}

/**
 * Load `appendPluginRecord` from the session package the Host itself uses.
 *
 * A linked plugin may resolve its own copy of either session package, but that
 * copy brands `Session` differently and rejects this process's session
 * instance. Resolving from the Host installation anchor (`DSH_INSTALL_DIR`)
 * loads the same module instance the Host already holds, so the record is
 * accepted; a bare specifier remains the fallback when no anchor exists.
 *
 * @returns the first candidate package that resolves and exports the writer.
 * @throws when no candidate offers it.
 */
async function loadPluginRecordWriter(): Promise<RecordWriter> {
  const anchor = process.env.DSH_INSTALL_DIR
  for (const specifier of RECORD_WRITER_PACKAGES) {
    const writer = await loadRecordWriterFrom(specifier, anchor)
    if (writer !== undefined) return writer
  }
  throw new Error(`appendPluginRecord is unavailable in ${RECORD_WRITER_PACKAGES.join(' or ')}`)
}

/**
 * Resolve one candidate package the way the Host holds it.
 *
 * Both routes are attempted for every candidate, because which one can answer
 * depends on the line the Host runs: the anchor sees the installation's own
 * copy, while the bare specifier covers a plugin loaded beside a Host that put
 * the package within normal resolution.
 *
 * @param specifier - package name to import, without a subpath.
 * @param anchor - Host installation directory, when the runtime exposes one.
 * @returns that package's writer, or undefined when this candidate cannot supply it.
 */
async function loadRecordWriterFrom(specifier: string, anchor: string | undefined): Promise<RecordWriter | undefined> {
  if (anchor !== undefined && anchor !== '') {
    try {
      const { createRequire } = await import('node:module')
      const { pathToFileURL } = await import('node:url')
      const manifest = `${anchor.replace(/[\\/]+$/, '')}/package.json`
      const resolved = createRequire(manifest).resolve(specifier)
      const module = await import(pathToFileURL(resolved).href) as RecordModule
      if (typeof module.appendPluginRecord === 'function') return module.appendPluginRecord
    } catch {
      // Not resolvable from this installation, or it carries no writer.
    }
  }
  try {
    const module = await import(specifier) as RecordModule
    if (typeof module.appendPluginRecord === 'function') return module.appendPluginRecord
  } catch {
    // Not resolvable from the plugin either; the caller tries the next package.
  }
  return undefined
}

function compactionFor(ctx: Context, agent: unknown): CompactionService | undefined {
  // Web presets own an isolated backend; a standalone profile may own it at root.
  return ctx.get<AgentPresets>('agentPresets')?.serviceFor<CompactionService>(agent, 'compaction') ?? ctx.get<CompactionService>('compaction')
}

function prunerFor(ctx: Context, agent: unknown): PrunerService | undefined {
  // The standard preset isolates the pruner beside compaction, so the root
  // context cannot see it; resolve it through the preset first, then at root.
  // A preset without that service must not break the hard line.
  try {
    return ctx.get<AgentPresets>('agentPresets')?.serviceFor<PrunerService>(agent, 'toolResultPruner') ?? ctx.get<PrunerService>('toolResultPruner')
  } catch {
    return undefined
  }
}

/**
 * Marks a compaction request whose route the guard chose on purpose, so a
 * co-loaded `dsh-summary-router` can leave it on that route instead of rerouting
 * it through the workspace chain. The value is a plain `Symbol.for` string both
 * plugins read; neither needs the other installed.
 */
const EXPLICIT_ROUTE = Symbol.for('dsh.llm/stream.explicit-route')

/** The mark `dsh-summary-router` puts on the attempts it dispatches itself. */
const ROUTED_BY_ROUTER = Symbol.for('dsh-summary-router.routed')

/**
 * Bind the auxiliary calls of an isolated backend to the route the guard chose.
 *
 * `GenerateOptions` carries the effort per call and Basic's summarizer builds
 * the request itself, so the selection rides on the `llm` service the engine
 * resolves. Basic's own config cannot carry it: its loader rejects keys it does
 * not know in `resolveConfig`, and `reasoningEffort` is not one of its summary
 * settings. The route itself is already in the backend's config; this view only
 * adds the effort and the explicit-route mark, and is supplied even when the
 * rule names no effort so the transaction is recognisable to other rerouters.
 *
 * The service a context hands out is itself a proxy that the framework wraps
 * again for every reader. Reporting no tracker keeps this view from being
 * wrapped a second time, and forwarding every other member keeps the rest of
 * the service intact for a summarizer that reaches for it.
 */
function bindSummaryRoute(llm: LlmService, reasoningEffort?: string): LlmService {
  return new Proxy(llm, {
    get(target: LlmService, property: string | symbol): ((options: any) => AsyncIterable<unknown>) | Function | undefined {
      if (property === Symbol.for('cordis.tracker')) return undefined
      if (property === 'stream') {
        return (options: any) => target.stream({
          ...options,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
          [EXPLICIT_ROUTE]: true,
        })
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/**
 * Reject a summary effort the chosen route cannot serve, before any work, and
 * bind the route for the transaction.
 *
 * Runs outside the compaction transaction so a mis-set level costs one warning
 * and nothing else: no marker pair, no attempt spent, no summary request. The
 * effort the caller passes on is what the route is asked for, so a route
 * default never silently replaces it.
 *
 * @returns the bound `llm` view to provide, or `undefined` when the service is
 *   unavailable and the rule asks for nothing the plain backend cannot carry.
 */
async function resolveSummaryEffort(ctx: Context, rule: Rule, signal: AbortSignal): Promise<LlmService | undefined> {
  const { summaryTarget } = rule
  // A rule without a summary model folds through the preset's own backend;
  // nothing here would be provided, so nothing needs building.
  if (summaryTarget === undefined) return undefined
  const effort = summaryTarget.reasoningEffort
  const llm = ctx.get<LlmService>('llm')
  if (llm === undefined) {
    if (effort === undefined) return undefined
    throw new Error(`a summary effort needs the llm service to route "${effort}"`)
  }
  if (effort !== undefined) {
    try {
      await llm.resolveCallConfig({
        provider: summaryTarget!.provider,
        model: summaryTarget!.model,
        reasoningEffort: effort,
      }, signal)
    } catch (error) {
      signal.throwIfAborted()
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`the summary route cannot use reasoning effort "${effort}": ${reason}`, { cause: error })
    }
    signal.throwIfAborted()
  }
  return bindSummaryRoute(llm, effort)
}

/**
 * The committed header route and the pending-aware route for one session.
 *
 * `header` is the route a summary request is built on; `selected` is the route
 * the next chat request will use. They differ only during a model switch, where
 * the header still names the model being left behind. Resolving both from one
 * read keeps the reroute listener and the transcript row on the same rule.
 */
function sessionRoutes(ctx: Context, session: unknown): { header?: Route, selected: Route } | undefined {
  try {
    const header = (session as SessionLike).requestHeader?.()?.config
    const selected = selectedRoute(ctx, session as SessionLike, header)
    if (selected === undefined || selected.provider === '' || selected.model === '') return undefined
    const routed = header !== undefined && header.provider !== '' && header.model !== ''
      ? { provider: header.provider, model: header.model }
      : undefined
    return { header: routed, selected }
  } catch {
    return undefined
  }
}

/**
 * The route that owns this session's compactions right now, copied for later
 * rule resolution.
 *
 * The tracker keeps this value from the moment the compaction started, so the
 * reroute listener and the transcript row cannot resolve different rules for
 * one transaction.
 */
function selectedRouteOf(ctx: Context, session: unknown): CompactionCallRoute | undefined {
  const routes = sessionRoutes(ctx, session)
  return routes === undefined ? undefined : { provider: routes.selected.provider, model: routes.selected.model }
}

/**
 * The route and rule target that own this session's compactions right now.
 *
 * `routed` is the route the summary request was built on, which decides whether
 * it counts as un-routed; the rule itself comes from the route the next request
 * will use, so a model switch is not governed by the model being left behind.
 */
function summaryTargetForSession(ctx: Context, config: GuardConfig, session: unknown): { routed: CompactionCallRoute, target?: SummaryTarget } | undefined {
  const routes = sessionRoutes(ctx, session)
  if (routes === undefined) return undefined
  const routed = routes.header ?? routes.selected
  const target = ruleFor(config, routes.selected)?.summaryTarget
  return target === undefined ? { routed } : { routed, target }
}

/** The route an outgoing request currently carries. */
function callRouteOf(options: StreamRequest): CompactionCallRoute {
  return {
    provider: options.provider,
    model: options.model,
    ...(typeof options.reasoningEffort === 'string' && options.reasoningEffort !== ''
      ? { reasoningEffort: options.reasoningEffort }
      : {}),
  }
}

/** Whether two call routes name the same provider, model, and effort. */
function sameCallRoute(a: CompactionCallRoute, b: CompactionCallRoute): boolean {
  return a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort
}

/**
 * Pick the call a finished compaction's route came from.
 *
 * A retry may issue more than one summary call; the durable event names the
 * route that produced the checkpoint, so only a call carrying that same route
 * can explain its effort. Falling back to a different route's call would pair
 * one route with another's effort, so an unmatched durable route is treated as
 * unobserved. Without a summary event (a failed attempt) the last call still
 * names the route that was attempted.
 */
function pickCompactionCall(calls: CompactionCall[], summary: { provider: string, model: string } | undefined): CompactionCall | undefined {
  if (summary === undefined) return calls[calls.length - 1]
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const call = calls[index]
    if (call.provider === summary.provider && call.model === summary.model) return call
  }
  return undefined
}

/**
 * What the reroute listener did to the request that just passed through it.
 *
 * A later listener can still rewrite the route, so the note is only kept when
 * the final request is still the one this listener produced (or left alone).
 */
function noteForCall(intervention: CompactionIntervention | undefined, options: StreamRequest): CompactionRouteNote | undefined {
  if (intervention === undefined) return undefined
  const current = callRouteOf(options)
  if (intervention.note === 'routed') {
    return intervention.after !== undefined && sameCallRoute(current, intervention.after)
      ? 'routed'
      : undefined
  }
  return sameCallRoute(current, intervention.before) ? intervention.note : undefined
}

/** Capture the route a compaction request actually carried at the waterfall end. */
function observeCompactionCall(transactions: Map<string, CompactionTransaction>, options: StreamRequest): void {
  if (options.purpose !== 'compaction' || options.sessionId === undefined) return
  const transaction = transactions.get(String(options.sessionId))
  if (transaction === undefined) return
  if (typeof options.provider !== 'string' || typeof options.model !== 'string'
    || options.provider === '' || options.model === '') return
  const note = noteForCall(transaction.intervention, options)
  transaction.calls.push({
    ...callRouteOf(options),
    ...(note === undefined ? {} : { note }),
  })
  // A note belongs to exactly one request; a later call cannot inherit it.
  transaction.intervention = undefined
}

/** Hand the reroute listener's observation to the next call it sees. */
function setIntervention(
  transactions: Map<string, CompactionTransaction>,
  sessionId: unknown,
  intervention: CompactionIntervention | undefined,
): void {
  if (sessionId === undefined) return
  const transaction = transactions.get(String(sessionId))
  if (transaction !== undefined) transaction.intervention = intervention
}

/**
 * Follow one compaction transaction through the session log.
 *
 * `compaction/start` copies the committed chat route, so the rule resolved at
 * the end describes the model that owned the fold, not one selected later. The durable
 * `compaction/summary` names the model that rewrote the history; the effort is
 * not in that event, so it comes from the request the waterfall observed. The
 * record lands after `compaction/end`, when both facts exist and a failed
 * attempt can report its error instead of a checkpoint row.
 */
function trackCompactionEvent(
  ctx: Context,
  rawConfig: unknown,
  session: unknown,
  event: SessionEvent | undefined,
  transactions: Map<string, CompactionTransaction>,
  guardTriggers: Map<string, GuardFoldTrigger>,
  activeRoutes: Map<string, SummaryTarget>,
  writeRecord: ApplyHooks['record'],
): void {
  if (session === undefined || event === undefined) return
  const key = String((session as { id?: unknown }).id ?? '')
  if (key === '') return

  if (event.type === 'compaction/start') {
    const data = event.data ?? {}
    // A guard transaction already chose its target, and after a model switch
    // the header still names the previous chat route, so its own choice wins.
    // Otherwise the rule is resolved from the route this transaction is for,
    // copied now because the header may advance before the row is written.
    const guardTarget = activeRoutes.get(key)
    const ruleRoute = selectedRouteOf(ctx, session)
    const trigger = guardTriggers.get(key)
      ?? (data.sourceCommandId !== undefined ? 'manual' : 'auto')
    transactions.set(key, {
      calls: [],
      trigger,
      ...(typeof data.compactionId === 'string' ? { compactionId: data.compactionId } : {}),
      ...(guardTarget === undefined ? {} : { guardTarget }),
      ...(ruleRoute === undefined ? {} : { ruleRoute }),
    })
    return
  }

  const transaction = transactions.get(key)
  if (transaction === undefined) return

  if (event.type === 'compaction/summary') {
    const data = event.data ?? {}
    if (transaction.compactionId !== undefined && data.compactionId !== transaction.compactionId) return
    if (typeof data.provider === 'string' && typeof data.model === 'string'
      && data.provider !== '' && data.model !== '') {
      transaction.summary = { provider: data.provider, model: data.model }
    }
    return
  }

  if (event.type !== 'compaction/end') return
  transactions.delete(key)
  if (transaction.compactionId !== undefined && typeof event.data?.compactionId === 'string'
    && event.data.compactionId !== transaction.compactionId) return
  // The switch is read at the end so a toggle applies to a transaction that is
  // already running; the header route was copied at start for this resolution.
  let config: GuardConfig
  try {
    config = normalizeConfig(rawConfig)
  } catch {
    return
  }
  if (!config.showSummaryRoute) return
  // A guard fold already chose the rule it runs under. If that rule has no
  // target, the absence is the answer; falling back to the header would apply
  // the previous chat model's rule to a fold started for the current one.
  const guardFold = transaction.trigger === 'guard-soft' || transaction.trigger === 'guard-line'
  const expected = guardFold
    ? transaction.guardTarget
    : transaction.ruleRoute === undefined
      ? undefined
      : ruleFor(config, transaction.ruleRoute)?.summaryTarget
  const call = pickCompactionCall(transaction.calls, transaction.summary)
  const provider = transaction.summary?.provider ?? call?.provider
  const model = transaction.summary?.model ?? call?.model
  // A transaction that failed before any summary request never names a route;
  // there is nothing to verify, so it leaves no row.
  if (provider === undefined || model === undefined) return
  const observed = call !== undefined
  const rawError = event.data?.error
  const payload = compactionRecord({
    provider,
    model,
    ...(expected === undefined ? {} : { expected }),
    ...(call?.reasoningEffort === undefined ? {} : { reasoningEffort: call.reasoningEffort }),
    observed,
    trigger: transaction.trigger,
    ...(call?.note === undefined ? {} : { note: call.note }),
    ...(typeof rawError === 'string' && rawError.length > 0 ? { error: rawError } : {}),
  })
  // Appending inside this dispatch is a reentrant write; the record lands once
  // the publication boundary closes.
  queueMicrotask(() => {
    void (async () => {
      try {
        if (writeRecord === undefined) await appendCompactionRecord(ctx, session, payload)
        else await writeRecord(session, COMPACTION_RECORD, payload)
      } catch (error) {
        ctx.logger.warn(`surcharge guard: could not record the compaction route (${error instanceof Error ? error.message : String(error)})`)
      }
    })()
  })
}

/**
 * Compact one range through a Basic backend configured with a summary route.
 *
 * `compactRegion` takes only a range, an agent and a signal, and Basic keeps
 * its summary route in instance state, so a per-rule model cannot be passed
 * through that call. Instead this mounts a second Basic instance inside its
 * own `compaction` realm for the duration of one transaction and disposes it
 * afterwards: two sessions compacting at once never share or overwrite each
 * other's route, and the session's own backend is never rebound.
 *
 * A rule that also picks a reasoning effort isolates `llm` in that same realm
 * and provides an effort-bound view of it, so the override reaches this
 * transaction's summary call and no other.
 *
 * The class comes from the backend the preset already mounted, so no second
 * copy of the runtime is imported. Basic configures a summary route through
 * `summarizationProvider`/`summarizationModel`, which is also how a subclass
 * of it can be recognised: a backend without that contract is reported rather
 * than mounted with settings it does not understand.
 */
async function compactWithSummaryTarget(ctx: Context, backend: CompactionService, rule: Rule, range: { start: number, end: number }, agent: unknown, signal: AbortSignal, bound: LlmService | undefined, activeRoutes: Map<string, SummaryTarget>): Promise<CompactionResult> {
  const { summaryTarget } = rule
  const route = `${summaryTarget!.provider}/${summaryTarget!.model}`
  // The reroute listener reads the session header, which still names the
  // PREVIOUS chat route until the next request is built. Mark this transaction
  // while it runs so the listener cannot mistake its explicit route for an
  // un-routed manual fold and overwrite it with the old header's rule.
  const session = (agent as { session?: SessionLike } | null | undefined)?.session
  const transactionKey = session === undefined ? undefined : String(session.id)
  if (transactionKey !== undefined) activeRoutes.set(transactionKey, summaryTarget!)
  try {
    const config = backend.config
    const supportsRoute = typeof config?.summarizationProvider === 'string'
      && typeof config?.summarizationModel === 'string'
    const Engine = backend.constructor
    if (!supportsRoute || typeof Engine !== 'function') {
      throw new Error('a per-rule summary model needs a Basic-style compaction backend')
    }
    // Keep the budget the existing policy already priced summaries with, so the
    // replacement is not truncated at a different cap.
    const policy = config.modelPolicies?.find(({ provider, model }) => (
      provider === rule.provider && model === rule.model
    ))
    const maxTokens = policy?.maxTokens ?? config.maxTokens
    signal.throwIfAborted()

    const realm = bound === undefined ? ctx.isolate('compaction') : ctx.isolate('compaction').isolate('llm')
    let release
    try {
      // Registered before the backend so its first dependency check already
      // sees the bound view; the realm is fresh per transaction, so no other
      // summary call can resolve it.
      release = bound === undefined ? undefined : realm.provide('llm', bound)
      const fiber = realm.plugin(Engine, {
        auto: false,
        summarizationProvider: summaryTarget!.provider,
        summarizationModel: summaryTarget!.model,
        ...(maxTokens === undefined ? {} : { maxTokens }),
      })
      try {
        const active = await fiber
        signal.throwIfAborted()
        const engine = active.ctx.get<CompactionService>('compaction')
        if (engine === undefined) throw new Error('the isolated compaction backend did not start')
        return await engine.compactRegion(range.start, range.end, agent, signal)
      } finally {
        await fiber.dispose()
      }
    } finally {
      await release?.()
    }
  } catch (error) {
    // Cancellation keeps its own identity; only a summary failure is renamed.
    signal.throwIfAborted()
    throw new Error(`summary via ${route} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  } finally {
    if (transactionKey !== undefined) activeRoutes.delete(transactionKey)
  }
}

/** The next request has not been built yet. Reprice the committed history for
 * the selected route, using the previous tool envelope only as a proxy. */
function projectedHeader(session: SessionLike, selection: Route & { reasoningEffort?: string }): RequestHeader {
  const { provider, model, reasoningEffort } = selection
  const previous = session.requestHeader()
  const sameRoute = previous?.config.provider === provider && previous.config.model === model
  const config = { ...(sameRoute ? previous.config : {}), provider, model }
  if (reasoningEffort !== undefined) config.reasoningEffort = reasoningEffort
  else if (sameRoute && previous.adapterDefaults?.reasoningEffort !== true) delete config.reasoningEffort
  const adapterDefaults = sameRoute ? { ...previous.adapterDefaults } : {}
  if (reasoningEffort !== undefined) delete adapterDefaults.reasoningEffort
  return {
    config,
    ...(Object.keys(adapterDefaults).length > 0 ? { adapterDefaults } : {}),
    ...(previous?.tools === undefined ? {} : { tools: previous.tools }),
  }
}

/** A step the guard refused to dispatch because it prices at or above the line. */
class SurchargeLineError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SurchargeLineError'
  }
}

/**
 * Whole-prompt heuristic price of the request that is about to be dispatched.
 *
 * The pre-step estimate anchors on the provider's own count and only prices the
 * delta. At the dispatch boundary there is no count to anchor on, so this
 * prices every message and the tool schemas at the route's observed ratio.
 */
function boundaryTokens(meter: TokenMeterService, options: StreamRequest, ratio: number | undefined): number {
  const scale = Number.isFinite(ratio) && ratio >= 1 ? ratio : 1
  let total = estimateToolsTokens(options)
  for (const message of options.messages ?? []) total += meter.estimateMessage(message)
  return Math.round(total * scale)
}

/** Attempt state for one turn of one session, route included. */
function budgetFor(attempts: WeakMap<SessionLike, AttemptBudget>, session: SessionLike, turn: number, selection: Route): AttemptBudget {
  let budget = attempts.get(session)
  if (budget === undefined || budget.turn !== turn
    || budget.provider !== selection.provider || budget.model !== selection.model) {
    budget = {
      turn,
      provider: selection.provider,
      model: selection.model,
      attempts: 0,
      reported: new Set(),
    }
    attempts.set(session, budget)
  }
  return budget
}

/**
 * Calibration ratio for one session and route.
 *
 * Kept per route so switching models mid-session does not carry one
 * tokenizer's expansion factor onto another, and per session so a long-lived
 * conversation does not leak its ratio into a fresh one.
 */
function ratioFor(calibrations: WeakMap<SessionLike, Map<string, number>>, dispatchRatios: Map<string, number>, session: SessionLike, selection: Route, measurement: Measurement, header: RequestHeader): number {
  let routes = calibrations.get(session)
  if (routes === undefined) {
    routes = new Map()
    calibrations.set(session, routes)
  }
  const key = `${selection.provider}\u0000${selection.model}`
  const ratio = blendRatio(routes.get(key), observedRatio(measurement, header))
  routes.set(key, ratio)
  // The dispatch-time backstop has no session object, only its id.
  dispatchRatios.set(`${String(session.id)}\u0000${key}`, ratio)
  return ratio
}

async function enforce(ctx: Context, config: GuardConfig, event: PreStepEvent, messages: ChatMessage[], attempts: WeakMap<SessionLike, AttemptBudget>, calibrations: WeakMap<SessionLike, Map<string, number>>, dispatchRatios: Map<string, number>, activeRoutes: Map<string, SummaryTarget>, guardTriggers: Map<string, GuardFoldTrigger>, generation: number | undefined): Promise<void> {
  const { agent, signal, modelSelection, turn } = event
  const selection = modelSelection ?? agent.model?.current()
  if (selection === undefined) return
  const rule = ruleFor(config, selection)
  if (rule === undefined) return

  const { session } = agent
  const meter = ctx.tokenMeter
  const header = projectedHeader(session, selection)
  const pendingTokens = messages.reduce((total, message) => total + meter.estimateMessage(message), 0)
  const line = rule.surchargeAtTokens
  const cap = Math.max(1, line - config.safetyMarginTokens)
  const scope = `surcharge guard (${rule.provider}/${rule.model})`
  // Native compaction and any other pre-step middleware have already run by
  // the time this executes. A surface they replaced in this same step is a
  // compaction the guard must not repeat: it would rewrite the checkpoint that
  // step just wrote for no additional reclaim. The line's emergency fold below
  // is different: it folds deeper because the request is still over.
  const surface = session.surface
  if (generation !== undefined && surface?.replaceGeneration !== undefined
    && surface.replaceGeneration !== generation) {
    ctx.logger.info(`${scope}: skipped; this step already folded history elsewhere`)
    return
  }
  const measure = () => meter.measure(session, header)
  let measurement = measure()
  // The provider's own count for the committed history plus a heuristic delta
  // is not the size of the next request. Price the delta and the admitted
  // messages at the route's observed expansion factor, or a fixed 4-chars
  // denominator quietly spends the whole safety margin.
  let ratio = ratioFor(calibrations, dispatchRatios, session, selection, measurement, header)
  let projected = calibratedPressure(measurement, pendingTokens, ratio)
  if (projected < cap || signal.aborted) return

  // Re-price the current surface without re-learning the ratio: the anchored
  // usage sample is invariant across a fold or prune, and blending it again
  // would decay the ratio a second time in the same step.
  const reread = () => {
    measurement = measure()
    projected = calibratedPressure(measurement, pendingTokens, ratio)
  }
  const budget = budgetFor(attempts, session, turn, selection)
  const warn: (reason: string) => void = reason => ctx.logger.warn(
    `${scope}: ${reason}; continuing with an estimated ${projected} prompt tokens `
    + `(trigger ${cap}, surcharge line ${line})`,
  )
  // One report per reason between attempts: a state that persists across the
  // steps of a turn should not write the same line at every one of them.
  const warnOnce: (key: string, reason: string) => void = (key, reason) => {
    if (budget.reported.has(key)) return
    budget.reported.add(key)
    warn(reason)
  }

  /**
   * Run one transaction the guard itself started.
   *
   * The marker is read when `compaction/start` lands, which is the only
   * moment that event says who initiated it: the session log carries no
   * trigger of its own for a guard fold.
   */
  const foldedByGuard = async (trigger: GuardFoldTrigger, run: () => Promise<CompactionResult>): Promise<CompactionResult> => {
    const key = String(session.id)
    guardTriggers.set(key, trigger)
    try {
      return await run()
    } finally {
      guardTriggers.delete(key)
    }
  }

  /**
   * Hold the surcharge line as a hard boundary.
   *
   * Native compaction treats the model's context window the same way, except
   * the provider is what rejects an over-window request. Nothing rejects a
   * surcharge line: the provider accepts it and bills the higher rate. So the
   * guard reproduces native recovery locally: prune tool results without a
   * model call, force one depth-zero fold, and if the request is still priced
   * at or above the line, refuse to dispatch it.
   */
  async function enforceLine({ foldable = true } = {}) {
    if (!config.enforceLine || signal.aborted || projected < line) return
    const pruner = prunerFor(ctx, agent)
    if (pruner !== undefined) {
      try {
        const pruned = pruner.pruneSession(session)
        if (pruned.pruned.length > 0) {
          ctx.logger.info(`${scope}: pruned ${pruned.pruned.length} tool results `
            + `(${pruned.charsRemoved} chars) to stay under the ${line}-token line`)
          reread()
        }
      } catch (error) {
        if (signal.aborted) return
        ctx.logger.warn(`${scope}: tool-result pruning failed: ${error instanceof Error ? error.message : String(error)}`
          + '; trying a fold')
      }
    }
    if (projected < line || signal.aborted) return
    const compaction = foldable ? compactionFor(ctx, agent) : undefined
    if (compaction !== undefined) {
      try {
        const bound = await resolveSummaryEffort(ctx, rule!, signal)
        if (signal.aborted) return
        const floor = foldFloor(cap)
        const range = selectRange(session, measure().nodes, 0, floor)
        if (range !== undefined) {
          const before = projected
          await foldedByGuard('guard-line', () => rule!.summaryTarget === undefined
            ? compaction.compactRegion(range.start, range.end, agent, signal)
            : compactWithSummaryTarget(ctx, compaction, rule!, range, agent, signal, bound, activeRoutes))
          if (signal.aborted) return
          reread()
          budget.attempts = 0
          ctx.logger.info(`${scope}: emergency fold for the line; estimated ${before} → ${projected} prompt tokens`)
        }
      } catch (error) {
        if (signal.aborted) return
        ctx.logger.warn(`${scope}: ${error instanceof Error ? error.message : String(error)}`)
        // The transaction may have committed before its cleanup failed; price
        // the replacement surface instead of the pre-fold estimate.
        reread()
      }
    }
    if (projected < line || signal.aborted) return
    throw new SurchargeLineError(
      `${scope}: the next request is estimated at ${projected} prompt tokens, at or above the `
      + `${line}-token surcharge line; pruning and compaction could not lower it, so the step `
      + 'was blocked instead of sent',
    )
  }

  const policy = attemptPolicy({ attempts: budget.attempts, maxAttempts: config.maxAttempts })
  if (policy === 'exhausted') {
    if (projected >= line) warnOnce('exhausted', 'summary budget exhausted, surcharge possible')
    return enforceLine()
  }
  const compaction = compactionFor(ctx, agent)
  if (compaction === undefined) {
    warn('no compaction service')
    return enforceLine()
  }
  // A summary effort the route cannot serve is settled before the first
  // attempt is spent: a mis-set level must not disable the rule's protection
  // for the rest of the turn. It is reported once per step and the guard
  // stops trying, because no later attempt could succeed either.
  let bound
  try {
    bound = await resolveSummaryEffort(ctx, rule, signal)
  } catch (error) {
    if (signal.aborted) return
    warn(error instanceof Error ? error.message : String(error))
    // A mis-set level cannot succeed on a retry, but pruning and the hard
    // line still apply.
    return enforceLine({ foldable: false })
  }
  if (signal.aborted) return

  // Depth follows the gap: a tail that keeps the configured ratio cannot close
  // a large gap, and chasing the remainder in a second fold only rewrites the
  // checkpoint the first one wrote.
  const floor = foldFloor(cap)
  const surfaceTokens = measurement.surfaceTokens
    ?? measurement.nodes.reduce((total, node) => total + node.tokens, 0)
  const retain = retentionBudget({
    cap,
    projected,
    surfaceTokens,
    retainTokens: Math.floor(cap * config.retainRatio),
    summaryTokens: floor.summaryTokens,
  })
  const range = selectRange(session, measurement.nodes, retain, floor)
  if (range === undefined) {
    // A refusal costs no attempt, so a phantom pressure would otherwise repeat
    // this line on every step of the turn. The surface it judged is unchanged
    // between them, so one report per turn is enough; the next turn re-checks.
    warnOnce('refused', 'no safe history range worth folding')
    return enforceLine()
  }
  const before = projected
  budget.attempts += 1
  budget.reported.clear()
  let result
  try {
    result = await foldedByGuard('guard-soft', () => rule.summaryTarget === undefined
      ? compaction.compactRegion(range.start, range.end, agent, signal)
      : compactWithSummaryTarget(ctx, compaction, rule, range, agent, signal, bound, activeRoutes))
  } catch (error) {
    if (signal.aborted) return
    // A failed summary is one spent attempt, not a reason to stop protecting
    // the turn: the next step may still succeed, and the line still applies.
    warn(error instanceof Error ? error.message : String(error))
    // A committed fold whose cleanup failed still shrank the surface.
    reread()
    return enforceLine()
  }
  if (signal.aborted) return
  reread()
  ctx.logger.info(`${scope}: folded ${result.shadowedSeqs.length} nodes; estimated ${before} → ${projected} prompt tokens`)
  if (projected >= before) {
    warn('compaction did not lower the estimated pressure')
    return enforceLine()
  }
  // A fold that helped re-arms the budget: protection that is working must not
  // be what disables protection for the rest of a long turn.
  budget.attempts = 0
  if (projected >= cap) {
    warn(projected >= line ? 'still at or above the surcharge line' : 'still within the safety margin')
  }
  return enforceLine()
}

/**
 * The route the session's NEXT request will use.
 *
 * The header only advances when a request is built, so during a model switch it
 * still names the previous model — and DSH's own switch compaction summarizes
 * exactly in that window. The `modelSelection` projection exposes `next`
 * (pending, else the last used route), which is the route the rule has to be
 * matched against. It falls back to the header when the service or the
 * projection is unavailable; with nothing pending the two are the same value.
 */
function selectedRoute(ctx: Context, session: SessionLike, header: Route | undefined): Route | undefined {
  try {
    const projections = ctx.get<SessionProjectionsService>('sessionProjections')
    if (projections !== undefined && typeof projections.snapshot === 'function') {
      const next = projections.snapshot(session, ['modelSelection'])?.values?.modelSelection?.next
      if (typeof next?.provider === 'string' && next.provider !== ''
        && typeof next.model === 'string' && next.model !== '') {
        return { provider: next.provider, model: next.model }
      }
    }
  } catch { /* the header is still a usable answer */ }
  return header === undefined ? undefined : { provider: header.provider, model: header.model }
}

/**
 * Point one compaction summary at the model its rule chose.
 *
 * Manual `/compact` and DSH's own pressure compaction summarize through the
 * preset's Basic backend, which keeps no route of its own and so inherits the
 * session's last request route. A rule's summary model should cover those too,
 * and every summary passes through this one seam, so the request is rewritten
 * here. The waterfall hands all listeners the same request object and `next()`
 * takes no arguments, so the object has to change in place for the adapter —
 * which resolves its provider from that object after the chain — to dispatch
 * the new route. Basic records `options.provider`/`options.model` on the
 * checkpoint it writes, so the durable `compaction/summary` then names the
 * model that really ran.
 *
 * The rule is matched against the model the NEXT request will use — the
 * `modelSelection` projection's `next`, pending switch included — because DSH
 * compacts for a model switch before the header advances, and the header would
 * still name the model being left behind. Which requests count as un-routed is
 * still decided by the route they were built on, so a summary built on the old
 * route is rewritten to the new model's summary target.
 *
 * Only an un-routed summary is rewritten: one still aimed at the session's own
 * route. A call already at the rule's target keeps the effort its own caller
 * chose, and the rule only fills an empty one; a call some other component
 * already pointed at a different route — or marked as explicitly routed — is
 * left alone rather than fought over.
 *
 * The guard's own isolated transaction is marked while it runs, and every
 * request it dispatches carries {@link EXPLICIT_ROUTE}. Its route was chosen
 * from the CURRENT selection, while the session header still names the previous
 * chat route; without the marker, a manual fold for a new model could be
 * rewritten by the old route's rule, and a co-loaded router could reroute the
 * transaction through its workspace chain and leave `compaction/summary`
 * naming a model that never ran. The marker, not the header, decides those
 * cases.
 *
 * @param ctx - context providing the `sessions` service.
 * @param config - normalized configuration for this event.
 * @param options - the outgoing request, mutated in place when it is rewritten.
 * @param warned - routes whose frozen request was already reported.
 * @param activeRoutes - session id to the route a guard transaction is using.
 * @param transactions - open compactions, so the transcript row can name what happened.
 */
function routeCompaction(ctx: Context, config: GuardConfig, options: StreamRequest, warned: Set<string>, activeRoutes: Map<string, SummaryTarget>, transactions: Map<string, CompactionTransaction>): void {
  if (options.purpose !== 'compaction' || options.sessionId === undefined) return
  // A note describes one request only; a stale one from an earlier attempt
  // must not attach itself to this call if the listener returns early.
  const transaction = transactions.get(String(options.sessionId))
  if (transaction !== undefined) transaction.intervention = undefined
  // Another rerouter already owns this request: `dsh-summary-router` marks the
  // attempts it dispatches, and any layer can mark a route it chose on purpose.
  // Fighting those would send the summary somewhere the caller never sees.
  if ((options as any)[ROUTED_BY_ROUTER] === true || (options as any)[EXPLICIT_ROUTE] === true) return
  // This request belongs to a guard transaction that already carries its own
  // route; the session header may still name an older chat model.
  if (activeRoutes.has(String(options.sessionId))) return
  let session: SessionLike | undefined
  try {
    const sessions = ctx.get<SessionsService>('sessions')
    if (sessions === undefined || typeof sessions.get !== 'function') return
    session = sessions.get(options.sessionId)
  } catch {
    return
  }
  if (typeof session?.requestHeader !== 'function') return
  const found = summaryTargetForSession(ctx, config, session)
  if (found?.target === undefined) return
  const { routed, target } = found
  const before = callRouteOf(options)
  // `routed` is the route this request was built on, not the rule's route: a
  // pending model switch keeps the request on the old route while the new
  // model's rule decides where it goes.
  const onRouted = options.provider === routed.provider && options.model === routed.model
  const onTarget = options.provider === target.provider && options.model === target.model
  if (!onRouted && !onTarget) {
    setIntervention(transactions, options.sessionId, { note: 'foreign', before })
    return
  }
  const effort = target.reasoningEffort
  const routeChanged = !onTarget
  // A request already aimed at the target keeps whatever effort its own caller
  // chose; the rule only fills an empty one. Overwriting it would contradict
  // the documented contract and silently overrule another component's plan.
  if (!routeChanged && (effort === undefined || options.reasoningEffort !== undefined)) return
  if (Object.isFrozen(options)) {
    setIntervention(transactions, options.sessionId, { note: 'frozen', before })
    // One warning per session and target: a frozen request in a second session
    // is a second thing the operator needs to see.
    const key = `${String(options.sessionId)}\u0000${target.provider}\u0000${target.model}`
    if (!warned.has(key)) {
      warned.add(key)
      ctx.logger.warn(`surcharge guard: the compaction request for ${target.provider}/${target.model} is frozen; `
        + `leaving it on ${options.provider}/${options.model}`)
    }
    return
  }
  const from = `${options.provider}/${options.model}`
  options.provider = target.provider
  options.model = target.model
  if (effort !== undefined) options.reasoningEffort = effort
  if (routeChanged) {
    setIntervention(transactions, options.sessionId, { note: 'routed', before, after: callRouteOf(options) })
    ctx.logger.info(`surcharge guard: routed a compaction summary from ${from} to ${target.provider}/${target.model}`)
  }
}

/** All fields are volatile so edits apply without restarting a running agent. */
export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  rules: z.array(z.object({
    provider: z.string().required(),
    model: z.string().required(),
    surchargeAtTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).required(),
    enabled: z.boolean().default(true),
    /** Absent means the session's own summary route. */
    summaryTarget: z.union([z.const(null), z.object({
      provider: z.string().required(),
      model: z.string().required(),
      /** Absent means the route's own default effort. */
      reasoningEffort: z.string(),
    })]).default(null),
  })).default([]).volatile(),
  safetyMarginTokens: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(DEFAULTS.safetyMarginTokens).volatile(),
  retainRatio: z.number().min(0.01).max(0.9).default(DEFAULTS.retainRatio).volatile(),
  /** Unhelpful attempts allowed between folds; a helpful fold re-arms it. */
  maxAttempts: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(DEFAULTS.maxAttempts).volatile(),
  /** Refuse to dispatch a request priced at or above the line. */
  enforceLine: z.boolean().default(DEFAULTS.enforceLine).volatile(),
  /** Record each compaction's requested route for the transcript row. */
  showSummaryRoute: z.boolean().default(DEFAULTS.showSummaryRoute).volatile(),
})

export const inject = ['tokenMeter']

export function apply(ctx: Context, rawConfig: any, hooks: ApplyHooks = {}) {
  // Per-session attempt state and per-route token calibration; both are keyed
  // weakly so a finished session is collected with its guard state. The
  // dispatch-time gate has no session object, only its id.
  const attempts = new WeakMap()
  const calibrations = new WeakMap()
  const dispatchRatios = new Map()
  /** Summary routes whose request could not be rewritten because it was frozen. */
  const frozenRoutes = new Set<string>()
  /** Route of each session's in-flight guard transaction, keyed by session id. */
  const activeRoutes = new Map<string, SummaryTarget>()
  /** Open compaction transactions, keyed by session id, for the transcript row. */
  const compactions = new Map<string, CompactionTransaction>()
  /** Why the guard started the fold whose `compaction/start` has not landed yet. */
  const guardTriggers = new Map<string, GuardFoldTrigger>()

  ctx.on('session/event', (session: unknown, event: SessionEvent | undefined) => {
    trackCompactionEvent(ctx, rawConfig, session, event, compactions, guardTriggers, activeRoutes, hooks.record)
  })

  ctx.on('agent/pre-step', async (event: PreStepEvent, next: () => Promise<StepDecision>) => {
    // Let native compaction and other downstream middleware run first, then
    // price the messages the step will admit (not just the original inbox).
    // Their surface replacement is recorded so this step is not compacted twice.
    const generation = event.agent.session.surface?.replaceGeneration
    const decision = await next()
    const { signal } = event
    if (decision.kind !== 'enter' || signal.aborted) return decision
    try {
      const config = normalizeConfig(rawConfig)
      if (!config.enabled || config.rules.length === 0 || config.maxAttempts === 0) return decision
      await enforce(ctx, config, event, decision.messages, attempts, calibrations, dispatchRatios, activeRoutes, guardTriggers, generation)
    } catch (error) {
      // A refused dispatch is the one failure this middleware must propagate:
      // swallowing it would send the over-line request it exists to prevent.
      if (error instanceof SurchargeLineError) throw error
      if (!signal.aborted) {
        ctx.logger.warn(`surcharge guard: ${error instanceof Error ? error.message : String(error)}; continuing the step`)
      }
    }
    return decision
  }, { prepend: true })

  /**
   * Last line of defence at the dispatch boundary.
   *
   * The pre-step estimate anchors on the previous provider count and can drift
   * once the loop refreshes the system prompt or admits late context. This
   * prices the exact outgoing request instead, with the same route ratio. A
   * compaction summary is exempt: it is the recovery mechanism, and its own
   * route may be a different, unguarded model. Before that exemption, a
   * summary is pointed at the model its rule chose — including the manual and
   * native folds the guard did not start.
   */
  ctx.on('llm/stream', (options: StreamRequest, next: () => unknown) => {
    const config = normalizeConfig(rawConfig)
    if (config.enabled) {
      // Routing is a rule setting, not part of the line policy: turning the
      // attempt budget or the hard line off must not move summaries back onto
      // the chat model.
      routeCompaction(ctx, config, options, frozenRoutes, activeRoutes, compactions)
      if (config.maxAttempts !== 0 && config.enforceLine
        && options.purpose === undefined && options.sessionId !== undefined) {
        const rule = ruleFor(config, options)
        if (rule !== undefined) {
          const ratio = dispatchRatios.get(`${String(options.sessionId)}\u0000${options.provider}\u0000${options.model}`)
          const estimated = boundaryTokens(ctx.tokenMeter, options, ratio)
          // NaN is not below the line; only a finite, strictly lower estimate
          // may pass, so a non-finite meter answer is blocked rather than sent.
          if (!(estimated < rule.surchargeAtTokens)) {
            throw new SurchargeLineError(
              `surcharge guard (${rule.provider}/${rule.model}): the request is priced at ${estimated} prompt tokens, `
              + `at or above the ${rule.surchargeAtTokens}-token surcharge line; blocked before dispatch`,
            )
          }
        }
      }
    }
    // Observe after the remaining listeners have run: a rewrite by another
    // component is then the route the adapter actually receives, not the one
    // this listener saw first.
    const stream = next()
    observeCompactionCall(compactions, options)
    return stream
  }, { global: true, prepend: true })

  // A disposed session's ratios and warnings cannot be read again; drop them so
  // a long-lived process does not accumulate one entry per session ever opened.
  ctx.on('session/disposed', session => {
    const id = String(session.id)
    const prefix = `${id}\u0000`
    for (const key of dispatchRatios.keys()) if (key.startsWith(prefix)) dispatchRatios.delete(key)
    for (const key of frozenRoutes.keys()) if (key.startsWith(prefix)) frozenRoutes.delete(key)
    compactions.delete(id)
    guardTriggers.delete(id)
  })
}

