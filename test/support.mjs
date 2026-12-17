import { decide, finish, pending, ready, reserve } from '../src/workflow.ts'

// Keep the next tick offline by exhausting the budget at the simulated crash.
export function advanceToWriter(run, emit) {
  run.config.budget = 4
  const items = [{ id: 'task', title: 'edit', ac: ['AC-1'], depends: [], writes: ['a', 'z'] }]
  finish(run, reserve(run, ready(run)[0], emit), { kind: 'plan', items, report: 'plan' }, emit)
  decide(run, pending(run)[0].id, 'approve', '', emit)
  for (const report of ['design', 'tests']) {
    finish(run, reserve(run, ready(run)[0], emit), { kind: 'ok', report }, emit)
  }
}
