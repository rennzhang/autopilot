import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Runtime } from '../src/runtime.ts'
import { posterObserver, generatePoster, renderPng } from '../src/adapters/poster.ts'
import { parseDraft, posterMaterial } from '../src/adapters/delivery-html.ts'
import { alive } from '../src/adapters/process.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { init } from '../src/config.ts'
import { advanceToWriter } from './support.mjs'
import { digest, fingerprint, inspect, publish, snapshot } from '../src/workspace.ts'
import { deliver } from '../src/observer.ts'
import { ready, reserve } from '../src/workflow.ts'

function fixture(t, observer) {
  const root = mkdtempSync(join(tmpdir(), 'recovery-'))
  init(root, 'offline')
  const runtime = new Runtime(root, observer)
  t.after(() => {
    runtime.store.close()
    rmSync(root, { recursive: true, force: true })
  })
  writeFileSync(join(root, 'a'), 'old')
  writeFileSync(join(runtime.base, 'goal.md'), 'Change files')
  writeFileSync(join(runtime.base, 'acceptance.md'), '- AC-1 [static] inspect')
  runtime.start()
  const { dir, id, version } = runtime.store.change((run, emit) => {
    advanceToWriter(run, emit)
    const attempt = reserve(run, ready(run)[0], emit)
    const dir = join(runtime.base, run.id, attempt.id)
    mkdirSync(dir)
    snapshot(root, dir, run.fingerprint)
    return { dir, id: attempt.id, version: attempt.version }
  })
  const write = (outcome, override = {}) => writeFileSync(join(dir, 'receipt.json'), JSON.stringify({
    id, version, result: { ok: true, text: JSON.stringify(outcome) }, time: Date.now(), ...override,
  }))
  return { runtime, root, dir, write }
}

test('crash after partial or full publication resumes the original receipt exactly once', t => {
  for (const partial of [true, false]) {
    const { runtime, root, dir, write } = fixture(t)
    writeFileSync(join(dir, 'work/a'), 'one')
    writeFileSync(join(dir, 'work/z'), 'two')
    write({ outcome: 'ok', report: 'done' })
    const { base, after, paths } = inspect(dir)
    writeFileSync(join(dir, 'apply.json'), JSON.stringify({ before: digest(base), after: digest(after), paths }))
    writeFileSync(join(root, 'a'), 'one')
    if (!partial) writeFileSync(join(root, 'z'), 'two')
    assert.equal(runtime.tick(), false)
    const view = runtime.view()
    assert.equal(view.attempts.at(-1).state, 'succeeded')
    assert.equal(view.tasks[1].phase, 'review')
    assert.equal(view.decisions[0].actions[0], 'extend')
    assert.equal(readFileSync(join(root, 'z'), 'utf8'), 'two')
    assert.equal(view.used, 4)
    runtime.tick()
    assert.equal(runtime.view().used, 4)
  }
})

test('lost receipt, stale receipt and conflicting project changes are never blindly reissued', t => {
  for (const issue of ['lost', 'late', 'conflict', 'unauthorized']) {
    const { runtime, root, dir, write } = fixture(t)
    writeFileSync(join(dir, 'work/a'), 'new')
    if (issue === 'conflict') writeFileSync(join(root, 'a'), 'someone else')
    if (issue === 'unauthorized') writeFileSync(join(dir, 'work/b'), 'extra')
    if (issue !== 'lost') write({ outcome: 'ok', report: 'done' }, issue === 'late' ? { version: 0 } : {})
    assert.equal(runtime.tick(), false)
    assert.equal(readFileSync(join(root, 'a'), 'utf8'), issue === 'conflict' ? 'someone else' : 'old')
    assert.equal(runtime.view().attempts.at(-1).state, 'blocked')
    assert.equal(runtime.view().used, 4)
    assert.equal(runtime.tick(), false)
    assert.equal(runtime.view().used, 4)
  }
})

test('live blocked workers prevent retry but never prevent cancellation or later decisions', t => {
  const { runtime } = fixture(t)
  runtime.tick()
  const id = runtime.view().decisions[0].id
  runtime.store.change((run, emit) => {
    run.attempts.at(-1).pid = process.pid
    emit('current worker still alive')
  })
  assert.throws(() => runtime.respond(id, 'retry', 'checked'), /原进程仍在运行/)
  runtime.respond(id, 'cancel', '')
  assert.equal(runtime.view().status, 'cancelled')

  const other = fixture(t).runtime
  other.tick()
  other.respond(other.view().decisions[0].id, 'retry', 'checked')
  other.tick()
  other.store.change((run, emit) => {
    run.attempts.at(-1).pid = process.pid
    emit('historical pid reused')
  })
  other.respond(other.view().decisions[0].id, 'extend', '1')
  assert.equal(other.view().status, 'running')
})

test('a committed completion notifies once and both lost and expired poster jobs can be retried', async t => {
  const received = []
  const observer = { ...posterObserver('unused'), receive: run => received.push(run.id) }
  const { runtime, root, write } = fixture(t, observer)
  runtime.store.change((run, emit) => {
    run.config.poster = 'missing'
    run.tasks[1].state = 'done'
    const project = run.tasks[0]
    project.phase = 'retro'
    project.state = 'running'
    Object.assign(run.attempts.at(-1), { task: 'project', phase: 'retro', version: project.version })
    emit('awaiting retro')
  })
  const { version } = runtime.view().attempts.at(-1)
  write({ outcome: 'ok', report: 'original summary' }, { version, time: Date.now() - 20_000 })
  runtime.tick()
  runtime.tick()
  assert.deepEqual(received, [runtime.view().id])
  assert.equal(runtime.view().poster.state, 'pending')
  runtime.store.change((run, emit) => {
    run.completedAt -= 20_000
    delete run.retrospective
    emit('lost startup')
  })
  assert.match(runtime.view().poster.error, /未启动/)
  runtime.store.change((run, emit) => {
    run.poster = { state: 'running', pid: process.pid, skill: 'missing', startedAt: Date.now() - 75_000 }
    emit('expired')
  })
  assert.match(runtime.view().poster.error, /超时/)
  await assert.rejects(generatePoster(runtime.store, root), /找不到 Poster/)
  assert.equal(posterMaterial(runtime.store.snapshot().run).report, 'original summary')
  assert.equal(runtime.view().poster.calls, 0)
  assert.equal(runtime.view().status, 'completed')

  const skill = join(root, 'missing')
  mkdirSync(join(skill, 'scripts'), { recursive: true })
  mkdirSync(join(skill, 'styles'))
  for (const file of ['SKILL.md', 'scripts/render.mjs', 'styles/_principles.md', 'styles/print.md']) {
    writeFileSync(join(skill, file), 'fixture')
  }
  await assert.rejects(generatePoster(runtime.store, root), /预算已用完/)
  assert.equal(runtime.view().poster.calls, 0)
  assert.equal(runtime.view().status, 'completed')
})

test('Poster accepts different compositions and rejects unknown styles or active markup', () => {
  const choose = (style, html) => parseDraft(JSON.stringify({ style, reason: 'reason', html }), ['paper', 'data'])
  const note = '<style>h1 {color:red}</style><main><h1>note</h1></main>'
  const chart = '<style>b {color:blue}</style><main><b>28/40</b></main>'
  assert.ok(choose('paper', note).content.includes(note))
  assert.ok(choose('data', chart).content.includes(chart))
  assert.throws(() => choose('missing', note), /未知风格/)
  assert.throws(() => choose('paper', ''), /缺少样式或正文/)
  for (const extra of ['<script>alert(1)</script>', '<img src="file:///test">', '<i onclick="alert(1)">']) {
    assert.throws(() => choose('paper', note + extra), /静态内容/)
  }
})

test('a renderer timeout terminates children in its process group', async t => {
  const root = mkdtempSync(join(tmpdir(), 'render-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const script = join(root, 'renderer.cjs')
  writeFileSync(script, `
    const child = require('node:child_process').spawn(process.execPath,
      ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' })
    require('node:fs').writeFileSync('pid', String(child.pid))
    process.on('SIGTERM', () => {})
    setTimeout(() => {}, 15000)
  `)
  await assert.rejects(renderPng(root, script, 'in', 'out', 700), /超时/)
  const pid = Number(readFileSync(join(root, 'pid'), 'utf8'))
  for (let i = 0; i < 50 && alive(pid); i++) await delay(20)
  assert.equal(alive(pid), false)
})

test('all destinations are checked before publishing any one file', t => {
  const { root, dir } = fixture(t)
  mkdirSync(join(root, 'z'))
  writeFileSync(join(dir, 'work/a'), 'one')
  writeFileSync(join(dir, 'work/z'), 'two')
  assert.throws(() => publish(root, dir, fingerprint(root), ['a', 'z']), /普通文件/)
  assert.equal(readFileSync(join(root, 'a'), 'utf8'), 'old')
})

test('design gaps preserve partial changes without publishing them or losing the handoff', t => {
  const { root, runtime, dir, write } = fixture(t)
  writeFileSync(join(dir, 'work/a'), 'partial')
  write({ outcome: 'rework', gap: 'design', report: 'missing spec', tried: 'empty', missing: 'default' })
  runtime.tick()
  assert.equal(runtime.view().tasks[1].phase, 'governor')
  assert.match(readFileSync(join(dir, 'report.md'), 'utf8'), /empty.*\ndefault|empty\n缺口 default/)
  assert.equal(readFileSync(join(dir, 'work/a'), 'utf8'), 'partial')
  assert.equal(readFileSync(join(root, 'a'), 'utf8'), 'old')
})

test('observer failure retries only undelivered events and transaction exceptions roll back', t => {
  const { runtime } = fixture(t)
  const before = runtime.view()
  const events = runtime.store.pending()
  assert.throws(() => runtime.store.change((run, emit) => {
    run.status = 'completed'
    emit('uncommitted')
    throw new Error('rollback')
  }))
  assert.equal(runtime.view().status, before.status)
  assert.deepEqual(runtime.store.pending(), events)
  assert.throws(() => deliver(runtime.store, { receive(event) {
    if (event.id === events[1].id) throw new Error('offline')
  } }))
  assert.deepEqual(runtime.store.pending(), events.slice(1))
  const received = []
  assert.equal(deliver(runtime.store, { receive: e => received.push(e) }), events.length - 1)
  assert.deepEqual(received, events.slice(1))
  assert.equal(runtime.view().used, before.used)
})
