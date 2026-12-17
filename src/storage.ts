import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { requireThat, type Run, type Event } from './contracts.ts'

const collections = ['tasks', 'attempts', 'decisions'] as const
export type Emit = (message: string) => void

export class Store {
  private db: DatabaseSync
  constructor(dir: string, readOnly = false) {
    const file = join(dir, 'state.sqlite')
    if (readOnly) requireThat(existsSync(file), '请先执行 autopilot start')
    this.db = new DatabaseSync(file, { timeout: 30000, readOnly })
    if (readOnly) return
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, run TEXT NOT NULL REFERENCES runs, time TEXT NOT NULL,
        message TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0);
    `)
    for (const table of collections) {
      this.db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
        run TEXT NOT NULL REFERENCES runs, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(run,id))`)
    }
  }

  private transaction<T>(operation: () => T, write: boolean) {
    this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private load(id?: string): Run | undefined {
    const row = id === undefined
      ? this.db.prepare('SELECT data FROM runs ORDER BY rowid DESC LIMIT 1').get()
      : this.db.prepare('SELECT data FROM runs WHERE id=?').get(id)
    if (!row) return
    const run: Run = JSON.parse(String(row.data))
    for (const table of collections) {
      const rows = this.db.prepare(`SELECT data FROM ${table} WHERE run=? ORDER BY rowid`).all(run.id)
      run[table] = rows.map(r => JSON.parse(String(r.data)))
    }
    return run
  }

  private save(run: Run, events: Event[]) {
    const { tasks, attempts, decisions, ...header } = run
    this.db.prepare('INSERT INTO runs VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(run.id, JSON.stringify(header))
    for (const table of collections) {
      const save = this.db.prepare(`INSERT INTO ${table} VALUES (?,?,?)
        ON CONFLICT(run,id) DO UPDATE SET data=excluded.data WHERE data != excluded.data`)
      for (const item of run[table]) save.run(run.id, item.id, JSON.stringify(item))
    }
    const insert = this.db.prepare('INSERT INTO events(id,run,time,message) VALUES (?,?,?,?)')
    for (const event of events) insert.run(event.id, run.id, event.time, event.message)
  }

  change<T>(operation: (run: Run, emit: Emit) => T, options: { initial?: Run; id?: string } = {}) {
    return this.transaction(() => {
      const { initial, id } = options
      const current = this.load(id)
      if (initial && current) requireThat(['completed', 'cancelled'].includes(current.status), '已有任务，请用 run 继续')
      const run = initial ?? current
      requireThat(run, id === undefined ? '请先执行 autopilot start' : '找不到这轮任务 ' + id)
      const events: Event[] = []
      const result = operation(run, message => events.push({
        id: randomUUID(), run: run.id, time: new Date().toISOString(), message,
      }))
      if (events.length) this.save(run, events)
      return result
    }, true)
  }

  history() {
    return this.db.prepare('SELECT data FROM runs ORDER BY rowid DESC').all().map(row => {
      const { id, goal, status }: Run = JSON.parse(String(row.data))
      return { id, goal: goal.split('\n')[0], status }
    })
  }

  snapshot(id?: string) {
    return this.transaction(() => {
      const run = this.load(id)
      requireThat(run, id === undefined ? '请先执行 autopilot start' : '找不到这轮任务 ' + id)
      const events = this.db.prepare('SELECT time,message FROM events WHERE run=? ORDER BY rowid DESC LIMIT 100')
        .all(run.id).reverse().map(row => row.time + ' ' + row.message)
      return { run, events }
    }, false)
  }

  pending(): Event[] {
    return this.db.prepare('SELECT id,run,time,message FROM events WHERE delivered=0 ORDER BY rowid')
      .all().map(row => ({ id: String(row.id), run: String(row.run), time: String(row.time), message: String(row.message) }))
  }

  delivered(id: string) {
    this.db.prepare('UPDATE events SET delivered=1 WHERE id=?').run(id)
  }

  close() { this.db.close() }
}
