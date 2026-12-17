import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { message, requireThat, type Poster, type Run } from '../contracts.ts'
import type { CompletionObserver } from '../runtime.ts'
import type { Store } from '../storage.ts'
import { atomic } from '../workspace.ts'
import { parseDraft, posterMaterial, posterPrompt } from './delivery-html.ts'
import { dispatch } from './dispatch.ts'
import { alive, signalGroup } from './process.ts'

const renderTimeout = 60_000
const startupGrace = 10_000

export function posterObserver(cli: string): CompletionObserver {
  return {
    view(root, run) {
      const view = posterView(root, run)
      if (!view) return {}
      const { style, reason, model, calls } = run.poster ?? {}
      return { poster: { ...view, style, reason, model, calls } }
    },
    receive(run) {
      if (!run.config.poster || run.poster) return
      const child = spawn(process.execPath, [cli, 'poster', '--run', run.id], {
        detached: true, stdio: 'ignore',
      })
      child.on('error', error => console.error('海报启动失败，请执行 autopilot poster', error.message))
      child.unref()
    },
  }
}

function paths(id: string) {
  const dir = join('.autopilot', id, 'poster')
  return { dir, html: join(dir, 'poster.html'), png: join(dir, 'poster.png') }
}

function regular(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  return stat?.isFile() && stat.size > 0
}

function hash(content: string) {
  return createHash('sha256').update(content).digest('hex')
}

function posterView(root: string, run: Run) {
  if (run.status !== 'completed') return
  const record = run.poster
  if (!record) {
    if (!run.config.poster) return
    const finished = run.completedAt ?? run.attempts.at(-1)?.end ?? 0
    return Date.now() - finished > startupGrace
      ? { state: 'failed' as const, error: '后台海报进程未启动' }
      : { state: 'pending' as const }
  }
  const { state, error, html, png } = record
  if (state === 'running') {
    const timeout = record.designPid ? run.config.timeout * 1000 : renderTimeout
    const expired = Date.now() - (record.startedAt ?? 0) > timeout + startupGrace
    if (!expired && alive(record.designPid)) return { state }
    if (expired || !alive(record.pid)) return { state: 'failed' as const, error: '海报进程已退出或超时', html }
  }
  if (state === 'succeeded') {
    try {
      if (!html || !regular(join(root, html))) return { state: 'failed' as const, error: '海报 HTML 缺失' }
      if (record.htmlHash && hash(readFileSync(join(root, html), 'utf8')) !== record.htmlHash) {
        return { state: 'failed' as const, error: 'HTML 已编辑，原图对应不同版本，请另存并移走编辑稿', html }
      }
      if (!png || !validPng(join(root, png))) return { state: 'failed' as const, error: '海报 PNG 缺失或损坏', html }
    } catch (cause) {
      return { state: 'failed' as const, error: message(cause) }
    }
  }
  return { state, error, html, png }
}

function validPng(file: string) {
  if (!regular(file)) return false
  const data = readFileSync(file)
  return data.length > 45 && data.toString('hex', 0, 16) === '89504e470d0a1a0a0000000d49484452'
    && data.readUInt32BE(16) === 1125 && data.readUInt32BE(20) > 0
    && data.toString('hex', data.length - 12) === '0000000049454e44ae426082'
}

export function renderPng(root: string, script: string, input: string, output: string, timeout = renderTimeout) {
  const child = spawn(process.execPath, [script, '--input', input, '--output', output,
    '--width', '375', '--scale', '3'], {
    cwd: root, detached: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  const stream = child.stderr
  requireThat(stream, '无法读取 Poster 错误输出')
  return new Promise<void>((done, reject) => {
    const pid = child.pid
    let stderr = ''
    let failure: Error | undefined
    let expired = false
    let escalation: NodeJS.Timeout | undefined
    const timer = setTimeout(() => {
      expired = true
      if (!pid) return
      signalGroup(pid, 'SIGTERM')
      escalation = setTimeout(() => {
        signalGroup(pid, 'SIGKILL')
        stream.destroy()
      }, 2000)
    }, timeout)
    stream.setEncoding('utf8')
    stream.on('data', chunk => { stderr = (stderr + chunk).slice(-1500) })
    function abort(error: Error) {
      failure ??= error
      if (pid) signalGroup(pid, 'SIGKILL')
    }
    stream.once('error', abort)
    child.once('error', abort)
    child.once('close', code => {
      clearTimeout(timer)
      clearTimeout(escalation)
      const leaked = pid && signalGroup(pid, 0)
      if (leaked) signalGroup(pid, 'SIGKILL')
      if (expired) reject(new Error('Poster 导出超时'))
      else if (failure) reject(failure)
      else if (leaked || code !== 0) reject(new Error(stderr.trim() || 'Poster 导出失败或仍有残留进程'))
      else done()
    })
  })
}

function claim(store: Store, root: string, id?: string, override?: string) {
  return store.change((run, emit) => {
    requireThat(run.status === 'completed', '请在人工验收和复盘完成后生成海报')
    const previous = run.poster
    const previousSkill = previous?.skill ?? run.config.poster
    const skill = override ?? previousSkill
    requireThat(skill && skill.trim(), '请用 autopilot poster --skill <Poster 技能目录> 指定渲染工具')
    const skillDir = resolve(root, skill)
    const script = join(skillDir, 'scripts/render.mjs')
    const view = posterView(root, run)
    requireThat(view?.state !== 'running', '该轮海报正在生成')
    if (override) requireThat(regular(script), '找不到 Poster 导出脚本 ' + script)
    const { dir, html, png } = paths(run.id)
    const input = join(root, html)
    const output = join(root, png)
    const folder = join(root, dir)
    const job = randomUUID()
    const stage = join(folder, '.render-' + job)
    const changedSkill = previousSkill && resolve(root, previousSkill) !== skillDir
    if (view?.state === 'succeeded') {
      requireThat(!changedSkill, '本轮已有成图，若需更换渲染器，请先另存并移走原 PNG')
      return { html, png }
    }
    const { style, reason, model, htmlHash, calls = 0 } = previous ?? {}
    run.poster = { state: 'running', pid: process.pid, startedAt: Date.now(), job, skill,
      style, reason, model, htmlHash, calls }
    emit('开始生成交付海报')
    return { html, png, render: { token: job, skillDir, script, folder, stage, input, output, htmlHash,
      id: run.id, previousJob: previous?.job, previousSkill, recover: previous?.state === 'running' && !changedSkill } }
  }, { id })
}

type Job = NonNullable<ReturnType<typeof claim>['render']>

function current(run: Run, job: Job): Poster {
  const record = run.poster
  requireThat(record?.job === job.token && record.state === 'running', '海报生成记录已过期')
  return record
}

async function design(store: Store, job: Job) {
  const { run } = store.snapshot(job.id)
  const { prompt, styles } = posterPrompt(job.skillDir, posterMaterial(run))
  const promptFile = join(job.stage, 'prompt.md')
  atomic(promptFile, prompt)
  const target = run.config.roles.retro ?? run.config.target
  store.change((run, emit) => {
    const record = current(run, job)
    const calls = record.calls ?? 0
    requireThat(run.attempts.length + calls < run.config.budget, '本轮派发预算已用完，海报排版需要一次模型调用')
    record.calls = calls + 1
    emit('Poster 选版与排版 · ' + target)
  }, { id: job.id })
  const result = await dispatch.execute({
    cwd: job.stage, promptFile, target, timeoutSeconds: run.config.timeout,
    onStart(pid) {
      store.change((run, emit) => {
        current(run, job).designPid = pid
        emit('Poster 排版进程已启动')
      }, { id: job.id })
    },
  })
  store.change((run, emit) => {
    const record = current(run, job)
    delete record.designPid
    record.model = result.model
    record.startedAt = Date.now()
    emit('Poster 排版回执 · ' + (result.model ?? '未知模型'))
  }, { id: job.id })
  requireThat(result.ok, result.error || 'Poster 排版失败')
  return { text: result.text, styles, model: result.model }
}

async function prepareHtml(store: Store, job: Job, html: string) {
  const { input, folder, htmlHash } = job
  const cache = join(folder, 'design.json')
  if (lstatSync(input, { throwIfNoEntry: false })) {
    requireThat(regular(input) && hash(readFileSync(input, 'utf8')) === htmlHash,
      '已存在不同版本的海报 HTML，请先另存并移走 ' + html)
    return
  }
  requireThat(regular(job.script), '找不到 Poster 导出脚本 ' + job.script + '，请用 --skill 指定技能目录')
  // Keep a completed design across a crash before the HTML is written or rendered.
  const cached = regular(cache)
  const receipt: Awaited<ReturnType<typeof design>> = cached
    ? JSON.parse(readFileSync(cache, 'utf8')) : await design(store, job)
  const draft = parseDraft(receipt.text, receipt.styles)
  const digest = hash(draft.content)
  requireThat(!cached || !htmlHash || digest === htmlHash, '海报排版记录已变化，请核实原稿')
  store.change((run, emit) => {
    const record = current(run, job)
    requireThat(!lstatSync(input, { throwIfNoEntry: false }), '排版期间出现了另一份 HTML，请核实原稿')
    if (!cached) atomic(cache, JSON.stringify(receipt))
    record.style = draft.style
    record.reason = draft.reason
    record.model = receipt.model
    record.htmlHash = digest
    emit('Poster · ' + draft.style + ' · ' + draft.reason)
  }, { id: job.id })
  atomic(input, draft.content)
}

export async function generatePoster(store: Store, root: string, id?: string, override?: string) {
  const { html, png, render } = claim(store, root, id, override)
  if (!render) return { html, png }
  const { script, folder, stage, input, output, previousJob } = render
  const temporary = join(stage, 'poster.png')
  let error: string | undefined
  let recovered = false
  try {
    mkdirSync(folder, { recursive: true })
    requireThat(lstatSync(folder).isDirectory(), '海报目录必须是实际目录')
    if (previousJob && /^[a-f0-9-]{36}$/.test(previousJob)) {
      rmSync(join(folder, '.render-' + previousJob), { recursive: true, force: true })
    }
    mkdirSync(stage)
    await prepareHtml(store, render, html)
    recovered = !!render.htmlHash && render.recover && validPng(output)
    if (!recovered) {
      requireThat(regular(script), '找不到 Poster 导出脚本 ' + script + '，请用 --skill 指定技能目录')
      await renderPng(root, script, input, temporary)
      requireThat(validPng(temporary), 'Poster 未生成有效的 1125 像素宽 PNG')
    }
  } catch (cause) {
    error = message(cause) || 'Poster 导出失败'
  }
  try {
    store.change((run, emit) => {
      const record = current(run, render)
      if (!error) {
        try {
          requireThat(hash(readFileSync(input, 'utf8')) === record.htmlHash, '渲染期间海报 HTML 已变化')
          if (!recovered) renameSync(temporary, output)
        } catch (cause) {
          error = message(cause)
        }
      }
      const skill = error ? render.previousSkill ?? record.skill : record.skill
      const { calls, style, reason, model, htmlHash } = record
      const saved = { skill, calls, style, reason, model, htmlHash, html: regular(input) ? html : undefined }
      run.poster = error ? { ...saved, state: 'failed', error } : { ...saved, state: 'succeeded', png }
      emit(error ? '海报生成失败，可单独重试' : '交付海报已生成 ' + png)
    }, { id: render.id })
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
  if (error) throw new Error(error)
  return { html, png }
}
