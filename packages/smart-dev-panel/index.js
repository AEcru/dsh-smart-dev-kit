/**
 * Host half of dsh-smart-dev-panel.
 *
 * Serves `POST /api/dsh-smart-dev-panel/snapshot` to the browser half:
 * a per-session, per-task read model assembled from
 *   - existing client projections (`todos`, `tokenUsage`, `contextPressure`,
 *     `contextBreakdown`, `sessionStats`, `subagentCatalog`);
 *   - a light fold over the session log (title, preset, running, tool calls,
 *     subagent settle/message notices) for values no projection exposes.
 *
 * The fold is rebuilt from `snapshotEvents()` on each request; sessions hold
 * at most a few thousand events and the client polls every few seconds.
 */
import { costPayloadOf, foldEvents, foldSession, totalsOf } from './session-fold.js'

export const name = 'dsh-smart-dev-panel'

export const inject = [
  'connection',
  'sessionQuery',
  'sessions',
  'sessionProjectionCache',
  'sessionProjections',
]

const ROUTE = '/api/dsh-smart-dev-panel/snapshot'
const PARENT_KEYS = [
  'todos',
  'tokenUsage',
  'contextPressure',
  'contextBreakdown',
  'sessionStats',
  'subagentCatalog',
]
const CHILD_KEYS = ['tokenUsage', 'sessionStats']

const MAX_JOBS = 60
const MAX_TEXT = 220
const MAX_TOOLS = 80
const MAX_TOOL_STATS = 12

const json = (value) =>
  Response.json(value, { headers: { 'cache-control': 'no-store' } })
const fail = (code, message) => json({ ok: false, error: { code, message } })

const text = (value) => (typeof value === 'string' ? value : '')
const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
const clip = (value, max = MAX_TEXT) => {
  const s = text(value)
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/** Read a projection snapshot for a live session, or a cached one for a cold session. */
function readProjections(ctx, sessionId, header, keys) {
  const projections = ctx.get('sessionProjections')
  const cache = ctx.get('sessionProjectionCache')
  const sessions = ctx.get('sessions')
  try {
    const live = sessions?.get?.(sessionId)
    if (live) {
      const snapshot = projections?.snapshot?.(live, keys)
      if (snapshot && typeof snapshot === 'object') return snapshot.values ?? {}
    }
    const cached = cache?.cachedSnapshot?.(header, keys)
    if (cached && typeof cached === 'object') return cached.values ?? {}
  } catch {
    // degrade to the fold only
  }
  return {}
}

function pressureOf(value) {
  if (!value || typeof value !== 'object') return undefined
  return {
    contextWindow: num(value.contextWindow),
    pressureTokens: num(value.pressureTokens),
    projectedTokens: num(value.projectedTokens),
    surfaceTokens: num(value.surfaceTokens),
  }
}

function breakdownOf(value) {
  if (!value || typeof value !== 'object') return undefined
  return {
    systemTokens: num(value.systemTokens),
    toolsTokens: num(value.toolsTokens),
    messageTokens: num(value.messageTokens),
  }
}

function statsOf(value, fold) {
  const stats = value && typeof value === 'object' ? value : {}
  const merged = {
    turns: num(stats.turns) ?? fold.turns,
    steps: num(stats.steps) ?? fold.steps,
    toolCalls: fold.toolCalls,
    llmMs: num(stats.llmMs),
    toolMs: num(stats.toolMs),
    ttftMs: num(stats.ttftMs),
    decodeMs: num(stats.decodeMs),
    decodeTokens: num(stats.decodeTokens),
  }
  return merged
}

/** Aggregate tool calls by name for the distribution list. */
function toolStatsOf(tools) {
  const map = new Map()
  for (const tool of tools) {
    const name = text(tool?.name)
    if (!name) continue
    const row = map.get(name) ?? { name, calls: 0, failed: 0, totalMs: 0, timed: 0 }
    row.calls += 1
    if (tool.status === 'failed') row.failed += 1
    if (typeof tool.durationMs === 'number') {
      row.totalMs += tool.durationMs
      row.timed += 1
    }
    map.set(name, row)
  }
  return [...map.values()]
    .map((row) => ({
      name: row.name,
      calls: row.calls,
      failed: row.failed,
      avgMs: row.timed > 0 ? Math.round(row.totalMs / row.timed) : undefined,
    }))
    .sort((a, b) => b.calls - a.calls || b.failed - a.failed)
    .slice(0, MAX_TOOL_STATS)
}

/** Short git status of the session cwd; read-only, time-boxed and cached. */
const gitCache = new Map()
async function gitStatusFor(cwd) {
  if (!cwd) return undefined
  const now = Date.now()
  const cached = gitCache.get(cwd)
  if (cached && now - cached.at < 8000) return cached.value
  let value
  try {
    const { execFile } = await import('node:child_process')
    const output = await new Promise((resolve) => {
      execFile(
        'git',
        ['status', '--porcelain=v1', '-b'],
        { cwd, timeout: 2500, windowsHide: true, maxBuffer: 128 * 1024 },
        (error, stdout) => resolve(error ? '' : String(stdout ?? '')),
      )
    })
    if (output) {
      const lines = output.split('\n').filter((line) => line.trim() !== '')
      const head = lines[0] && lines[0].startsWith('## ') ? lines[0].slice(3) : ''
      const branch = head.split('...')[0].split(' ')[0] || undefined
      const changed = lines.slice(1)
      value = {
        branch,
        dirty: changed.length,
        files: changed.slice(0, 12).map((line) => clip(line.trim(), 100)),
      }
    }
  } catch {
    // git missing, not a repository, or not permitted: the panel simply omits it
    value = undefined
  }
  gitCache.set(cwd, { at: now, value })
  return value
}

/** Header map from the session catalog. */
async function sessionHeaders(ctx) {
  const map = new Map()
  try {
    const rows = await ctx.get('sessionQuery').listSessions()
    for (const row of Array.isArray(rows) ? rows : []) {
      const header = row?.header ?? row
      if (header && typeof header.id === 'string') map.set(header.id, header)
    }
  } catch {
    // an empty catalog still serves the current session
  }
  return map
}

const coldFoldCache = new Map()
const COLD_FOLD_TTL_MS = 10000

/** Read a cold session's own events through sessionQuery and fold them (briefly cached). */
async function readColdFold(ctx, sessionId) {
  const query = ctx.get('sessionQuery')
  if (!query || typeof query.readSession !== 'function') return undefined
  const now = Date.now()
  const cached = coldFoldCache.get(sessionId)
  if (cached && now - cached.at < COLD_FOLD_TTL_MS) return cached.value
  let value
  try {
    const snapshot = await query.readSession(sessionId)
    const from = num(snapshot?.inheritedEventCount) ?? 0
    const events = Array.isArray(snapshot?.events) ? snapshot.events.slice(from) : []
    value = {
      header: snapshot?.session,
      fold: foldEvents(events),
    }
  } catch {
    value = undefined
  }
  if (coldFoldCache.size > 200) coldFoldCache.clear()
  coldFoldCache.set(sessionId, { at: now, value })
  return value
}

/** Local subagent descendants reachable from the session's catalogs. */
async function descendantEntriesOf(ctx, sessionId, headers, directCatalog) {
  try {
    const subagents = ctx.get('subagents')
    if (subagents && typeof subagents.listDescendants === 'function') {
      const rows = await subagents.listDescendants(sessionId)
      if (Array.isArray(rows)) {
        const entries = []
        for (const row of rows) {
          if (!row || row.mode === 'external') continue
          if (row.kind !== 'child' && row.kind !== 'diagnostic') continue
          const id = text(row.id)
          if (!id) continue
          entries.push({
            id,
            parentId: text(row.parentId) || sessionId,
            depth: num(row.depth) ?? 1,
            mode: text(row.mode) || 'unknown',
            label: text(row.label) || text(row.name) || '',
          })
        }
        return entries
      }
    }
  } catch {
    // fall through to header lineage
  }
  const byParent = new Map()
  for (const [id, header] of headers) {
    if (!header || header.origin !== 'subagent') continue
    const parent = text(header.parentSession)
    if (!parent) continue
    const list = byParent.get(parent) ?? []
    list.push({ id, parentId: parent, mode: 'unknown', label: text(header.title) || '' })
    byParent.set(parent, list)
  }
  const entries = []
  const seen = new Set([sessionId])
  const queue = [{ id: sessionId, depth: 0 }]
  while (queue.length > 0) {
    const current = queue.shift()
    for (const child of byParent.get(current.id) ?? []) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      entries.push({ ...child, depth: current.depth + 1 })
      queue.push({ id: child.id, depth: current.depth + 1 })
    }
  }
  if (entries.length > 0) return entries
  if (!Array.isArray(directCatalog)) return []
  return directCatalog
    .map((row) => ({
      id: text(row?.id),
      parentId: sessionId,
      depth: 1,
      mode: text(row?.mode) || 'one-shot',
      label: text(row?.label) || '',
    }))
    .filter((entry) => entry.id && entry.mode !== 'external')
}

function zeroTotals() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
}

function addTotals(left, right) {
  const a = left ?? zeroTotals()
  const b = right ?? zeroTotals()
  const out = {
    input: (a.input ?? 0) + (b.input ?? 0),
    output: (a.output ?? 0) + (b.output ?? 0),
    cacheRead: (a.cacheRead ?? 0) + (b.cacheRead ?? 0),
    cacheWrite: (a.cacheWrite ?? 0) + (b.cacheWrite ?? 0),
  }
  out.total = out.input + out.output + out.cacheRead + out.cacheWrite
  return out
}

const COST_NUMERIC_KEYS = [
  'total',
  'inputMiss',
  'cacheRead',
  'cacheWrite',
  'output',
  'peak',
  'offPeak',
  'pricedTokens',
  'unpricedTokens',
]

function emptyCostSummary() {
  return {
    total: 0,
    inputMiss: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    peak: 0,
    offPeak: 0,
    pricedTokens: 0,
    unpricedTokens: 0,
    unpricedSessions: 0,
    missingSessions: 0,
    models: [],
    unpricedModels: [],
  }
}

function summaryOfFact(fact) {
  const summary = emptyCostSummary()
  if (fact?.cost) {
    for (const key of COST_NUMERIC_KEYS) summary[key] = fact.cost[key] ?? 0
    summary.models = [...(fact.cost.models ?? [])]
    summary.unpricedModels = [...(fact.cost.unpricedModels ?? [])]
    return summary
  }
  const tokens = fact?.tokens ? fact.tokens.total : undefined
  if (typeof tokens === 'number') {
    summary.unpricedTokens = tokens
    summary.unpricedSessions = tokens > 0 ? 1 : 0
  } else {
    summary.missingSessions = 1
  }
  return summary
}

function addCostSummary(target, item) {
  for (const key of COST_NUMERIC_KEYS) target[key] += item[key] ?? 0
  target.unpricedSessions += item.unpricedSessions ?? 0
  target.missingSessions += item.missingSessions ?? 0
  for (const model of item.models ?? []) if (!target.models.includes(model)) target.models.push(model)
  for (const model of item.unpricedModels ?? []) if (!target.unpricedModels.includes(model)) target.unpricedModels.push(model)
  return target
}

function finalizeCost(base, summary, extra = {}) {
  return {
    ...(base ?? {}),
    currency: 'CNY',
    total: summary.total,
    inputMiss: summary.inputMiss,
    cacheRead: summary.cacheRead,
    cacheWrite: summary.cacheWrite,
    output: summary.output,
    peak: summary.peak,
    offPeak: summary.offPeak,
    pricedTokens: summary.pricedTokens,
    unpricedTokens: summary.unpricedTokens,
    unpricedSessions: summary.unpricedSessions,
    missingSessions: summary.missingSessions,
    priced: summary.pricedTokens > 0,
    complete: summary.pricedTokens > 0 && summary.unpricedTokens === 0 && summary.missingSessions === 0,
    models: [...summary.models],
    unpricedModels: [...summary.unpricedModels],
    ...extra,
  }
}

/** Fold each descendant session once, preferring live events then the persisted log. */
async function collectSessionFacts(ctx, ids, headers, sessions) {
  const facts = new Map()
  for (const id of ids) {
    if (!id || facts.has(id)) continue
    const header = headers.get(id) ?? { id }
    const live = sessions?.get?.(id)
    if (live) {
      const fold = foldSession(live)
      facts.set(id, {
        id,
        header,
        live: true,
        fold,
        tokens: totalsOf(fold.usageAsUsage()),
        cost: costPayloadOf(fold),
      })
      continue
    }
    const cold = await readColdFold(ctx, id)
    if (cold) {
      const fold = cold.fold
      facts.set(id, {
        id,
        header: cold.header ?? header,
        live: false,
        fold,
        tokens: totalsOf(fold.usageAsUsage()),
        cost: costPayloadOf(fold),
      })
      continue
    }
    const values = readProjections(ctx, id, header, CHILD_KEYS)
    facts.set(id, {
      id,
      header,
      live: false,
      fold: undefined,
      tokens: totalsOf(values.tokenUsage),
      cost: undefined,
    })
  }
  return facts
}

/** Build the full panel payload for one session. */
async function panelPayload(ctx, sessionId) {
  const headers = await sessionHeaders(ctx)
  const sessions = ctx.get('sessions')
  const live = sessions?.get?.(sessionId)
  const cold = live ? undefined : await readColdFold(ctx, sessionId)
  const header = headers.get(sessionId) ?? cold?.header ?? { id: sessionId }
  const fold = live ? foldSession(live) : (cold?.fold ?? foldSession(undefined))
  const preset = fold.preset ?? (typeof header.agentPreset === 'string' ? header.agentPreset : null)
  const values = readProjections(ctx, sessionId, header, PARENT_KEYS)

  const catalog = Array.isArray(values.subagentCatalog) ? values.subagentCatalog : []
  const entries = await descendantEntriesOf(ctx, sessionId, headers, catalog)
  const entryIds = new Set(entries.map((entry) => entry.id))
  for (const row of catalog) {
    const id = text(row?.id)
    if (!id || entryIds.has(id) || text(row?.mode) === 'external') continue
    entryIds.add(id)
    entries.push({
      id,
      parentId: sessionId,
      depth: 1,
      mode: text(row?.mode) || 'one-shot',
      label: text(row?.label) || '',
    })
  }
  const ids = [
    ...new Set([
      ...entries.map((entry) => entry.id),
      ...catalog.map((row) => text(row?.id)).filter(Boolean),
    ]),
  ]
  const facts = await collectSessionFacts(ctx, ids, headers, sessions)

  const subtreeSummaries = new Map()
  const subtreeTotals = new Map()
  for (const entry of entries) {
    const fact = facts.get(entry.id)
    if (!fact) continue
    subtreeSummaries.set(entry.id, summaryOfFact(fact))
    subtreeTotals.set(entry.id, fact.tokens ? { ...fact.tokens } : undefined)
  }
  const entriesByDepth = [...entries].sort((a, b) => b.depth - a.depth)
  for (const entry of entriesByDepth) {
    const summary = subtreeSummaries.get(entry.id)
    if (!summary || !subtreeSummaries.has(entry.parentId)) continue
    addCostSummary(subtreeSummaries.get(entry.parentId), summary)
    const childTokens = subtreeTotals.get(entry.id)
    const parentTokens = subtreeTotals.get(entry.parentId)
    if (childTokens) {
      subtreeTotals.set(entry.parentId, parentTokens ? addTotals(parentTokens, childTokens) : { ...childTokens })
    }
  }

  const ownUsage = totalsOf(values.tokenUsage) ?? totalsOf(fold.usageAsUsage())
  const rootCost = costPayloadOf(fold)
  const rootFoldAvailable = fold.eventCount > 0
  let subagentTokens = zeroTotals()
  const subagentSummary = emptyCostSummary()
  for (const entry of entries) {
    if (subtreeSummaries.has(entry.parentId)) continue
    const summary = subtreeSummaries.get(entry.id) ?? emptyCostSummary()
    addCostSummary(subagentSummary, summary)
    const tokens = subtreeTotals.get(entry.id)
    if (tokens) subagentTokens = addTotals(subagentTokens, tokens)
  }
  const usage = addTotals(ownUsage, subagentTokens)
  const aggregateSummary = emptyCostSummary()
  addCostSummary(
    aggregateSummary,
    summaryOfFact(rootFoldAvailable ? { tokens: ownUsage, cost: rootCost } : { tokens: ownUsage }),
  )
  addCostSummary(aggregateSummary, subagentSummary)
  const aggregateCost = finalizeCost(rootCost, aggregateSummary, {
    ownTotal: rootCost.total,
    ownTokens: ownUsage.total,
    subagentTotal: subagentSummary.total,
    subagentTokens: subagentTokens.total,
    subagentSessions: entries.length,
  })

  const childRows = catalog.map((row) => {
    const childId = text(row?.id)
    const childHeader = headers.get(childId) ?? { id: childId }
    const childLive = sessions?.get?.(childId)
    const fact = facts.get(childId)
    const childFold = fact?.fold ?? (childLive ? foldSession(childLive) : foldSession(undefined))
    const childValues = readProjections(ctx, childId, childHeader, CHILD_KEYS)
    const notice = fold.children.get(childId) ?? {}
    const ownTokens = fact?.tokens ?? totalsOf(childValues.tokenUsage) ?? totalsOf(childFold.usageAsUsage())
    const ownCost = fact?.cost ?? costPayloadOf(childFold)
    const summary = subtreeSummaries.get(childId)
    return {
      id: childId,
      label:
        text(row?.label) ||
        text(childFold.title) ||
        text(childHeader.title) ||
        childId.slice(0, 8),
      mode: text(row?.mode) || 'one-shot',
      createdAt: num(row?.createdAt) ?? num(row?.childCreatedAt) ?? notice.createdAt,
      running: childLive !== undefined && notice.settledAt === undefined,
      settledAt: notice.settledAt,
      messages: num(notice.messages) ?? 0,
      lastMessage: notice.lastMessage,
      lastMessageAt: notice.lastMessageAt,
      tokens: subtreeTotals.get(childId) ?? ownTokens,
      ownTokens,
      stats: statsOf(childValues.sessionStats, childFold),
      cost: summary ? finalizeCost(ownCost, summary) : ownCost,
      ownCost,
      depth: entries.find((entry) => entry.id === childId)?.depth ?? 1,
    }
  })

  const jobRows = fold.jobs
    .map((job) => ({
      ...job,
      durationMs:
        job.startedAt !== undefined && job.finishedAt !== undefined
          ? Math.max(0, job.finishedAt - job.startedAt)
          : undefined,
    }))
    .sort((a, b) => {
      const aRunning = a.status === 'running' ? 0 : 1
      const bRunning = b.status === 'running' ? 0 : 1
      if (aRunning !== bRunning) return aRunning - bRunning
      return (b.finishedAt ?? b.startedAt ?? 0) - (a.finishedAt ?? a.startedAt ?? 0)
    })
    .slice(0, MAX_JOBS)
  const jobSummary = {
    total: fold.jobs.length,
    running: fold.jobs.filter((job) => job.status === 'running').length,
    failed: fold.jobs.filter((job) => job.status === 'failed' || job.status === 'error').length,
  }

  const cacheHitRate =
    usage && usage.cacheRead + usage.input > 0 ? usage.cacheRead / (usage.cacheRead + usage.input) : undefined
  const git = await gitStatusFor(text(header.cwd))

  // Optional worktree-ticket channel: read-only, only when the runtime bundle is installed.
  let tickets = []
  try {
    const local = ctx.get('superagentLocal')
    if (local && typeof local.list === 'function') {
      const raw = local.list(sessionId)
      const lines = typeof raw === 'string' ? raw.split('\n').map((line) => line.trim()).filter(Boolean) : []
      tickets = lines.slice(0, 20).map((line) => {
        const match = /^([a-f\d]{32})\s{2,}(.*)$/.exec(line)
        const id = match ? match[1] : ''
        const summary = match ? match[2] : line
        let detail
        if (id) {
          try {
            const described = local.status(sessionId, id)
            if (typeof described === 'string') detail = described.slice(0, 1400)
          } catch {
            // tickets owned by another session cannot be described here
          }
        }
        return { id, summary: clip(summary, 160), detail }
      })
    }
  } catch {
    tickets = []
  }

  return {
    sessionId,
    title: fold.title || text(header.title) || '未命名任务',
    preset,
    model: fold.model,
    modelInfo: {
      provider: fold.provider,
      name: fold.model,
      contextWindow: fold.contextWindow,
      reasoningEffort: fold.reasoningEffort,
      toolCount: fold.toolCount,
      mcpServers: [...fold.mcpServers],
    },
    running: fold.running,
    asOfSeq: fold.asOfSeq,
    updatedAt: Date.now(),
    todos: Array.isArray(values.todos) ? values.todos : null,
    tokens: usage,
    ownTokens: ownUsage,
    subagentTokens,
    subagentSessions: entries.length,
    cost: aggregateCost,
    cache: { read: usage?.cacheRead ?? 0, write: usage?.cacheWrite ?? 0, hitRate: cacheHitRate },
    pressure: pressureOf(values.contextPressure) ?? (fold.contextWindow !== undefined ? { contextWindow: fold.contextWindow } : undefined),
    breakdown: breakdownOf(values.contextBreakdown),
    stats: statsOf(values.sessionStats, fold),
    permissions: fold.permissions,
    approvals: {
      pending: [...fold.approvals.pending.values()].slice(-10),
      last: fold.approvals.last,
    },
    retries: fold.retries,
    errors: fold.errors.slice(-20).reverse(),
    toolStats: toolStatsOf(fold.tools),
    skills: [...fold.skills.values()].sort((a, b) => b.count - a.count).slice(0, 20),
    workspace: { cwd: text(header.cwd) || undefined, git },
    files: [...fold.files.values()].sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).slice(0, 24),
    compaction: fold.compaction,
    goals: [...fold.goals.values()].slice(0, 10),
    schedules: [...fold.schedules.values()].slice(0, 10),
    tickets,
    children: childRows,
    jobs: jobRows,
    jobSummary,
    recentTools: fold.tools.slice(-MAX_TOOLS).reverse(),
  }
}

/** Register the Host HTTP route used by the browser half. */
export function apply(ctx) {
  const warn = (message, error) => {
    try {
      console.warn(`dsh-smart-dev-panel: ${message}`, error)
    } catch {
      // logging must never break activation
    }
  }

  try {
    const connection = ctx.get('connection')
    const register =
      typeof connection?.fetch?.register === 'function'
        ? connection.fetch.register.bind(connection.fetch)
        : undefined
    if (!register) {
      // Fallback: the panel cannot read data in this profile, but the rest of
      // the profile must keep working, so skip silently with a warning.
      warn('connection fetch registry unavailable; panel data route skipped', undefined)
      return
    }

    const handler = async (request) => {
      let body
      try {
        body = await request.json()
      } catch {
        return fail('bad-request', 'body is not JSON')
      }
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
      if (!sessionId) return fail('bad-request', 'sessionId is required')
      try {
        if (body?.light === true) {
          const headers = await sessionHeaders(ctx)
          const header = headers.get(sessionId) ?? { id: sessionId }
          const live = ctx.get('sessions')?.get?.(sessionId)
          const fold = live ? foldSession(live) : foldSession(undefined)
          const preset =
            fold.preset ?? (typeof header.agentPreset === 'string' ? header.agentPreset : null)
          return json({
            ok: true,
            value: {
              sessionId,
              title: fold.title || text(header.title) || '未命名任务',
              preset,
              running: fold.running,
              smartDev: preset === 'smart-dev',
            },
          })
        }
        return json({ ok: true, value: await panelPayload(ctx, sessionId) })
      } catch (error) {
        return fail('internal', error instanceof Error ? error.message : String(error))
      }
    }

    ctx.effect(
      () => {
        try {
          return register({ path: ROUTE, methods: ['POST'], requestBody: 'buffered', fetch: handler })
        } catch (error) {
          warn('snapshot route registration failed; panel data unavailable', error)
          return () => {}
        }
      },
      'dsh-smart-dev-panel: snapshot route',
    )
  } catch (error) {
    warn('host plugin setup failed; other plugins are unaffected', error)
  }
}
