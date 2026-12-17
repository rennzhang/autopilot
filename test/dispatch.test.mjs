import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { dispatch } from '../src/adapters/dispatch.ts'

const installed = process.env.AUTOPILOT_TEST_DISPATCH

// Restrict executable discovery and config to one test's disposable directory.
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'dispatch contract '))
  const original = process.env
  process.env = { HOME: cwd, TMPDIR: cwd, PATH: cwd, AI_DISPATCH_HOME: cwd }
  t.after(() => {
    process.env = original
    rmSync(cwd, { recursive: true, force: true })
  })
  const promptFile = join(cwd, 'task $(echo unsafe).md')
  writeFileSync(promptFile, '只读测试用的任务')
  const starts = []
  const input = { cwd, target: 'grok', promptFile, timeoutSeconds: 5, onStart: pid => starts.push(pid) }
  const binary = join(cwd, 'ai-dispatch')
  function executable(file, source) {
    writeFileSync(file, `#!${process.execPath}\n${source}`, { mode: 0o700 })
  }
  return { input, starts, binary, executable }
}

const success = {
  schema_version: '2.0', ok: true, status: 'success', exit_code: 0,
  model_used: 'observed-model', text: '测试回执', warnings: [],
}

test('sends argv without a shell and records the model and process that ran', async t => {
  const { input, starts, binary, executable } = fixture(t)
  executable(binary, `
    require('node:fs').writeFileSync('args.json', JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }))
    console.error('progress')
    console.log(JSON.stringify(${JSON.stringify(success)}))
  `)
  const result = await dispatch.execute(input)
  assert.deepEqual(result, { ok: true, text: success.text, model: success.model_used })
  const { pid, args } = JSON.parse(readFileSync(join(input.cwd, 'args.json')))
  assert.deepEqual(starts, [pid])
  assert.deepEqual(args, [
    'send', '--target', 'grok', '--surface', 'cli',
    '--cwd', input.cwd, '--prompt-file', input.promptFile,
    '--timeout', '5', '--no-wrap-up', '--json-result',
  ])
})

test('missing CLI fails before PID registration', async t => {
  const { input, starts } = fixture(t)
  const result = await dispatch.execute(input)
  assert.equal(result.ok, false)
  assert.match(result.error, /ENOENT/)
  assert.deepEqual(starts, [])
})

test('only a structured retry instruction for a transient failure allows retry', async t => {
  const { input, binary, executable } = fixture(t)
  for (const [failure, next, retryable] of [
    ['runtime', 'retry', true], ['quota', 'switch_account', false], ['runtime', 'inspect_error', false],
  ]) {
    const result = {
      ...success, ok: false, status: 'error', exit_code: 1, failure_class: failure,
      next_action: next, stderr: 'provider failed',
    }
    executable(binary, `console.log(JSON.stringify(${JSON.stringify(result)})); process.exitCode = 1`)
    const receipt = await dispatch.execute(input)
    assert.equal(receipt.ok, false)
    assert.equal(receipt.text, '')
    assert.equal(receipt.retryable, retryable)
    assert.match(receipt.error, /provider failed/)
  }
})

test('a nominal success cannot override an ambiguous process or incomplete output', async t => {
  const { input, binary, executable } = fixture(t)
  for (const response of [
    'broken', JSON.stringify({ ...success, schema_version: '9.0' }),
    JSON.stringify({ ...success, exit_code: 1 }),
    JSON.stringify({ ...success, warnings: ['runtime_cleanup=incomplete error=timeout'] }),
    JSON.stringify({ ...success, warnings: ['runtime_stdout_truncated=true dropped_bytes=80'] }),
  ]) {
    executable(binary, `console.log(${JSON.stringify(response)})`)
    const receipt = await dispatch.execute(input)
    assert.equal(receipt.ok, false)
    assert.equal(receipt.uncertain, true)
    assert.ok(!receipt.retryable)
  }
})

test('a PID registration failure stops dispatch and requires reconciliation', async t => {
  const { input, binary, executable } = fixture(t)
  executable(binary, 'setInterval(() => {}, 1000)')
  let started
  const result = await dispatch.execute({
    ...input, onStart(pid) { started = pid; throw new Error('write failed') },
  })
  assert.equal(result.uncertain, true)
  assert.match(result.error, /write failed/)
  assert.throws(() => process.kill(started, 0), { code: 'ESRCH' })
})

test('a child left in the dispatch group prevents success even with a clean receipt', async t => {
  const { input, binary, executable } = fixture(t)
  executable(binary, `
    const worker = require('node:child_process').spawn(
      process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' }
    )
    worker.unref()
    console.log(JSON.stringify(${JSON.stringify(success)}))
  `)
  const result = await dispatch.execute(input)
  assert.equal(result.ok, false)
  assert.equal(result.uncertain, true)
  assert.match(result.error, /残留进程/)
})

test('installed AI Dispatch sends the prompt to an isolated local provider', { skip: !installed }, async t => {
  const { input, binary, executable } = fixture(t)
  symlinkSync(resolve(installed), binary)
  // Official shell launchers resolve their own symlinks before exec.
  process.env.PATH += ':/bin:/usr/bin'
  const provider = join(input.cwd, 'grok')
  process.env.AI_DISPATCH_GROK_BIN = provider
  writeFileSync(join(input.cwd, 'config.json'), JSON.stringify({
    version: 2, claude_transport: 'print', models: {}, providers: {},
  }))
  writeFileSync(join(input.cwd, 'preferences.md'), '# Offline test')
  executable(provider, `
    const fs = require('node:fs')
    const arg = flag => process.argv[process.argv.indexOf(flag) + 1]
    const prompt = fs.readFileSync(arg('--prompt-file'), 'utf8')
    console.log(JSON.stringify({ type: 'text', data: JSON.stringify({ cwd: arg('--cwd'), prompt }) }))
    console.log(JSON.stringify({ type: 'end' }))
  `)
  const result = await dispatch.execute(input)
  assert.equal(result.ok, true, result.error)
  const data = JSON.parse(result.text)
  assert.equal(data.cwd, input.cwd)
  assert.ok(data.prompt.endsWith('只读测试用的任务'))
  assert.equal(result.costUsd, undefined)

  executable(provider, "require('node:fs').writeFileSync('provider.pid', String(process.pid)); setInterval(() => {}, 1000)")
  const timeout = await dispatch.execute({ ...input, timeoutSeconds: 1 })
  assert.equal(timeout.ok, false)
  assert.match(timeout.error, /timeout/i)
  const pid = Number(readFileSync(join(input.cwd, 'provider.pid'), 'utf8'))
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})
