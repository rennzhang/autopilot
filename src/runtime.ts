import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { readInput } from './config.ts'
import { alive, signalGroup } from './adapters/process.ts'
import type { Observer } from './observer.ts'
import { message, requireThat, writable, type Action, type Attempt, type Result, type Run, type Task } from './contracts.ts'
import { prompt, interpret } from './governor.ts'
import { Store, type Emit } from './storage.ts'
import type { View } from './tui.ts'
import type { Job } from './worker.ts'
import { ask, createRun, decide, fail, finish, owner, pending, ready, renew, reserve } from './workflow.ts'
import { atomic, fingerprint, inspect, publish, snapshot } from './workspace.ts'

function childAlive(dir: string) {
  const path = join(dir, 'child.pid')
  if (!existsSync(path)) return false
  const pid = Number(readFileSync(path, 'utf8'))
  requireThat(Number.isSafeInteger(pid) && pid > 0, '子进程记录无效')
  return alive(pid) || signalGroup(pid, 0)
}

function assess(run: Run, task: Task, result: Result) {
  const outcome = interpret(run, task, result.text)
  if (task.phase === 'forward' && outcome.kind === 'ok') {
    for (const criterion of run.criteria.filter(c => c.kind === 'dynamic')) {
      const check = result.checks?.find(c => c.id === criterion.id)
      requireThat(check && JSON.stringify(check.command) === JSON.stringify(run.config.checks[criterion.id]),
        '缺少入口运行记录 ' + criterion.id)
      if (!check.ok) return { kind: 'rework' as const,
        report: '入口验证失败 ' + criterion.id + '\n' + JSON.stringify(check.command) + '\n' + check.output }
    }
  }
  return outcome
}

function collect(root: string, dir: string, run: Run, attempt: Attempt, emit: Emit) {
  const task = owner(run, attempt)
  const report = join(dir, 'report.md')
  const path = join(dir, 'receipt.json')
  if (alive(attempt.pid) || childAlive(dir)) {
    const checks = task.phase === 'forward' ? Object.keys(run.config.checks).length : 0
    if (Date.now() - attempt.start < ((checks + 1) * run.config.timeout + 10) * 1000) return
    const reason = '超时后进程仍在运行，请核实进程和副作用 ' + dir
    atomic(report, reason)
    fail(run, attempt, reason, false, emit)
    return
  }
  try {
    requireThat(existsSync(path), '进程已退出，缺少回执。请核实工作副本和外部副作用')
    const envelope = JSON.parse(readFileSync(path, 'utf8'))
    requireThat(envelope.id === attempt.id && envelope.version === task.version, '回执标识或版本不符')
    const result: Result = envelope.result
    attempt.model = result.model
    if (result.provider) attempt.why += ' · 供应商 ' + result.provider
    if (result.routeReason) attempt.why += ' · ' + result.routeReason
    attempt.costUsd = result.costUsd
    const { paths } = inspect(dir)
    if (!result.ok) {
      const reason = [result.error || '执行失败', ...paths].join('\n')
      atomic(report, result.checks?.length ? reason + '\n\n' + JSON.stringify(result.checks, null, 2) : reason)
      const safe = result.retryable && !result.uncertain && !paths.length && fingerprint(root) === run.fingerprint
      fail(run, attempt, reason, !!safe, emit)
      return
    }
    const outcome = assess(run, task, result)
    const writes = writable(task.phase) && outcome.kind === 'ok'
    requireThat(!paths.length || (writable(task.phase) && paths.every(p => task.writes.includes(p))),
      '超出本次允许写入的范围 ' + paths.join(', '))
    if (!writes && paths.length) outcome.report += '\n部分工作保留在副本中，未回写项目。'
    const details = [outcome.report]
    if (outcome.kind === 'plan') details.push(JSON.stringify(outcome.items, null, 2))
    if (result.checks?.length) details.push(JSON.stringify(result.checks, null, 2))
    if (paths.length) details.push('变更文件\n' + paths.join('\n'))
    atomic(report, details.join('\n\n') + '\n')
    if (writes) run.fingerprint = publish(root, dir, run.fingerprint, task.writes)
    else requireThat(fingerprint(root) === run.fingerprint, '项目内容已变，结果过期')
    finish(run, attempt, outcome, emit)
    attempt.end = envelope.time
  } catch (error) {
    if (existsSync(join(dir, 'apply.json'))) {
      throw new Error('写入尚未记账，请核实后用 run 续接同一次回执。' + message(error))
    }
    const reason = message(error) + '。核查目录 ' + dir
    atomic(report, reason)
    fail(run, attempt, reason, false, emit)
  }
}

function launch(root: string, base: string, run: Run, task: Task, emit: Emit) {
  const attempt = reserve(run, task, emit)
  const dir = join(base, run.id, attempt.id)
  mkdirSync(dir)
  const job: Job = {
    id: attempt.id, version: task.version, target: attempt.target, timeout: run.config.timeout,
    checks: task.phase === 'forward' ? run.config.checks : {},
    criteria: run.criteria,
  }
  snapshot(root, dir, run.fingerprint)
  atomic(join(dir, 'job.json'), JSON.stringify(job))
  atomic(join(dir, 'prompt.md'), prompt(run, task))
  const worker = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? 'worker.ts' : 'worker.js', import.meta.url))
  const child = spawn(process.execPath, [worker, dir], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] })
  child.on('error', error => console.error('工作进程启动失败', error.message))
  child.stdin.on('error', error => console.error('工作进程未接收启动信号', error.message))
  child.unref()
  attempt.pid = child.pid
  return { child, id: attempt.id }
}

export interface CompletionObserver extends Observer<Run> {
  view?(root: string, run: Run): Partial<View>
}

export class Runtime {
  readonly root: string
  readonly base: string
  readonly store: Store

  private readonly completion?: CompletionObserver

  constructor(root: string, completion?: CompletionObserver, readOnly = false) {
    this.root = root
    this.base = join(root, '.autopilot')
    this.store = new Store(this.base, readOnly)
    this.completion = completion
  }

  start() {
    const input = readInput(this.base)
    const run = createRun(input, fingerprint(this.root))
    this.store.change((run, emit) => {
      const dir = join(this.base, run.id)
      mkdirSync(dir)
      atomic(join(dir, 'goal.md'), input.goal)
      atomic(join(dir, 'acceptance.md'), input.criteria.map(c => `- ${c.id} [${c.kind}] ${c.text}`).join('\n'))
      emit('已登记需求 ' + run.id)
    }, { initial: run })
  }

  respond(id: string, action: Action, note: string) {
    this.store.change((run, emit) => {
      const decision = pending(run).find(d => d.id === id)
      if (decision && action !== 'cancel') {
        if (action === 'retry') {
          const last = run.attempts.findLast(a => a.task === decision.task)
          if (last?.state === 'blocked') {
            requireThat(!alive(last.pid) && !childAlive(join(this.base, run.id, last.id)), '原进程仍在运行')
          }
        }
        requireThat(fingerprint(this.root) === run.fingerprint, '工作区已变，请先核实或取消重开')
      }
      decide(run, id, action, note, emit)
    })
  }

  tick() {
    const launches: ReturnType<typeof launch>[] = []
    const clean: string[] = []
    let completed: Run | undefined
    let committed = false
    try {
      const active = this.store.change((run, emit) => {
        const wasCompleted = run.status === 'completed'
        for (const a of run.attempts.filter(a => a.state === 'running')) {
          const dir = join(this.base, run.id, a.id)
          collect(this.root, dir, run, a, emit)
          if (a.state === 'succeeded' && (!writable(a.phase) || existsSync(join(dir, 'apply.json')))) {
            clean.push(join(dir, 'work'))
          }
        }
        renew(run, emit)
        if (!wasCompleted && run.status === 'completed') completed = run
        const candidates = ready(run)
        for (const task of candidates) {
          if (run.attempts.length >= run.config.budget) {
            ask(run, task, '已达到派发次数上限，追加几次？', ['extend'], emit)
            break
          }
          if (fingerprint(this.root) !== run.fingerprint) {
            ask(run, task, '工作区已变，请核实并恢复基线，或取消后重新规划。', ['retry'], emit)
            break
          }
          launches.push(launch(this.root, this.base, run, task, emit))
        }
        return run.tasks.some(t => t.state === 'running')
      })
      committed = true
      if (completed && this.completion) {
        try {
          this.completion.receive(completed)
        } catch (error) {
          console.error('交付已完成，插件启动失败', message(error))
        }
      }
      return active
    } finally {
      for (const { child, id } of launches) child.stdin.end(committed ? id : '')
      if (committed) for (const dir of clean) rmSync(dir, { recursive: true, force: true })
    }
  }

  async run() {
    while (this.tick()) await delay(200)
  }

  view(id?: string): View {
    const { run, events } = this.store.snapshot(id)
    const done = new Set(run.tasks.filter(t => t.state === 'done').map(t => t.id))
    const tasks = run.tasks.map(({ id, title, phase, state, reason, depends }) => {
      const missing = depends.filter(d => !done.has(d))
      if (state === 'ready' && missing.length) reason = '等待 ' + missing.join(', ')
      if (state === 'waiting') reason = ''
      return { id, title, phase, state, reason }
    })
    return {
      ...this.completion?.view?.(this.root, run),
      id: run.id, status: run.status, goal: run.goal, budget: run.config.budget,
      used: run.attempts.length + (run.poster?.calls ?? 0),
      tasks, attempts: run.attempts.map(a => ({ ...a, report: a.end ? a.report : '', elapsedMs: (a.end ?? Date.now()) - a.start })),
      decisions: pending(run), events,
    }
  }
}
