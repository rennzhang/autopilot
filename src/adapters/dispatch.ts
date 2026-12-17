import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { signalGroup } from './process.ts'

export interface Execution {
  target: string
  cwd: string
  promptFile: string
  timeoutSeconds: number
  onStart: (pid: number) => void
}

export interface Receipt {
  ok: boolean
  text: string
  model?: string
  provider?: string
  routeReason?: string
  costUsd?: number
  error?: string
  retryable?: boolean
  uncertain?: boolean
}

export interface Executor {
  execute(input: Execution): Promise<Receipt>
}

function uncertain(error: string): Receipt {
  return { ok: false, text: '', uncertain: true, error }
}

function decode(stdout: string, code: number): Receipt {
  let result: Record<string, unknown>
  try {
    result = JSON.parse(stdout)
  } catch {
    return uncertain(`AI Dispatch 未返回有效 JSON（退出码 ${code}）`)
  }
  if (result?.schema_version !== '2.0' || typeof result.ok !== 'boolean' ||
      result.exit_code !== code || typeof result.status !== 'string') {
    return uncertain('AI Dispatch 结果与进程退出状态或协议不符')
  }
  if (Array.isArray(result.warnings)) {
    for (const warning of result.warnings) {
      if (typeof warning === 'string' && warning.startsWith('runtime_cleanup=incomplete')) {
        return uncertain('AI Dispatch 未能确认供应商进程已清理')
      }
      if (typeof warning === 'string' && warning.startsWith('runtime_stdout_truncated=true')) {
        return uncertain('AI Dispatch 截断了供应商输出')
      }
    }
  }

  // ProviderResult 2.0 declares amount and source but no currency.
  const actual: Pick<Receipt, 'model' | 'provider' | 'routeReason'> = {}
  if (typeof result.model_used === 'string' && result.model_used) actual.model = result.model_used
  if (typeof result.provider_used === 'string' && result.provider_used) actual.provider = result.provider_used
  if (result.degraded === true) {
    actual.routeReason = typeof result.degrade_reason === 'string' && result.degrade_reason
      ? result.degrade_reason : 'AI Dispatch 报告降级，原因未知'
  }
  if (result.ok && code === 0 && result.status === 'success' &&
      typeof result.text === 'string' && result.text.trim()) {
    return { ...actual, ok: true, text: result.text }
  }
  if (result.ok || result.status === 'success' || code === 0 || code === 130) {
    return uncertain('AI Dispatch 调用中断或回执不完整')
  }
  const detail = typeof result.stderr === 'string' ? result.stderr.trim().slice(0, 1000) : ''
  return {
    ...actual,
    ok: false,
    text: '',
    error: `AI Dispatch ${result.status}（退出码 ${code}）${detail}`,
    retryable: result.next_action === 'retry' &&
      (result.failure_class === 'runtime' || result.failure_class === 'timeout'),
  }
}

async function execute(input: Execution): Promise<Receipt> {
  const { target, timeoutSeconds } = input
  if (!target.trim() || target.startsWith('-') ||
      !Number.isSafeInteger(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 2_147_480) {
    return { ok: false, text: '', error: 'AI Dispatch 目标或超时设置无效' }
  }
  const cwd = resolve(input.cwd)
  const child = spawn('ai-dispatch', [
    'send', '--target', target, '--surface', 'cli',
    '--cwd', cwd, '--prompt-file', resolve(input.promptFile),
    '--timeout', String(timeoutSeconds), '--no-wrap-up', '--json-result',
  ], { cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })

  return new Promise(resolveReceipt => {
    const pid = child.pid
    let stdout = ''
    let interruption: string | undefined
    let escalation: NodeJS.Timeout | undefined
    const deadline = setTimeout(() => interrupt('AI Dispatch 超时且未返回回执'), timeoutSeconds * 1000 + 2000)

    function interrupt(reason: string) {
      if (interruption || !pid) return
      interruption = reason
      // Give AI Dispatch time to reap its own provider groups before escalation.
      signalGroup(pid, 'SIGTERM')
      escalation = setTimeout(() => {
        signalGroup(pid, 'SIGKILL')
        child.stdout.destroy()
      }, 2000)
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (interruption) return
      stdout += chunk
      if (stdout.length > 64 * 1024 * 1024) interrupt('AI Dispatch 回执过大')
    })
    child.stdout.on('error', () => interrupt('AI Dispatch 输出流中断'))
    child.once('error', error => {
      if (pid) interrupt(error.message)
      else resolveReceipt({ ok: false, text: '', error: `无法启动 ai-dispatch（${error.message}）` })
    })
    child.once('close', (code, signal) => {
      clearTimeout(deadline)
      clearTimeout(escalation)
      if (!pid) return
      if (signalGroup(pid, 0)) {
        signalGroup(pid, 'SIGKILL')
        resolveReceipt(uncertain('AI Dispatch 退出时仍有残留进程'))
      } else if (interruption || code === null) {
        resolveReceipt(uncertain(interruption ?? `AI Dispatch 被 ${signal} 中断`))
      } else {
        resolveReceipt(decode(stdout, code))
      }
    })
    if (pid) {
      try {
        input.onStart(pid)
      } catch (error) {
        interrupt(`AI Dispatch 进程登记失败（${String(error)}）`)
      }
    }
  })
}

export const dispatch: Executor = { execute }
