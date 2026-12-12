import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'

function setupStartHarness(folder, { sessionId = 'main-session', spawnAvailable = true, subagentResult } = {}) {
  const routes = []
  const listeners = new Map()
  const activeGoals = new Map()
  const prompts = []
  const registeredTools = []
  let created = 0
  let goalSequence = 0
  let sessionSequence = 0
  const session = {
    id: sessionId, header: { cwd: folder },
    get seq() { return sessionSequence },
    deriveEventMessage: event => event.data.message,
  }
  const agent = { id: sessionId, session, status: 'idle' }
  const ctx = {
    agents: { get: id => id === sessionId ? agent : undefined },
    goals: {
      get: value => activeGoals.get(value.id),
      create(value, request) {
        const goal = { id: `goal-${++goalSequence}`, phase: 'active', objective: request.objective }
        activeGoals.set(value.id, goal)
        return { id: goal.id }
      },
    },
    workspaceRegistry: { get: id => id === 'workspace' ? { path: folder } : undefined },
    subagents: {
      getProvider: name => name === 'spawn' && spawnAvailable ? { name } : undefined,
      async startActivation(spec) { prompts.push(spec); return { childId: 'child-1', result: subagentResult ?? Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'child result' }] }) } },
    },
    tools: { register(tool) { registeredTools.push(tool); return () => {} } },
    sessionController: {
      async create() { created++; return { sessionId } },
      async prompt(value, signal) { signal.throwIfAborted(); prompts.push(value); return { accepted: true } },
    },
    on(event, listener) { listeners.set(event, listener); return () => listeners.delete(event) },
    effect(register) { register() },
    connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
  }
  apply(ctx)
  return {
    routes,
    prompts,
    registeredTools,
    get created() { return created },
    emitSessionEvent(type, data) {
      if (type === 'turn/start') agent.status = 'running'
      const event = { type, seq: sessionSequence++, data }
      listeners.get('session/event')?.(session, event)
      if (type === 'turn/end') agent.status = 'idle'
    },
    emitGoal(operation, goalId, phase = 'complete') {
      activeGoals.set(sessionId, { id: goalId, phase })
      listeners.get('goal/changed')?.({ agent, change: { ref: { id: goalId }, operation, goal: { id: goalId, phase } } })
    },
  }
}

function runnableTopology(statePath, nodes, sessionId = 'main-session') {
  return {
    schemaVersion: 1, topologyId: `top-${path.basename(statePath)}`, name: 'Spec 执行测试', statePath,
    sessionId, workspaceId: 'workspace', workspacePath: path.dirname(statePath),
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), phase: 'draft', nodes,
  }
}

async function readUntilRecord(filePath, predicate) {
  let last
  for (let attempt = 0; attempt < 100; attempt++) {
    const record = JSON.parse(await readFile(filePath, 'utf8'))
    last = record
    if (predicate(record)) return record
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`运行状态没有达到预期记录：${JSON.stringify(last)}`)
}

test('registers the orchestration HTTP routes and disposes them with the plugin', async () => {
  const routes = []
  const disposers = []
  const ctx = {
    agents: { get() { return undefined } },
    subagents: { getProvider() { return undefined }, async startActivation() { throw new Error('not used') } },
    tools: { register() { return () => {} } },
    sessionController: { async create() { return { sessionId: 'new-main' } }, async prompt() { return { accepted: true } } },
    on() { return () => {} },
    effect(register) { disposers.push(register()) },
    connection: { fetch: { register(value) { routes.push(value); return () => { value.disposed = true } } } },
  }
  apply(ctx)
  assert.deepEqual(routes.map(route => route.path), [
    '/api/dsh-orchestrator/position', '/api/dsh-orchestrator/topology', '/api/dsh-orchestrator/retry-node',
    '/api/dsh-orchestrator/start', '/api/dsh-orchestrator/templates',
    '/api/dsh-orchestrator/status', '/api/dsh-orchestrator/runs', '/api/dsh-orchestrator/approval',
  ])
  const route = routes.find(value => value.path.endsWith('/status'))
  assert.deepEqual(route.methods, ['GET'])
  const response = await route.fetch(new Request('http://localhost/api/dsh-orchestrator/status'))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { service: 'dsh-task-orchestrator', status: 'ready', stage: 'topology-workbench', provider: 'sessionController' })
  for (const dispose of disposers) dispose()
  assert.ok(routes.every(route => route.disposed), 'all routes must be removed when the plugin unloads')
})

test('native lm-spec tool starts a DSH child with the exact supplied prompt and returns its result', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'dsh-native-subagent-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const harness = setupStartHarness(folder)
  const tool = harness.registeredTools.find(item => item.name === 'lm_spec_start_subagent')
  assert.ok(tool, 'plugin registers the native subagent tool')
  const response = await tool.execute({ prompt: 'TASK + SKILL BODY', label: '实现任务' }, { agent: { id: 'main-session' }, signal: new AbortController().signal })
  assert.equal(harness.prompts[0].provider, 'spawn')
  assert.equal(harness.prompts[0].prompt[0].text, 'TASK + SKILL BODY')
  assert.equal(harness.prompts[0].parent.id, 'main-session')
  assert.equal(response.childId, 'child-1')
  assert.equal(response.output[0].text, 'child result')
})

test('native lm-spec task dispatch returns immediately and exposes the parent-child session lifecycle', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'dsh-native-task-status-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  let finish
  const childPromise = new Promise(resolve => { finish = resolve })
  const harness = setupStartHarness(folder, { subagentResult: childPromise })
  const startTool = harness.registeredTools.find(item => item.name === 'lm_spec_start_subagent')
  const statusTool = harness.registeredTools.find(item => item.name === 'lm_spec_subagent_status')
  assert.ok(statusTool, 'plugin registers a parent-facing child status tool')
  const response = await Promise.race([
    startTool.execute({ prompt: 'TASK', taskId: 'task-0001', designId: 'demo-design', runId: 'run-1' }, { agent: { id: 'main-session' }, signal: new AbortController().signal }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('start tool blocked while child is running')), 100)),
  ])
  assert.equal(response.status, 'running')
  assert.equal(response.childId, 'child-1')
  assert.equal(response.designId, 'demo-design')
  const running = await statusTool.execute({ childId: 'child-1' })
  assert.equal(running.status, 'running')
  assert.equal(running.taskId, 'task-0001')
  finish({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
  await new Promise(resolve => setTimeout(resolve, 0))
  const completed = await statusTool.execute({ childId: 'child-1' })
  assert.equal(completed.status, 'completed')
  assert.equal(completed.output[0].text, 'done')
  const notification = harness.prompts.find(item => item?.mode === 'queue' && item.sessionId === 'main-session')
  assert.ok(notification, 'the host queues a completion notification to the originating main session')
  assert.match(notification.content[0].text, /task-0001/)
  assert.match(notification.content[0].text, /completed/)
})

test('native lm-spec node dispatch returns immediately and notifies the main session on completion', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'dsh-native-node-status-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  let finish
  const childPromise = new Promise(resolve => { finish = resolve })
  const harness = setupStartHarness(folder, { subagentResult: childPromise })
  const startTool = harness.registeredTools.find(item => item.name === 'lm_spec_start_subagent')
  const statusTool = harness.registeredTools.find(item => item.name === 'lm_spec_subagent_status')
  const response = await Promise.race([
    startTool.execute({ prompt: 'NODE INPUT CARD', nodeId: 'p2-design', designId: 'demo-design' }, { agent: { id: 'main-session' }, signal: new AbortController().signal }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('node dispatch blocked while child is running')), 100)),
  ])
  assert.equal(response.status, 'running')
  assert.equal(response.nodeId, 'p2-design')
  finish({ stopReason: 'completed', output: [{ type: 'text', text: 'design done' }] })
  await new Promise(resolve => setTimeout(resolve, 0))
  const completed = await statusTool.execute({ childId: 'child-1' })
  assert.equal(completed.nodeId, 'p2-design')
  const notification = harness.prompts.find(item => item?.mode === 'queue' && item.sessionId === 'main-session')
  assert.ok(notification, 'the host queues a node completion notification to the originating main session')
  assert.match(notification.content[0].text, /node=p2-design/)
})

test('deletes draft topology JSON and rejects non-draft topology deletion', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'dsh-topology-delete-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const routes = []
  const ctx = {
    agents: { get() { return undefined } },
    subagents: { getProvider() { return undefined }, async startActivation() { throw new Error('not used') } },
    tools: { register() { return () => {} } },
    sessionController: { async create() { return { sessionId: 'new-main' } }, async prompt() { return { accepted: true } } },
    on() { return () => {} },
    effect(register) { register() },
    connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
  }
  apply(ctx)
  const route = routes.find(value => value.path.endsWith('/topology'))
  const statePath = path.join(folder, 'draft.json')
  const topology = { schemaVersion: 1, topologyId: 'draft-1', name: 'Draft', statePath, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), phase: 'draft', nodes: [{ id: 'step-1', name: 'Main', type: 'main', description: '', dependencies: [], executionSession: 'root', status: 'pending' }] }
  await route.fetch(new Request('http://localhost/api/dsh-orchestrator/topology', { method: 'POST', body: JSON.stringify(topology) }))
  const deleted = await route.fetch(new Request(`http://localhost/api/dsh-orchestrator/topology?path=${encodeURIComponent(statePath)}`, { method: 'DELETE' }))
  assert.equal(deleted.status, 200)
  await assert.rejects(readFile(statePath), { code: 'ENOENT' })
  topology.phase = 'completed'
  await route.fetch(new Request('http://localhost/api/dsh-orchestrator/topology', { method: 'POST', body: JSON.stringify(topology) }))
  const rejected = await route.fetch(new Request(`http://localhost/api/dsh-orchestrator/topology?path=${encodeURIComponent(statePath)}`, { method: 'DELETE' }))
  assert.equal(rejected.status, 400)
})

test('creates and binds a DSH main session before submitting the topology goal', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'dsh-topology-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const harness = setupStartHarness(folder, { sessionId: 'new-main', spawnAvailable: false })
  const { routes } = harness
  const topologyRoute = routes.find(value => value.path.endsWith('/topology'))
  const startRoute = routes.find(value => value.path.endsWith('/start'))
  const statePath = path.join(folder, 'topology.json')
  const topology = runnableTopology(statePath, [{ id: 'step-1', name: '需求分析', type: 'main', description: '分析需求', dependencies: [], executionSession: 'root', status: 'pending' }], 'new-main')
  const saved = await topologyRoute.fetch(new Request('http://localhost/api/dsh-orchestrator/topology', { method: 'POST', body: JSON.stringify(topology) }))
  assert.equal(saved.status, 200)
  const response = await startRoute.fetch(new Request('http://localhost/api/dsh-orchestrator/start', { method: 'POST', body: JSON.stringify({ statePath, goal: '完成页面需求' }) }))
  assert.equal(response.status, 202)
  assert.equal(harness.created, 0)
  assert.equal(harness.prompts[0].sessionId, 'new-main')
  assert.match(harness.prompts[0].content[0].text, /完成页面需求/)
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).sessionId, 'new-main')
})

test('treats a legacy node without an execution spec as requiring a run-time choice', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'dsh-topology-legacy-spec-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const { routes } = setupStartHarness(folder)
  const topologyRoute = routes.find(value => value.path.endsWith('/topology'))
  const startRoute = routes.find(value => value.path.endsWith('/start'))
  const statePath = path.join(folder, 'legacy.json')
  const topology = runnableTopology(statePath, [
    { id: 'root', name: '主会话', type: 'main', description: '执行任务', dependencies: [], executionSession: 'root', status: 'pending' },
    { id: 'legacy-node', name: '旧节点', type: 'subagent', description: '处理步骤', dependencies: ['root'], executionSession: 'root', status: 'pending' },
  ])
  await topologyRoute.fetch(new Request('http://localhost/api/dsh-orchestrator/topology', { method: 'POST', body: JSON.stringify(topology) }))

  const response = await startRoute.fetch(new Request('http://localhost/api/dsh-orchestrator/start', { method: 'POST', body: JSON.stringify({ statePath, goal: '完成任务' }) }))
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /需要在启动前选择/)
})

test('starts an inline-only topology without requiring the DSH spawn provider', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'dsh-topology-inline-only-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const { routes } = setupStartHarness(folder, { spawnAvailable: false })
  const topologyRoute = routes.find(value => value.path.endsWith('/topology'))
  const startRoute = routes.find(value => value.path.endsWith('/start'))
  const statePath = path.join(folder, 'inline.json')
  const topology = runnableTopology(statePath, [
    { id: 'root', name: '主会话', type: 'main', description: '执行任务', dependencies: [], executionSession: 'root', status: 'pending' },
    { id: 'inline-node', name: '当前会话步骤', type: 'subagent', description: '继续处理', dependencies: ['root'], executionSession: 'root', status: 'pending', spec: { goal: '继续处理', executionMode: { options: ['inline'], default: 'inline' } } },
  ])
  await topologyRoute.fetch(new Request('http://localhost/api/dsh-orchestrator/topology', { method: 'POST', body: JSON.stringify(topology) }))

  const response = await startRoute.fetch(new Request('http://localhost/api/dsh-orchestrator/start', { method: 'POST', body: JSON.stringify({ statePath, goal: '完成任务' }) }))
  assert.equal(response.status, 202)
})

test('waits for the DSH turn to end and stores its actual assistant result before dispatching the next inline node', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'dsh-topology-inline-result-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const harness = setupStartHarness(folder, { spawnAvailable: false })
  const topologyRoute = harness.routes.find(value => value.path.endsWith('/topology'))
  const startRoute = harness.routes.find(value => value.path.endsWith('/start'))
  const statePath = path.join(folder, 'inline-result.json')
  const topology = runnableTopology(statePath, [
    { id: 'root', name: '主会话', type: 'main', description: '完成总体目标', dependencies: [], executionSession: 'root', status: 'pending' },
    { id: 'inline-node', name: '当前会话步骤', type: 'subagent', description: '继续处理', dependencies: ['root'], executionSession: 'root', status: 'pending', spec: { goal: '继续处理并总结结果', executionMode: { options: ['inline'], default: 'inline' } } },
  ])
  await topologyRoute.fetch(new Request('http://localhost/api/dsh-orchestrator/topology', { method: 'POST', body: JSON.stringify(topology) }))
  const response = await startRoute.fetch(new Request('http://localhost/api/dsh-orchestrator/start', { method: 'POST', body: JSON.stringify({ statePath, goal: '完成任务' }) }))
  assert.equal(response.status, 202)

  let record = JSON.parse(await readFile(statePath, 'utf8'))
  const rootGoalId = record.nodes.find(node => node.id === 'root').goalId
  harness.emitSessionEvent('turn/start', { turn: 1 })
  harness.emitSessionEvent('user/message', { content: [{ type: 'text', text: harness.prompts[0].content[0].text }] })
  harness.emitSessionEvent('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '第一轮分析结果' }] } })
  harness.emitSessionEvent('turn/end', { turn: 1, reason: 'completed' })
  harness.emitSessionEvent('turn/start', { turn: 2 })
  harness.emitSessionEvent('user/message', { source: { kind: 'goal', goalId: rootGoalId, revision: 1, round: 1 }, content: [{ type: 'text', text: '继续完成总体目标' }] })
  harness.emitSessionEvent('assistant/message', { turn: 2, message: { content: [{ type: 'text', text: '总体目标已经完成' }] } })
  harness.emitGoal('complete', rootGoalId)
  record = await readUntilRecord(statePath, value => {
    const root = value.nodes.find(node => node.id === 'root')
    return root.status === 'succeeded' || root.completionPending === true
  })
  assert.equal(record.nodes.find(node => node.id === 'root').status, 'running')
  assert.equal(harness.prompts.length, 1, 'the next inline node must wait until the owning DSH turn ends')

  harness.emitSessionEvent('turn/end', { turn: 2, reason: 'completed' })
  record = await readUntilRecord(statePath, value => value.nodes.find(node => node.id === 'inline-node').status === 'running')
  assert.equal(harness.prompts.length, 2)
  const inlineGoalId = record.nodes.find(node => node.id === 'inline-node').goalId
  harness.emitSessionEvent('turn/start', { turn: 3 })
  harness.emitSessionEvent('user/message', { content: [{ type: 'text', text: harness.prompts[1].content[0].text }] })
  harness.emitSessionEvent('assistant/message', { turn: 3, message: { content: [{ type: 'text', text: '当前会话真实输出摘要' }] } })
  harness.emitGoal('complete', inlineGoalId)
  record = await readUntilRecord(statePath, value => {
    const node = value.nodes.find(item => item.id === 'inline-node')
    return node.status === 'succeeded' || node.completionPending === true
  })
  assert.equal(record.nodes.find(node => node.id === 'inline-node').status, 'running')

  harness.emitSessionEvent('turn/end', { turn: 3, reason: 'completed' })
  record = await readUntilRecord(statePath, value => value.phase === 'completed')
  assert.equal(record.nodes.find(node => node.id === 'inline-node').result, '当前会话真实输出摘要')
  assert.equal(record.nodes.find(node => node.id === 'inline-node').completionPending, undefined)
})

test('does not retry an inline node that still owns a blocked DSH Goal', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'dsh-topology-inline-blocked-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const harness = setupStartHarness(folder, { spawnAvailable: false })
  const topologyRoute = harness.routes.find(value => value.path.endsWith('/topology'))
  const startRoute = harness.routes.find(value => value.path.endsWith('/start'))
  const retryRoute = harness.routes.find(value => value.path.endsWith('/retry-node'))
  const statePath = path.join(folder, 'inline-blocked.json')
  const topology = runnableTopology(statePath, [
    { id: 'root', name: '主会话', type: 'main', description: '完成总体目标', dependencies: [], executionSession: 'root', status: 'pending' },
    { id: 'inline-node', name: '当前会话步骤', type: 'subagent', description: '继续处理', dependencies: ['root'], executionSession: 'root', status: 'pending', spec: { goal: '继续处理', executionMode: { options: ['inline'], default: 'inline' } } },
  ])
  await topologyRoute.fetch(new Request('http://localhost/api/dsh-orchestrator/topology', { method: 'POST', body: JSON.stringify(topology) }))
  const response = await startRoute.fetch(new Request('http://localhost/api/dsh-orchestrator/start', { method: 'POST', body: JSON.stringify({ statePath, goal: '完成任务' }) }))
  assert.equal(response.status, 202)

  let record = JSON.parse(await readFile(statePath, 'utf8'))
  const rootGoalId = record.nodes.find(node => node.id === 'root').goalId
  harness.emitSessionEvent('turn/start', { turn: 1 })
  harness.emitSessionEvent('user/message', { content: [{ type: 'text', text: harness.prompts[0].content[0].text }] })
  harness.emitGoal('complete', rootGoalId)
  harness.emitSessionEvent('turn/end', { turn: 1, reason: 'completed' })
  record = await readUntilRecord(statePath, value => value.nodes.find(node => node.id === 'inline-node').status === 'running')

  const inlineGoalId = record.nodes.find(node => node.id === 'inline-node').goalId
  harness.emitGoal('block', inlineGoalId, 'blocked')
  const retry = await retryRoute.fetch(new Request('http://localhost/api/dsh-orchestrator/retry-node', {
    method: 'POST', body: JSON.stringify({ statePath, nodeId: 'inline-node' }),
  }))
  assert.equal(retry.status, 400)
  assert.match((await retry.json()).error, /完成该 Goal 后会自动继续/)
  await new Promise(resolve => setTimeout(resolve, 50))
  record = JSON.parse(await readFile(statePath, 'utf8'))
  assert.equal(record.nodes.find(node => node.id === 'inline-node').status, 'blocked')
})
