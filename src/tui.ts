import { emitKeypressEvents, type Key } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'
import { needsNote, type Poster } from './contracts.ts'
import { costSummary, duration } from './format.ts'

export interface View {
  id: string
  poster?: Pick<Poster, 'error' | 'html' | 'png' | 'style' | 'reason' | 'model' | 'calls'> & {
    state: 'pending' | Poster['state']
  }
  goal: string
  status: string
  used: number
  budget: number
  tasks: {
    id: string
    title: string
    phase: string
    state: string
    reason: string
  }[]
  attempts: {
    id: string
    task: string
    phase: string
    target: string
    model?: string
    why: string
    elapsedMs: number
    costUsd?: number
    state: string
    report: string
  }[]
  decisions: { id: string; question: string; actions: string[]; expires: string }[]
  events: string[]
}

const labels = new Map(Object.entries({
  running: '进行中', waiting: '等待处理', completed: '已完成', cancelled: '已取消',
  ready: '待执行', succeeded: '成功', failed: '失败', blocked: '受阻',
  plan: '计划', design: '设计', test: '测试', develop: '开发', review: '评审',
  forward: '正向验证', backward: '反向验证', governor: '异常研判',
  accept: '人工验收', retro: '复盘', done: '已完成',
}))

function label(name: string): string {
  return labels.get(name) ?? name
}

// Keep each external value on its own line, even when a model returned terminal escapes.
function plain(value: string): string {
  return stripVTControlCharacters(value).replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]+/gu, ' ')
}

function decisionLines(decision: View['decisions'][number]): string[] {
  const { id, question, actions, expires } = decision
  const safe = /^[a-z0-9][a-z0-9._:-]*$/i
  const lines = [...question.split('\n').map(line => '  │ ' + line), `  截止 ${expires}`]
  if (actions.some(needsNote)) {
    const note = actions.includes('extend') ? '追加的派发次数（正整数）' : '说明'
    lines.push(`  请在空引号内填写${note}`)
  }
  for (const action of actions) {
    if (!safe.test(id) || !safe.test(action)) {
      lines.push(`  决策 ${id} · 操作 ${action}（标识异常，请核对）`)
      continue
    }
    lines.push(`  autopilot decide ${id} ${action}${needsNote(action) ? ' ""' : ''}`)
  }
  return lines
}

export function renderHistory(rows: Pick<View, 'id' | 'goal' | 'status'>[]) {
  return rows.map(row => plain([row.id, label(row.status), row.goal].join('  '))).join('\n') || '暂无运行记录'
}

export function render(view: View): string {
  const { tasks, attempts, decisions, events } = view
  const lines = [
    `${label(view.status)}  ·  派发 ${view.used}/${view.budget}  ·  ${costSummary(attempts, view.poster?.calls)}`,
    view.goal,
  ]
  if (view.poster) {
    const { state, error, png, html, style, reason } = view.poster
    if (style) lines.push('海报风格 ' + style + ' · ' + reason)
    if (state === 'succeeded') lines.push('交付海报 ' + png, '可编辑版本 ' + html)
    else if (state === 'pending') lines.push('海报等待后台生成，可用 autopilot status 查看进度')
    else if (state === 'running') lines.push('正在后台生成交付海报')
    else {
      lines.push('海报生成失败 · ' + error)
      if (html) lines.push('可编辑版本 ' + html)
      lines.push('单独生成海报  autopilot poster --run ' + view.id)
    }
  }
  if (decisions.length) {
    lines.push('', '待你决定')
    for (const decision of decisions) lines.push(...decisionLines(decision))
  }
  if (tasks.length) {
    lines.push('', '任务')
    for (const task of tasks) {
      const phase = task.phase === task.state ? '' : label(task.phase) + ' / '
      lines.push(`${task.id}  ${task.title}  ·  ${phase}${label(task.state)}`)
      if (task.reason) lines.push(`  ${task.reason}`)
    }
  }
  if (attempts.length) {
    lines.push('', '执行记录')
    for (const a of attempts.toReversed()) {
      const cost = a.costUsd === undefined ? '费用未知' : `$${a.costUsd}`
      lines.push(`${a.task}  ${label(a.phase)} · ${label(a.state)} · ${duration(a.elapsedMs)} · ${cost}  #${a.id}`)
      lines.push(`  目标 ${a.target} · 实际模型 ${a.model || '未知'}`)
      if (a.why) lines.push(`  原因 ${a.why}`)
      if (a.report) lines.push(`  报告 ${a.report}`)
    }
  }
  if (events.length) {
    lines.push('', '事件')
    for (const event of events.toReversed()) lines.push(event)
  }
  return lines.map(plain).join('\n')
}

// Wrap by grapheme so that a combined emoji or CJK character stays intact.
const segments = new Intl.Segmenter()
const wide = /[\u1100-\u115f\u2e80-\u9fff\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff01-\uff60\uffe0-\uffe6\p{Emoji_Presentation}\p{Script=Han}\ufe0f]/u

function wrap(line: string, columns: number): string[] {
  if (line.length * 2 <= columns) return [line]
  const rows: string[] = []
  let row = ''
  let width = 0
  for (const { segment } of segments.segment(line)) {
    const size = wide.test(segment) ? 2 : 1
    if (width + size > columns && row) {
      rows.push(row)
      row = ''
      width = 0
    }
    row += segment
    width += size
  }
  rows.push(row)
  return rows
}

export async function monitor(read: () => View): Promise<void> {
  const { stdin, stdout } = process
  if (!stdin.isTTY || !stdout.isTTY || process.env.TERM === 'dumb') {
    stdout.write(render(read()) + '\n')
    return
  }

  const raw = stdin.isRaw
  const flowing = stdin.readableFlowing
  let top = 0
  let page = 1
  let rows: string[] = []
  let stop!: () => void
  let fail!: (error: unknown) => void
  const closed = new Promise<void>((resolve, reject) => {
    stop = resolve
    fail = reject
  })

  function paint() {
    top = Math.max(0, Math.min(top, rows.length - page))
    const content = rows.slice(top, top + page)
    const footer = `q 退出  ↑↓ 滚动  PgUp/PgDn 翻页  g/G 首尾  ·  ${top + 1}–${top + content.length}/${rows.length}`
    const hint = wrap(footer, Math.max(1, stdout.columns - 1))[0]
    stdout.write(`\x1b[H\x1b[2J${content.join('\n')}\x1b[${page + 1};1H\x1b[7m${hint}\x1b[0m`)
  }

  function refresh() {
    try {
      const width = Math.max(1, stdout.columns - 1)
      page = Math.max(1, stdout.rows - 1)
      rows = render(read()).split('\n').flatMap(line => wrap(line, width))
      paint()
    } catch (error) {
      fail(error)
    }
  }

  function onKey(_: string, key: Key) {
    switch (key.name) {
      case 'q': return stop()
      case 'c':
        if (key.ctrl) stop()
        return
      case 'r': return refresh()
      case 'g': top = key.shift ? rows.length : 0; break
      case 'j': case 'down': top++; break
      case 'k': case 'up': top--; break
      case 'pagedown': top += page; break
      case 'pageup': top -= page; break
      default: return
    }
    paint()
  }

  const timer = setInterval(refresh, 1000)
  try {
    emitKeypressEvents(stdin)
    stdin.setRawMode(true)
    stdin.on('keypress', onKey).on('end', stop)
    stdin.resume()
    process.on('SIGINT', stop).on('SIGTERM', stop)
    stdout.on('resize', refresh)
    stdout.write('\x1b[?1049h\x1b[?25l')
    refresh()
    await closed
  } finally {
    clearInterval(timer)
    stdout.off('resize', refresh)
    process.off('SIGINT', stop).off('SIGTERM', stop)
    stdin.off('keypress', onKey).off('end', stop)
    if (!flowing) stdin.pause()
    stdin.setRawMode(raw)
    stdout.write('\x1b[?25h\x1b[?1049l')
  }
}
