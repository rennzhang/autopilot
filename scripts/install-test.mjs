import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const temp = mkdtempSync(join(tmpdir(), 'autopilot install '))
try {
  const pack = JSON.parse(execFileSync('npm', ['pack', '--offline', '--json', '--pack-destination', temp], { encoding: 'utf8' }))[0]
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
  assert.equal(manifest.private, true)
  assert.equal(manifest.license, 'MIT')
  assert.ok(pack.files.some(file => file.path === 'LICENSE'))
  const manuals = manifest.files.filter(path => path.startsWith('docs/') && path.endsWith('.md'))
  const documents = new Set(['README.md', ...manuals])
  const images = new Set(manifest.files.filter(path => path.startsWith('docs/images/')))
  for (const file of pack.files) {
    if (file.path !== 'LICENSE' && !documents.has(file.path) && !images.has(file.path)) {
      assert.match(file.path, /^(dist\/.+\.js|examples\/(demo\.mjs|provider\.cjs|poster\.html)|package\.json)$/)
    }
  }
  execFileSync('npm', ['install', '--prefix', temp, '--offline', '--ignore-scripts', '--no-audit',
    '--no-fund', '--cache', join(temp, 'cache'), join(temp, pack.filename)], { cwd: temp })
  const installed = join(temp, 'node_modules/autopilot')
  const referencedImages = new Set()
  for (const path of documents) {
    const content = readFileSync(join(installed, path), 'utf8')
    for (const [, link] of content.matchAll(/\]\(([^)]+\.md)(?:#[^)]+)?\)/g)) {
      if (!link.startsWith('https://')) assert.ok(documents.has(join(dirname(path), link)), path + ' → ' + link)
    }
    for (const [, link] of content.matchAll(/(?:!\[[^\]]*\]\(|<img\s+src=")([^")]+)/g)) {
      const image = join(dirname(path), link)
      assert.ok(images.has(image), path + ' → ' + image)
      assert.ok(readFileSync(join(installed, image)).length > 0, image)
      referencedImages.add(image)
    }
  }
  assert.deepEqual(referencedImages, images)
  const { demo } = await import(pathToFileURL(join(installed, 'examples/demo.mjs')))
  const cli = join(temp, 'node_modules/.bin/autopilot')
  execFileSync(process.execPath, ['--test', 'test/cli.test.mjs'], {
    env: { ...process.env, AUTOPILOT_TEST_CLI: cli }, stdio: 'inherit',
  })
  demo(cli)
  if (process.env.AUTOPILOT_TEST_DISPATCH) {
    console.log('使用已安装的 AI Dispatch 和隔离的本地替身供应商')
    demo(cli, process.env.AUTOPILOT_TEST_DISPATCH)
  }
} finally {
  rmSync(temp, { recursive: true, force: true })
}
