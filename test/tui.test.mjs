import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { render } from '../src/tui.ts'

const attempt = {
  id: 'A1', task: 'S1', phase: 'forward', target: 'reviewer', model: 'observed-model',
  why: '独立验证', elapsedMs: 61300, costUsd: 0, state: 'blocked', report: 'reports/A1.md',
}
const view = {
  goal: '导出自己的文件', status: 'waiting', used: 2, budget: 10,
  tasks: [{ id: 'S1', title: '导出', phase: 'forward', state: 'waiting', reason: '等待服务启动' }],
  decisions: [{
    id: 'D1', question: '服务已恢复？', actions: ['retry', 'cancel'], expires: '2026-12-19T00:00:00Z',
  }],
  attempts: [attempt, { ...attempt, id: 'A2', model: undefined, costUsd: undefined }],
  events: ['首次执行', '环境异常'],
}

test('shows pending actions, blockers, model provenance, costs and reports without reordering input', () => {
  const snapshot = structuredClone(view)
  const text = render(view)
  assert.deepEqual(snapshot, view)
  for (const expected of [
    '等待处理', '派发 2/10', '导出自己的文件', '正向验证', '等待服务启动', '服务已恢复？',
    '2026-12-19T00:00:00Z', '空引号内填写说明', 'autopilot decide D1 retry ""', 'autopilot decide D1 cancel\n',
    '已知费用 $0（1 次未知）', '费用未知', '1m 1s', '实际模型 未知', '独立验证',
    '目标 reviewer · 实际模型 observed-model', 'reports/A1.md', '环境异常\n首次执行',
  ]) assert.ok(text.includes(expected), expected)
  assert.ok(text.indexOf('#A2') < text.indexOf('#A1'))
  assert.match(render({ ...view, attempts: [{ ...attempt, costUsd: 0.001 }] }), /费用 \$0\.001/)
})

test('shows a numeric budget argument and omits note hints on direct decisions', () => {
  const decision = view.decisions[0]
  const budget = render({ ...view, decisions: [{ ...decision, actions: ['extend', 'cancel'] }] })
  assert.match(budget, /追加的派发次数（正整数）/)
  assert.match(budget, /autopilot decide D1 extend ""/)
  const approval = render({ ...view, decisions: [{ ...decision, actions: ['approve'] }] })
  assert.doesNotMatch(approval, /引号|""/)
  assert.match(approval, /autopilot decide D1 approve\n/)
})

test('keeps external text inert and avoids printing malformed command suggestions', () => {
  const text = render({
    ...view,
    goal: '\x1b[2J导出\n冒充标题\r\u202e',
    decisions: [{ ...view.decisions[0], id: 'a;whoami' }],
    events: ['\u009b31m事件\x00\x07'],
  })
  assert.doesNotMatch(text.replaceAll('\n', ''), /[\p{Cc}\p{Bidi_Control}]/u)
  assert.doesNotMatch(text, /\n冒充标题|autopilot decide/)
  assert.match(text, /标识异常/)
})

test('monitor emits one full plain snapshot when piped', () => {
  const entry = new URL('../src/tui.ts', import.meta.url).href
  const script = `import { monitor } from ${JSON.stringify(entry)}
    await monitor(() => (${JSON.stringify(view)}))`
  const proc = spawnSync(process.execPath, ['--input-type=module', '-e', script],
    { encoding: 'utf8', timeout: 5000 })
  assert.equal(proc.status, 0, proc.stderr)
  assert.equal(proc.stdout, render(view) + '\n')
})
