/**
 * Local ZCode CLI, one supervised JSON prompt per turn. Own implementation against
 * https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/02-cli-reference.md
 * The desktop executable and ZCode's app-server protocol are not ACP peers.
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { ProtocolError, type ScannedDeviceAgent } from '@anywhereai/protocol'
import { stripLocalAttachments } from '../attachments.ts'
import { spawnSupervisedProcess, type SupervisedProcess } from '../runtime/supervisor.ts'
import { DraftEmitter } from './emitter.ts'
import { cleanEnv, findExecutable, probeVersion, resolveSpawnLaunch } from './env.ts'
import type { AdapterSession, AgentAdapter, DetectResult, LaunchSpec } from './types.ts'

const metadata = {
  loginHint: 'Run zcode login or configure a model in ZCode CLI',
  loginCommand: 'zcode login',
  resumeCommand: 'zcode --resume {{sessionId}}',
}
const sessionId = z.string().regex(/^sess_[\w-]+$/).max(200)
const resultSchema = z.object({ sessionId, response: z.string(), projection: z.object({ status: z.string() }).optional() })

export function findZCode(command = 'zcode', searchPath?: string, dirs: readonly string[] = []) {
  return findExecutable(command, searchPath, dirs, p =>
    process.platform === 'win32' && /\.exe$/i.test(p) && existsSync(join(dirname(p), 'resources', 'app.asar')))
}

async function detectZCode(spec: LaunchSpec): Promise<DetectResult> {
  const path = findZCode(spec.command)
  const missing: DetectResult = { found: false, signedIn: 'unknown' }
  if (!path) return missing
  const env = cleanEnv(process.env, spec.env)
  try {
    const version = await probeVersion(path, ['--version'], env)
    if (!version.ok) return missing
    const launch = resolveSpawnLaunch(path, ['--help'])
    // Only direct native or unwrapped script launches can safely carry arbitrary user prompts.
    if (launch.options?.windowsVerbatimArguments) return missing
    const { stdout } = await promisify(execFile)(launch.file, launch.args, {
      windowsHide: true, env, timeout: 12_000, maxBuffer: 256 * 1024,
    })
    if (!/\bzcode\b/i.test(stdout) || !['--prompt', '--json', '--mode', '--resume'].every(flag => stdout.includes(flag))) return missing
    return { found: true, path, signedIn: 'unknown', ...(version.version ? { version: version.version.slice(0, 200) } : {}) }
  } catch { return missing }
}

export async function scanZCodeAgent(opts: {
  selected: boolean
  searchPath?: string
  extraSearchDirs?: readonly string[]
  env?: Record<string, string>
}): Promise<ScannedDeviceAgent> {
  const bin = findZCode('zcode', opts.searchPath, opts.extraSearchDirs)
  const result = bin ? await detectZCode({ command: bin, ...(opts.env ? { env: opts.env } : {}) }) : undefined
  const installed = result?.found === true
  return {
    id: 'zcode', name: 'ZCode CLI', command: 'zcode', selected: opts.selected, installed,
    readiness: installed ? 'ready' : 'unavailable', configured: installed,
    ...(bin ? { path: bin } : {}), ...(result?.version ? { version: result.version } : {}),
    ...metadata, installHint: 'Install Z.ai ZCode Agent CLI with --prompt and --json on PATH',
  }
}

async function stopTurn(proc: SupervisedProcess) {
  // A Windows npm launcher may itself own the runtime. Terminate only this turn's tree.
  const child = proc.child
  if (process.platform === 'win32' && process.env.SystemRoot && child.pid && child.exitCode === null && child.signalCode === null) {
    const taskkill = join(process.env.SystemRoot, 'System32', 'taskkill.exe')
    await promisify(execFile)(taskkill, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, timeout: 3000 }).catch(() => {})
  }
  await proc.stop()
}

export function createZCodeAdapter(spec: LaunchSpec): AgentAdapter {
  const sessions = new Set<AdapterSession>()
  return {
    kind: 'zcode',
    detect: () => detectZCode(spec),
    metadata: () => metadata,
    async listModels() { return [] }, // CLI uses its configured default. No public model listing command.
    capabilities: () => ({
      fork: 'none', ask: [], forkProbe: 'unsupported', steer: false, queue: { supported: true, durable: false },
      withdraw: true, discover: false, resume: true, commands: false, skills: false, planMode: false, compact: false,
    }),
    async open(opts) {
      if (opts.botRuntime) throw new Error('ZCode CLI cannot host an isolated Bot')
      const bin = findZCode(spec.command)
      if (!bin) throw new Error('ZCode CLI not found')
      const emitter = new DraftEmitter(opts.sessionId)
      let ref = opts.engineRef ? sessionId.parse(opts.engineRef) : undefined
      let resolveRef!: (ref: string | undefined) => void
      const ready = new Promise<string | undefined>(resolve => { resolveRef = resolve })
      if (ref) resolveRef(ref)
      let closed = false
      let active: { proc: SupervisedProcess; cancelled: boolean; done: Promise<void> } | undefined
      // Always specify the mode: ZCode defaults unattended prompts to yolo. Never retry a rejected mode.
      const mode = opts.planMode || opts.modeId === 'plan' || opts.mode === 'read' ? 'plan'
        : opts.mode === 'full' ? 'yolo' : opts.mode === 'write' ? 'edit' : 'build'
      const session: AdapterSession = {
        sessionId: opts.sessionId,
        engineRef: () => ref,
        whenEngineRef: () => ready,
        state: () => closed ? 'closed' : active ? 'running' : 'idle',
        onEvent: cb => emitter.onEvent(cb),
        canSteer: () => false, activeTasks: () => 0, pendingRequests: () => 0,
        async answer() { return false },
        async prompt(inputId, text, origin, attachments, flags) {
          if (closed || active) throw new Error('ZCode session closed or busy')
          if (attachments?.some(a => !a.localPath.trim())) {
            throw new ProtocolError('E_VALIDATION', 'ZCode requires a local file for each attachment')
          }
          const hasText = text.trim().length > 0
          if (!hasText && !attachments?.length) {
            throw new ProtocolError('E_VALIDATION', 'ZCode requires text or an attachment')
          }
          // ZCode requires a non-empty --prompt even with --attach. Keep this out of the transcript.
          const prompt = hasText ? text
            : 'The user sent attachments without a message. Treat them as context only and ask for clarification if needed.'
          const args = ['--cwd', opts.cwd, '--mode', mode, '--json',
            ...(ref ? ['--resume', ref] : []),
            ...(attachments ?? []).flatMap(a => ['--attach', a.localPath]),
            '--prompt', opts.system ? opts.system + '\n\n' + prompt : prompt]
          const launch = resolveSpawnLaunch(bin, args)
          if (launch.options?.windowsVerbatimArguments) throw new Error('ZCode requires a native CLI or standard npm shim')
          const proc = spawnSupervisedProcess({
            command: launch.file, args: launch.args, cwd: opts.cwd, lifetime: 'one-shot',
            env: cleanEnv(process.env, spec.env),
          })
          const { child } = proc
          let finish!: () => void
          const done = new Promise<void>(resolve => { finish = resolve })
          const turn = { proc, cancelled: false, done }
          active = turn
          let stdout = '', stderr = '', error = ''
          child.stdout?.setEncoding('utf8').on('data', (s: string) => {
            if (error) return
            stdout += s
            if (stdout.length > 8_000_000) {
              error = 'ZCode JSON output exceeded the limit'
              void stopTurn(proc)
            }
          })
          child.stderr?.setEncoding('utf8').on('data', (s: string) => { stderr = (stderr + s).slice(-2000) })
          child.once('error', e => { error = e.message })
          child.once('close', code => {
            active = undefined
            let outcome: Record<string, unknown>
            try {
              if (error || code !== 0) throw new Error(error || stderr.trim() || 'ZCode CLI exited with code ' + code)
              const result = resultSchema.parse(JSON.parse(stdout))
              if (result.projection && result.projection.status !== 'idle') throw new Error('ZCode did not finish the turn')
              if (ref && result.sessionId !== ref) throw new Error('ZCode resumed a different session')
              if (!turn.cancelled) {
                ref = result.sessionId
                resolveRef(ref)
                for (let i = 0; i < result.response.length; i += 64_000) {
                  emitter.emit({ kind: 'text_delta', text: result.response.slice(i, i + 64_000) })
                }
              }
              outcome = { kind: 'completed' }
            } catch (e) {
              const reason = e instanceof SyntaxError || e instanceof z.ZodError ? 'Invalid ZCode CLI JSON result' : String(e)
              outcome = { kind: 'failed', failure: 'runtime_exited', reason: reason.slice(0, 2048) }
            }
            emitter.emit({ kind: 'turn_ended', outcome: turn.cancelled ? { kind: 'aborted' } : outcome })
            finish()
          })
          child.stdin?.end()
          if (!flags?.hidden) emitter.emit({ kind: 'user_message', inputId, input: text, evidence: 'acknowledged',
            ...(origin ? { origin } : {}), attachments: stripLocalAttachments(attachments) })
          emitter.emit({ kind: 'turn_started' })
        },
        async cancel() {
          const turn = active
          if (!turn) return
          if (!turn.cancelled) {
            turn.cancelled = true
            await stopTurn(turn.proc)
          }
          await turn.done
        },
        async close() {
          closed = true
          await session.cancel()
          resolveRef(undefined)
          sessions.delete(session)
        },
      }
      sessions.add(session)
      return session
    },
    async dispose() { await Promise.all(Array.from(sessions, s => s.close())) },
  }
}
