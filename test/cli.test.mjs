import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { commandVerifier } from '../src/adapters/checks.ts'

const cli = process.env.AUTOPILOT_TEST_CLI ?? fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const worker = join(dirname(realpathSync(cli)), cli.endsWith('.ts') ? 'worker.ts' : 'worker.js')
function setup(t) {
  const base = mkdtempSync(join(tmpdir(), 'cli-'))
  const cwd = join(base, 'project')
  mkdirSync(cwd)
  symlinkSync(process.execPath, join(base, 'node'))
  const options = { cwd, env: { HOME: base, PATH: base }, encoding: 'utf8', timeout: 15000 }
  t.after(() => rmSync(base, { recursive: true, force: true }))
  function call(...args) { return execFileSync(process.execPath, [cli, ...args], { ...options, stdio: 'pipe' }) }
  function provider(source) {
    writeFileSync(join(base, 'ai-dispatch'), '#!/usr/bin/env node\n' + source, { mode: 0o700 })
  }
  call('init', 'local')
  const config = join(cwd, '.autopilot')
  writeFileSync(join(config, 'goal.md'), 'Test CLI')
  return { options, base, cwd, call, config, provider }
}

test('status and poster help can be used before a first run without creating a database', t => {
  const { call, config } = setup(t)
  assert.match(call('poster', '--help'), /status --list/)
  assert.throws(() => call('status', '--list'), /autopilot start/)
  assert.equal(existsSync(join(config, 'state.sqlite')), false)
})

test('missing AC blocks dispatch and a killed scheduler reattaches while another CLI inspects', async t => {
  const { call, base, options, config, provider } = setup(t)
  const started = join(base, 'started')
  provider(`
    const fs = require('node:fs')
    fs.appendFileSync(process.env.HOME + '/started', 'x')
    const result = {outcome: 'ask', report: 'confirm scope'}
    setTimeout(() => console.log(JSON.stringify({schema_version:'2.0',status:'success',exit_code:0,ok:true,text:JSON.stringify(result)})), 850)
  `)
  assert.throws(() => call('start'), /acceptance.md/)
  assert.equal(existsSync(started), false)
  writeFileSync(join(config, 'acceptance.md'), '- AC-1 [static] review scope')
  const scheduler = spawn(process.execPath, [cli, 'start'], options)
  for (let i = 0; i < 200 && !existsSync(started); i++) await delay(25)
  assert.ok(existsSync(started))
  const exited = once(scheduler, 'exit')
  scheduler.kill('SIGKILL')
  await exited
  await Promise.all(['run', 'run'].map(cmd => promisify(execFile)(process.execPath, [cli, cmd], options)))
  const view = JSON.parse(call('status', '--json'))
  assert.equal(view.used, 1)
  assert.equal(view.decisions[0].question, 'confirm scope')
  assert.equal(readFileSync(started, 'utf8'), 'x')
  assert.throws(() => call('decide', view.decisions[0].id, 'approve'), /不支持/)
})

test('worker never runs dynamic commands after ask, rework, malformed JSON or static-only evidence', t => {
  const { base, cwd, options, provider } = setup(t)
  const marker = join(base, 'called')
  const dir = join(cwd, '.autopilot', 'attempt')
  mkdirSync(join(dir, 'work'), { recursive: true })
  writeFileSync(join(dir, 'prompt.md'), 'test')
  writeFileSync(join(dir, 'base.json'), '{}')
  const command = ['node', '-e', "require('node:fs').writeFileSync(process.env.HOME+'/called','yes')"]
  const job = { id: 'a', version: 1, timeout: 3, target: 'local', checks: { 'AC-1': command },
    criteria: [{ id: 'AC-1', kind: 'dynamic', text: 'works' }] }
  writeFileSync(join(dir, 'job.json'), JSON.stringify(job))
  const data = { report: 'result', outcome: 'ok', evidence: [{ id: 'AC-1', kind: 'static', action: 'read', observed: 'yes' }] }
  function execute(text) {
    const response = { ok: true, text, exit_code: 0, status: 'success', schema_version: '2.0',
      model_used: 'selected', provider_used: 'local' }
    provider('console.log(' + JSON.stringify(JSON.stringify(response)) + ')')
    execFileSync(process.execPath, [worker, dir], { ...options, input: 'a' })
    const { result } = JSON.parse(readFileSync(join(dir, 'receipt.json'), 'utf8'))
    assert.equal(result.model, 'selected')
    assert.equal(result.provider, 'local')
    assert.equal(result.text, text)
    return result
  }
  for (const text of ['{', '{"outcome":"ask","report":"wait"}', '{"outcome":"rework"}', JSON.stringify(data)]) {
    execute(text)
    assert.equal(existsSync(marker), false)
  }
  job.checks['AC-2'] = ['missing-check']
  job.criteria.push({ id: 'AC-2', kind: 'dynamic', text: 'second' })
  writeFileSync(join(dir, 'job.json'), JSON.stringify(job))
  data.evidence = job.criteria.map(({ id, kind }) => ({ id, kind, action: 'run', observed: 'yes' }))
  const failed = execute(JSON.stringify(data))
  assert.equal(failed.ok, false)
  assert.match(failed.error, /AC-2 入口不可用/)
  assert.deepEqual(failed.checks.map(check => check.id), ['AC-1'])
})

test('entrypoint failure is distinct from an unavailable or leaking verifier', async t => {
  const { cwd } = setup(t)
  const check = args => commandVerifier.collect(cwd, 'AC-1', args, 1, () => {})
  assert.equal((await check([process.execPath, '-e', 'process.exit(1)'])).ok, false)
  await assert.rejects(check(['missing-autopilot-command']), /入口不可用/)
  await assert.rejects(check([process.execPath, '-e', "setInterval(()=>{},1000)"]), /超时/)
  const orphan = `require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},5000)'], {stdio:'ignore'}).unref()`
  await assert.rejects(check([process.execPath, '-e', orphan]), /残留进程/)
})

test('SIGKILL after a real file write but before SQLite commit consumes the same receipt on restart', t => {
  const { base, cwd, options, call, config, provider } = setup(t)
  const actor = readFileSync(new URL('../examples/provider.cjs', import.meta.url), 'utf8')
  provider("require('node:fs').appendFileSync(process.env.HOME + '/calls', 'x')\n" + actor)
  writeFileSync(join(config, 'acceptance.md'), '- AC-1 [dynamic] greet Ada')
  writeFileSync(join(config, 'config.yaml'), 'budget: 4\ntarget: offline\ncheck.AC-1: ["node","check.mjs"]')
  writeFileSync(join(cwd, 'hello.mjs'), "console.log('old')\n")
  call('start')
  const state = () => JSON.parse(call('status', '--json'))
  call('decide', state().decisions[0].id, 'approve')
  const hook = join(base, 'crash.mjs')
  writeFileSync(hook, `
    import { DatabaseSync } from 'node:sqlite'
    import { readFileSync } from 'node:fs'
    const exec = DatabaseSync.prototype.exec
    DatabaseSync.prototype.exec = function(sql) {
      if (sql === 'COMMIT' && readFileSync('hello.mjs', 'utf8').includes('Hello World')) {
        process.kill(process.pid, 'SIGKILL')
      }
      return exec.call(this, sql)
    }
  `)
  const crashed = spawnSync(process.execPath, ['--import', hook, cli, 'run'], options)
  assert.equal(crashed.signal, 'SIGKILL', crashed.stderr)
  const attempt = state().attempts.at(-1)
  assert.equal(attempt.phase, 'develop')
  assert.equal(attempt.state, 'running')
  assert.match(readFileSync(join(cwd, 'hello.mjs'), 'utf8'), /Hello World/)
  call('run')
  assert.equal(state().attempts.at(-1).id, attempt.id)
  assert.equal(state().attempts.at(-1).state, 'succeeded')
  assert.equal(state().tasks[1].phase, 'review')
  assert.equal(readFileSync(join(base, 'calls'), 'utf8'), 'xxxx')
})

test('two independent designs overlap, dependency waits and a failing command overrides claimed success', t => {
  const { config, provider, call } = setup(t)
  writeFileSync(join(config, 'acceptance.md'), '- AC-1 [dynamic] must pass')
  writeFileSync(join(config, 'config.yaml'), [
    'target: base', 'review: independent', 'concurrency: 2', 'timeout: 5',
    'check.AC-1: ["node", "-e", "process.exit(1)"]',
  ].join('\n'))
  provider(`
    const fs = require('node:fs')
    const arg = flag => process.argv[process.argv.indexOf(flag) + 1]
    const data = JSON.parse(fs.readFileSync(arg('--prompt-file'), 'utf8').split('\\n').at(-1))
    const path = name => process.env.HOME + '/' + name
    const { phase, task } = data
    const result = {outcome:'ok', report:'ok'}
    if (phase === 'plan') {
      result.tasks = ['A','B','C'].map(id => ({
        id, title:id, ac:['AC-1'], writes:[], depends:id === 'C' ? ['A'] : []
      }))
    }
    if (phase === 'design') {
      fs.writeFileSync(path(task), 'started')
      const needed = task === 'C' ? 'reviewed' : task === 'A' ? 'B' : 'A'
      const until = Date.now()+3000
      while (!fs.existsSync(path(needed)) && Date.now()<until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20)
      if (!fs.existsSync(path(needed))) throw Error('missing ' + needed)
    }
    if (phase === 'review' && task === 'A') fs.writeFileSync(path('reviewed'), 'yes')
    if (phase === 'forward') {
      result.evidence = [{id:'AC-1', kind:'dynamic', action:'claimed', observed:'passed'}]
    }
    if (phase === 'governor') Object.assign(result, {outcome:'ask',report:'resolve failure'})
    console.log(JSON.stringify({ok:true,status:'success',schema_version:'2.0',exit_code:0,
      model_used:arg('--target'),text:JSON.stringify(result)}))
  `)
  const status = () => JSON.parse(call('status', '--json'))
  call('start')
  assert.match(status().decisions[0].question, /must pass/)
  call('decide', status().decisions[0].id, 'approve')
  call('run')
  const view = status()
  assert.equal(view.decisions[0].question, 'resolve failure')
  const reviews = view.attempts.filter(a => a.phase === 'review')
  assert.equal(reviews.length, 3)
  assert.ok(reviews.every(a => a.model === 'independent'))
  const index = (id, phase) => view.attempts.findIndex(a => a.task === id && a.phase === phase)
  assert.ok(index('C', 'design') > index('A', 'review'))
  assert.equal(index('project', 'backward'), -1)
})

function preparePoster(t) {
  const fixture = setup(t)
  const { base, cwd, call, config, provider } = fixture
  const skill = join(base, '海报 skill')
  const renders = join(skill, 'renders')
  const release = join(skill, 'release')
  const status = () => JSON.parse(call('status', '--json'))
  const actor = readFileSync(new URL('../examples/provider.cjs', import.meta.url), 'utf8')
  provider(`
    const files = require('node:fs')
    const source = files.readFileSync(process.argv[process.argv.indexOf('--prompt-file') + 1], 'utf8')
    const request = JSON.parse(source.trim().split('\\n').at(-1))
    files.appendFileSync(process.env.HOME + '/calls', request.phase === 'poster' ? 'p' : 'x')
    if (request.phase === 'poster') {
      const assert = require('node:assert/strict')
      assert.equal(request.style, undefined)
      assert.equal(request.scene, undefined)
      assert.equal(request.non_interactive, true)
      assert.ok(source.includes('installed skill') && source.includes('type scale') && source.includes('brand new style'))
      const { report, stats, goal } = request.input
      assert.equal(stats.dispatchesThroughRetro, 11)
      assert.equal(goal, '# 任务标题\\n\\n保留 <内容> & 约束')
      assert.equal(process.argv[process.argv.indexOf('--target') + 1], 'editor')
      const draft = {
        style: 'new-style', reason: '用插画讲清漏测',
        html: '<style>main {color: navy}</style><main><h1>叫错名字</h1><p>' + report + '</p>' +
          stats.reviews.rework + ' / ' + stats.reviews.total + ' 次 · ' + stats.cost + '</main>',
      }
      console.log(JSON.stringify({schema_version:'2.0', status:'success', ok:true, exit_code:0,
        model_used:'local-designer', text:JSON.stringify(draft)}))
      return
    }
  ` + actor)
  mkdirSync(join(skill, 'scripts'), { recursive: true })
  mkdirSync(join(skill, 'styles'))
  writeFileSync(join(skill, 'SKILL.md'), 'installed skill')
  writeFileSync(join(skill, 'styles/_principles.md'), 'type scale')
  writeFileSync(join(skill, 'styles/new-style.md'), 'brand new style')
  // A valid 1125 × 75 monochrome PNG. The first export must stay in flight until run returns.
  const png = 'iVBORw0KGgoAAAANSUhEUgAABGUAAABLAQAAAADxeAemAAAAIUlEQVR4nO3BMQEAAADCoPVPbQlPoAAAAAAAAAAAAAD4GCmaAAGwO2s7AAAAAElFTkSuQmCC'
  writeFileSync(join(skill, 'scripts/render.mjs'), `
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
    import { setTimeout as delay } from 'node:timers/promises'
    const arg = flag => process.argv[process.argv.indexOf(flag) + 1]
    const log = new URL('../renders', import.meta.url)
    const first = !existsSync(log)
    appendFileSync(log, 'x')
    if (first) {
      const release = new URL('../release', import.meta.url)
      for (let i = 0; i < 200 && !existsSync(release); i++) await delay(25)
      throw Error('renderer offline')
    }
    if (!readFileSync(arg('--input'), 'utf8').includes('无参测试无法覆盖姓名参数')) throw Error('missing retro')
    writeFileSync(arg('--output'), Buffer.from('${png}', 'base64'))
  `)
  writeFileSync(join(config, 'acceptance.md'), '- AC-1 [dynamic] greet Ada')
  writeFileSync(join(config, 'config.yaml'), `poster: "${skill}"\nretro: editor\ncheck.AC-1: ["node","check.mjs"]\n`, { flag: 'a' })
  writeFileSync(join(config, 'goal.md'), '# 任务标题\n\n保留 <内容> & 约束')
  writeFileSync(join(cwd, 'check.mjs'), "import assert from 'node:assert/strict'\n" +
    "import { execFileSync } from 'node:child_process'\n" +
    "assert.equal(execFileSync(process.execPath, ['hello.mjs', 'Ada'], {encoding:'utf8'}).trim(), 'Hello Ada')\n")
  return { ...fixture, status, png, renders, release }
}

test('poster runs after acceptance, retries independently and reuses the correct delivery', async t => {
  const { base, cwd, call, options, status, png, renders, release } = preparePoster(t)
  call('start')
  assert.match(call('decide', status().decisions[0].id, 'approve'), /autopilot run/)
  call('run')
  assert.throws(() => call('poster'))
  assert.equal(existsSync(renders), false)
  call('decide', status().decisions[0].id, 'accept')
  call('run')
  const completed = status()
  assert.equal(completed.status, 'completed')
  assert.ok(['pending', 'running'].includes(completed.poster.state))
  for (let i = 0; i < 100 && !existsSync(renders); i++) await delay(25)
  assert.throws(() => call('poster'), /正在生成/)
  call('tick')
  writeFileSync(release, '')
  for (let i = 0; i < 100 && status().poster.state !== 'failed'; i++) await delay(25)
  const failed = status()
  assert.equal(failed.status, 'completed')
  assert.equal(failed.poster.state, 'failed')
  assert.match(failed.poster.error, /renderer offline/)
  assert.match(readFileSync(join(cwd, failed.poster.html), 'utf8'), /<h1>叫错名字<\/h1>/)
  assert.equal(failed.poster.style, 'new-style')
  assert.equal(failed.poster.model, 'local-designer')
  assert.equal(failed.poster.calls, 1)
  assert.equal(failed.used, 12)
  assert.match(call('status'), /new-style · 用插画讲清漏测/)
  assert.throws(() => call('poster', '--skill', join(base, 'typo')), /找不到 Poster/)
  assert.throws(() => call('poster', '--run', ''), /运行编号/)
  const badSkill = join(base, 'bad')
  mkdirSync(join(badSkill, 'scripts'), { recursive: true })
  writeFileSync(join(badSkill, 'scripts/render.mjs'), "throw Error('broken renderer')")
  assert.throws(() => call('poster', '--skill', badSkill), /broken renderer/)
  assert.equal(readFileSync(renders, 'utf8'), 'x')

  writeFileSync(resolve(cwd, failed.attempts.at(-1).report), 'changed after delivery')
  const log = join(base, 'events')
  call('observe', 'node', '-e', "const fs=require('node:fs');fs.appendFileSync(process.argv[1],fs.readFileSync(0))", log)
  const events = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.ok(events.some(event => event.message.includes('复盘已记录')))
  assert.ok(events.every(event => event.run === completed.id))
  assert.equal(new Set(events.map(e => e.id)).size, events.length)
  assert.equal(status().poster.state, 'failed')
  rmSync(join(cwd, failed.poster.html))
  const crash = join(base, 'after-export.mjs')
  writeFileSync(crash, `
    import { DatabaseSync } from 'node:sqlite'
    import { existsSync } from 'node:fs'
    const exec = DatabaseSync.prototype.exec
    DatabaseSync.prototype.exec = function(sql) {
      if (sql === 'COMMIT' && existsSync('.autopilot/${completed.id}/poster/poster.png')) {
        process.kill(process.pid, 'SIGKILL')
      }
      return exec.call(this, sql)
    }
  `)
  const interrupted = spawnSync(process.execPath, ['--import', crash, cli, 'poster'], options)
  assert.equal(interrupted.signal, 'SIGKILL', interrupted.stderr)
  assert.equal(status().poster.state, 'failed')
  call('poster')
  const done = status()
  assert.equal(done.poster.state, 'succeeded')
  const html = readFileSync(resolve(cwd, done.poster.html), 'utf8')
  assert.match(html, /无参测试无法覆盖姓名参数/)
  assert.match(html, /1 \/ 2 次/)
  assert.match(html, /费用未知/)
  assert.deepEqual(readFileSync(resolve(cwd, done.poster.png)), Buffer.from(png, 'base64'))
  assert.throws(() => call('poster', '--skill', badSkill), /移走原 PNG/)
  call('poster')
  assert.deepEqual(status().attempts, completed.attempts)
  assert.equal(readFileSync(join(base, 'calls'), 'utf8'), 'x'.repeat(11) + 'p')

  call('start')
  const next = status()
  assert.notEqual(next.id, completed.id)
  const history = JSON.parse(call('status', '--list', '--json'))
  assert.deepEqual(history.map(row => row.id), [next.id, completed.id])
  assert.ok(call('status', '--list').includes(completed.id))
  const previous = () => JSON.parse(call('status', '--run', completed.id, '--json'))
  assert.equal(previous().poster.state, 'succeeded')
  call('poster', '--run', completed.id)
  assert.equal(readFileSync(renders, 'utf8'), 'xx')
  assert.equal(status().id, next.id)
  assert.equal(status().status, 'waiting')

  writeFileSync(resolve(cwd, done.poster.html), 'my revised version')
  assert.match(previous().poster.error, /已编辑/)
  assert.throws(() => call('poster', '--run', completed.id), /不同版本/)
  rmSync(resolve(cwd, done.poster.png))
  assert.throws(() => call('poster', '--run', completed.id), /不同版本/)
  assert.equal(readFileSync(resolve(cwd, done.poster.html), 'utf8'), 'my revised version')
  assert.equal(status().id, next.id)
})
