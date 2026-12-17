import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { dispatch } from './adapters/dispatch.ts'
import { commandVerifier } from './adapters/checks.ts'
import { message, requireThat, type Result, type Config, type Criterion } from './contracts.ts'
import { verification } from './governor.ts'
import { atomic, inspect } from './workspace.ts'

export interface Job extends Pick<Config, 'checks' | 'timeout' | 'target'> {
  id: string
  version: number
  criteria: Criterion[]
}

async function work(dir: string, job: Job): Promise<Result> {
  const cwd = join(dir, 'work')
  const onStart = (pid: number) => atomic(join(dir, 'child.pid'), String(pid))
  const receipt: Result = await dispatch.execute({
    target: job.target, cwd, promptFile: join(dir, 'prompt.md'), timeoutSeconds: job.timeout, onStart,
  })
  if (!receipt.ok || !Object.keys(job.checks).length) return receipt
  try {
    if (!verification(job.criteria, 'forward', receipt.text)) return receipt
    receipt.checks = []
    for (const [id, command] of Object.entries(job.checks)) {
      requireThat(inspect(dir).paths.length === 0, '检查前工作副本已被修改')
      const check = await commandVerifier.collect(cwd, id, command, job.timeout, onStart)
      receipt.checks.push(check)
      if (!check.ok) break
    }
  } catch (error) {
    return { ...receipt, ok: false, uncertain: true, error: message(error) }
  }
  return receipt
}

// A worker may outlive the scheduler. Only a committed claim receives a permit.
const dir = process.argv[2]
for (const key of Object.keys(process.env)) {
  if (key.startsWith('GIT_')) delete process.env[key]
}
process.env.GIT_CEILING_DIRECTORIES = dir
const job: Job = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8'))
let permit = ''
for await (const chunk of process.stdin) permit += chunk
if (permit === job.id) {
  let result: Result
  try {
    result = await work(dir, job)
  } catch (error) {
    result = { ok: false, text: '', uncertain: true, error: message(error) }
  }
  atomic(join(dir, 'receipt.json'), JSON.stringify({
    id: job.id, version: job.version, result, time: Date.now(),
  }))
}
