import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error production runtime is plain ESM
import { reconcileBotFromRegistry } from '../runtime/bot-host.mjs'

test('reconcileBotFromRegistry skips unsupported effort for target DSH model (prevents Chief first-refresh crash-loop)', () => {
  const availableModels = [
    {
      id: 'deepseek-flash',
      efforts: [
        { id: 'off', name: 'Off' },
        { id: 'low', name: 'Low' },
        { id: 'high', name: 'High' },
        { id: 'max', name: 'Max' },
      ],
    },
  ]

  const unsupported = reconcileBotFromRegistry({
    bot: { id: 'bot_1', name: 'opsd-shift', model: 'deepseek-official/deepseek-flash', effort: 'high' },
    regEntry: { id: 'bot_1', name: 'opsd-shift', effort: 'xhigh' },
    provider: 'deepseek-official',
    isChief: false,
    baseInstructions: '',
    availableModels,
  })
  assert.equal(unsupported.changed, false)
  assert.equal(unsupported.patch.effort, undefined)

  const supported = reconcileBotFromRegistry({
    bot: { id: 'bot_1', name: 'opsd-shift', model: 'deepseek-official/deepseek-flash', effort: 'high' },
    regEntry: { id: 'bot_1', name: 'opsd-shift', effort: 'MAX' },
    provider: 'deepseek-official',
    isChief: false,
    baseInstructions: '',
    availableModels,
  })
  assert.equal(supported.changed, true)
  assert.equal(supported.patch.effort, 'max')
})

test('reconcileBotFromRegistry preserves effort when availableModels has no effort list metadata', () => {
  const res = reconcileBotFromRegistry({
    bot: { id: 'bot_2', name: 'helper', model: 'deepseek-official/deepseek-chat', effort: 'low' },
    regEntry: { id: 'bot_2', name: 'helper', effort: 'high' },
    provider: 'deepseek-official',
    isChief: false,
    baseInstructions: '',
    availableModels: ['deepseek-chat'],
  })
  assert.equal(res.changed, true)
  assert.equal(res.patch.effort, 'high')
})
