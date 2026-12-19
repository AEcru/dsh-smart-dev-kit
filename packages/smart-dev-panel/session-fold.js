/**
 * Session-event folding and cost accumulation for dsh-smart-dev-panel.
 *
 * Events are folded into the panel read model; only own events (after any
 * fork-inherited prefix) are passed in by the caller.
 */
import { costOfUsage, isPeakTime, PRICING_SOURCE, PRICING_VERIFIED_AT, resolvePricingModel } from './pricing.js'

const DELEGATE_TOOLS = new Set(['subagent', 'subagent_fork', 'spawn_teammate', 'workflow'])
const MAX_TOOLS = 80
const MAX_TEXT = 220
const MAX_ERROR_ROWS = 30

const text = (value) => (typeof value === 'string' ? value : '')
const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
const clip = (value, max = MAX_TEXT) => {
  const s = text(value)
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/** Extract the first text block of a content array. */
function contentText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
}

/** Parse a tool call's JSON arguments without failing on malformed input. */
function argsOf(raw) {
  if (typeof raw !== 'string' || raw === '') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function bucketsEqual(left, right) {
  return (
    left.input === right.input &&
    left.output === right.output &&
    left.cacheRead === right.cacheRead &&
    left.cacheWrite === right.cacheWrite
  )
}

/** Last usage sample in a durable assistant stream, if any. */
function streamUsage(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record && record.type === 'chunk' && record.chunk && record.chunk.type === 'usage') {
      return record.chunk.usage
    }
  }
  return undefined
}

function createCostState() {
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
    samples: 0,
    modelTokens: new Map(),
  }
}

function applyCostDelta(cost, sample, sign) {
  cost.total += sign * sample.total
  cost.inputMiss += sign * sample.inputMiss
  cost.cacheRead += sign * sample.cacheRead
  cost.cacheWrite += sign * sample.cacheWrite
  cost.output += sign * sample.output
  cost.peak += sign * sample.peak
  cost.offPeak += sign * sample.offPeak
  cost.samples += sign
  if (sample.priced) cost.pricedTokens += sign * sample.tokens
  else cost.unpricedTokens += sign * sample.tokens
  const key = sample.model || ''
  const previous = cost.modelTokens.get(key) ?? 0
  cost.modelTokens.set(key, previous + sign * sample.tokens)
}

function costPayloadOf(fold) {
  const cost = fold.cost
  const currentModel = fold.requestModel || fold.model
  const entry = resolvePricingModel(currentModel)
  const models = []
  const unpricedModels = []
  for (const [name, tokens] of cost.modelTokens) {
    if (!(tokens > 0)) continue
    if (resolvePricingModel(name)) models.push(name)
    else unpricedModels.push(name || '(unknown)')
  }
  return {
    currency: 'CNY',
    total: cost.total,
    inputMiss: cost.inputMiss,
    cacheRead: cost.cacheRead,
    cacheWrite: cost.cacheWrite,
    output: cost.output,
    peak: cost.peak,
    offPeak: cost.offPeak,
    pricedTokens: cost.pricedTokens,
    unpricedTokens: cost.unpricedTokens,
    priced: cost.samples > 0 && cost.pricedTokens > 0,
    complete: cost.samples > 0 && cost.pricedTokens > 0 && cost.unpricedTokens === 0,
    models,
    unpricedModels,
    rateModel: entry ? entry.id : null,
    rateLabel: entry ? entry.label : null,
    rates: entry ? entry.rates : null,
    currentPeriod: isPeakTime(Date.now()) ? 'peak' : 'offPeak',
    provider: fold.requestProvider || fold.provider || null,
    source: PRICING_SOURCE,
    verifiedAt: PRICING_VERIFIED_AT,
  }
}

/** Label a delegation call from its arguments. */
function delegationLabel(name, args) {
  if (typeof args.description === 'string' && args.description.trim() !== '') {
    return clip(args.description.trim(), 80)
  }
  if (typeof args.name === 'string' && args.name.trim() !== '') return clip(args.name.trim(), 60)
  if (typeof args.prompt === 'string') {
    const first = args.prompt.trim().split('\n')[0]
    if (first) return clip(first.replace(/^#+\s*/, ''), 80)
  }
  return name
}

/** One-line summary of a tool call's arguments for its list row. */
function toolLabel(name, args) {
  const first = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim().replace(/\s+/g, ' ') : '')
  const candidate =
    first(args.command) ||
    first(args.file_path) ||
    first(args.path) ||
    first(args.url) ||
    first(args.query) ||
    first(args.queries) ||
    first(args.description) ||
    first(args.prompt) ||
    first(args.jobId) ||
    first(args.skill) ||
    first(args.name)
  return candidate ? clip(candidate, 140) : ''
}

/** A session's own events, excluding any fork-inherited prefix. */
function eventsOf(session) {
  try {
    const from = num(session?.inheritedEventCount) ?? 0
    if (typeof session?.snapshotEvents === 'function') {
      const events = from > 0 ? session.snapshotEvents(from) : session.snapshotEvents()
      if (Array.isArray(events)) return events
    }
    if (Array.isArray(session?.log)) return from > 0 ? session.log.slice(from) : session.log
  } catch {
    // fall through to an empty fold
  }
  return []
}

/** Fold a list of events into the panel's light read model. */
function foldEvents(events) {
  const state = {
    asOfSeq: 0,
    eventCount: 0,
    title: '',
    preset: null,
    model: null,
    running: false,
    turns: 0,
    steps: 0,
    toolCalls: 0,
    tools: [],
    delegations: [],
    children: new Map(),
    jobs: [],
    jobIndex: new Map(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    usageSample: { last: null },
    cost: createCostState(),
    contextWindow: undefined,
    provider: null,
    requestModel: null,
    requestProvider: null,
    reasoningEffort: null,
    toolCount: 0,
    toolNames: new Set(),
    mcpServers: new Set(),
    permissions: { preset: null, sandbox: null, approvalPolicy: null },
    approvals: { pending: new Map(), last: null },
    retries: { count: 0, last: null },
    errors: [],
    skills: new Map(),
    files: new Map(),
    compaction: { count: 0, prunedTokens: 0, lastAt: null, lastSummary: '' },
    goals: new Map(),
    schedules: new Map(),
  }
  const toolsByCall = new Map()

  for (const event of events) {
    state.eventCount += 1
    const seq = num(event?.seq)
    if (seq !== undefined && seq >= state.asOfSeq) state.asOfSeq = seq + 1
    const data = event?.data ?? {}
    switch (event?.type) {
      case 'session/title':
        if (typeof data.title === 'string') state.title = data.title
        break
      case 'agent-preset/selected':
        if (typeof data.agentPreset === 'string') state.preset = data.agentPreset
        break
      case 'request/context':
        if (typeof data.provider === 'string') {
          state.provider = data.provider
          state.requestProvider = data.provider
        }
        if (typeof data.model === 'string') {
          state.model = data.model
          state.requestModel = data.model
        }
        if (num(data.contextWindow) !== undefined) state.contextWindow = num(data.contextWindow)
        break
      case 'request/header': {
        const requestHeader = data.header ?? {}
        const config = requestHeader.config ?? {}
        if (typeof config.provider === 'string') {
          state.provider = config.provider
          state.requestProvider = config.provider
        }
        if (typeof config.model === 'string') {
          state.model = config.model
          state.requestModel = config.model
        }
        if (typeof config.reasoningEffort === 'string') state.reasoningEffort = config.reasoningEffort
        if (Array.isArray(requestHeader.tools)) {
          state.toolCount = requestHeader.tools.length
          for (const tool of requestHeader.tools) {
            const name = text(tool?.name)
            if (!name) continue
            state.toolNames.add(name)
            if (name.startsWith('mcp__')) {
              const server = name.split('__')[1]
              if (server) state.mcpServers.add(server)
            }
          }
        }
        break
      }
      case 'permission/preset':
        if (typeof data.preset === 'string') state.permissions.preset = data.preset
        break
      case 'sandbox/mode':
        if (typeof data.mode === 'string') state.permissions.sandbox = data.mode
        break
      case 'approval/policy':
        if (typeof data.policy === 'string') state.permissions.approvalPolicy = data.policy
        break
      case 'approval/asked': {
        const id = text(data.id)
        const item = {
          id,
          toolName: text(data.toolName),
          reason: clip(text(data.reason), 200),
          at: num(event.time) ?? Date.now(),
        }
        if (id) state.approvals.pending.set(id, item)
        state.approvals.last = item
        break
      }
      case 'approval/decided': {
        const id = text(data.id)
        if (id) state.approvals.pending.delete(id)
        state.approvals.last = {
          ...(state.approvals.last ?? {}),
          outcome: text(data.outcome),
          decidedAt: num(event.time) ?? Date.now(),
        }
        break
      }
      case 'llm/retry': {
        const failure = data.failure ?? {}
        state.retries.count += 1
        state.retries.last = {
          code: text(failure.code),
          message: clip(text(failure.message), 200),
          delayMs: num(data.delayMs),
          provider: text(data.provider),
          at: num(event.time) ?? Date.now(),
        }
        break
      }
      case 'llm/retry-started': {
        const last = state.usageSample.last
        if (last && last.turn === data.turn && last.step === data.step) state.usageSample.last = null
        break
      }
      case 'compaction/start':
        state.compaction.count += 1
        state.compaction.lastAt = num(event.time) ?? Date.now()
        break
      case 'compaction/prune':
        state.compaction.prunedTokens += num(data.shadowedTokenCount) ?? 0
        break
      case 'compaction/summary':
        state.compaction.lastSummary = clip(contentText(data.summary), 200)
        state.compaction.lastAt = num(event.time) ?? Date.now()
        break
      case 'turn/start':
        state.running = true
        state.turns += 1
        break
      case 'turn/end':
        state.running = false
        break
      case 'step/start':
        state.steps += 1
        break
      case 'assistant/message':
      case 'assistant/attempt': {
        const usage =
          event.type === 'assistant/message'
            ? (data.usage ?? data.message?.usage)
            : streamUsage(data.stream)
        if (usage && typeof usage === 'object') {
          const turn = num(data.turn)
          const step = num(data.step)
          const buckets = {
            input: num(usage.inputTokens) ?? 0,
            output: num(usage.outputTokens) ?? 0,
            cacheRead: num(usage.cacheReadTokens) ?? 0,
            cacheWrite: num(usage.cacheWriteTokens) ?? 0,
          }
          const last = state.usageSample.last
          const previous =
            turn !== undefined && step !== undefined && last && last.turn === turn && last.step === step
              ? last
              : undefined
          if (!previous || !bucketsEqual(previous.buckets, buckets)) {
            if (previous) {
              state.usage.input -= previous.buckets.input
              state.usage.output -= previous.buckets.output
              state.usage.cacheRead -= previous.buckets.cacheRead
              state.usage.cacheWrite -= previous.buckets.cacheWrite
              applyCostDelta(state.cost, previous.cost, -1)
            }
            state.usage.input += buckets.input
            state.usage.output += buckets.output
            state.usage.cacheRead += buckets.cacheRead
            state.usage.cacheWrite += buckets.cacheWrite
            const sample = costOfUsage(
              usage,
              state.requestModel || state.model,
              num(event.time) ?? Date.now(),
            )
            applyCostDelta(state.cost, sample, 1)
            state.usageSample.last = { turn, step, buckets, cost: sample }
          }
        }
        break
      }
      case 'tool/call': {
        state.toolCalls += 1
        const args = argsOf(data.arguments)
        const entry = {
          callId: text(data.callId),
          name: text(data.name),
          at: num(event.time) ?? Date.now(),
          turn: num(data.turn),
          step: num(data.step),
          status: 'running',
          arguments: clip(text(data.arguments), 320),
          label: DELEGATE_TOOLS.has(data.name)
            ? delegationLabel(data.name, args)
            : toolLabel(data.name, args),
        }
        state.tools.push(entry)
        if (state.tools.length > MAX_TOOLS) state.tools.shift()
        if (entry.callId) toolsByCall.set(entry.callId, entry)
        if (data.name === 'skill') {
          const skillName = text(args.skill) || text(args.name) || text(args.id)
          if (skillName) {
            const current = state.skills.get(skillName) ?? { name: skillName, count: 0 }
            state.skills.set(skillName, { ...current, count: current.count + 1, at: entry.at })
          }
        }
        if (data.name === 'write' || data.name === 'edit') {
          const path = text(args.file_path) || text(args.path) || text(args.file)
          if (path) {
            const current = state.files.get(path) ?? { path, count: 0 }
            state.files.set(path, { ...current, count: current.count + 1, at: entry.at })
          }
        }
        if (DELEGATE_TOOLS.has(data.name)) {
          state.delegations.push({ ...entry, childId: undefined })
        }
        break
      }
      case 'tool/result': {
        const message = data.message ?? {}
        const callId = text(message.toolCallId ?? data.callId)
        const entry = callId ? toolsByCall.get(callId) : undefined
        const failed = message.isError === true
        const body = contentText(message.content)
        const resultAt = num(event.time) ?? Date.now()
        if (entry) {
          entry.status = failed ? 'failed' : 'ok'
          entry.finishedAt = resultAt
          entry.result = clip(body, 420)
          if (entry.at !== undefined) entry.durationMs = Math.max(0, resultAt - entry.at)
          if (failed) {
            entry.error = clip(body || 'tool failed', 240)
            state.errors.push({ callId, name: entry.name, at: resultAt, message: entry.error })
            if (state.errors.length > MAX_ERROR_ROWS) state.errors.shift()
          }
        }
        const delegation = callId
          ? state.delegations.find((item) => item.callId === callId)
          : undefined
        if (delegation) delegation.status = failed ? 'failed' : 'ok'
        const started = /started subagent ([0-9a-z-]{8,})/i.exec(body)
        if (started && delegation) delegation.childId = started[1]
        if (failed && delegation && body) delegation.result = clip(body, 140)
        break
      }
      case 'subagent/catalog': {
        const childId = text(data.childId)
        if (!childId) break
        const current = state.children.get(childId) ?? { messages: 0 }
        state.children.set(childId, {
          ...current,
          childId,
          label: text(data.label) || current.label,
          mode: text(data.mode) || current.mode,
          createdAt: num(data.childCreatedAt) ?? current.createdAt,
        })
        const delegation = state.delegations.find(
          (item) =>
            !item.childId &&
            Math.abs((num(item.at) ?? 0) - (num(data.childCreatedAt) ?? 0)) < 15000,
        )
        if (delegation) delegation.childId = childId
        break
      }
      case 'job/registered': {
        const jobId = text(data.jobId)
        if (!jobId) break
        state.jobIndex.set(jobId, state.jobs.length)
        state.jobs.push({
          jobId,
          kind: text(data.kind),
          label: clip(text(data.label), 420),
          startedAt: num(data.startedAt) ?? num(event.time),
          status: 'running',
          owner: text(data.owner),
          toolCallId: text(data.toolCall?.callId),
        })
        break
      }
      case 'job/settled': {
        const jobId = text(data.jobId)
        const index = state.jobIndex.get(jobId)
        if (index === undefined) break
        const entry = state.jobs[index]
        state.jobs[index] = {
          ...entry,
          status: text(data.status) || 'settled',
          finishedAt: num(data.finishedAt) ?? num(event.time),
          detail: clip(text(data.detail), 420),
        }
        break
      }
      case 'user/message': {
        const source = data.source ?? {}
        const sender = text(source.senderSessionId)
        if (!sender) break
        const current = state.children.get(sender) ?? { messages: 0 }
        if (source.kind === 'subagent-settled') {
          state.children.set(sender, { ...current, childId: sender, settledAt: num(event.time) })
          break
        }
        if (source.kind === 'agent-message') {
          const body = contentText(data.content)
          state.children.set(sender, {
            ...current,
            childId: sender,
            messages: (num(current.messages) ?? 0) + 1,
            lastMessage: body ? clip(body, 160) : current.lastMessage,
            lastMessageAt: num(event.time) ?? Date.now(),
          })
        }
        break
      }
      default:
        break
    }
    if (typeof event?.type === 'string') {
      if (event.type.startsWith('goal/')) {
        const title = text(data.title) || text(data.objective) || text(data.subject)
        const id = text(data.goalId) || text(data.id) || title
        if (id) {
          const current = state.goals.get(id) ?? { id, title: '', status: '' }
          state.goals.set(id, {
            ...current,
            title: title || current.title,
            status: text(data.status) || current.status,
            progress: num(data.progress) ?? current.progress,
            updatedAt: num(event.time) ?? Date.now(),
          })
        }
      } else if (event.type.startsWith('schedule/')) {
        const title = text(data.title) || text(data.prompt)
        const id = text(data.taskId) || text(data.id) || title
        if (id) {
          const current = state.schedules.get(id) ?? { id, title: '', status: '' }
          state.schedules.set(id, {
            ...current,
            title: title ? clip(title, 100) : current.title,
            status: text(data.status) || current.status,
            nextAt: num(data.nextAt) ?? current.nextAt,
            updatedAt: num(event.time) ?? Date.now(),
          })
        }
      }
    }
  }
  state.usageAsUsage = () => ({
    uncachedInputTokens: state.usage.input,
    outputTokens: state.usage.output,
    cacheReadTokens: state.usage.cacheRead,
    cacheWriteTokens: state.usage.cacheWrite,
  })
  return state
}

/** Fold a session's own event log into the panel's light read model. */
function foldSession(session) {
  return foldEvents(eventsOf(session))
}

function totalsOf(tokenUsage) {
  if (!tokenUsage || typeof tokenUsage !== 'object') return undefined
  const input = num(tokenUsage.uncachedInputTokens) ?? 0
  const output = num(tokenUsage.outputTokens) ?? 0
  const cacheRead = num(tokenUsage.cacheReadTokens) ?? 0
  const cacheWrite = num(tokenUsage.cacheWriteTokens) ?? 0
  return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite }
}

export { costPayloadOf, foldEvents, foldSession, totalsOf }
