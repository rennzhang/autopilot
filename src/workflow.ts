import { randomUUID } from 'node:crypto'
import { needsNote, requireThat, writable, type Action, type Attempt, type Input, type Phase,
  type PlanItem, type Run, type Task } from './contracts.ts'
import type { interpret } from './governor.ts'
import type { Emit } from './storage.ts'

function createTask(item: PlanItem, phase: Phase): Task {
  return { ...item, phase, version: 0, retries: 0, history: [], reason: '', state: 'ready' }
}

export function createRun(input: Input, fingerprint: string): Run {
  const project = createTask({
    id: 'project', title: '整体交付', ac: input.criteria.map(c => c.id), writes: [], depends: [],
  }, 'plan')
  return { ...input, fingerprint, status: 'running', id: randomUUID(), tasks: [project], attempts: [], decisions: [] }
}

function advance(task: Task, phase: Phase, reason = '') {
  task.version++
  task.phase = phase
  task.reason = reason
  task.state = phase === 'done' ? 'done' : 'ready'
  task.retries = 0
}

export function ask(run: Run, task: Task, question: string, actions: Action[], emit: Emit) {
  task.state = 'waiting'
  task.reason = question
  run.status = 'waiting'
  const id = randomUUID()
  run.decisions.push({
    id, task: task.id, version: task.version, question, actions: [...actions, 'cancel'],
    expires: new Date(Date.now() + 7 * 86400000).toISOString(),
  })
  emit(task.id + ' 等待决定 ' + id + ' ' + question)
}

export function renew(run: Run, emit: Emit) {
  if (run.status !== 'waiting') return
  for (const d of run.decisions.filter(d => !d.response && Date.parse(d.expires) <= Date.now())) {
    const task = run.tasks.find(t => t.id === d.task)!
    if (task.version !== d.version) continue
    task.version++
    ask(run, task, d.question, d.actions.filter(a => a !== 'cancel'), emit)
  }
}

export function pending(run: Run) {
  return run.decisions.filter(d => !d.response && run.status === 'waiting' &&
    run.tasks.some(t => t.id === d.task && t.version === d.version && t.state === 'waiting'))
}

export function decide(run: Run, id: string, action: Action, note: string, emit: Emit) {
  const decision = run.decisions.find(d => d.id === id)
  requireThat(decision, '未知决定')
  if (decision.response) {
    requireThat(decision.response.action === action && decision.response.note === note, '该决定已处理')
    return
  }
  requireThat(!run.attempts.some(a => a.state === 'running'), '请先用 run 收回在途结果')
  requireThat(Date.parse(decision.expires) > Date.now() && pending(run).includes(decision), '决定过期或任务版本已变，请执行 run')
  requireThat(decision.actions.includes(action), '该决定不支持此操作')
  requireThat(!needsNote(action) || note.trim(), '请附上判断依据或追加次数')
  const task = run.tasks.find(t => t.id === decision.task)!
  if (action === 'extend') {
    requireThat(/^[1-9]\d{0,3}$/.test(note), '追加次数应为 1 到 9999')
    run.config.budget += Number(note)
  }
  decision.response = { action, note, at: new Date().toISOString() }
  emit(task.id + ' 人工决定 ' + action + ' ' + note)
  if (action === 'cancel') {
    run.status = 'cancelled'
    return
  }
  task.history.push('人工决定 ' + action + ' ' + note)
  if (action === 'approve') {
    requireThat(run.proposal, '缺少待审批计划')
    run.tasks.push(...run.proposal.map(item => createTask(item, 'design')))
    task.depends = run.proposal.map(t => t.id)
    advance(task, 'forward')
  } else if (action === 'accept') advance(task, 'retro')
  else if (action === 'reject') advance(task, 'governor', note)
  else {
    if (action === 'revise') delete run.proposal
    advance(task, task.phase, note)
  }
  if (!pending(run).length) run.status = 'running'
}

export function ready(run: Run) {
  if (run.status !== 'running') return []
  const active = run.tasks.filter(t => t.state === 'running')
  if (active.some(t => writable(t.phase))) return []
  const done = new Set(run.tasks.filter(t => t.state === 'done').map(t => t.id))
  const candidates = run.tasks.filter(t => t.state === 'ready' && t.depends.every(id => done.has(id)))
  const reads = candidates.filter(t => !writable(t.phase))
  if (reads.length) return reads.slice(0, run.config.concurrency - active.length)
  return active.length ? [] : candidates.slice(0, 1)
}

export function reserve(run: Run, task: Task, emit: Emit): Attempt {
  requireThat(ready(run).includes(task) && run.attempts.length < run.config.budget, '任务不可派发')
  task.state = 'running'
  task.version++
  const target = run.config.roles[task.phase] ?? run.config.target
  const why = run.config.roles[task.phase] ? '按角色配置 ' + task.phase : '使用项目默认目标'
  const id = randomUUID()
  const attempt: Attempt = {
    id, task: task.id, phase: task.phase, target, why, version: task.version,
    state: 'running', start: Date.now(), report: '.autopilot/' + run.id + '/' + id + '/report.md',
  }
  run.attempts.push(attempt)
  emit([task.id, task.phase, target, why, id].join(' · '))
  return attempt
}

export function owner(run: Run, attempt: Attempt) {
  const task = run.tasks.find(t => t.id === attempt.task)
  requireThat(task && task.version === attempt.version && task.phase === attempt.phase &&
    task.state === 'running' && attempt.state === 'running', '迟到或重复回执')
  return task
}

export function fail(run: Run, attempt: Attempt, reason: string, safeRetry: boolean, emit: Emit) {
  const task = owner(run, attempt)
  attempt.end = Date.now()
  const retry = safeRetry && task.retries < run.config.retries
  attempt.state = retry ? 'failed' : 'blocked'
  task.version++
  task.reason = reason
  task.history.push(task.phase + ' 失败 ' + reason)
  emit(task.id + ' ' + reason)
  if (retry) {
    task.retries++
    task.state = 'ready'
  } else ask(run, task, reason, ['retry'], emit)
}

const next: Partial<Record<Phase, Phase>> = {
  design: 'test', test: 'develop', develop: 'review', review: 'done', forward: 'backward',
}

// A change requested after integration also invalidates downstream reviews.
// Review the combined result before considering another implementation pass.
function reopenDependents(run: Run, source: Task) {
  const affected = new Set([source.id])
  for (const id of affected) {
    for (const task of run.tasks) {
      if (task.state !== 'done' || !task.depends.includes(id)) continue
      affected.add(task.id)
      advance(task, 'review', '上游返工后重新评审')
    }
  }
}

export function finish(run: Run, attempt: Attempt, result: ReturnType<typeof interpret>, emit: Emit) {
  const task = owner(run, attempt)
  attempt.end = Date.now()
  attempt.state = 'succeeded'
  attempt.outcome = result.kind
  task.history.push(task.phase + '\n' + result.report)
  emit([task.id, task.phase, result.kind, attempt.report].join(' · '))
  if (result.kind === 'ask') {
    ask(run, task, result.report, ['answer'], emit)
  } else if (result.kind === 'plan') {
    run.proposal = result.items
    const summary = result.items.map(t => [t.id, t.title, '依赖 ' + (t.depends.join(',') || '无'),
      t.ac.join(','), '可写 ' + (t.writes.join(',') || '无')].join(' · '))
    const conditions = run.criteria.map(c => [c.id, c.kind, c.text,
      JSON.stringify(run.config.checks[c.id])].filter(Boolean).join(' · '))
    ask(run, task, [result.report, ...conditions, ...summary].join('\n'), ['approve', 'revise'], emit)
  } else if (result.kind === 'rework') {
    task.needsDesign = result.needsDesign || ['design', 'test'].includes(task.phase)
    advance(task, 'governor', result.report)
  } else if (result.kind === 'route') {
    delete task.needsDesign
    if (task !== result.task) {
      advance(task, 'forward')
      reopenDependents(run, result.task)
      result.task.history.push('返工依据\n' + task.history.slice(-2).join('\n'))
    }
    advance(result.task, result.to, result.report)
  } else if (task.phase === 'backward') {
    advance(task, 'accept')
    ask(run, task, '请查看正反向证据并亲自验收项目。', ['accept', 'reject'], emit)
  } else if (task.phase === 'retro') {
    advance(task, 'done')
    run.retrospective = result.report
    run.status = 'completed'
    run.completedAt = Date.now()
    emit('已人工验收，复盘已记录')
  } else {
    const phase = next[task.phase]
    requireThat(phase, '无效阶段转换')
    advance(task, phase)
  }
}
