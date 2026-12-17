import { spawnSync } from 'node:child_process'
import type { Event } from './contracts.ts'
import type { Store } from './storage.ts'

export interface Observer<T = Event> {
  receive(event: T): void
}

export function commandObserver(command: string, args: string[]): Observer {
  return {
    receive(event) {
      const result = spawnSync(command, args, {
        input: JSON.stringify(event) + '\n', timeout: 10000, killSignal: 'SIGKILL',
        stdio: ['pipe', 'ignore', 'ignore'],
      })
      if (result.error) throw result.error
      if (result.status !== 0) throw new Error('事件接收失败 ' + event.id)
    },
  }
}

// At-least-once delivery. Consumers deduplicate by event.id.
export function deliver(store: Store, observer: Observer) {
  let count = 0
  for (const event of store.pending()) {
    observer.receive(event)
    store.delivered(event.id)
    count++
  }
  return count
}
