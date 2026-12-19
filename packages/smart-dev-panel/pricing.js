/**
 * DeepSeek official list-price estimation for the smart-dev panel.
 *
 * Source: https://api-docs.deepseek.com/zh-cn/quick_start/pricing
 * Verified: 2026-12-19. Prices are in CNY per 1,000,000 tokens.
 *
 * Official rules:
 * - Peak hours are Beijing time (UTC+8), Monday to Friday excluding Chinese
 *   statutory holidays, 09:00-12:00 and 14:00-18:00.
 * - All other times, including weekends and Chinese statutory holidays, are
 *   off-peak and priced at half of the peak rate.
 * - deepseek-flash is the current alias of DeepSeek-V4.1-Flash-1214.
 *   deepseek-v4-flash and deepseek-v4-flash-vision-exp are billed at Flash
 *   prices as well.
 * - deepseek-v4-pro is DeepSeek-V4-Pro-0813.
 * - The official table has no separate cache-write price; cache-write tokens
 *   are therefore estimated at the cache-miss input price.
 */

export const PRICING_SOURCE = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing'
export const PRICING_VERIFIED_AT = '2026-12-19'

export const MODEL_PRICING = {
  flash: {
    id: 'deepseek-flash',
    label: 'DeepSeek-V4.1-Flash',
    rates: {
      peak: { cacheRead: 0.04, inputMiss: 2, output: 8 },
      offPeak: { cacheRead: 0.02, inputMiss: 1, output: 4 },
    },
  },
  pro: {
    id: 'deepseek-v4-pro',
    label: 'DeepSeek-V4-Pro',
    rates: {
      peak: { cacheRead: 0.30, inputMiss: 9.0, output: 27.0 },
      offPeak: { cacheRead: 0.15, inputMiss: 4.5, output: 13.5 },
    },
  },
}

/**
 * Weekday dates in the 2026 Chinese statutory holiday schedule
 * (国办发明电〔2025〕7号). Weekends are already off-peak, so only weekday
 * dates need to be listed. Update this set when the annual schedule changes.
 */
const CN_HOLIDAYS_2026 = new Set([
  '2026-01-01',
  '2026-01-02',
  '2026-02-16',
  '2026-02-17',
  '2026-02-18',
  '2026-02-19',
  '2026-02-20',
  '2026-02-23',
  '2026-04-06',
  '2026-05-01',
  '2026-05-04',
  '2026-05-05',
  '2026-06-19',
  '2026-09-25',
  '2026-10-01',
  '2026-10-02',
  '2026-10-05',
  '2026-10-06',
  '2026-10-07',
])

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000
const pad2 = (value) => String(value).padStart(2, '0')

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** Lowercase model name without a provider prefix such as `babatoken/`. */
export function normalizeModelName(model) {
  const raw = typeof model === 'string' ? model.trim().toLowerCase() : ''
  if (!raw) return ''
  const slash = raw.lastIndexOf('/')
  return slash >= 0 ? raw.slice(slash + 1) : raw
}

/** Resolve a model name to one official price row, or null when unknown. */
export function resolvePricingModel(model) {
  const name = normalizeModelName(model)
  if (!name) return null
  if (name.includes('deepseek-flash') || (name.includes('flash') && name.includes('v4'))) return MODEL_PRICING.flash
  if (name.includes('pro') && name.includes('v4')) return MODEL_PRICING.pro
  return null
}

/** Whether an instant falls in a peak-priced window (Beijing time). */
export function isPeakTime(ms) {
  const at = finite(ms)
  const date = new Date(at + BEIJING_OFFSET_MS)
  const day = date.getUTCDay()
  if (day === 0 || day === 6) return false
  const key = `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
  if (CN_HOLIDAYS_2026.has(key)) return false
  const minutes = date.getUTCHours() * 60 + date.getUTCMinutes()
  return (minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60)
}

/**
 * Estimate the CNY cost of one usage sample.
 * @param {{ inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number }} usage
 * @param {string | null | undefined} model
 * @param {number} atMs epoch milliseconds of the model response
 */
export function costOfUsage(usage, model, atMs) {
  const buckets = {
    input: finite(usage && usage.inputTokens),
    output: finite(usage && usage.outputTokens),
    cacheRead: finite(usage && usage.cacheReadTokens),
    cacheWrite: finite(usage && usage.cacheWriteTokens),
  }
  const tokens = buckets.input + buckets.output + buckets.cacheRead + buckets.cacheWrite
  const entry = resolvePricingModel(model)
  const normalized = normalizeModelName(model)
  if (!entry) {
    return {
      priced: false,
      model: normalized,
      modelLabel: null,
      period: null,
      tokens,
      buckets,
      total: 0,
      inputMiss: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      peak: 0,
      offPeak: 0,
    }
  }
  const period = isPeakTime(atMs) ? 'peak' : 'offPeak'
  const rate = entry.rates[period]
  const inputMiss = (buckets.input / 1e6) * rate.inputMiss
  const cacheRead = (buckets.cacheRead / 1e6) * rate.cacheRead
  const cacheWrite = (buckets.cacheWrite / 1e6) * rate.inputMiss
  const output = (buckets.output / 1e6) * rate.output
  const total = inputMiss + cacheRead + cacheWrite + output
  return {
    priced: true,
    model: entry.id,
    modelLabel: entry.label,
    period,
    tokens,
    buckets,
    total,
    inputMiss,
    cacheRead,
    cacheWrite,
    output,
    peak: period === 'peak' ? total : 0,
    offPeak: period === 'offPeak' ? total : 0,
  }
}
