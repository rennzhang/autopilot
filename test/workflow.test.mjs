import test from 'node:test'
import assert from 'node:assert/strict'
import { parseConfig } from '../src/config.ts'
import { plan, interpret, prompt } from '../src/governor.ts'
import { createRun, decide, fail, finish, pending, ready, renew, reserve } from '../src/workflow.ts'

function setup() {
  const run = createRun({
    goal: 'Export', criteria: [{ id: 'AC-1', kind: 'dynamic', text: 'Download' }],
    config: parseConfig('target: main\ndesign: expert\nconcurrency: 2\ncheck.AC-1: ["node", "test.mjs"]'),
  }, 'base')
  const project = run.tasks[0]
  const attempt = reserve(run, project, emit)
  return { run, project, attempt }
}
const emit = () => {}
const task = { id: 'T1', title: 'one', ac: ['AC-1'], depends: [], writes: ['src/a.ts'] }
function approved() {
  const { run, project, attempt } = setup()
  const tasks = [task, { ...task, id: 'T2', writes: [] }, { ...task, id: 'T3', depends: ['T1'] }]
  finish(run, attempt, interpret(run, project, JSON.stringify({ outcome: 'ok', report: 'Plan', tasks })), emit)
  decide(run, pending(run)[0].id, 'approve', '', emit)
  return run
}

test('invalid YAML settings, empty plans, unknown dependencies and missing AC fail closed', () => {
  for (const value of ['target: x\ntarget: y', 'target: x\nbudget: 0', 'target: x\nunknown: x', 'target: --help']) {
    assert.throws(() => parseConfig(value))
  }
  const { run, project } = setup()
  for (const value of ['', '{', '{}', '[]']) assert.throws(() => interpret(run, project, value))
  for (const items of [[], null, [task, task], [{ ...task, ac: [] }], [{ ...task, depends: ['T1'] }],
    [{ ...task, depends: ['T2'] }], [{ ...task, ac: ['AC-2'] }],
    ...['../escape', '.GIT/config', '/tmp/x', 'node_modules/tool', '.autopilot/x', '.env'].map(p => [{ ...task, writes: [p] }])]) {
    assert.throws(() => plan(items, run))
  }
})

test('poster accepts paths with spaces and quoted YAML scalars', () => {
  const directory = value => parseConfig('target: main\nposter: ' + value).poster
  assert.equal(directory('my folder'), 'my folder')
  assert.equal(directory('"my folder"'), 'my folder')
  assert.equal(directory("'user''s folder'"), "user's folder")
  for (const invalid of ["'folder", '"folder', "''", '"  "']) assert.throws(() => directory(invalid), /Poster/)
})

test('expiry, superseded versions, duplicate decisions and late results are checked', () => {
  const { run, attempt } = setup()
  finish(run, attempt, { kind: 'ask', report: 'Which account?' }, emit)
  assert.throws(() => finish(run, attempt, { kind: 'ok', report: 'late' }, emit))
  const old = pending(run)[0]
  old.expires = new Date(0).toISOString()
  assert.throws(() => decide(run, old.id, 'answer', 'mine', emit))
  renew(run, emit)
  const active = pending(run)[0]
  assert.notEqual(old.id, active.id)
  assert.throws(() => decide(run, old.id, 'answer', 'mine', emit))
  assert.throws(() => decide(run, active.id, 'approve', '', emit))
  decide(run, active.id, 'answer', 'mine', emit)
  decide(run, active.id, 'answer', 'mine', emit)
  assert.throws(() => decide(run, active.id, 'answer', 'other', emit))
  assert.equal(ready(run).length, 1)
})

test('concurrent readers, dependencies, exclusive writers, role routing and retries', () => {
  const run = approved()
  const [, first, second, third] = run.tasks
  assert.deepEqual(ready(run), [first, second])
  const a = reserve(run, first, emit)
  const b = reserve(run, second, emit)
  assert.equal(a.target, 'expert')
  assert.deepEqual(ready(run), [])
  finish(run, a, { kind: 'ok', report: 'design' }, emit)
  assert.deepEqual(ready(run), [])
  finish(run, b, { kind: 'ok', report: 'design' }, emit)
  const writer = reserve(run, first, emit)
  assert.equal(writer.target, 'main')
  assert.deepEqual(ready(run), [])
  assert.throws(() => reserve(run, third, emit))
  fail(run, writer, 'transient', true, emit)
  const retry = reserve(run, first, emit)
  assert.throws(() => finish(run, writer, { kind: 'ok', report: 'late' }, emit))
  fail(run, retry, 'again', true, emit)
  assert.equal(run.status, 'waiting')
  assert.deepEqual(ready(run), [])
})

test('independent verifier sees original goal, requires exact evidence grades', () => {
  const run = approved()
  const project = run.tasks[0]
  project.history.push('developer-private')
  assert.doesNotMatch(prompt(run, project), /developer-private/)
  const row = { id: 'AC-1', kind: 'dynamic', action: 'click', observed: 'downloaded' }
  const read = evidence => interpret(run, project, JSON.stringify({ outcome: 'ok', report: 'ok', evidence }))
  for (const rows of [[], undefined, [row,row], [{ ...row, kind: 'static' }], [{ ...row, observed: '' }]]) {
    assert.throws(() => read(rows))
  }
  assert.equal(read([row]).kind, 'ok')
  project.phase = 'backward'
  assert.throws(() => read([row]))
  assert.equal(read([{ ...row, kind: 'static' }]).kind, 'ok')
})

test('a design gap returns with the failed approach and missing business decision', () => {
  const run = approved()
  const task = run.tasks[1]
  const gap = { outcome: 'rework', report: 'spec gap', tried: 'empty list', missing: 'permission scope' }
  finish(run, reserve(run, task, emit), interpret(run, task, JSON.stringify(gap)), emit)
  assert.equal(task.phase, 'governor')
  assert.match(prompt(run, task), /task 必须为 T1.*上游任务.*ask/)
  const route = { outcome: 'ok', report: 'revise', to: 'design', task: 'T1' }
  assert.throws(() => interpret(run, task, JSON.stringify({ ...route, task: 'T2' })), /返工目标无效/)
  assert.throws(() => interpret(run, task, JSON.stringify({ ...route, to: 'develop' })), /补齐设计/)
  finish(run, reserve(run, task, emit), interpret(run, task, JSON.stringify(route)), emit)
  assert.equal(task.phase, 'design')
  assert.match(prompt(run, task), /empty list.*permission scope/)
})

test('integration rework reopens only reviews that depend on the changed task', () => {
  const run = approved()
  const [project, first, independent, dependent] = run.tasks
  for (const task of [first, independent, dependent]) task.state = 'done'
  finish(run, reserve(run, project, emit), { kind: 'rework', report: 'failed entry' }, emit)
  finish(run, reserve(run, project, emit), { kind: 'route', task: first, to: 'develop', report: 'fix' }, emit)
  assert.deepEqual(ready(run), [first])
  assert.equal(independent.state, 'done')
  assert.equal(dependent.phase, 'review')
  assert.equal(dependent.state, 'ready')
})
