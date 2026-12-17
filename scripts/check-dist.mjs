import { readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

const expected = new Set(readdirSync('src', { recursive: true })
  .filter(file => file.endsWith('.ts') && !file.endsWith('.d.ts'))
  .map(file => file.replace(/\.ts$/, '.js')))

for (const entry of readdirSync('dist', { recursive: true, withFileTypes: true })) {
  if (entry.isDirectory()) continue
  const file = relative('dist', join(entry.parentPath, entry.name))
  if (!entry.isFile() || !expected.delete(file)) {
    throw new Error('Unexpected build output. Inspect before packing: dist/' + file)
  }
}
if (expected.size) throw new Error('Missing build output: ' + [...expected].join(', '))
