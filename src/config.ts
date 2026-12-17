import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { phases, requireThat, type Config, type Criterion, type Input, type Phase } from './contracts.ts'

export function init(root: string, target: string) {
  validateTarget(target)
  const dir = join(root, '.autopilot')
  mkdirSync(dir, { mode: 0o700 })
  writeFileSync(join(dir, 'config.yaml'), `target: ${target}
concurrency: 2
budget: 30
retries: 1
timeout: 600
# review: another-target
# poster: /path/to/skills/poster
# check.AC-1: ["node", "test-entry.mjs"]
`)
  writeFileSync(join(dir, 'goal.md'), '')
  writeFileSync(join(dir, 'acceptance.md'), '')
}

function validateTarget(value: string) {
  requireThat(/^[a-zA-Z0-9][a-zA-Z0-9._+@:/-]*$/.test(value), '请填写 AI Dispatch target')
  return value
}

function checkCommand(value: string): string[] {
  const args: unknown = JSON.parse(value)
  requireThat(Array.isArray(args) && args.length && args.every(x => typeof x === 'string' && x.length),
    '检查命令应为非空 JSON 字符串数组')
  return args
}

function posterDirectory(value: string) {
  const invalid = '请填写有效的 Poster 技能目录'
  let path = value
  if (value.startsWith("'")) {
    requireThat(/^'(?:[^']|'')*'$/.test(value), invalid)
    path = value.slice(1, -1).replaceAll("''", "'")
  } else if (value.startsWith('"')) {
    try {
      path = JSON.parse(value)
    } catch {
      throw new Error(invalid)
    }
  }
  requireThat(path.trim() && !path.includes('\0'), invalid)
  return path
}

// The project uses a flat YAML mapping with scalars and JSON flow sequences.
export function parseConfig(source: string): Config {
  const config: Config = { target: '', roles: {}, checks: {}, concurrency: 2, retries: 1, timeout: 600, budget: 30 }
  const seen = new Set<string>()
  for (const line of source.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const match = /^([\w.-]+):\s+(.+)$/.exec(line)
    requireThat(match, '配置每行应为 key: value')
    const key = match[1]
    const value = match[2].trim()
    requireThat(!seen.has(key), '重复配置 ' + key)
    seen.add(key)
    if (key === 'target') config.target = validateTarget(value)
    else if (key === 'poster') config.poster = posterDirectory(value)
    else if (key === 'budget' || key === 'timeout' || key === 'concurrency' || key === 'retries') {
      const upper = { budget: 10000, timeout: 86400, concurrency: 32, retries: 10 }
      requireThat(/^\d+$/.test(value) && Number(value) <= upper[key] && (key === 'retries' || Number(value) > 0),
        '配置超出范围 ' + key)
      config[key] = Number(value)
    } else if (/^check\.AC-[1-9]\d*$/.test(key)) config.checks[key.slice(6)] = checkCommand(value)
    else {
      requireThat(phases.includes(key as Phase) && key !== 'done' && key !== 'accept', '未知角色或配置 ' + key)
      config.roles[key as Phase] = validateTarget(value)
    }
  }
  validateTarget(config.target)
  return config
}

export function readInput(dir: string): Input {
  const read = (name: string) => readFileSync(join(dir, name), 'utf8').trim()
  const goal = read('goal.md')
  requireThat(goal, 'goal.md 缺少需求')
  const config = parseConfig(read('config.yaml'))
  const criteria: Criterion[] = []
  for (const line of read('acceptance.md').split(/\r?\n/)) {
    if (!line.trim()) continue
    const match = /^- (AC-[1-9]\d*) \[(dynamic|static)\] (.+)$/.exec(line)
    requireThat(match && match[3].trim(), '验收条件格式应为 - AC-1 [dynamic] 业务结果')
    const [, id, kind, text] = match
    requireThat(!criteria.some(c => c.id === id), '重复验收编号 ' + id)
    if (kind === 'dynamic') requireThat(config.checks[id], '动态验收缺少独立入口命令 check.' + id)
    criteria.push({ id, kind: kind === 'dynamic' ? kind : 'static', text })
  }
  requireThat(criteria.length, 'acceptance.md 缺少验收条件')
  for (const id of Object.keys(config.checks)) {
    requireThat(criteria.some(c => c.id === id && c.kind === 'dynamic'), '检查命令无对应动态条件 ' + id)
  }
  return { goal, criteria, config }
}
