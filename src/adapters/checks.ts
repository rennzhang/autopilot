import { spawn } from 'node:child_process'
import type { Check } from '../contracts.ts'
import { signalGroup } from './process.ts'

export interface Verifier {
  collect(cwd: string, id: string, command: string[], timeout: number, started: (pid: number) => void): Promise<Check>
}

export const commandVerifier: Verifier = {
  collect(cwd, id, command, timeout, started) {
    return new Promise((resolve, reject) => {
      const [file, ...args] = command
      const child = spawn(file, args, { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
      const pid = child.pid
      let output = ''
      let failure: string | undefined
      function abort(reason: string) {
        failure ??= reason
        if (pid) signalGroup(pid, 'SIGKILL')
        child.stdout.destroy()
        child.stderr.destroy()
      }
      const timer = setTimeout(() => abort('运行超时'), timeout * 1000)
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8')
        stream.on('data', chunk => {
          output += chunk
          if (output.length > 1024 * 1024) abort('输出超过限制')
        })
        stream.on('error', error => abort(error.message))
      }
      child.on('error', error => abort(error.message))
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        if (pid && signalGroup(pid, 0)) abort('仍有残留进程')
        if (failure || code === null || signal) {
          reject(new Error(id + ' 入口不可用 ' + (failure ?? signal)))
        } else resolve({ id, command, ok: code === 0, output })
      })
      if (pid) {
        try {
          started(pid)
        } catch (error) {
          abort('无法登记检查进程 ' + String(error))
        }
      }
    })
  },
}
