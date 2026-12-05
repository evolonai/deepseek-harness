/** Native Messages sends reserve durable group budgets before any fake fetch. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import * as Include from '@deepseek-ai/cordis-plugin-include'
import LlmRuntime, { type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import DeepSeekAuth from '@deepseek-ai/dsh-deepseek-auth'
import * as Messages from '@deepseek-ai/dsh-llm-deepseek-api-key'
import { profileComposition } from '../../../settings/settings/tests/profile-composition.ts'
import { initializeTaskBudget, registerTaskPolicy } from '../src/task-policy.ts'
import { reserveTaskAttempt, observeTaskUsage, finishTaskAttempt } from '../src/task-policy.ts'
import type { TaskPolicyReference, TaskUsageObservation } from '../src/types.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { adapter, chunks, options, sse, textEvents, sourceModuleLoader } from './helpers.ts'

vi.mock('node:fs',async (importOriginal)=>{
  const actual=await importOriginal<typeof import('node:fs')>()
  return { ...actual,fsyncSync:vi.fn(actual.fsyncSync) }
})

let root: string
const endpoint = 'https://budget.deepseek.invalid/anthropic/v1/messages'
const payload = (patch: object = {}) => JSON.stringify({ model:'deepseek-flash',thinking:{ type:'enabled' },output_config:{ effort:'high' },max_tokens:2048,messages:[],...patch })
function fixed(name: string, value: object): TaskPolicyReference {
  const file=join(root,name),bytes=JSON.stringify(value)+'\n';writeFileSync(file,bytes)
  return { file,sha256:createHash('sha256').update(bytes).digest('hex') }
}
function setup(overrides: object = {}, taskOverrides: object = {}) {
  const budget=fixed('budget.json',{ schemaVersion:'dsh-execution-budget-v1',executionId:'execution.test',stateDirectory:join(root,'state'),
    endpoint,model:'deepseek-flash',reasoningEffort:brandString<ReasoningEffortId>('high'),maxAttempts:50,
    maxOutputTokens:65_000,maxBodyBytes:128*1024,maxTotalBodyBytes:1024*1024,...overrides })
  const taskValue={ schemaVersion:'dsh-task-policy-v1',taskId:'diagnostic',identitySha256:'a'.repeat(64),budget,
    maxAttempts:10,maxOutputTokensPerRequest:2048,expiresAtUnixMs:Date.now()+600_000,allowedTools:['bash'],...taskOverrides }
  const task=fixed('task.json',taskValue);initializeTaskBudget(budget);registerTaskPolicy(task)
  return { budget,task,taskValue }
}
const rows=(): Record<string, unknown>[] =>readFileSync(join(root,'state/reservations.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line) as Record<string, unknown>)
const count=()=>rows().filter(row=>row.kind==='reserve').length
beforeEach(()=>{root=mkdtempSync(join(tmpdir(),'dsh-task-policy-'))})
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();rmSync(root,{ recursive:true,force:true })})

it('shares attempts across stages and never resets on a new Task identity',()=>{
  const { task,taskValue }=setup({ maxAttempts:11 })
  for(let i=0;i<10;i++)reserveTaskAttempt(task,endpoint,payload(),'diagnostic-session')
  expect(()=>reserveTaskAttempt(task,endpoint,payload(),'diagnostic-session')).toThrow('budget exhausted')
  const next=fixed('research.json',{ ...taskValue,taskId:'research',maxAttempts:50,maxOutputTokensPerRequest:4096 })
  expect(()=>reserveTaskAttempt(next,endpoint,payload(),'research-session')).toThrow('not registered')
  registerTaskPolicy(next);registerTaskPolicy(next)
  reserveTaskAttempt(next,endpoint,payload(),'research-session')
  expect(()=>reserveTaskAttempt(next,endpoint,payload(),'research-session')).toThrow('budget exhausted')
  expect(count()).toBe(11)
  expect(()=>{ initializeTaskBudget(taskValue.budget) }).toThrow('blocked')
})
it('reserves actual UTF-8 bytes and max_tokens before sending; exact bounds are accepted',()=>{
  const body=payload({ system:'中文' }),bytes=Buffer.byteLength(body)
  const { task }=setup({ maxBodyBytes:bytes,maxTotalBodyBytes:bytes,maxOutputTokens:2048 })
  reserveTaskAttempt(task,endpoint,body,'session')
  expect(rows().at(-1)).toMatchObject({ bodyBytes:bytes,outputTokens:2048 })
  expect(()=>reserveTaskAttempt(task,endpoint,body,'session')).toThrow('budget exhausted')
})
it.each([{ model:'other' },{ max_tokens:2049 },{ thinking:{ type:'disabled' } },{ output_config:{ effort:'low' } },{ tools:[{ name:'read' }] }])('rejects final body drift without consuming or sending %j',(patch)=>{
  const { task }=setup();expect(()=>reserveTaskAttempt(task,endpoint,payload(patch),'session')).toThrow();expect(count()).toBe(0)
})
it('rejects partial/corrupt/missing state, changed policy, replacement Session, and stale lock',()=>{
  const { task,budget }=setup();const originalTask=readFileSync(task.file);reserveTaskAttempt(task,endpoint,payload(),'session')
  expect(()=>reserveTaskAttempt(task,endpoint,payload(),'new-session')).toThrow('replacement Session')
  mkdirSync(join(root,'state.lock'));expect(()=>reserveTaskAttempt(task,endpoint,payload(),'session')).toThrow('blocked');rmSync(join(root,'state.lock'),{ recursive:true })
  const journal=join(root,'state/reservations.jsonl'),original=readFileSync(journal)
  writeFileSync(journal,original.subarray(0,-1));expect(()=>reserveTaskAttempt(task,endpoint,payload(),'session')).toThrow('partial')
  writeFileSync(journal,original);writeFileSync(task.file,'{}');expect(()=>reserveTaskAttempt(task,endpoint,payload(),'session')).toThrow('bytes changed')
  writeFileSync(task.file,originalTask);unlinkSync(journal);expect(()=>reserveTaskAttempt(task,endpoint,payload(),'session')).toThrow('state inventory changed');expect(()=>{ initializeTaskBudget(budget) }).toThrow()
})
it.each(['null','[]','{"model":"deepseek-flash","model":"other"}','{"n":1e999}'])('refuses invalid final serialized object %s',(body)=>{
  const { task }=setup();expect(()=>reserveTaskAttempt(task,endpoint,body,'session')).toThrow();expect(count()).toBe(0)
})
it('native adapter writes the reservation before each fetch, including compaction and retries after transport failure',async()=>{
  const { task }=setup({},{ maxAttempts:2 })
  const fetch=vi.fn(()=>{expect(count()).toBe(fetch.mock.calls.length);throw new Error('synthetic transport failure')})
  vi.stubGlobal('fetch',fetch)
  const llm=adapter({ baseURL:'https://budget.deepseek.invalid/anthropic',taskPolicy:task })
  const request=options({ model:'deepseek-flash',reasoningEffort:brandString<ReasoningEffortId>('high'),maxTokens:2048,sessionId:brandString<SessionId>('session') })
  await expect(chunks(llm.stream(request))).rejects.toThrow()
  await expect(chunks(llm.stream({ ...request,purpose:'compaction' }))).rejects.toThrow()
  await expect(chunks(llm.stream(request))).rejects.toMatchObject({ code:'TASK_POLICY' })
  expect(fetch).toHaveBeenCalledTimes(2);expect(count()).toBe(2)
  expect(rows().filter(row=>row.kind==='observed')).toHaveLength(2)
  expect(rows().at(-1)).toMatchObject({ usage:{ inputTokens:null,outputTokens:null },usageCompleteness:'unknown',cost:null })
})
it('native adapter refuses explicit model/max/effort overrides before fake network I/O',async()=>{
  const { task }=setup(),fetch=vi.fn();vi.stubGlobal('fetch',fetch)
  const llm=adapter({ baseURL:'https://budget.deepseek.invalid/anthropic',taskPolicy:task })
  for(const changed of [{ model:'other' },{ maxTokens:2049 },{ reasoningEffort:brandString<ReasoningEffortId>('low') }] as const) {
    await expect(chunks(llm.stream(options({ model:'deepseek-flash',reasoningEffort:brandString<ReasoningEffortId>('high'),maxTokens:2048,sessionId:brandString<SessionId>('session'),...changed })))) .rejects.toMatchObject({ code:'TASK_POLICY' })
  }
  expect(fetch).not.toHaveBeenCalled();expect(count()).toBe(0)
})
it('keeps upstream behavior with no Task policy and records successful sends without refunds',async()=>{
  const fetch=vi.fn((_input?:unknown,_init?:RequestInit)=>Promise.resolve(new Response(sse(textEvents),{ headers:{ 'content-type':'text/event-stream' } })));vi.stubGlobal('fetch',fetch)
  await chunks(adapter().stream(options()))
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({ redirect:'error' })
  const { task }=setup();const llm=adapter({ baseURL:'https://budget.deepseek.invalid/anthropic',taskPolicy:task })
  await chunks(llm.stream(options({ model:'deepseek-flash',reasoningEffort:brandString<ReasoningEffortId>('high'),maxTokens:2048,sessionId:brandString<SessionId>('session') })))
  expect(count()).toBe(1);expect(fetch).toHaveBeenCalledTimes(2)
  expect(fetch.mock.calls[1]?.[1]).toMatchObject({ redirect:'error' })
  expect(rows().at(-1)).toMatchObject({ kind:'observed',httpStatus:200,streamStopped:true,usage:{ inputTokens:12,outputTokens:5,cacheReadTokens:null,cacheWriteTokens:null },usageCompleteness:'partial',cost:null })
  reserveTaskAttempt(undefined,'ignored','not-json',undefined)
})

it.each([{ maxOutputTokens:2048 },{ maxTotalBodyBytes:Buffer.byteLength(payload()) },{ maxAttempts:1 }])('enforces each aggregate independently %j',(limit)=>{
  const { task }=setup(limit);reserveTaskAttempt(task,endpoint,payload(),'session')
  expect(()=>reserveTaskAttempt(task,endpoint,payload(),'session')).toThrow('budget exhausted');expect(count()).toBe(1)
})
it('rejects expiry, endpoint drift, oversized bodies and changed registered Task identities',()=>{
  const { task,taskValue }=setup({ maxBodyBytes:Buffer.byteLength(payload()) })
  expect(()=>reserveTaskAttempt(task,'https://other.invalid',payload(),'session')).toThrow('endpoint')
  expect(()=>reserveTaskAttempt(task,endpoint,payload({ system:'extra' }),'session')).toThrow('body byte limit')
  const changed=fixed('changed-task.json',{ ...taskValue,identitySha256:'b'.repeat(64) })
  expect(()=>{ registerTaskPolicy(changed) }).toThrow('identity changed');expect(count()).toBe(0)
})
it('does not refund an aborted native fetch',async()=>{
  const { task }=setup();const signal=new AbortController()
  vi.stubGlobal('fetch',vi.fn(()=>{signal.abort();throw new Error('aborted fake fetch')}))
  await expect(chunks(adapter({ baseURL:'https://budget.deepseek.invalid/anthropic',taskPolicy:task }).stream(options({ model:'deepseek-flash',reasoningEffort:brandString<ReasoningEffortId>('high'),maxTokens:2048,sessionId:brandString<SessionId>('session'),signal:signal.signal })))).rejects.toThrow()
  expect(count()).toBe(1)
})

it('loads the opt-in policy through a real Loader profile and blocks the second public request',async()=>{
  const { task }=setup({},{ maxAttempts:1 });vi.stubEnv('DSH_HOME',root);vi.stubEnv('DEEPSEEK_API_KEY','synthetic-key')
  const fetch=vi.fn((_input?:unknown,_init?:RequestInit)=>Promise.resolve(new Response(sse(textEvents),{ headers:{ 'content-type':'text/event-stream' } })));vi.stubGlobal('fetch',fetch)
  const ctx=new Context()
  try {
    ctx.baseUrl=pathToFileURL(root).href+'/'
    await ctx.plugin(Loader);ctx.loader.builtins.include=Include
    const modules=new Map<string,unknown>([['@deepseek-ai/dsh-llm',LlmRuntime],['@deepseek-ai/dsh-deepseek-auth',DeepSeekAuth],['@deepseek-ai/dsh-llm-deepseek-api-key',Messages]])
    for(const name of modules.keys()) {const folder=join(root,'node_modules',name);mkdirSync(folder,{ recursive:true });writeFileSync(join(folder,'package.json'),JSON.stringify({ name,version:'0.2.3-alpha.3',type:'module' }))}
    ctx.loader.internal=sourceModuleLoader(async (name)=>{if(!modules.has(name))throw new Error('unexpected test import');return modules.get(name)})
    writeFileSync(join(root,'cordis.yml'),JSON.stringify([
      { name:'@deepseek-ai/dsh-llm' }, { name:'@deepseek-ai/dsh-deepseek-auth' },
      { name:'@deepseek-ai/dsh-llm-deepseek-api-key',config:{ baseURL:'https://budget.deepseek.invalid/anthropic',taskPolicy:task,models:[{ id:'deepseek-flash',inputModalities:['text'] }],maxTokens:2048,reasoningEffort:brandString<ReasoningEffortId>('high'),retryPolicy:{ mode:'normal',maxRetries:0 } } },
    ]))
    await profileComposition(ctx,root,join(root,'cordis.yml'))
    const request=options({ model:'deepseek-flash',maxTokens:2048,reasoningEffort:brandString<ReasoningEffortId>('high'),sessionId:brandString<SessionId>('session') })
    await chunks(ctx.llm.stream(request))
    expect((await chunks(ctx.llm.stream(request))).at(-1)).toMatchObject({ type:'finish',reason:{ kind:'error',failure:{ code:'TASK_POLICY' } } })
    expect(fetch).toHaveBeenCalledTimes(1);expect(count()).toBe(1)
  } finally {await ctx.fiber.dispose()}
})

it('refuses an expired budget without any reservation',()=>{
  const { task }=setup({}, { expiresAtUnixMs:Date.now()-1 });expect(()=>reserveTaskAttempt(task,endpoint,payload(),'session')).toThrow('expiry');expect(count()).toBe(0)
})


it.each([false,true])('only labels raw usage complete with an explicit final output counter: %s',async(final)=>{
  const { task }=setup(),attempt=reserveTaskAttempt(task,endpoint,payload(),'session')
  const observation: TaskUsageObservation={ httpStatus:200,streamStopped:false,finalOutputUsage:false,
    usage:{ inputTokens:null,outputTokens:null,cacheReadTokens:null,cacheWriteTokens:null } }
  async function* events() {
    yield { type:'message_start',message:{ usage:{ input_tokens:12,output_tokens:0,cache_read_input_tokens:0,cache_creation_input_tokens:0 } } }
    if(final)yield { type:'message_delta',delta:{ stop_reason:'end_turn' },usage:{ output_tokens:5 } }
    yield { type:'message_stop' }
  }
  for await(const _event of observeTaskUsage(events(),observation)) { /* Preserve raw counters independently of translated defaults. */ }
  finishTaskAttempt(task,attempt,observation)
  expect(rows().at(-1)).toMatchObject({ usageCompleteness:final?'complete':'partial',cost:null,
    usage:{ inputTokens:12,outputTokens:final?5:0,cacheReadTokens:0,cacheWriteTokens:0 } })
})

function unlimitedSetup() {
  const old=setup({ maxAttempts:1,maxOutputTokens:2048,
    maxBodyBytes:Buffer.byteLength(payload()),maxTotalBodyBytes:Buffer.byteLength(payload()) })
  reserveTaskAttempt(old.task,endpoint,payload(),'old-session')
  finishTaskAttempt(old.task,1,{ httpStatus:200,streamStopped:true,finalOutputUsage:true,
    usage:{ inputTokens:1,outputTokens:1,cacheReadTokens:0,cacheWriteTokens:0 } })
  const oldPath=join(root,'state/reservations.jsonl'),original=readFileSync(oldPath)
  const lineage={ budget:old.budget,journal:{ file:oldPath,sha256:createHash('sha256').update(original).digest('hex') } }
  const budgetValue={ schemaVersion:'dsh-execution-budget-v1',executionId:'unlimited.test',stateDirectory:join(root,'unlimited'),endpoint,model:'deepseek-flash',reasoningEffort:'high',budgetMode:'unlimited',maxAttempts:null,maxOutputTokens:null,maxBodyBytes:null,maxTotalBodyBytes:null,lineage }
  const budget=fixed('unlimited-budget.json',budgetValue)
  const taskValue={ ...old.taskValue,taskId:'unlimited-task',budget,budgetMode:'unlimited',maxAttempts:null,maxOutputTokensPerRequest:8192 }
  const task=fixed('unlimited-task.json',taskValue)
  initializeTaskBudget(budget);registerTaskPolicy(task)
  return { budget,task,budgetValue,taskValue,oldPath,original }
}
it('explicit unlimited mode meters native sends beyond all old caps while retaining immutable finite lineage',async()=>{
  const { task,oldPath,original }=unlimitedSetup()
  const fetch=vi.fn(()=>Promise.resolve(new Response(sse(textEvents),{ headers:{ 'content-type':'text/event-stream' } })));vi.stubGlobal('fetch',fetch)
  const llm=adapter({ baseURL:'https://budget.deepseek.invalid/anthropic',taskPolicy:task })
  for(let i=0;i<2;i++)await chunks(llm.stream(options({ model:'deepseek-flash',reasoningEffort:brandString<ReasoningEffortId>('high'),maxTokens:8192,sessionId:brandString<SessionId>('new-session') })))
  for(let i=0;i<51;i++)reserveTaskAttempt(task,endpoint,payload({ max_tokens:8192,system:'x'.repeat(131073) }),'new-session')
  registerTaskPolicy(task)
  const journal=readFileSync(join(root,'unlimited/reservations.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line) as Record<string,unknown>)
  expect(journal.filter(row=>row.kind==='reserve')).toHaveLength(53)
  expect(journal.filter(row=>row.kind==='observed')).toHaveLength(2)
  expect(fetch).toHaveBeenCalledTimes(2);expect(readFileSync(oldPath)).toEqual(original)
  expect(()=>reserveTaskAttempt(task,endpoint,payload(),'replacement')).toThrow('replacement Session')
  expect(()=>reserveTaskAttempt(task,endpoint,payload({ max_tokens:8193 }),'new-session')).toThrow('output limit')
})
it('unlimited mode refuses changed or locked lineage and does not mutate the predecessor',()=>{
  const { task,oldPath,original }=unlimitedSetup()
  mkdirSync(join(root,'state.lock'));expect(()=>reserveTaskAttempt(task,endpoint,payload(),'new')).toThrow('lineage');rmSync(join(root,'state.lock'),{ recursive:true })
  writeFileSync(oldPath,Buffer.concat([original,Buffer.from('\n')]))
  expect(()=>reserveTaskAttempt(task,endpoint,payload(),'new')).toThrow('lineage journal changed')
})
it('unlimited mode retains expiry, tool and endpoint checks before network',()=>{
  const { task,taskValue }=unlimitedSetup()
  expect(()=>reserveTaskAttempt(task,endpoint+'changed',payload(),'new')).toThrow('endpoint')
  expect(()=>reserveTaskAttempt(task,endpoint,payload({ tools:[{ name:'other' }] }),'new')).toThrow('tool inventory')
  const expired=fixed('expired.json',{ ...taskValue,expiresAtUnixMs:1 })
  expect(()=>reserveTaskAttempt(expired,endpoint,payload(),'new')).toThrow('expiry')
})
it('rejects ambiguous modes, finite/unlimited mixing and fake numeric unlimited limits',()=>{
  const { budgetValue,taskValue }=unlimitedSetup()
  for(const patch of [{ budgetMode:'other' },{ maxAttempts:999999 },{ maxBodyBytes:131072 },{ lineage:null }]) {
    const budget=fixed('bad-budget.json',{ ...budgetValue,...patch,stateDirectory:join(root,'bad') })
    expect(()=>{ initializeTaskBudget(budget) }).toThrow()
  }
  const finiteTask=fixed('finite-mixed.json',{ ...taskValue,budgetMode:undefined,maxAttempts:50 })
  expect(()=>{ registerTaskPolicy(finiteTask) }).toThrow('modes differ')
})

it('loads explicit unlimited policy through the real Loader and keeps subsequent sends metered',async()=>{
  const { task }=unlimitedSetup();vi.stubEnv('DSH_HOME',root);vi.stubEnv('DEEPSEEK_API_KEY','synthetic-key')
  const fetch=vi.fn((_input?:unknown,_init?:RequestInit)=>Promise.resolve(new Response(sse(textEvents),{ headers:{ 'content-type':'text/event-stream' } })));vi.stubGlobal('fetch',fetch)
  const ctx=new Context()
  try {
    ctx.baseUrl=pathToFileURL(root).href+'/'
    await ctx.plugin(Loader);ctx.loader.builtins.include=Include
    const modules=new Map<string,unknown>([['@deepseek-ai/dsh-llm',LlmRuntime],['@deepseek-ai/dsh-deepseek-auth',DeepSeekAuth],['@deepseek-ai/dsh-llm-deepseek-api-key',Messages]])
    for(const name of modules.keys()) {const folder=join(root,'node_modules',name);mkdirSync(folder,{ recursive:true });writeFileSync(join(folder,'package.json'),JSON.stringify({ name,version:'0.2.3-alpha.3',type:'module' }))}
    ctx.loader.internal=sourceModuleLoader(async (name)=>{if(!modules.has(name))throw new Error('unexpected test import');return modules.get(name)})
    writeFileSync(join(root,'cordis.yml'),JSON.stringify([
      { name:'@deepseek-ai/dsh-llm' }, { name:'@deepseek-ai/dsh-deepseek-auth' },
      { name:'@deepseek-ai/dsh-llm-deepseek-api-key',config:{ baseURL:'https://budget.deepseek.invalid/anthropic',taskPolicy:task,models:[{ id:'deepseek-flash',inputModalities:['text'] }],maxTokens:2048,reasoningEffort:brandString<ReasoningEffortId>('high'),retryPolicy:{ mode:'normal',maxRetries:0 } } },
    ]))
    await profileComposition(ctx,root,join(root,'cordis.yml'))
    const request=options({ model:'deepseek-flash',maxTokens:2048,reasoningEffort:brandString<ReasoningEffortId>('high'),sessionId:brandString<SessionId>('session') })
    await chunks(ctx.llm.stream(request))
    await chunks(ctx.llm.stream(request))
    expect(fetch).toHaveBeenCalledTimes(2);expect(readFileSync(join(root,'unlimited/reservations.jsonl'),'utf8').split('\n').filter(line=>line.includes('\"kind\":\"reserve\"'))).toHaveLength(2)
  } finally {await ctx.fiber.dispose()}
})

it('rejects a finite lineage with an unobserved reservation before initializing new state',()=>{
  const { budgetValue,oldPath,original }=unlimitedSetup()
  const lines=original.toString('utf8').trim().split('\n');lines.pop()
  writeFileSync(oldPath,lines.join('\n')+'\n')
  const lineage={ ...budgetValue.lineage,journal:{ file:oldPath,sha256:createHash('sha256').update(readFileSync(oldPath)).digest('hex') } }
  const budget=fixed('pending.json',{ ...budgetValue,stateDirectory:join(root,'pending'),lineage })
  expect(()=>{ initializeTaskBudget(budget) }).toThrow('unobserved reservations')
})

it('recovers initialization durability only after parent fsync succeeds at every public journal entry',async()=>{
  const { budget,task,budgetValue }=unlimitedSetup()
  const state=budgetValue.stateDirectory
  rmSync(state,{ recursive:true })
  const parent=fs.statSync(root),realSync=(await vi.importActual<typeof import('node:fs')>('node:fs')).fsyncSync
  let failParent=true
  const synced:string[]=[]
  const sync=vi.mocked(fs.fsyncSync).mockImplementation((fd)=>{
    const stat=fs.fstatSync(fd)
    const isParent=stat.dev===parent.dev&&stat.ino===parent.ino
    const directory=fs.statSync(state)
    synced.push(isParent?'parent':stat.dev===directory.dev&&stat.ino===directory.ino?'state':'file')
    if(isParent&&failParent)throw new Error('synthetic parent durability failure')
    realSync(fd)
  })
  try {
    expect(()=>{ initializeTaskBudget(budget) }).toThrow('blocked')
    const original=readFileSync(join(state,'reservations.jsonl'))
    expect(()=>{ registerTaskPolicy(task) }).toThrow('blocked')
    expect(()=>reserveTaskAttempt(task,endpoint,payload(),'new-session')).toThrow('blocked')
    expect(readFileSync(join(state,'reservations.jsonl'))).toEqual(original)
    failParent=false;synced.length=0;registerTaskPolicy(task)
    expect(synced.slice(0,2)).toEqual(['state','parent'])
    const registered=readFileSync(join(state,'reservations.jsonl'))
    failParent=true
    expect(()=>reserveTaskAttempt(task,endpoint,payload(),'new-session')).toThrow('blocked')
    expect(readFileSync(join(state,'reservations.jsonl'))).toEqual(registered)
    failParent=false;synced.length=0
    expect(reserveTaskAttempt(task,endpoint,payload(),'new-session')).toBe(1)
    expect(synced.slice(0,2)).toEqual(['state','parent'])
  } finally {sync.mockImplementation(realSync)}
})
