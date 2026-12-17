import type { Receipt } from './adapters/dispatch.ts'

export const phases = ['plan', 'design', 'test', 'develop', 'review', 'forward', 'backward',
  'governor', 'accept', 'retro', 'done'] as const
export type Phase = typeof phases[number]
export type Criterion = { id: string; kind: 'dynamic' | 'static'; text: string }
export type Config = {
  target: string
  roles: Partial<Record<Phase, string>>
  concurrency: number
  budget: number
  retries: number
  timeout: number
  checks: Record<string, string[]>
  poster?: string
}
export type Input = { goal: string; criteria: Criterion[]; config: Config }
export type PlanItem = {
  id: string; title: string; depends: string[]; ac: string[]; writes: string[]
}
export type Task = PlanItem & {
  phase: Phase
  state: 'ready' | 'running' | 'waiting' | 'done'
  version: number
  reason: string
  retries: number
  history: string[]
  needsDesign?: boolean
}
export type Attempt = {
  id: string
  task: string
  version: number
  phase: Phase
  target: string
  why: string
  state: 'running' | 'succeeded' | 'failed' | 'blocked'
  start: number
  end?: number
  pid?: number
  model?: string
  costUsd?: number
  report: string
  outcome?: 'ok' | 'ask' | 'rework' | 'plan' | 'route'
}
export type Poster = {
  state: 'running' | 'failed' | 'succeeded'
  skill: string
  pid?: number
  startedAt?: number
  job?: string
  calls?: number
  designPid?: number
  style?: string
  reason?: string
  model?: string
  htmlHash?: string
  error?: string
  html?: string
  png?: string
}
export type Action = 'approve' | 'revise' | 'accept' | 'reject' | 'answer' | 'retry' | 'extend' | 'cancel'
export type Decision = {
  id: string; task: string; version: number; question: string; actions: Action[]
  expires: string; response?: { action: Action; note: string; at: string }
}
export type Run = Input & {
  id: string
  status: 'running' | 'waiting' | 'completed' | 'cancelled'
  completedAt?: number
  fingerprint: string
  tasks: Task[]
  proposal?: PlanItem[]
  attempts: Attempt[]
  decisions: Decision[]
  poster?: Poster
  retrospective?: string
}
export type Event = { id: string; run: string; time: string; message: string }
export type Check = { id: string; command: string[]; ok: boolean; output: string }
export type Result = Receipt & { checks?: Check[] }

export function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}
export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
export function writable(phase: Phase) {
  return phase === 'test' || phase === 'develop'
}
export function needsNote(action: string) {
  return ['revise', 'reject', 'retry', 'answer', 'extend'].includes(action)
}
