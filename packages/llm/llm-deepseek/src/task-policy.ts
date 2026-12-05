/** Opt-in durable execution budgets, shared by separately registered Tasks. */
import { createHash } from 'node:crypto'
import { constants, existsSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { TaskPolicyReference, TaskUsageObservation } from './types.ts'

const positive = () => z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).required()
const Reference = z.object({ file: z.string().required(), sha256: z.string().required() })
const FiniteTask = z.object({
  schemaVersion: z.const('dsh-task-policy-v1').required(), taskId: z.string().required(),
  identitySha256: z.string().required(), budget: Reference.required(), maxAttempts: positive(),
  maxOutputTokensPerRequest: positive(), expiresAtUnixMs: positive(), allowedTools: z.array(z.string()).required(),
})
const FiniteBudget = z.object({
  schemaVersion: z.const('dsh-execution-budget-v1').required(), executionId: z.string().required(),
  stateDirectory: z.string().required(), endpoint: z.string().required(), model: z.string().required(),
  reasoningEffort: z.const('high').required(),
  maxAttempts: positive(), maxOutputTokens: positive(), maxBodyBytes: positive(), maxTotalBodyBytes: positive(),
})
const FiniteRegistration = z.object({ kind: z.const('task').required(), taskId: z.string().required(),
  policySha256: z.string().required(), identitySha256: z.string().required(), maxAttempts: positive(),
  maxOutputTokensPerRequest: positive(), expiresAtUnixMs: positive() })
const UnlimitedTask = z.object({
  schemaVersion: z.const('dsh-task-policy-v1').required(), taskId: z.string().required(),
  identitySha256: z.string().required(), budget: Reference.required(),
  budgetMode: z.const('unlimited').required(), maxAttempts: z.const(null),
  maxOutputTokensPerRequest: positive(), expiresAtUnixMs: positive(), allowedTools: z.array(z.string()).required(),
})
const UnlimitedBudget = z.object({
  schemaVersion: z.const('dsh-execution-budget-v1').required(), executionId: z.string().required(),
  stateDirectory: z.string().required(), endpoint: z.string().required(), model: z.string().required(),
  reasoningEffort: z.const('high').required(), budgetMode: z.const('unlimited').required(),
  maxAttempts: z.const(null), maxOutputTokens: z.const(null),
  maxBodyBytes: z.const(null), maxTotalBodyBytes: z.const(null),
  lineage: z.object({ budget: Reference.required(), journal: Reference.required() }).required(),
})
const UnlimitedRegistration = z.object({ kind: z.const('task').required(), taskId: z.string().required(),
  policySha256: z.string().required(), identitySha256: z.string().required(),
  budgetMode: z.const('unlimited').required(), maxAttempts: z.const(null),
  maxOutputTokensPerRequest: positive(), expiresAtUnixMs: positive() })
const Task = z.union([FiniteTask, UnlimitedTask])
const Budget = z.union([FiniteBudget, UnlimitedBudget])
const Registration = z.union([FiniteRegistration, UnlimitedRegistration])
function unlimited(value: object): boolean { return 'budgetMode' in value && value.budgetMode === 'unlimited' }
function exact(value: unknown, parsed: object): void {
  if (!value || typeof value !== 'object'
        || Object.keys(value).sort().join(',') !== Object.keys(parsed).sort().join(',')) fail('unexpected policy fields')
}
const Reservation = z.object({ attempt: positive(), kind: z.const('reserve').required(), taskId: z.string().required(),
  sessionId: z.string().required(),
  outputTokens: positive(), bodyBytes: positive(), bodySha256: z.string().required(), reservedAtUnixMs: positive() })
const counter = () => z.union([z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER), z.const(null)])
const Observation = z.object({ kind: z.const('observed').required(), attempt: positive(), taskId: z.string().required(),
  httpStatus: z.union([z.number().step(1).min(100).max(599), z.const(null)]), streamStopped: z.boolean().required(),
  finalOutputUsage: z.boolean().required(),
  usage: z.object({ inputTokens: counter(), outputTokens: counter(), cacheReadTokens: counter(), cacheWriteTokens: counter() }).required(),
  usageCompleteness: z.union(['complete', 'partial', 'unknown']).required(), cost: z.const(null),
})
const Entry = z.union([Registration, Reservation, Observation])
type Entry = ReturnType<typeof Entry>
type ExecutionIdentity = {
  schemaVersion: 'dsh-execution-budget-v1'
  executionId: string
  stateDirectory: string
  endpoint: string
  model: string
  reasoningEffort: 'high'
}
type FiniteExecutionBudget = ExecutionIdentity & {
  maxAttempts: number
  maxOutputTokens: number
  maxBodyBytes: number
  maxTotalBodyBytes: number
}
type UnlimitedExecutionBudget = ExecutionIdentity & {
  budgetMode: 'unlimited'
  maxAttempts: null
  maxOutputTokens: null
  maxBodyBytes: null
  maxTotalBodyBytes: null
  lineage: { budget: TaskPolicyReference; journal: TaskPolicyReference }
}
type Budget = FiniteExecutionBudget | UnlimitedExecutionBudget
type TaskPolicy = {
  schemaVersion: 'dsh-task-policy-v1'
  taskId: string
  identitySha256: string
  budget: TaskPolicyReference
  maxOutputTokensPerRequest: number
  expiresAtUnixMs: number
  allowedTools: string[]
} & ({ maxAttempts: number } | { budgetMode: 'unlimited'; maxAttempts: null })

/** A permanent refusal to send under the selected durable Task policy. */
export class TaskPolicyError extends HarnessError {
  /**
   * @param message - non-secret diagnostic.
   * @param options - original local failure, when present.
   */
  constructor(message: string, options?: ErrorOptions) { super(message, 'TASK_POLICY', options) }
}
function fail(message: string): never { throw new TaskPolicyError(`Task policy: ${message}`) }
function hash(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex') }
function regular(path: string): void {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1) fail('regular private file required')
}
function readFixed(reference: TaskPolicyReference): unknown {
  if (!isAbsolute(reference.file) || !/^[a-f0-9]{64}$/.test(reference.sha256)) fail('invalid fixed policy reference')
  regular(reference.file)
  const raw = readFileSync(reference.file)
  if (hash(raw) !== reference.sha256) fail('policy bytes changed')
  return JSON.parse(raw.toString('utf8'))
}
function readBudget(reference: TaskPolicyReference) {
  const raw = readFixed(reference)
  const budget: Budget = z.resolve(raw, Budget, {})[0] as Budget
  exact(raw, budget)
  if (!budget.executionId || !budget.model || !isAbsolute(budget.stateDirectory)) fail('invalid execution identity or state path')
  const endpoint = new URL(budget.endpoint)
  if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash
        || endpoint.search) fail('invalid endpoint')
  if ('lineage' in budget) {
    const priorRaw = readFixed(budget.lineage.budget)
    const prior = z.resolve(priorRaw, FiniteBudget, {})[0] as FiniteExecutionBudget
    exact(priorRaw, prior)
    if (!isAbsolute(prior.stateDirectory) || !isAbsolute(budget.lineage.journal.file)
      || resolve(budget.stateDirectory) === resolve(prior.stateDirectory)
      || budget.executionId === prior.executionId || budget.endpoint !== prior.endpoint
      || budget.model !== prior.model) fail('invalid finite lineage identity')
    regular(budget.lineage.journal.file)
    const bytes = readFileSync(budget.lineage.journal.file)
    if (!/^[a-f0-9]{64}$/.test(budget.lineage.journal.sha256)
        || hash(bytes) !== budget.lineage.journal.sha256) fail('lineage journal changed')
    const priorJournal = join(prior.stateDirectory, 'reservations.jsonl')
    regular(priorJournal)
    if (hash(readFileSync(priorJournal)) !== budget.lineage.journal.sha256) fail('lineage live journal changed')
    if (readdirSync(prior.stateDirectory).join(',') !== 'reservations.jsonl') fail('lineage state inventory changed')
    // A live or interrupted predecessor must be reconciled by its trusted owner.
    if (existsSync(resolve(prior.stateDirectory) + '.lock')) fail('lineage has an active or stale lock')
    const previous = history(budget.lineage.journal.file, budget.lineage.budget, prior, bytes.toString('utf8'))
    if (previous.some(row => row.kind === 'reserve' && !previous.some(observation => observation.kind === 'observed' && observation.attempt === row.attempt))) fail('lineage has unobserved reservations')
  }
  return budget
}
function readTask(reference: TaskPolicyReference) {
  const raw = readFixed(reference)
  const task: TaskPolicy = z.resolve(raw, Task, {})[0] as TaskPolicy
  exact(raw, task)
  if (!task.taskId || !/^[a-f0-9]{64}$/.test(task.identitySha256)
        || new Set(task.allowedTools).size !== task.allowedTools.length) fail('invalid Task identity or tools')
  return task
}
function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
function header(reference: TaskPolicyReference): string {
  return JSON.stringify({ schemaVersion: 'dsh-task-reservations-v1', budgetSha256: reference.sha256 }) + '\n'
}
function append(path: string, entry: Entry): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW)
  try { writeFileSync(fd, JSON.stringify(entry) + '\n'); fsyncSync(fd) } finally { closeSync(fd) }
}
function history(path: string, reference: TaskPolicyReference, budget: Budget, captured?: string): Entry[] {
  regular(path)
  const raw = captured ?? readFileSync(path, 'utf8'), start = header(reference)
  if (!raw.startsWith(start) || !raw.endsWith('\n')) fail('missing, changed or partial reservation history')
  const text = raw.slice(start.length)
  const rows: Entry[] = []
  for (const line of text ? text.slice(0, -1).split('\n') : []) {
    const value: unknown = JSON.parse(line)
    const entry: Entry = z.resolve(value, Entry, {})[0] as Entry
    if (JSON.stringify(value) !== line || !value || typeof value !== 'object'
      || Object.keys(value).sort().join(',') !== Object.keys(entry).sort().join(',')) fail('corrupt reservation entry')
    if (entry.kind === 'task') {
      if (unlimited(entry) !== unlimited(budget) || !entry.taskId || !/^[a-f0-9]{64}$/.test(entry.policySha256)
        || !/^[a-f0-9]{64}$/.test(entry.identitySha256)
        || rows.some(row => row.kind === 'task' && row.taskId === entry.taskId)) fail('duplicate or changed Task registration')
    } else if (entry.kind === 'reserve') {
      const owner = rows.find(row => row.kind === 'task' && row.taskId === entry.taskId)
      const attempts = rows.filter(row => row.kind === 'reserve')
      const own = attempts.filter(row => row.taskId === entry.taskId)
      if (entry.attempt !== attempts.length + 1 || !owner || owner.kind !== 'task' || !entry.sessionId
        || !/^[a-f0-9]{64}$/.test(entry.bodySha256)
        || entry.outputTokens > owner.maxOutputTokensPerRequest || entry.reservedAtUnixMs >= owner.expiresAtUnixMs
        || unlimited(owner) !== unlimited(budget)
        || (budget.maxBodyBytes !== null && entry.bodyBytes > budget.maxBodyBytes)
        || (owner.maxAttempts !== null && own.length >= owner.maxAttempts)
        || (budget.maxAttempts !== null && attempts.length >= budget.maxAttempts)
        || own.some(row => row.sessionId !== entry.sessionId)
        || (budget.maxOutputTokens !== null
          && attempts.reduce((sum, row) => sum + row.outputTokens, 0) + entry.outputTokens > budget.maxOutputTokens)
        || (budget.maxTotalBodyBytes !== null
          && attempts.reduce((sum, row) => sum + row.bodyBytes, 0) + entry.bodyBytes > budget.maxTotalBodyBytes)
        || attempts.some(row => row.reservedAtUnixMs > entry.reservedAtUnixMs)) fail('corrupt reservation totals or identity')
    } else {
      if (Object.keys(entry.usage).sort().join(',') !== 'cacheReadTokens,cacheWriteTokens,inputTokens,outputTokens'
        || Object.values(entry.usage).some(value => value !== null && (typeof value !== 'number' || !Number.isSafeInteger(value)
        || value < 0))) fail('missing or invalid usage counters')
      const known = Object.values(entry.usage).filter(value => value !== null).length
      const completeness = known === 0 ? 'unknown' : known === 4 && entry.streamStopped && entry.finalOutputUsage ? 'complete' : 'partial'
      if (entry.usageCompleteness !== completeness || Reflect.get(value, 'cost') !== null) fail('usage completeness changed')
      if (!rows.some(row => row.kind === 'reserve' && row.attempt === entry.attempt && row.taskId === entry.taskId)
        || rows.some(row => row.kind === 'observed' && row.attempt === entry.attempt)) fail('unknown or repeated observation')
    }
    rows.push(entry)
  }
  return rows
}
function journal<T>(reference: TaskPolicyReference, budget: Budget, action: (path: string, rows: Entry[]) => T): T {
  const lock = resolve(budget.stateDirectory) + '.lock'
  const stat = lstatSync(budget.stateDirectory)
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail('private state directory required')
  let locked = false
  try {
    mkdirSync(lock, { mode: 0o700 }); locked = true
    // Also recover a prior initialization whose parent-directory sync failed.
    syncDirectory(budget.stateDirectory)
    syncDirectory(resolve(budget.stateDirectory, '..'))
    if (readdirSync(budget.stateDirectory).join(',') !== 'reservations.jsonl') fail('state inventory changed')
    const path = join(budget.stateDirectory, 'reservations.jsonl')
    return action(path, history(path, reference, budget))
  } finally {
    // Process loss leaves this lock and blocks sending until trusted reconciliation.
    if (locked) rmdirSync(lock)
  }
}
function owned<T>(operation: () => T): T {
  try { return operation() } catch (error) {
    if (error instanceof TaskPolicyError) throw error
    throw new TaskPolicyError('Task policy operation failed; sending is blocked pending reconciliation', { cause: error })
  }
}

/** Initialize an execution's private journal exactly once; never reset old state.
 * @param reference - immutable execution budget file and digest.
 * @returns nothing; existing or partial state requires trusted reconciliation.
 */
export function initializeTaskBudget(reference: TaskPolicyReference): void {
  owned(() => {
    const budget = readBudget(reference)
    mkdirSync(budget.stateDirectory, { mode: 0o700 })
    const fd = openSync(join(budget.stateDirectory, 'reservations.jsonl'), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
    try { writeFileSync(fd, header(reference)); fsyncSync(fd) } finally { closeSync(fd) }
    syncDirectory(budget.stateDirectory)
    syncDirectory(resolve(budget.stateDirectory, '..'))
  })
}

/** Register a fixed Task before its model process starts, inheriting all reservations.
 * @param reference - immutable Task policy pointing at the existing execution budget.
 * @returns nothing; identical registration is idempotent, changed identities are rejected.
 */
export function registerTaskPolicy(reference: TaskPolicyReference): void {
  owned(() => {
    const task = readTask(reference), budget = readBudget(task.budget)
    if (unlimited(task) !== unlimited(budget)) fail('Task and execution budget modes differ')
    journal(task.budget, budget, (path, rows) => {
      const entry = { kind: 'task' as const, taskId: task.taskId, policySha256: reference.sha256,
        identitySha256: task.identitySha256, ...('budgetMode' in task
          ? { budgetMode: task.budgetMode, maxAttempts: task.maxAttempts } : { maxAttempts: task.maxAttempts }),
        maxOutputTokensPerRequest: task.maxOutputTokensPerRequest, expiresAtUnixMs: task.expiresAtUnixMs }
      const previous = rows.find(row => row.kind === 'task' && row.taskId === task.taskId)
      if (previous) {
        if (JSON.stringify(previous) !== JSON.stringify(entry)) fail('Task identity changed')
        return
      }
      if (budget.maxAttempts !== null && rows.filter(row => row.kind === 'task').length >= budget.maxAttempts) fail('too many Task registrations')
      append(path, entry)
    })
  })
}

/** Reserve each actual final Messages send; absence preserves upstream behavior.
 * @param reference - fixed Task policy, or undefined for unrestricted upstream operation.
 * @param endpoint - exact fetch destination.
 * @param payload - final JSON.stringify output passed to fetch, including extensions.
 * @param sessionId - native Session identity, bound on the Task's first reservation.
 * @returns the reserved attempt ordinal, or undefined without policy; failures prevent sending and reservations are never refunded.
 */
export function reserveTaskAttempt(
  reference: TaskPolicyReference | undefined, endpoint: string, payload: string, sessionId: string | undefined,
): number | undefined {
  if (reference === undefined) return
  return owned(() => {
    const task = readTask(reference), budget = readBudget(task.budget), now = Date.now()
    if (endpoint !== budget.endpoint || !sessionId || now >= task.expiresAtUnixMs) fail('endpoint, Session or expiry rejected')
    const body: unknown = JSON.parse(payload)
    if (JSON.stringify(body) !== payload || !body || typeof body !== 'object'
        || Array.isArray(body)) fail('noncanonical serialized request')
    if (!('model' in body) || body.model !== budget.model || !('max_tokens' in body) || typeof body.max_tokens !== 'number'
      || !Number.isSafeInteger(body.max_tokens) || body.max_tokens <= 0
        || body.max_tokens > task.maxOutputTokensPerRequest) fail('model or output limit drift')
    const outputTokens = body.max_tokens
    const thinking = 'thinking' in body ? body.thinking : undefined, output = 'output_config' in body ? body.output_config : undefined
    if (!thinking || typeof thinking !== 'object' || !('type' in thinking) || thinking.type !== 'enabled'
      || !output || typeof output !== 'object' || !('effort' in output)
        || output.effort !== budget.reasoningEffort) fail('reasoning effort drift')
    const tools = 'tools' in body ? body.tools : []
    if (!Array.isArray(tools) || tools.some((tool: unknown) => !tool || typeof tool !== 'object' || !('name' in tool)
        || typeof tool.name !== 'string' || !task.allowedTools.includes(tool.name))) fail('tool inventory drift')
    const bytes = Buffer.byteLength(payload, 'utf8')
    if (budget.maxBodyBytes !== null && bytes > budget.maxBodyBytes) fail('per-request body byte limit exceeded')
    return journal(task.budget, budget, (path, rows) => {
      const registered = rows.find(row => row.kind === 'task' && row.taskId === task.taskId)
      if (!registered || registered.kind !== 'task'
        || registered.policySha256 !== reference.sha256) fail('Task not registered by controller')
      const attempts = rows.filter(row => row.kind === 'reserve'), own = attempts.filter(row => row.taskId === task.taskId)
      if (own.some(row => row.sessionId !== sessionId)) fail('unknown replacement Session')
      if (attempts.some(row => row.reservedAtUnixMs > now)) fail('clock moved backwards')
      if ((budget.maxAttempts !== null && attempts.length >= budget.maxAttempts)
        || (task.maxAttempts !== null && own.length >= task.maxAttempts)
        || (budget.maxOutputTokens !== null
          && attempts.reduce((sum, row) => sum + row.outputTokens, 0) + outputTokens > budget.maxOutputTokens)
        || (budget.maxTotalBodyBytes !== null
          && attempts.reduce((sum, row) => sum + row.bodyBytes, 0) + bytes > budget.maxTotalBodyBytes)) fail('execution budget exhausted')
      append(path, { kind: 'reserve', attempt: attempts.length + 1, taskId: task.taskId, sessionId, outputTokens,
        bodyBytes: bytes, bodySha256: hash(payload), reservedAtUnixMs: now })
      return attempts.length + 1
    })
  })
}

/** Capture raw Messages usage without turning missing provider fields into zero.
 * @param events - parsed provider SSE objects.
 * @param observation - private per-attempt accumulator.
 * @returns the unchanged provider events for ordinary translation.
 */
export async function* observeTaskUsage(
  events: AsyncIterable<Record<string, unknown>>, observation: TaskUsageObservation,
): AsyncGenerator<Record<string, unknown>> {
  for await (const event of events) {
    if (event.type === 'message_stop') observation.streamStopped = true
    const message = event.type === 'message_start' && event.message && typeof event.message === 'object' ? event.message : event
    const raw = 'usage' in message ? message.usage : undefined
    if (raw && typeof raw === 'object') {
      for (const [wire, local] of Object.entries({ input_tokens: 'inputTokens', output_tokens: 'outputTokens', cache_read_input_tokens: 'cacheReadTokens', cache_creation_input_tokens: 'cacheWriteTokens' } as const)) {
        const value: unknown = Reflect.get(raw, wire)
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
          observation.usage[local] = value
          if (local === 'outputTokens') {
            const delta = event.delta
            observation.finalOutputUsage = event.type === 'message_delta' && !!delta && typeof delta === 'object'
              && 'stop_reason' in delta && typeof delta.stop_reason === 'string'
          }
        }
      }
    }
    yield event
  }
}

/** Append available provider counters separately from conservative reservations.
 * @param reference - selected Task, or undefined without policy.
 * @param attempt - previously reserved ordinal, absent only without policy.
 * @param observation - observed HTTP/stream facts; cost remains unknown.
 * @returns nothing; recording failures block subsequent work without refunding the attempt.
 */
export function finishTaskAttempt(
  reference: TaskPolicyReference | undefined, attempt: number | undefined, observation: TaskUsageObservation,
): void {
  if (reference === undefined) return
  owned(() => {
    if (attempt === undefined) fail('missing attempt ordinal')
    const task = readTask(reference), budget = readBudget(task.budget)
    const known = Object.values(observation.usage).filter(value => value !== null).length
    journal(task.budget, budget, (path, rows) => {
      if (!rows.some(row => row.kind === 'reserve' && row.attempt === attempt && row.taskId === task.taskId)
        || rows.some(row => row.kind === 'observed' && row.attempt === attempt)) fail('unknown or repeated observation')
      append(path, { kind:'observed',attempt,taskId:task.taskId,...observation,
        usageCompleteness:known === 0 ? 'unknown' : known === 4 && observation.streamStopped && observation.finalOutputUsage ? 'complete' : 'partial',cost:null })
    })
  })
}
