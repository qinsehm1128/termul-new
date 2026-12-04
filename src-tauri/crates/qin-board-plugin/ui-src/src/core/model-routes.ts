import type { ModelRouteInfo } from './types'

const OPENAI_COMPAT_PREFIX = 'openai-compatible:'

const PROVIDER_DISPLAY_ALIASES: Record<string, string> = {
  agy: 'AGY',
  antigravity: 'AGY',
  devin: 'Devin',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  anthropic: 'Anthropic',
  claude: 'Claude',
  gemini: 'Gemini',
  copilot: 'Copilot'
}

/**
 * Maps `ModelRouteInfo.api_method` to the explicit provider prefix expected by
 * `qin-code` daemon's `set_model`:
 * - `agy` -> `agy`
 * - `devin` -> `devin`
 * - `openai-compatible:<profile>` -> `<profile>`
 * - anything else / missing -> `null` (keep bare model id)
 */
export function routePrefixForApiMethod(apiMethod?: string | null): string | null {
  if (typeof apiMethod !== 'string') return null
  const raw = apiMethod.trim()
  if (!raw) return null
  const lower = raw.toLowerCase()
  if (lower === 'agy') return 'agy'
  if (lower === 'devin') return 'devin'
  if (lower.startsWith(OPENAI_COMPAT_PREFIX)) {
    const profile = raw.slice(OPENAI_COMPAT_PREFIX.length).trim()
    return profile || null
  }
  return null
}

/** Formats a model id with its route's provider prefix when recognized, otherwise bare id. */
export function formatModelSpecifier(
  model: string,
  route?: Pick<ModelRouteInfo, 'api_method'> | null
): string {
  const trimmed = typeof model === 'string' ? model.trim() : ''
  if (!trimmed) return ''
  const prefix = routePrefixForApiMethod(route?.api_method)
  if (!prefix) return trimmed
  if (trimmed.toLowerCase().startsWith(`${prefix.toLowerCase()}:`)) {
    return trimmed
  }
  return `${prefix}:${trimmed}`
}

/** Splits `<prefix>:<model>` (e.g. `agy:gemini-4-neon-high`) or returns `{ prefix: null, model }`. */
export function parseModelSpecifier(spec?: string | null): { prefix: string | null; model: string } {
  if (typeof spec !== 'string') return { prefix: null, model: '' }
  const trimmed = spec.trim()
  if (!trimmed) return { prefix: null, model: '' }
  const idx = trimmed.indexOf(':')
  if (idx > 0 && idx < trimmed.length - 1) {
    return {
      prefix: trimmed.slice(0, idx).trim() || null,
      model: trimmed.slice(idx + 1).trim()
    }
  }
  return { prefix: null, model: trimmed }
}

function normalizeProviderToken(raw?: string | null): string {
  if (typeof raw !== 'string') return ''
  let t = raw.trim().toLowerCase()
  if (!t || t === '—' || t === '-') return ''
  if (t.startsWith(OPENAI_COMPAT_PREFIX)) {
    t = t.slice(OPENAI_COMPAT_PREFIX.length).trim()
  }
  if (t === 'antigravity') return 'agy'
  return t
}

/** Formats a provider name or prefix for display on the model trigger button (e.g. `agy` -> `AGY`). */
export function formatProviderLabel(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null
  let trimmed = raw.trim()
  if (!trimmed || trimmed === '—' || trimmed === '-') return null
  if (trimmed.toLowerCase().startsWith(OPENAI_COMPAT_PREFIX)) {
    trimmed = trimmed.slice(OPENAI_COMPAT_PREFIX.length).trim()
  }
  if (!trimmed) return null
  const alias = PROVIDER_DISPLAY_ALIASES[trimmed.toLowerCase()]
  return alias || trimmed
}

export interface ModelPickerOption {
  /** Stable unique key distinguishing same-model routes across different providers. */
  key: string
  /** Value passed to `onSelect` / `api.setModel` (prefixed when route maps to a prefix, else bare). */
  specifier: string
  /** Bare model id without provider prefix. */
  model: string
  /** Provider prefix derived from `api_method` (or explicit prefix on custom/prefixed input). */
  prefix: string | null
  /** Display provider label (e.g. `AGY`, `Devin`, `magpie`). */
  providerLabel: string | null
  /** Backing route metadata when sourced from `routes`. */
  route: ModelRouteInfo | null
}

function optionMatchesProvider(opt: ModelPickerOption, providerToken: string): boolean {
  if (!providerToken) return false
  if (opt.prefix && normalizeProviderToken(opt.prefix) === providerToken) return true
  if (opt.route?.api_method) {
    const apiPrefix = routePrefixForApiMethod(opt.route.api_method)
    if (apiPrefix && normalizeProviderToken(apiPrefix) === providerToken) return true
    if (normalizeProviderToken(opt.route.api_method) === providerToken) return true
  }
  if (opt.route?.provider && normalizeProviderToken(opt.route.provider) === providerToken) return true
  if (opt.providerLabel && normalizeProviderToken(opt.providerLabel) === providerToken) return true
  return false
}

/**
 * Checks whether an option corresponds to the active selection.
 * Supports both prefixed (`agy:gemini-4-neon-high`) and bare (`gemini-4-neon-high`)
 * values, disambiguating multi-provider models with `currentProvider` when available.
 */
export function isModelOptionActive(
  opt: ModelPickerOption,
  current?: string | null,
  currentProvider?: string | null,
  allOptions?: ModelPickerOption[]
): boolean {
  if (typeof current !== 'string' || !current.trim()) return false
  const trimmed = current.trim()
  const { prefix: curPrefix, model: curModel } = parseModelSpecifier(trimmed)
  if (opt.model !== curModel && opt.specifier !== trimmed) return false

  // Case 1: current explicitly specifies a prefix (e.g. `agy:gemini-4-neon-high`).
  if (curPrefix) {
    if (opt.specifier === trimmed) return true
    const curPrefixNorm = normalizeProviderToken(curPrefix)
    if (opt.prefix && normalizeProviderToken(opt.prefix) === curPrefixNorm) return true
    if (opt.route && optionMatchesProvider(opt, curPrefixNorm)) return true
    return false
  }

  // Case 2: current is a bare model id (typical daemon response).
  const curProviderNorm = normalizeProviderToken(currentProvider)
  if (curProviderNorm) {
    if (optionMatchesProvider(opt, curProviderNorm)) return true
    // If another option for the same model matches the current provider, do not highlight this one.
    const siblings = (allOptions || []).filter((o) => o.model === curModel)
    if (siblings.some((o) => optionMatchesProvider(o, curProviderNorm))) {
      return false
    }
    // Otherwise fall back to highlighting a bare/unrouted option if present.
    return opt.route === null && opt.prefix === null
  }

  // Case 3: bare current with no provider context -> match by bare model id.
  return opt.model === curModel
}

/**
 * Builds per-(model, provider) selectable entries without collapsing same-model
 * routes across multiple providers.
 */
export function buildModelPickerOptions(params: {
  models: string[]
  routes?: ModelRouteInfo[]
  current?: string | null
  currentProvider?: string | null
  query?: string
}): ModelPickerOption[] {
  const options: ModelPickerOption[] = []
  const seenRouteKeys = new Set<string>()
  const seenSpecifiers = new Set<string>()
  const modelsCoveredByRoutes = new Set<string>()

  for (const r of params.routes || []) {
    if (!r || typeof r.model !== 'string') continue
    const parsed = parseModelSpecifier(r.model)
    const bareModel = parsed.model
    if (!bareModel) continue
    const prefix = routePrefixForApiMethod(r.api_method) ?? parsed.prefix
    const specifier = prefix ? `${prefix}:${bareModel}` : bareModel
    const routeKey = `${bareModel}\0${(r.api_method || '').trim().toLowerCase()}\0${(r.provider || '').trim().toLowerCase()}`
    if (seenRouteKeys.has(routeKey)) continue
    seenRouteKeys.add(routeKey)
    seenSpecifiers.add(specifier)
    modelsCoveredByRoutes.add(bareModel)
    options.push({
      key: `route:${specifier}:${(r.provider || '').trim()}:${(r.api_method || '').trim()}`,
      specifier,
      model: bareModel,
      prefix,
      providerLabel: formatProviderLabel(r.provider) || formatProviderLabel(prefix),
      route: r
    })
  }

  for (const raw of params.models || []) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    const trimmed = raw.trim()
    const { prefix, model } = parseModelSpecifier(trimmed)
    if (!model) continue
    if (prefix) {
      if (seenSpecifiers.has(trimmed)) continue
      seenSpecifiers.add(trimmed)
      options.push({
        key: `prefixed:${trimmed}`,
        specifier: trimmed,
        model,
        prefix,
        providerLabel: formatProviderLabel(prefix),
        route: null
      })
    } else {
      if (modelsCoveredByRoutes.has(model) || seenSpecifiers.has(model)) continue
      seenSpecifiers.add(model)
      options.push({
        key: `bare:${model}`,
        specifier: model,
        model,
        prefix: null,
        providerLabel: null,
        route: null
      })
    }
  }

  const trimmedCurrent = typeof params.current === 'string' ? params.current.trim() : ''
  if (trimmedCurrent) {
    const hasActive = options.some((opt) =>
      isModelOptionActive(opt, trimmedCurrent, params.currentProvider, options)
    )
    if (!hasActive) {
      const { prefix, model } = parseModelSpecifier(trimmedCurrent)
      options.push({
        key: `current:${trimmedCurrent}`,
        specifier: trimmedCurrent,
        model: model || trimmedCurrent,
        prefix,
        providerLabel: formatProviderLabel(params.currentProvider) || formatProviderLabel(prefix),
        route: null
      })
    }
  }

  const q = (params.query || '').trim().toLowerCase()
  if (!q) return options
  return options.filter((opt) => {
    return (
      opt.model.toLowerCase().includes(q) ||
      opt.specifier.toLowerCase().includes(q) ||
      (opt.providerLabel || '').toLowerCase().includes(q) ||
      (opt.prefix || '').toLowerCase().includes(q) ||
      (opt.route?.provider || '').toLowerCase().includes(q) ||
      (opt.route?.api_method || '').toLowerCase().includes(q) ||
      (opt.route?.detail || '').toLowerCase().includes(q)
    )
  })
}

/**
 * Formats the ModelPicker trigger button label including the active provider,
 * e.g. `AGY · gemini-4-neon-high`.
 */
export function formatModelTriggerLabel(params: {
  current?: string | null
  currentProvider?: string | null
  routes?: ModelRouteInfo[]
  placeholder?: string
}): string {
  const placeholder = params.placeholder || '默认模型'
  if (typeof params.current !== 'string' || !params.current.trim()) {
    return placeholder
  }
  const trimmed = params.current.trim()
  const { prefix, model } = parseModelSpecifier(trimmed)
  const bareModel = model || trimmed

  let providerLabel: string | null = null
  const routes = params.routes || []

  if (prefix) {
    const prefixNorm = normalizeProviderToken(prefix)
    const matched = routes.find(
      (r) =>
        r &&
        parseModelSpecifier(r.model).model === bareModel &&
        (normalizeProviderToken(routePrefixForApiMethod(r.api_method)) === prefixNorm ||
          normalizeProviderToken(r.provider) === prefixNorm)
    )
    providerLabel = formatProviderLabel(matched?.provider) || formatProviderLabel(prefix)
  } else if (params.currentProvider) {
    const providerNorm = normalizeProviderToken(params.currentProvider)
    const matched = routes.find(
      (r) =>
        r &&
        parseModelSpecifier(r.model).model === bareModel &&
        (normalizeProviderToken(routePrefixForApiMethod(r.api_method)) === providerNorm ||
          normalizeProviderToken(r.provider) === providerNorm)
    )
    providerLabel = formatProviderLabel(matched?.provider) || formatProviderLabel(params.currentProvider)
  } else {
    const sameModelRoutes = routes.filter((r) => r && parseModelSpecifier(r.model).model === bareModel)
    if (sameModelRoutes.length === 1) {
      providerLabel =
        formatProviderLabel(sameModelRoutes[0].provider) ||
        formatProviderLabel(routePrefixForApiMethod(sameModelRoutes[0].api_method))
    }
  }

  return providerLabel ? `${providerLabel} · ${bareModel}` : bareModel
}
