#!/usr/bin/env node
import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { generatePoster, posterObserver } from './adapters/poster.ts'
import { init } from './config.ts'
import { message, requireThat, type Action } from './contracts.ts'
import { commandObserver, deliver } from './observer.ts'
import { Runtime } from './runtime.ts'
import { monitor, render, renderHistory } from './tui.ts'

const help = `Autopilot

  autopilot init <target>           在当前项目准备需求、验收条件和模型配置
  autopilot start                   登记新需求并生成计划
  autopilot decide <id> <操作> [说明]  记录决定，执行 run 继续
  autopilot run                     持续巡检到下一次人工决定或结束
  autopilot tick                    巡检一次
  autopilot status [--run ID | --list] [--json]  查看进度或列出历史轮次
  autopilot monitor                 打开终端看板
  autopilot poster [--run ID] [--skill 目录]  生成或重试已交付轮次的海报
  autopilot observe <命令> [参数...]  逐条投递待处理事件，失败可重试`

function status(runtime: Runtime, args: string[]) {
  const { values } = parseArgs({ args, options: {
    run: { type: 'string' }, list: { type: 'boolean' }, json: { type: 'boolean' },
  } })
  requireThat(values.run === undefined || values.run.trim(), '请填写运行编号')
  requireThat(!(values.run && values.list), '--run 和 --list 只能选一个')
  if (values.list) {
    const history = runtime.store.history()
    return values.json ? JSON.stringify(history, null, 2) : renderHistory(history)
  }
  const view = runtime.view(values.run)
  return values.json ? JSON.stringify(view, null, 2) : render(view)
}

async function main([command, ...args]: string[]) {
  if (!command || ['help', '--help', '-h'].includes(command)) {
    console.log(help)
    return
  }
  if (command === 'poster' && args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log('autopilot poster [--run ID] [--skill 目录]\n首次排版会调用一次复盘模型，已有排版稿时直接导出。用 autopilot status --list 查看编号。')
    return
  }
  requireThat(process.platform !== 'win32', '当前版本支持 macOS 和 Linux')
  const root = realpathSync(process.cwd())
  if (command === 'init') {
    requireThat(args.length === 1, help)
    init(root, args[0])
    console.log('请填写 .autopilot/goal.md、acceptance.md 和 config.yaml，然后运行 autopilot start')
    return
  }
  const base = join(root, '.autopilot')
  const stat = lstatSync(base, { throwIfNoEntry: false })
  requireThat(stat?.isDirectory() && stat.uid === process.getuid!() && !(stat.mode & 0o077),
    '请先执行 autopilot init <target>，状态目录必须由当前用户独占')
  const runtime = new Runtime(root, posterObserver(process.argv[1]), command === 'status' || command === 'monitor')
  try {
    if (command === 'monitor' && !args.length) return await monitor(() => runtime.view())
    if (command === 'poster') {
      const { values } = parseArgs({ args, options: { run: { type: 'string' }, skill: { type: 'string' } } })
      requireThat(values.run === undefined || values.run.trim(), '请填写运行编号')
      const { html, png } = await generatePoster(runtime.store, root, values.run, values.skill)
      console.log('交付海报 ' + png + '\n可编辑版本 ' + html)
      return
    }
    if (command === 'observe' && args.length) {
      const count = deliver(runtime.store, commandObserver(args[0], args.slice(1)))
      console.log('已投递 ' + count + ' 条事件')
      return
    }
    if (command === 'decide' && args.length >= 2) {
      runtime.respond(args[0], args[1] as Action, args.slice(2).join(' ').trim())
    } else if (command === 'status') {
      console.log(status(runtime, args))
      return
    } else {
      requireThat(!args.length && ['start', 'run', 'tick'].includes(command), help)
      if (command === 'start') runtime.start()
      if (command === 'tick') runtime.tick()
      if (command === 'run' || command === 'start') await runtime.run()
    }
    const view = runtime.view()
    console.log(render(view))
    if (command === 'decide' && view.status === 'running') console.log('决定已记录。执行 autopilot run 继续。')
  } finally {
    runtime.store.close()
  }
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  console.error(message(error))
  process.exitCode = 1
}
