import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export function demo(cli, installed) {
  const temp = mkdtempSync(join(tmpdir(), 'autopilot demo '))
  const cwd = join(temp, 'project')
  mkdirSync(cwd)
  const env = { HOME: temp, TMPDIR: temp, PATH: temp + ':/usr/bin:/bin', AI_DISPATCH_HOME: temp }
  symlinkSync(process.execPath, join(temp, 'node'))
  const provider = join(temp, installed ? 'grok' : 'ai-dispatch')
  const source = readFileSync(new URL('./provider.cjs', import.meta.url), 'utf8')
  writeFileSync(provider, '#!/usr/bin/env node\n' + source, { mode: 0o700 })
  if (installed) {
    symlinkSync(resolve(installed), join(temp, 'ai-dispatch'))
    env.AI_DISPATCH_GROK_BIN = provider
    writeFileSync(join(temp, 'config.json'), JSON.stringify({ version: 2, claude_transport: 'print', models: {}, providers: {} }))
    writeFileSync(join(temp, 'preferences.md'), '# Local demo')
  }

  function call(...args) {
    return execFileSync(cli, args, { cwd, env, encoding: 'utf8', timeout: 60000 })
  }
  function state() { return JSON.parse(call('status', '--json')) }
  function action(name) {
    const view = state()
    assert.equal(view.status, 'waiting', JSON.stringify(view.decisions))
    const decision = view.decisions[0]
    assert.ok(decision?.actions.includes(name), JSON.stringify(decision))
    call('decide', decision.id, name)
    call('decide', decision.id, name)
  }
  try {
    call('init', installed ? 'grok' : 'offline')
    const config = join(cwd, '.autopilot')
    writeFileSync(join(config, 'goal.md'), '让命令行问候一个人')
    writeFileSync(join(config, 'acceptance.md'), '- AC-1 [dynamic] 输入 Ada 后看到 Hello Ada')
    writeFileSync(join(config, 'config.yaml'), 'check.AC-1: ["node", "check.mjs"]\n', { flag: 'a' })
    writeFileSync(join(cwd, 'hello.mjs'), "console.log('Hello')\n")
    writeFileSync(join(cwd, 'check.mjs'), `import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
const output = execFileSync(process.execPath, ['hello.mjs', 'Ada'], {encoding:'utf8'}).trim()
console.log(output)
assert.equal(output, 'Hello Ada')
`)
    call('start')
    console.log('计划已生成，等待确认')
    action('approve')
    call('tick')
    call('run')
    const before = state()
    assert.deepEqual(before.attempts.map(a => a.phase),
      ['plan', 'design', 'test', 'develop', 'review', 'governor', 'develop', 'review', 'forward', 'backward'],
      JSON.stringify(before.decisions))
    assert.match(call('monitor'), /人工验收/)
    assert.match(readFileSync(join(cwd, before.attempts[8].report), 'utf8'), /Hello Ada/)
    console.log('首次评审打回，返工后通过正反向验证')
    console.log(execFileSync(process.execPath, ['hello.mjs', 'Ada'], { cwd, env, encoding: 'utf8' }).trim())
    action('accept')
    call('run')
    assert.equal(state().status, 'completed')
    assert.equal(state().used, 11)
    console.log('示例已模拟人工验收，复盘已生成，派发 11 次')
    return state()
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) demo(resolve(process.argv[2] ?? 'node_modules/.bin/autopilot'))
