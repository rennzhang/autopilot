// Deterministic local actor for the example. It deliberately submits a bad first implementation.
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const flag = name => process.argv[process.argv.indexOf(name) + 1]
const prompt = fs.readFileSync(flag('--prompt-file'), 'utf8')
const input = JSON.parse(prompt.trim().split('\n').findLast(line => line.startsWith('{"phase":')))
const result = { outcome: 'ok', report: input.phase + ' 完成' }

switch (input.phase) {
  case 'plan':
    result.report = '给现有问候命令加姓名参数，保留无参问候。'
    result.tasks = [{ id: 'hello', title: '按姓名问候', depends: [], ac: ['AC-1'], writes: ['hello.mjs', 'test.mjs'] }]
    break
  case 'design':
    result.report = '命令接收一个可选姓名。缺省使用 World。'
    break
  case 'test':
    fs.writeFileSync('test.mjs', `import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
assert.equal(execFileSync(process.execPath, ['hello.mjs'], {encoding:'utf8'}).trim(), 'Hello World')
`)
    break
  case 'develop': {
    const fixing = JSON.stringify(input.handoff).includes('漏掉姓名')
    const text = fixing ? "console.log('Hello ' + (process.argv[2] ?? 'World'))" : "console.log('Hello World')"
    fs.writeFileSync('hello.mjs', text + '\n')
    execFileSync(process.execPath, ['test.mjs'])
    result.report = '无参问候测试通过'
    break
  }
  case 'review':
    if (!fs.readFileSync('hello.mjs', 'utf8').includes('argv')) {
      Object.assign(result, { outcome: 'rework', report: '漏掉姓名', tried: '检查参数读取', missing: '有参仍返回 World' })
    }
    break
  case 'governor':
    Object.assign(result, { task: 'hello', to: 'develop', report: '漏掉姓名，需要读取第一个参数' })
    break
  case 'forward': {
    const observed = execFileSync(process.execPath, ['hello.mjs', 'Ada'], { encoding: 'utf8' }).trim()
    result.evidence = [{ id: 'AC-1', kind: 'dynamic', action: 'node hello.mjs Ada', observed }]
    break
  }
  case 'backward':
    result.evidence = [{ id: 'AC-1', kind: 'static', action: '读取 hello.mjs', observed: fs.readFileSync('hello.mjs', 'utf8') }]
    break
  case 'retro':
    result.report = '无参测试无法覆盖姓名参数。第一版固定输出 Hello World，评审发现它漏读了姓名。' +
      '修复后，入口验证执行 node hello.mjs Ada，得到 Hello Ada。验收新参数时，先找一条能让旧实现失败的用例。'
    break
  default: throw new Error('Unknown phase')
}

const text = JSON.stringify(result)
if (process.argv.includes('--json-result')) {
  console.log(JSON.stringify({ schema_version: '2.0', status: 'success', ok: true, exit_code: 0, model_used: 'offline', text }))
} else {
  console.log(JSON.stringify({ type: 'text', data: text }))
  console.log(JSON.stringify({ type: 'end' }))
}
