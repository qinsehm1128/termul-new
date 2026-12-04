import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ModelPicker } from '../../components/ai/ModelEffortControls'
import {
  buildModelPickerOptions,
  formatModelSpecifier,
  formatModelTriggerLabel,
  isModelOptionActive,
  parseModelSpecifier,
  routePrefixForApiMethod
} from '../model-routes'
import { buildSlashSections } from '../slash'
import type { ModelRouteInfo } from '../types'

const SAMPLE_ROUTES: ModelRouteInfo[] = [
  {
    model: 'gemini-4-neon-high',
    provider: 'AGY',
    api_method: 'agy',
    available: true
  },
  {
    model: 'gemini-4-neon-high',
    provider: 'magpie',
    api_method: 'openai-compatible:magpie',
    available: true,
    detail: 'https://magpie.example/v1'
  },
  {
    model: 'swe-1-6',
    provider: 'Devin',
    api_method: 'devin',
    available: true
  },
  {
    model: 'group/deepseek',
    provider: 'magpie',
    api_method: 'openai-compatible:magpie',
    available: true
  },
  {
    model: 'gpt-5.4',
    provider: 'OpenAI',
    api_method: 'openai-api',
    available: true
  }
]

describe('model-routes provider prefix mapping & picker helpers', () => {
  it('maps ModelRouteInfo.api_method to explicit provider prefixes and falls back to bare id', () => {
    expect(routePrefixForApiMethod('agy')).toBe('agy')
    expect(routePrefixForApiMethod('AGY')).toBe('agy')
    expect(routePrefixForApiMethod('devin')).toBe('devin')
    expect(routePrefixForApiMethod('openai-compatible:magpie')).toBe('magpie')
    expect(routePrefixForApiMethod('openai-compatible:nvidia-nim')).toBe('nvidia-nim')
    expect(routePrefixForApiMethod('openai-compatible:')).toBeNull()
    expect(routePrefixForApiMethod('openai-api')).toBeNull()
    expect(routePrefixForApiMethod('claude-oauth')).toBeNull()
    expect(routePrefixForApiMethod('openrouter')).toBeNull()
    expect(routePrefixForApiMethod('current')).toBeNull()
    expect(routePrefixForApiMethod(undefined)).toBeNull()

    expect(formatModelSpecifier('gemini-4-neon-high', { api_method: 'agy' })).toBe('agy:gemini-4-neon-high')
    expect(formatModelSpecifier('swe-1-6', { api_method: 'devin' })).toBe('devin:swe-1-6')
    expect(formatModelSpecifier('group/deepseek', { api_method: 'openai-compatible:magpie' })).toBe(
      'magpie:group/deepseek'
    )
    expect(formatModelSpecifier('gpt-5.4', { api_method: 'openai-api' })).toBe('gpt-5.4')
    expect(formatModelSpecifier('gpt-5.4', null)).toBe('gpt-5.4')
    // Already-prefixed values do not double-prefix
    expect(formatModelSpecifier('agy:gemini-4-neon-high', { api_method: 'agy' })).toBe('agy:gemini-4-neon-high')
  })

  it('lists same model across multiple providers separately without collapsing by bare model id', () => {
    const opts = buildModelPickerOptions({
      models: ['gemini-4-neon-high', 'swe-1-6', 'claude-sonnet-4-5'],
      routes: SAMPLE_ROUTES
    })

    const geminiOpts = opts.filter((o) => o.model === 'gemini-4-neon-high')
    expect(geminiOpts).toHaveLength(2)
    expect(geminiOpts.map((o) => o.specifier)).toEqual([
      'agy:gemini-4-neon-high',
      'magpie:gemini-4-neon-high'
    ])
    expect(geminiOpts.map((o) => o.providerLabel)).toEqual(['AGY', 'magpie'])
    expect(new Set(geminiOpts.map((o) => o.key)).size).toBe(2)

    // Unrouted bare model from `models` stays bare
    const bareClaude = opts.find((o) => o.model === 'claude-sonnet-4-5')
    expect(bareClaude).toMatchObject({ specifier: 'claude-sonnet-4-5', prefix: null, providerLabel: null })

    // Unrecognized api_method (`openai-api`) keeps bare id
    const gpt = opts.find((o) => o.model === 'gpt-5.4')
    expect(gpt).toMatchObject({ specifier: 'gpt-5.4', prefix: null, providerLabel: 'OpenAI' })

    // Filtering by provider matches only that provider's rows
    const agyFiltered = buildModelPickerOptions({
      models: ['gemini-4-neon-high'],
      routes: SAMPLE_ROUTES,
      query: 'agy'
    })
    expect(agyFiltered.map((o) => o.specifier)).toEqual(['agy:gemini-4-neon-high'])
  })

  it('highlights current option for both prefixed and bare daemon model ids', () => {
    const opts = buildModelPickerOptions({
      models: ['gemini-4-neon-high', 'swe-1-6'],
      routes: SAMPLE_ROUTES
    })
    const agyOpt = opts.find((o) => o.specifier === 'agy:gemini-4-neon-high')!
    const magpieOpt = opts.find((o) => o.specifier === 'magpie:gemini-4-neon-high')!
    const devinOpt = opts.find((o) => o.specifier === 'devin:swe-1-6')!

    // Prefixed current (e.g. saved in CommanderSettingsDialog) matches only its own provider
    expect(isModelOptionActive(agyOpt, 'agy:gemini-4-neon-high', null, opts)).toBe(true)
    expect(isModelOptionActive(magpieOpt, 'agy:gemini-4-neon-high', null, opts)).toBe(false)

    // Bare current returned by daemon + currentProvider disambiguates multi-provider model
    expect(isModelOptionActive(agyOpt, 'gemini-4-neon-high', 'agy', opts)).toBe(true)
    expect(isModelOptionActive(magpieOpt, 'gemini-4-neon-high', 'agy', opts)).toBe(false)
    expect(isModelOptionActive(magpieOpt, 'gemini-4-neon-high', 'openai-compatible:magpie', opts)).toBe(true)
    expect(isModelOptionActive(agyOpt, 'gemini-4-neon-high', 'openai-compatible:magpie', opts)).toBe(false)

    // Bare current without provider still matches bare model id
    expect(isModelOptionActive(devinOpt, 'swe-1-6', null, opts)).toBe(true)
    expect(parseModelSpecifier('agy:gemini-4-neon-high')).toEqual({ prefix: 'agy', model: 'gemini-4-neon-high' })
    expect(parseModelSpecifier('gemini-4-neon-high')).toEqual({ prefix: null, model: 'gemini-4-neon-high' })
  })

  it('formats trigger button label with provider and renders ModelPicker & /model slash entries with prefixes', () => {
    expect(
      formatModelTriggerLabel({
        current: 'gemini-4-neon-high',
        currentProvider: 'agy',
        routes: SAMPLE_ROUTES
      })
    ).toBe('AGY · gemini-4-neon-high')

    expect(
      formatModelTriggerLabel({
        current: 'agy:gemini-4-neon-high',
        routes: SAMPLE_ROUTES
      })
    ).toBe('AGY · gemini-4-neon-high')

    expect(
      formatModelTriggerLabel({
        current: 'magpie:group/deepseek',
        routes: SAMPLE_ROUTES
      })
    ).toBe('magpie · group/deepseek')

    expect(
      formatModelTriggerLabel({
        current: 'swe-1-6',
        routes: SAMPLE_ROUTES
      })
    ).toBe('Devin · swe-1-6')

    expect(
      formatModelTriggerLabel({
        current: null,
        placeholder: '跟随守护进程默认'
      })
    ).toBe('跟随守护进程默认')

    const html = renderToStaticMarkup(
      React.createElement(ModelPicker, {
        models: ['gemini-4-neon-high'],
        routes: SAMPLE_ROUTES,
        current: 'gemini-4-neon-high',
        currentProvider: 'agy',
        onSelect: () => {}
      })
    )
    expect(html).toContain('AGY · gemini-4-neon-high')

    const slashSections = buildSlashSections('/model gemini', {
      models: ['gemini-4-neon-high'],
      routes: SAMPLE_ROUTES,
      currentModel: 'gemini-4-neon-high',
      currentProvider: 'agy',
      skills: [],
      commands: []
    })
    expect(slashSections).toHaveLength(1)
    expect(slashSections[0].items.map((i) => ({ value: i.value, active: i.active }))).toEqual([
      { value: 'agy:gemini-4-neon-high', active: true },
      { value: 'magpie:gemini-4-neon-high', active: false }
    ])
  })
})
