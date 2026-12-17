import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { requireThat } from './contracts.ts'

const excluded = new Set(['.autopilot', '.git', 'node_modules', '.npmrc', '.netrc', '.ssh', '.ds_store'])
function ignored(name: string) {
  return excluded.has(name.toLowerCase()) || /^\.env($|\.)|\.(pem|key|p12)$/i.test(name)
}
export function validPath(path: string) {
  return !/[\\:\x00-\x1f]/.test(path) && path.split('/').every(part =>
    part && part !== '.' && part !== '..' && !ignored(part))
}

export function atomic(path: string, content: string | Buffer, mode = 0o600, staging = dirname(path)) {
  const temp = join(staging, randomUUID() + '.tmp')
  writeFileSync(temp, content, { flag: 'wx', mode, flush: true })
  chmodSync(temp, mode)
  renameSync(temp, path)
}

type Manifest = Record<string, string>
function hash(data: string | Buffer) {
  return createHash('sha256').update(data).digest('hex')
}
export function inventory(root: string, copyTo?: string) {
  requireThat(lstatSync(root).isDirectory(), '工作区必须是实际目录')
  const files: Manifest = Object.create(null)
  function visit(relative: string) {
    const dir = join(root, relative)
    if (copyTo) mkdirSync(join(copyTo, relative), { recursive: true })
    for (const name of readdirSync(dir).sort()) {
      if (ignored(name)) continue
      const path = join(relative, name)
      const source = join(root, path)
      const stat = lstatSync(source)
      if (stat.isDirectory()) visit(path)
      else if (stat.isFile()) {
        files[path] = (stat.mode & 0o777) + ':' + hash(readFileSync(source))
        if (copyTo) copyFileSync(source, join(copyTo, path))
      } else requireThat(false, '工作区包含链接或特殊文件，无法安全复制 ' + path)
    }
  }
  visit('')
  return files
}

export function digest(files: Manifest) {
  return hash(JSON.stringify(Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)))
}
export function fingerprint(root: string) { return digest(inventory(root)) }

export function snapshot(root: string, dir: string, expected: string) {
  // Some providers strip GIT_CEILING_DIRECTORIES. Stop Git's upward search
  // at the attempt boundary even when the provider drops that variable.
  atomic(join(dir, '.git'), 'gitdir: disabled\n')
  const before = inventory(root, join(dir, 'work'))
  requireThat(digest(before) === expected, '项目内容有变，核实后再继续')
  atomic(join(dir, 'base.json'), JSON.stringify(before))
}

function changed(base: Manifest, after: Manifest) {
  return [...new Set([...Object.keys(base), ...Object.keys(after)])]
    .filter(path => base[path] !== after[path])
}

export function inspect(dir: string) {
  const base: Manifest = JSON.parse(readFileSync(join(dir, 'base.json'), 'utf8'))
  Object.setPrototypeOf(base, null)
  const after = inventory(join(dir, 'work'))
  return { base, after, paths: changed(base, after) }
}

// Persist intent before touching the project. After a crash each file must match
// either the recorded original or the recorded replacement, including its mode.
export function publish(root: string, dir: string, expected: string, allowed: string[]) {
  const { base, after, paths } = inspect(dir)
  requireThat(digest(base) === expected, '工作副本基线不一致')
  for (const path of paths) {
    requireThat(validPath(path) && allowed.includes(path) && after[path], '越权写入或删除 ' + path)
    const target = lstatSync(join(root, path), { throwIfNoEntry: false })
    requireThat(!target || target.isFile(), '写入目标不是普通文件 ' + path)
  }
  const journal = join(dir, 'apply.json')
  const intent = JSON.stringify({ before: expected, after: digest(after), paths })
  const resuming = existsSync(journal)
  if (resuming) requireThat(readFileSync(journal, 'utf8') === intent, '待写入内容发生变化')
  const actual = inventory(root)
  for (const path of changed(base, actual)) {
    requireThat(resuming && paths.includes(path) && actual[path] === after[path], '项目文件发生冲突 ' + path)
  }
  if (!resuming) atomic(journal, intent)
  for (const path of paths) {
    if (actual[path] === after[path]) continue
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    const data = readFileSync(join(dir, 'work', path))
    requireThat(after[path].endsWith(':' + hash(data)), '工作副本写入期间有变')
    requireThat(fingerprint(root) === digest(actual), '写入期间项目内容有变')
    atomic(file, data, Number(after[path].split(':')[0]), dir)
    actual[path] = after[path]
  }
  requireThat(fingerprint(root) === digest(after), '写入后项目内容有变')
  return digest(after)
}
