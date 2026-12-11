import test from 'node:test'
import assert from 'node:assert/strict'
import { readCatalog } from '../src/catalog.ts'
import {
  buildLiteLlmMetadataIndex,
  buildOpenRouterMetadataIndex,
  buildPiAiMetadataIndex,
  calibrateCatalogEntry,
  calibrateCatalogPayload,
  candidateKeysForModelId,
  createMetadataResolver,
  entryNeedsCalibration,
  isBareModelEntry,
  isSyntheticCodexTemplate,
  isSyntheticMaxTokens,
  loadPiAiMetadataIndex,
  lookupModelMetadata,
} from '../src/metadata.ts'

const defaults = {
  defaultContextWindow: 262144,
  defaultMaxTokens: 32768,
  defaultInput: ['text'],
}

test('normalizes channel prefixes, variant suffixes, and version separators into candidate keys', () => {
  const opusKeys = candidateKeysForModelId('claude-opus-5-5-high')
  assert.ok(opusKeys.includes('claude-opus-5-5-high'))
  assert.ok(opusKeys.includes('claude-opus-5-5'))
  assert.ok(opusKeys.includes('claude-opus-5.5'))

  const intlKeys = candidateKeysForModelId('cn/deepseek-v4.1-flash')
  assert.ok(intlKeys.includes('cn/deepseek-v4.1-flash'))
  assert.ok(intlKeys.includes('deepseek-v4.1-flash'))
  assert.ok(intlKeys.includes('deepseek-v4-1-flash'))

  const grokKeys = candidateKeysForModelId('grok-4.7-build-fast')
  assert.ok(grokKeys.includes('grok-4.7'))
  assert.ok(grokKeys.includes('grok-4-7'))
})

test('detects synthetic max tokens including 100% and OpenRouter 90% caps', () => {
  assert.equal(isSyntheticMaxTokens(1048576, 1048576), true)
  assert.equal(isSyntheticMaxTokens(500000, 500000), true)
  assert.equal(isSyntheticMaxTokens(500000, 450000), true)
  assert.equal(isSyntheticMaxTokens(1048576, 943718), true)
  assert.equal(isSyntheticMaxTokens(1000000, 128000), false)
  assert.equal(isSyntheticMaxTokens(200000, 64000), false)
})

test('merges metadata across pi-ai, OpenRouter, and LiteLLM by priority while rejecting synthetic caps', () => {
  const piAiIndex = buildPiAiMetadataIndex([
    {
      provider: 'xai',
      models: [{
        id: 'grok-4.7',
        name: 'Grok 4.7',
        contextWindow: 500000,
        maxTokens: 500000, // synthetic 100% cap -> filtered out
        input: ['text', 'image'],
        thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
        reasoning: true,
      }],
    },
  ])
  const openRouterIndex = buildOpenRouterMetadataIndex({
    data: [
      {
        id: 'x-ai/grok-4.7',
        name: 'xAI: Grok 4.7',
        context_length: 500000,
        top_provider: {
          context_length: 500000,
          max_completion_tokens: 450000, // synthetic 90% cap -> filtered out
        },
        architecture: {
          modality: 'text+image->text',
          input_modalities: ['text', 'image'],
          output_modalities: ['text'],
        },
      },
      {
        id: 'novel-vendor/brand-new-model',
        name: 'Novel: Brand New Model',
        context_length: '256000',
        max_Output_tokens: '64000',
        top_provider: {
          max_completion_tokens: 64000,
        },
        modalities: {
          input: ['text', 'image'],
          output: ['text'],
        },
        reasoning_options: [
          { type: 'effort', values: ['none', 'low', 'medium', 'high', 'ultra'] },
        ],
      },
    ],
  })
  const liteLlmIndex = buildLiteLlmMetadataIndex({
    'xai/grok-4.7': {
      litellm_provider: 'xai',
      mode: 'chat',
      max_input_tokens: 500000,
      max_output_tokens: 128000, // real output limit from lower-priority source
      supports_vision: true,
      supports_reasoning: true,
    },
    'text-embedding-3-large': {
      litellm_provider: 'openai',
      mode: 'embedding',
      max_input_tokens: 8191,
    },
  })

  const grok = lookupModelMetadata('grok-4.7-build-fast', [piAiIndex, openRouterIndex, liteLlmIndex])
  assert.deepEqual(grok, {
    name: 'Grok 4.7',
    contextWindow: 500000,
    maxTokens: 128000,
    input: ['text', 'image'],
    reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
    reasoning: true,
  })

  const novel = lookupModelMetadata('cn/brand-new-model-intl', [piAiIndex, openRouterIndex, liteLlmIndex])
  assert.deepEqual(novel, {
    name: 'Brand New Model',
    contextWindow: 256000,
    maxTokens: 64000,
    input: ['text', 'image'],
    reasoningEfforts: { off: 'none', low: 'low', medium: 'medium', high: 'high', max: 'ultra' },
    reasoning: true,
  })

  assert.equal(lookupModelMetadata('text-embedding-3-large', [liteLlmIndex]), undefined)
})

test('calibrates CLIProxyAPI synthetic Codex templates, empty reasoning arrays, synthetic maxTokens, and bare entries', async () => {
  const piAiIndex = await loadPiAiMetadataIndex()
  assert.ok(piAiIndex.size > 0)

  const syntheticEntry = {
    slug: 'claude-sonnet-4-5-intl',
    display_name: 'claude-sonnet-4-5-intl',
    context_window: 500000,
    max_context_window: 872000,
    input_modalities: ['text', 'image'],
    supported_reasoning_levels: [
      { effort: 'low' },
      { effort: 'medium' },
      { effort: 'high' },
      { effort: 'xhigh' },
      { effort: 'max' },
      { effort: 'ultra' },
    ],
  }
  assert.equal(isSyntheticCodexTemplate(syntheticEntry), true)
  assert.equal(entryNeedsCalibration(syntheticEntry), true)

  const opusHighEntry = {
    slug: 'claude-opus-5-5-high',
    display_name: 'Claude Opus 5.5 (High)',
    context_window: 1000000,
    max_context_window: 1000000,
    max_tokens: 128000,
    input_modalities: ['text', 'image'],
    supported_reasoning_levels: [],
  }
  assert.equal(entryNeedsCalibration(opusHighEntry), true)

  const argonEntry = {
    slug: 'gemini-4-argon-high',
    display_name: 'Gemini 4 Argon High',
    context_window: 1048576,
    max_context_window: 1048576,
    max_tokens: 1048576,
    input_modalities: ['text', 'image'],
    thinking: { levels: ['low', 'high'] },
  }
  assert.equal(entryNeedsCalibration(argonEntry), true)

  const bareEntry = {
    id: 'claude-opus-5-5-high',
    object: 'model',
    owned_by: 'anthropic',
  }
  assert.equal(isBareModelEntry(bareEntry), true)
  assert.equal(entryNeedsCalibration(bareEntry), true)

  const payload = calibrateCatalogPayload(
    { models: [syntheticEntry, opusHighEntry, argonEntry] },
    [piAiIndex],
  )
  const models = readCatalog(payload, defaults)

  assert.deepEqual(models[0], {
    id: 'claude-sonnet-4-5-intl',
    name: 'claude-sonnet-4-5-intl',
    contextWindow: 200000,
    maxTokens: 64000,
    input: ['text', 'image'],
    reasoningEfforts: {
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
      max: 'max',
    },
  })

  assert.deepEqual(models[1], {
    id: 'claude-opus-5-5-high',
    name: 'Claude Opus 5.5 (High)',
    contextWindow: 1000000,
    maxTokens: 128000,
    input: ['text', 'image'],
    reasoningEfforts: {
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
      max: 'max',
    },
  })

  const grok = models[2]
  assert.ok(grok)
  assert.equal(grok.contextWindow, 1048576)
  assert.equal(grok.maxTokens, 32768)
  assert.deepEqual(grok.reasoningEfforts, { low: 'low', high: 'high' })

  const barePayload = calibrateCatalogPayload({ object: 'list', data: [bareEntry] }, [piAiIndex])
  const bareModels = readCatalog(barePayload, defaults)
  assert.deepEqual(bareModels[0], {
    id: 'claude-opus-5-5-high',
    name: 'claude-opus-5-5-high',
    contextWindow: 1000000,
    maxTokens: 128000,
    input: ['text', 'image'],
    reasoningEfforts: {
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
      max: 'max',
    },
  })
})

test('preserves explicitly disabled thinking when calibrating', () => {
  const entry = {
    id: 'non-thinking-model',
    object: 'model',
    thinking: false,
  }
  const calibrated = calibrateCatalogEntry(entry, {
    contextWindow: 128000,
    maxTokens: 16384,
    input: ['text'],
    reasoningEfforts: { low: 'low', high: 'high' },
    reasoning: true,
  })
  assert.equal(calibrated.supported_reasoning_levels, undefined)
  assert.equal(calibrated.max_context_window, 128000)
  assert.equal(calibrated.max_output_tokens, 16384)
})

test('metadata resolver lazily cascades across sources, caches remote responses, and survives source failures', async () => {
  const previousFetch = globalThis.fetch
  const requestedURLs: string[] = []
  let failOpenRouter = false

  globalThis.fetch = async (url) => {
    const target = String(url)
    requestedURLs.push(target)
    if (target.includes('openrouter')) {
      if (failOpenRouter) {
        return new Response('upstream error', { status: 502 })
      }
      return new Response(JSON.stringify({
        data: [{
          id: 'openrouter-only/model-x',
          context_length: 200000,
          top_provider: { max_completion_tokens: 32000 },
          architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
        }],
      }), { status: 200 })
    }
    return new Response(JSON.stringify({
      'litellm-only/model-y': {
        litellm_provider: 'openai',
        mode: 'chat',
        max_input_tokens: 400000,
        max_output_tokens: 64000,
        supports_vision: true,
        supports_reasoning: true,
      },
    }), { status: 200 })
  }

  try {
    const emptyPiAi = async () => buildPiAiMetadataIndex([{
      provider: 'anthropic',
      models: [{
        id: 'claude-opus-5-5',
        contextWindow: 1000000,
        maxTokens: 128000,
        input: ['text', 'image'],
      }],
    }])

    const resolver = createMetadataResolver({
      metadataSources: ['pi-ai', 'openrouter', 'litellm'],
      openRouterModelsURL: 'https://openrouter.test/models',
      liteLlmModelsURL: 'https://litellm.test/models.json',
      metadataCacheTtlMs: 60000,
      loadPiAiIndex: emptyPiAi,
    })

    // 1. Satisfied by pi-ai -> does not fetch OpenRouter or LiteLLM
    const indexes1 = await resolver.resolveIndexesForPayloads([
      { data: [{ id: 'claude-opus-5-5-high', object: 'model' }] },
    ])
    assert.equal(indexes1.length, 1)
    assert.deepEqual(requestedURLs, [])

    // 2. Satisfied by OpenRouter -> fetches OpenRouter, skips LiteLLM
    const indexes2 = await resolver.resolveIndexesForPayloads([
      { data: [{ id: 'model-x', object: 'model' }] },
    ])
    assert.equal(indexes2.length, 2)
    assert.deepEqual(requestedURLs, ['https://openrouter.test/models'])

    // 3. Satisfied by LiteLLM -> uses cached OpenRouter, then fetches LiteLLM
    const indexes3 = await resolver.resolveIndexesForPayloads([
      { data: [{ id: 'model-y', object: 'model' }] },
    ])
    assert.equal(indexes3.length, 3)
    assert.deepEqual(requestedURLs, [
      'https://openrouter.test/models',
      'https://litellm.test/models.json',
    ])

    // 4. Stale-if-error fallback when cache expires and OpenRouter returns 502
    const uncachedResolver = createMetadataResolver({
      metadataSources: ['openrouter', 'litellm'],
      openRouterModelsURL: 'https://openrouter.test/models',
      liteLlmModelsURL: 'https://litellm.test/models.json',
      metadataCacheTtlMs: 0,
    })
    await uncachedResolver.resolveIndexesForPayloads([
      { data: [{ id: 'model-x', object: 'model' }] },
    ])
    failOpenRouter = true
    const fallbackIndexes = await uncachedResolver.resolveIndexesForPayloads([
      { data: [{ id: 'model-y', object: 'model' }] },
    ])
    assert.equal(fallbackIndexes.length, 2)
    assert.equal(lookupModelMetadata('model-x', fallbackIndexes)?.contextWindow, 200000)
    assert.equal(lookupModelMetadata('model-y', fallbackIndexes)?.maxTokens, 64000)
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('reads models.dev price and limits without scaling per-token costs', async () => {
  const { buildModelsDevMetadataIndex, DEFAULT_METADATA_SOURCES, DEFAULT_MODELS_DEV_CACHE_TTL_MS, lookupModelMetadata } = await import('../src/metadata.ts')
  assert.deepEqual(DEFAULT_METADATA_SOURCES, ['pi-ai', 'models.dev', 'litellm'])
  assert.equal(DEFAULT_MODELS_DEV_CACHE_TTL_MS, 24 * 60 * 60 * 1000)
  const index = buildModelsDevMetadataIndex({
    anthropic: {
      models: {
        'claude-opus-4-6': {
          id: 'claude-opus-4-6',
          name: 'Claude Opus 4.6',
          cost: { input: 15, output: 75, cache_read: 1.5, cache_write: 18.75 },
          limit: { context: 200000, output: 64000 },
          modalities: { input: ['text', 'image'], output: ['text'] },
          reasoning: true,
        },
      },
    },
  })
  assert.deepEqual(lookupModelMetadata('claude-opus-4-6', [index]), {
    name: 'Claude Opus 4.6',
    contextWindow: 200000,
    maxTokens: 64000,
    input: ['text', 'image'],
    reasoning: true,
    cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  })
})

test('keeps a fresh models.dev cache for 24 hours while other sources honor the short TTL', async () => {
  const { createMetadataResolver } = await import('../src/metadata.ts')
  const previousFetch = globalThis.fetch
  const requested: string[] = []
  globalThis.fetch = async (url) => {
    requested.push(String(url))
    return new Response(JSON.stringify({
      anthropic: {
        models: {
          'model-z': {
            id: 'model-z',
            limit: { context: 128000, output: 8192 },
            modalities: { input: ['text'], output: ['text'] },
          },
        },
      },
    }), { status: 200 })
  }
  try {
    const resolver = createMetadataResolver({
      metadataSources: ['models.dev'],
      modelsDevURL: 'https://models.dev.test/api.json',
      metadataCacheTtlMs: 1,
    })
    await resolver.resolveIndexesForPayloads([{ data: [{ id: 'model-z', object: 'model' }] }])
    await resolver.resolveIndexesForPayloads([{ data: [{ id: 'model-z', object: 'model' }] }])
    assert.deepEqual(requested, ['https://models.dev.test/api.json'])
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('calibrates CPA v8 272000 placeholder templates without max output, while preserving explicit max_tokens', () => {
  const placeholderEntry = {
    slug: 'gemini-4-neon',
    display_name: 'gemini-4-neon',
    context_window: 272000,
    max_context_window: 272000,
    input_modalities: ['text', 'image'],
    supported_reasoning_levels: [
      { effort: 'low' },
      { effort: 'medium' },
      { effort: 'high' },
      { effort: 'xhigh' },
    ],
  }
  assert.equal(isSyntheticCodexTemplate(placeholderEntry), true)
  assert.equal(entryNeedsCalibration(placeholderEntry), true)

  const explicitMaxOutputEntry = {
    slug: 'custom-272k-model',
    display_name: 'custom-272k-model',
    context_window: 272000,
    max_context_window: 272000,
    max_tokens: 128000,
    input_modalities: ['text', 'image'],
    supported_reasoning_levels: [
      { effort: 'low' },
      { effort: 'high' },
    ],
  }
  assert.equal(isSyntheticCodexTemplate(explicitMaxOutputEntry), false)
  assert.equal(entryNeedsCalibration(explicitMaxOutputEntry), false)

  const index = buildLiteLlmMetadataIndex({
    'gemini/gemini-4-neon': {
      litellm_provider: 'gemini',
      mode: 'chat',
      max_input_tokens: 1048576,
      max_output_tokens: 65536,
      supports_vision: true,
      supports_reasoning: true,
    },
  })
  const payload = calibrateCatalogPayload({ models: [placeholderEntry] }, [index])
  const models = readCatalog(payload, defaults)
  assert.equal(models[0]?.contextWindow, 1048576)
  assert.equal(models[0]?.maxTokens, 65536)
})
