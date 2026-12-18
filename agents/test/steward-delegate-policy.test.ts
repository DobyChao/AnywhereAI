import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error production runtime is plain ESM
import { enforceChiefPolicy, isChiefToolAllowed } from '../runtime/policy-core.mjs'
// @ts-expect-error production runtime is plain ESM
import { enforceProjectBotPolicy, isProjectBotToolAllowed } from '../runtime/project-bot-policy.mjs'

function makeMockAgent(id: string, sessionId: string, globalToolNames: string[]) {
  const restrictions: Array<{ allow?: string[]; deny?: string[] }> = []
  const preExecuteHandlers: Array<(exec: any, next: () => Promise<any>) => Promise<any>> = []
  const rootCtx = {
    get: () => undefined,
    on: () => () => {},
  }
  const agent = {
    id,
    session: { id: sessionId },
    ctx: {
      root: rootCtx,
      get: (key: string) => key === 'tools'
        ? {
            definitions: () => globalToolNames.map((name) => ({ name })),
            restrict: (filter: { allow?: string[]; deny?: string[] }) => { restrictions.push(filter); return () => {} },
          }
        : undefined,
      on: (event: string, fn: any) => {
        if (event === 'tools/pre-execute') preExecuteHandlers.push(fn)
        return () => {}
      },
      effect: (fn: () => void) => { fn() },
      systemPrompt: { section: () => () => {} },
    },
  }
  const runPre = async (name: string, input: Record<string, unknown>) => {
    let idx = 0
    const exec = { name, input }
    const next = async (): Promise<any> => {
      const fn = preExecuteHandlers[idx++]
      if (!fn) return { kind: 'allow' }
      return fn(exec, next)
    }
    return next()
  }
  return { agent, restrictions, preExecuteHandlers, runPre }
}

test('DSH built-in Chief policy enforces delegate_only (hides exec/web/browser, blocks non-Vault reads/writes) vs hands_on', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-dsh-chief-stance-'))
  try {
    const vaultPath = join(tmp, 'vault')
    const repoPath = join(tmp, 'repo')
    mkdirSync(join(vaultPath, 'inbox'), { recursive: true })
    mkdirSync(repoPath, { recursive: true })
    writeFileSync(join(vaultPath, 'inbox', 'tasks.md'), '# Tasks\n')
    writeFileSync(join(repoPath, 'app.ts'), 'export const v = 1\n')

    // 1) Pure allowlist helper checks
    assert.equal(isChiefToolAllowed('bash', { executionStance: 'delegate_only' }), false)
    assert.equal(isChiefToolAllowed('web_search', { executionStance: 'delegate_only' }), false)
    assert.equal(isChiefToolAllowed('browser_task', { executionStance: 'delegate_only' }), false)
    assert.equal(isChiefToolAllowed('read', { executionStance: 'delegate_only' }), true)
    assert.equal(isChiefToolAllowed('present', { executionStance: 'delegate_only' }), true)
    assert.equal(isChiefToolAllowed('mcp__anywhere__agent_send', { executionStance: 'delegate_only' }), true)

    assert.equal(isChiefToolAllowed('bash', { executionStance: 'hands_on' }), true)
    assert.equal(isChiefToolAllowed('web_search', { executionStance: 'hands_on' }), true)
    assert.equal(isChiefToolAllowed('browser_task', { executionStance: 'hands_on' }), true)

    // 2) Runtime policy enforcement on DSH Chief agent
    const allTools = [
      'read', 'write', 'edit', 'glob', 'grep', 'present', 'ask_user',
      'bash', 'web_search', 'web_fetch', 'browser_task',
      'mcp__anywhere__session_list', 'mcp__anywhere__agent_send', 'mcp__anywhere__project_dispatch',
    ]
    const del = makeMockAgent('chief', 'ses_chief_del', allTools)
    enforceChiefPolicy({ agent: del.agent, vault: vaultPath, executionStance: 'delegate_only' })
    const allowed = del.restrictions.at(-1)?.allow ?? []
    assert.equal(allowed.includes('bash'), false)
    assert.equal(allowed.includes('web_search'), false)
    assert.equal(allowed.includes('browser_task'), false)
    assert.equal(allowed.includes('read'), true)
    assert.equal(allowed.includes('present'), true)
    assert.equal(allowed.includes('mcp__anywhere__project_dispatch'), true)

    // Pre-execute allows Vault reads and blocks non-Vault repo reads/writes
    const okVaultRead = await del.runPre('read', { file_path: join(vaultPath, 'inbox', 'tasks.md') })
    assert.equal(okVaultRead.kind, 'allow', JSON.stringify(okVaultRead))
    const denyRepoRead = await del.runPre('read', { file_path: join(repoPath, 'app.ts') })
    assert.equal(denyRepoRead.kind, 'deny', `delegate_only Chief must block direct repo file reads: ${JSON.stringify(denyRepoRead)}`)
    const denyRepoWrite = await del.runPre('write', { file_path: join(repoPath, 'app.ts'), content: 'x' })
    assert.equal(denyRepoWrite.kind, 'deny', `delegate_only Chief must block direct repo file writes: ${JSON.stringify(denyRepoWrite)}`)

    // 3) hands_on Chief keeps bash/web_search and allows non-sensitive repo reads
    const hands = makeMockAgent('chief', 'ses_chief_hands', allTools)
    enforceChiefPolicy({ agent: hands.agent, vault: vaultPath, executionStance: 'hands_on' })
    const handsAllowed = hands.restrictions.at(-1)?.allow ?? []
    assert.equal(handsAllowed.includes('bash'), true)
    assert.equal(handsAllowed.includes('web_search'), true)
    assert.equal(handsAllowed.includes('browser_task'), true)
    const okHandsRead = await hands.runPre('read', { file_path: join(repoPath, 'app.ts') })
    assert.equal(okHandsRead.kind, 'allow', JSON.stringify(okHandsRead))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('DSH built-in Project Bot policy enforces delegate_only (Vault-only native files + MCP) vs hands_on', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-dsh-pbot-stance-'))
  try {
    const vaultPath = join(tmp, 'vault')
    const projectRoot = join(tmp, 'project-repo')
    mkdirSync(join(vaultPath, 'projects', 'alpha'), { recursive: true })
    mkdirSync(projectRoot, { recursive: true })
    writeFileSync(join(vaultPath, 'projects', 'alpha', 'index.md'), '# Alpha\n')
    writeFileSync(join(projectRoot, 'main.ts'), 'export const a = 1\n')

    assert.equal(isProjectBotToolAllowed('bash', { executionStance: 'delegate_only' }), false)
    assert.equal(isProjectBotToolAllowed('web_search', { executionStance: 'delegate_only' }), false)
    assert.equal(isProjectBotToolAllowed('browser_task', { executionStance: 'delegate_only' }), false)
    assert.equal(isProjectBotToolAllowed('present', { executionStance: 'delegate_only' }), true)
    assert.equal(isProjectBotToolAllowed('mcp__anywhere__agent_send', { executionStance: 'delegate_only' }), true)
    assert.equal(isProjectBotToolAllowed('bash', { executionStance: 'hands_on' }), true)

    const allTools = [
      'read', 'write', 'edit', 'glob', 'grep', 'present', 'ask_user',
      'bash', 'web_search', 'browser_task',
      'mcp__anywhere__project_board', 'mcp__anywhere__session_list', 'mcp__anywhere__agent_send',
    ]
    const del = makeMockAgent('pbot_alpha', 'ses_pbot_del', allTools)
    enforceProjectBotPolicy({
      agent: del.agent,
      vault: vaultPath,
      rootPath: projectRoot,
      codeWritePolicy: 'project_code',
      executionStance: 'delegate_only',
    })
    const allowed = del.restrictions.at(-1)?.allow ?? []
    assert.equal(allowed.includes('bash'), false)
    assert.equal(allowed.includes('web_search'), false)
    assert.equal(allowed.includes('browser_task'), false)
    assert.equal(allowed.includes('present'), true)

    const okVaultRead = await del.runPre('read', { file_path: join(vaultPath, 'projects', 'alpha', 'index.md') })
    assert.equal(okVaultRead.kind, 'allow', JSON.stringify(okVaultRead))
    const denyCodeRead = await del.runPre('read', { file_path: join(projectRoot, 'main.ts') })
    assert.equal(denyCodeRead.kind, 'deny', `delegate_only Project Bot must block direct project source reads: ${JSON.stringify(denyCodeRead)}`)
    const denyCodeWrite = await del.runPre('write', { file_path: join(projectRoot, 'main.ts'), content: 'x' })
    assert.equal(denyCodeWrite.kind, 'deny', `delegate_only Project Bot must block direct project source writes: ${JSON.stringify(denyCodeWrite)}`)

    // hands_on restores native tools & respects codeWritePolicy='project_code'
    const hands = makeMockAgent('pbot_alpha', 'ses_pbot_hands', allTools)
    enforceProjectBotPolicy({
      agent: hands.agent,
      vault: vaultPath,
      rootPath: projectRoot,
      codeWritePolicy: 'project_code',
      executionStance: 'hands_on',
    })
    const handsAllowed = hands.restrictions.at(-1)?.allow ?? []
    assert.equal(handsAllowed.includes('bash'), true)
    assert.equal(handsAllowed.includes('web_search'), true)
    const okHandsRead = await hands.runPre('read', { file_path: join(projectRoot, 'main.ts') })
    assert.equal(okHandsRead.kind, 'allow', JSON.stringify(okHandsRead))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
