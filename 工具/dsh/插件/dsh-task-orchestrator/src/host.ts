import { TaskOrchestrator } from './orchestrator.js'
import type { ApprovalInput, OrchestratorContext, StartRunInput } from './orchestrator.js'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { rm } from 'node:fs/promises'
import { readTopology, validateStatePath, writeTopology } from './topology-store.js'
import type { ExecutionMode, TopologySession } from './topology-store.js'
import { listFixedTemplates, readCustomTemplates, saveCustomTemplate } from './template-store.js'

export const name = 'dsh-task-orchestrator'
export const inject = ['connection', 'agents', 'subagents', 'sessionController', 'goals', 'workspaceRegistry']

type HostContext = OrchestratorContext & {
  goals: { create: (agent: any, request: { objective: string }) => { id: string }; get: (agent: any) => any }
  workspaceRegistry: { get: (id: string) => { path: string } | undefined }
  on: (event: string, listener: (...payload: any[]) => void) => () => void
  sessionController: {
    create: (request: { sessionId?: string; workspaceId?: string }) => Promise<{ sessionId: string }>
    prompt: (request: { requestId: string; sessionId: string; mode: 'queue'; content: { type: 'text'; text: string }[] }, signal: AbortSignal) => Promise<unknown>
  }
  effect: (register: () => () => void) => void
  connection: {
    fetch: {
      register: (route: {
        path: string
        methods: string[]
        requestBody: 'buffered'
        fetch: (request: Request) => Promise<Response>
      }) => () => void
    }
  }
}

const API = '/api/dsh-orchestrator'

type InlineCapture = { promptText: string; turn?: number; started: boolean; messages: string[]; goalCompleted: boolean }
type ActiveRun = {
  topology: TopologySession; rootGoalId: string; runId: string; working: boolean; dirty: boolean
  inlineCaptures: Map<string, InlineCapture>; sessionTurns: Map<string, number>
}

function textContent(value: any): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(textContent).join('')
  if (!value || typeof value !== 'object') return ''
  if (value.type === 'text' && typeof value.text === 'string') return value.text
  if (value.content !== undefined) return textContent(value.content)
  return ''
}

function eventMessageText(session: any, event: any): string {
  const message = event.type === 'assistant/message'
    ? session?.deriveEventMessage?.(event) ?? event.data?.message
    : event.data?.message ?? event.data
  return textContent(message?.content ?? message)
}

function nodeSessionId(node: any, topology: TopologySession): string | undefined {
  return node.type === 'main' ? topology.sessionId : node.sessionId
}

function jsonError(error: unknown, status = 400): Response {
  const message = error instanceof Error ? error.message : String(error)
  return Response.json({ error: message }, { status, headers: { 'cache-control': 'no-store' } })
}

async function readBody<T>(request: Request): Promise<T> {
  const text = await request.text()
  if (text.length > 128_000) throw new Error('请求内容不能超过 128 KB')
  try { return JSON.parse(text) as T } catch { throw new Error('请求正文必须是有效 JSON') }
}

export function apply(ctx: HostContext): void {
  const orchestrator = new TaskOrchestrator(ctx)
  const active = new Map<string, ActiveRun>()
  const outputSchema = { type: 'object', properties: { status: { type: 'string', enum: ['succeeded', 'blocked', 'failed'] }, summary: { type: 'string' }, reason: { type: 'string' } }, required: ['status', 'summary', 'reason'], additionalProperties: false }
  const writes = new Map<string, Promise<void>>()
  const save = (topology: TopologySession) => {
    const snapshot = structuredClone(topology)
    const previous = writes.get(topology.statePath) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(() => writeTopology(snapshot))
    writes.set(topology.statePath, next)
    return next
  }
  function validate(topology: TopologySession): void {
    if (!topology.nodes.length || topology.nodes[0].type !== 'main' || topology.nodes.filter(n => n.type === 'main').length !== 1) throw new Error('流程需要唯一的主会话首节点')
    if (topology.nodes[0].dependencies.length) throw new Error('主会话首节点不能设置前置依赖')
    if (topology.nodes.some(node => Array.isArray(node.hooks) && node.hooks.length)) throw new Error('Hook 已配置，但事件触发与动作执行尚未接入；请先移除 Hook 再启动')
    if (topology.nodes.some(n => n.type !== 'main' && n.type !== 'subagent')) throw new Error('当前调度器仅支持主会话和子代理节点；人工确认与自定义节点尚未接入')
    for (const node of topology.nodes) {
      const options = node.spec?.executionMode?.options
      const defaultMode = node.spec?.executionMode?.default
      if (options && (!Array.isArray(options) || options.some(mode => !['inline', 'agent'].includes(mode)) || !options.length)) throw new Error(`节点“${node.name}”的 spec.executionMode.options 无效`)
      if (defaultMode && !['ask', 'inline', 'agent'].includes(defaultMode)) throw new Error(`节点“${node.name}”的 spec.executionMode.default 无效`)
      if (defaultMode && defaultMode !== 'ask' && options && !options.includes(defaultMode)) throw new Error(`节点“${node.name}”的 spec 默认运行方式不在可选范围内`)
    }
    const ids = new Set(topology.nodes.map(n => n.id))
    if (ids.size !== topology.nodes.length) throw new Error('节点 ID 重复')
    const visit = (id: string, stack: Set<string>, seen: Set<string>): void => {
      if (stack.has(id)) throw new Error('前置依赖存在循环')
      if (seen.has(id)) return
      const node = topology.nodes.find(n => n.id === id)
      if (!node) throw new Error(`前置依赖节点不存在：${id}`)
      stack.add(id)
      for (const dep of node.dependencies) visit(dep, stack, seen)
      stack.delete(id); seen.add(id)
    }
    for (const node of topology.nodes) visit(node.id, new Set(), new Set())
  }
  async function notifyParent(run: { topology: TopologySession }, node: any, state: '失败' | '受阻', reason: string): Promise<void> {
    if (node.type === 'main' || !run.topology.sessionId) return
    try {
      const instruction = state === '受阻'
        ? node.executionMode === 'inline' && node.goalId
          ? '请在该节点的执行会话中处理当前 Goal；Goal 完成并结束当前 turn 后，中控会自动推进。'
          : '解除外部阻塞后，请在拓扑画布点击重试节点。'
        : '请保留失败状态，向用户说明原因并等待用户决定如何处理。'
      await ctx.sessionController.prompt({ requestId: randomUUID(), sessionId: run.topology.sessionId, mode: 'queue', content: [{ type: 'text', text: `拓扑节点“${node.name}”${state}：${reason}\n后续依赖节点已停止推进。${instruction}` }] }, new AbortController().signal)
      delete run.topology.notificationError
    } catch (error) {
      run.topology.notificationError = error instanceof Error ? error.message : String(error)
    }
    await save(run.topology)
  }
  async function fail(run: { topology: TopologySession }, node: any, error: unknown): Promise<void> {
    node.status = 'failed'; node.diagnostic = error instanceof Error ? error.message : String(error)
    node.updatedAt = new Date().toISOString(); run.topology.phase = 'failed'; run.topology.lastError = node.diagnostic
    await save(run.topology)
    active.delete(run.topology.statePath)
    await notifyParent(run, node, '失败', node.diagnostic)
  }
  async function blocked(run: { topology: TopologySession }, node: any, reason: string): Promise<void> {
    node.status = 'blocked'; node.diagnostic = reason; node.updatedAt = new Date().toISOString()
    run.topology.phase = 'blocked'; run.topology.lastError = reason
    await save(run.topology)
    await notifyParent(run, node, '受阻', reason)
  }
  async function completeInline(run: ActiveRun, node: any): Promise<void> {
    if (!['running', 'blocked'].includes(node.status)) return
    const capture = run.inlineCaptures.get(node.id)
    const result = capture?.messages.join('\n').trim()
    node.status = 'succeeded'
    if (result) node.result = result
    else delete node.result
    delete node.completionPending
    node.updatedAt = new Date().toISOString()
    if (run.topology.phase === 'blocked' && !run.topology.nodes.some(item => item.status === 'blocked')) {
      run.topology.phase = 'running'; delete run.topology.lastError
    }
    await save(run.topology)
    await dispatch(run)
  }
  async function dispatch(run: ActiveRun): Promise<void> {
    if (run.working) { run.dirty = true; return }
    run.working = true
    try {
      do {
        run.dirty = false
        const topology = run.topology
        if (topology.phase !== 'running') break
        const ready = topology.nodes.filter(node => node.type === 'subagent' && node.status === 'pending' && node.dependencies.every(id => topology.nodes.find(n => n.id === id)?.status === 'succeeded'))
        const inlineSessions = new Set(topology.nodes.filter(node => node.status === 'running' && node.executionMode === 'inline' && node.sessionId).map(node => node.sessionId!))
        for (const node of ready) {
          if (topology.phase !== 'running') break
          const ownerId = !node.executionSession || node.executionSession === 'root' ? topology.sessionId : (() => {
            const ref = node.executionSession === 'parent' ? node.dependencies[0] : node.executionSession.replace(/^node:/, '')
            const owner = topology.nodes.find(n => n.id === ref)
            return owner?.type === 'main' ? topology.sessionId : owner?.sessionId
          })()
          const mode = node.executionMode || node.spec?.executionMode?.default
          if (mode === 'inline') {
            if (!ownerId || inlineSessions.has(ownerId)) continue
            const agent = ctx.agents.get(ownerId)
            if (!agent) { await fail(run, node, '所选执行会话不可用，无法在当前会话中执行'); break }
            const existingGoal = ctx.goals.get(agent)
            if (existingGoal && existingGoal.phase !== 'complete') { await blocked(run, node, `执行会话仍有未完成 Goal（${existingGoal.phase}），请先处理后重试`); break }
            const objective = node.spec?.goal?.trim() || node.description.trim() || node.name
            const goalView = ctx.goals.create(agent, { objective })
            const input = node.dependencies.map(id => topology.nodes.find(n => n.id === id)).filter(Boolean).map(n => `${n!.name}：${n!.result || n!.description}`).join('\n')
            const promptText = `流程总目标：${topology.goal || topology.name}\n\n当前节点：${node.name}\n当前节点目标：${objective}\n\n前置节点结果：\n${input || '无'}\n\n请只完成当前节点目标，并在真实完成后将当前 Goal 标记为 complete；如果受阻或失败，请如实更新 Goal 状态并说明原因。`
            run.inlineCaptures.set(node.id, { promptText, started: false, messages: [], goalCompleted: false })
            node.status = 'running'; node.sessionId = ownerId; node.parentSessionId = ownerId; node.goalId = goalView.id; delete node.completionPending; node.updatedAt = new Date().toISOString()
            inlineSessions.add(ownerId)
            await save(topology)
            void ctx.sessionController.prompt({
              requestId: randomUUID(), sessionId: ownerId, mode: 'queue',
              content: [{ type: 'text', text: promptText }],
            }, new AbortController().signal).catch(async error => {
              if (node.status === 'running') await fail(run, node, error)
            })
            continue
          }
          if (mode !== 'agent') { await blocked(run, node, '节点尚未获得有效运行方式，请重新选择并启动'); break }
          const parent = ownerId && ctx.agents.get(ownerId)
          if (!parent) { await fail(run, node, '执行会话不可用或已结束，无法启动子代理'); break }
          node.status = 'running'; node.updatedAt = new Date().toISOString()
          await save(topology)
          try {
            const input = node.dependencies.map(id => topology.nodes.find(n => n.id === id)).filter(Boolean).map(n => `${n!.name}：${n!.result || n!.description}`).join('\n')
            const child = await ctx.subagents.startActivation({ provider: 'spawn', parent, prompt: [{ type: 'text', text: `节点目标：${node.description || node.name}\n\n前置节点结果：\n${input}\n\n必须如实报告节点结果：目标未完成、等待权限或信息时 status 为 blocked；执行失败为 failed；只有目标完成才能为 succeeded。summary 说明实际结果，reason 说明受阻或失败原因（成功时为空字符串）。` }], label: node.name, name: `topology-${randomUUID().slice(0, 8)}`, delivery: 'caller', signal: new AbortController().signal, outputSchema })
            node.sessionId = child.childId; node.parentSessionId = ownerId; await save(topology)
            void child.result.then(async result => {
              if (!['running', 'blocked'].includes(topology.phase) || node.status !== 'running') return
              if (result.stopReason !== 'completed') { await fail(run, node, result.diagnostic || `子代理结束原因：${result.stopReason}`); return }
              const structured = result.structured as any
              if (!structured || !['succeeded', 'blocked', 'failed'].includes(structured.status) || typeof structured.summary !== 'string' || typeof structured.reason !== 'string') { await blocked(run, node, '子代理未返回有效的结构化结果，无法确认节点是否完成'); return }
              node.result = structured.summary
              if (structured.status === 'blocked') { await blocked(run, node, structured.reason.trim() || '子代理报告受阻，未提供原因'); return }
              if (structured.status === 'failed') { await fail(run, node, structured.reason.trim() || '子代理报告节点失败'); return }
              if (!node.result.trim()) { await blocked(run, node, '子代理报告成功但未提供结果摘要，无法确认节点是否完成'); return }
              node.status = 'succeeded'; node.updatedAt = new Date().toISOString(); await save(topology); await dispatch(run)
            }).catch(async error => { if (node.status === 'running') await fail(run, node, error) })
          } catch (error) { await fail(run, node, error); break }
        }
        if (topology.phase === 'running' && topology.nodes.every(node => node.status === 'succeeded')) { topology.phase = 'completed'; await save(topology); active.delete(topology.statePath) }
      } while (run.dirty)
    } finally { run.working = false }
  }
  ctx.effect(() => ctx.on('session/event', (session: any, event: any) => {
    if (!session?.id || !event?.type) return
    for (const run of active.values()) {
      if (event.type === 'turn/start' && Number.isInteger(event.data?.turn)) {
        run.sessionTurns.set(session.id, event.data.turn)
        continue
      }
      if (event.type === 'user/message') {
        const text = eventMessageText(session, event)
        for (const node of run.topology.nodes) {
          const capture = run.inlineCaptures.get(node.id)
          if (node.status !== 'running' || nodeSessionId(node, run.topology) !== session.id || !capture) continue
          const initialPrompt = !capture.started && text === capture.promptText
          const goalContinuation = capture.started && event.data?.source?.kind === 'goal' && event.data.source.goalId === node.goalId
          if (initialPrompt || goalContinuation) {
            capture.started = true
            const turn = run.sessionTurns.get(session.id)
            if (turn !== undefined) capture.turn = turn
          }
        }
        continue
      }
      if (event.type === 'assistant/message') {
        for (const node of run.topology.nodes) {
          const capture = run.inlineCaptures.get(node.id)
          if (node.status !== 'running' || nodeSessionId(node, run.topology) !== session.id || !capture?.started || capture.turn !== event.data?.turn) continue
          const text = eventMessageText(session, event).trim()
          if (text) capture.messages.push(text)
        }
        continue
      }
      if (event.type === 'turn/end') {
        for (const node of run.topology.nodes) {
          const capture = run.inlineCaptures.get(node.id)
          if (node.completionPending && capture?.goalCompleted && capture.turn === event.data?.turn && nodeSessionId(node, run.topology) === session.id) {
            void completeInline(run, node).catch(error => fail(run, node, error))
          }
        }
      }
    }
  }))
  ctx.effect(() => ctx.on('goal/changed', ({ agent, change }: any) => {
    for (const run of active.values()) {
      const node = run.topology.nodes.find(item => item.goalId === change.ref?.id)
      if (!node || !['running', 'blocked'].includes(node.status)) continue
      const expectedSessionId = node.type === 'main' ? run.topology.sessionId : node.sessionId
      if (agent.id !== expectedSessionId) continue
      if (change.operation === 'complete' && change.goal?.phase === 'complete') {
        const capture = run.inlineCaptures.get(node.id)
        if (capture) {
          capture.goalCompleted = true
          const owner = ctx.agents.get(expectedSessionId)
          if (capture.turn !== undefined && owner?.status === 'running') {
            node.completionPending = true; node.updatedAt = new Date().toISOString()
            void save(run.topology).catch(error => fail(run, node, error))
          } else void completeInline(run, node).catch(error => fail(run, node, error))
        } else {
          node.status = 'succeeded'; delete node.completionPending; node.updatedAt = new Date().toISOString()
          if (run.topology.phase === 'blocked' && !run.topology.nodes.some(item => item.status === 'blocked')) { run.topology.phase = 'running'; delete run.topology.lastError }
          void save(run.topology).then(() => dispatch(run)).catch(error => fail(run, node, error))
        }
      } else if (change.operation === 'block') {
        void blocked(run, node, change.goal?.blockedReason?.message || '节点 Goal 受阻')
      } else if (change.operation === 'clear') {
        void fail(run, node, '节点 Goal 已清除')
      }
    }
  }))
  const register = ctx.connection.fetch.register.bind(ctx.connection.fetch)
  ctx.effect(() => register({
    path: `${API}/position`, methods: ['POST'], requestBody: 'buffered',
    fetch: async request => {
      try {
        const input = await readBody<{ statePath: string; nodeId: string; x: number; y: number }>(request)
        const statePath = validateStatePath(input.statePath)
        if (typeof input.nodeId !== 'string' || !Number.isFinite(input.x) || !Number.isFinite(input.y) || input.x < 0 || input.y < 0 || input.x > 100000 || input.y > 100000) throw new Error('节点坐标无效')
        const topology = active.get(statePath)?.topology ?? await readTopology(statePath)
        const node = topology.nodes.find(item => item.id === input.nodeId)
        if (!node) throw new Error('找不到节点')
        node.position = { x: input.x, y: input.y }
        await save(topology)
        return Response.json({ position: node.position }, { headers: { 'cache-control': 'no-store' } })
      } catch (error) { return jsonError(error) }
    },
  }))
  ctx.effect(() => register({
    path: `${API}/topology`, methods: ['GET', 'POST', 'DELETE'], requestBody: 'buffered',
    fetch: async request => {
      try {
        if (request.method === 'DELETE') {
          const statePath = validateStatePath(new URL(request.url).searchParams.get('path'))
          if (active.has(statePath)) throw new Error('运行中的拓扑会话不能删除')
          const topology = await readTopology(statePath)
          if (topology.phase !== 'draft') throw new Error('只有草稿拓扑会话可以删除')
          await rm(statePath)
          return Response.json({ deleted: true, topologyId: topology.topologyId }, { headers: { 'cache-control': 'no-store' } })
        }
        if (request.method === 'GET') {
          const statePath = validateStatePath(new URL(request.url).searchParams.get('path'))
          return Response.json(await readTopology(statePath), { headers: { 'cache-control': 'no-store' } })
        }
        const topology = await readBody<TopologySession>(request)
        topology.statePath = validateStatePath(topology.statePath)
        let allowCreate = false
        try {
          const existing = await readTopology(topology.statePath)
          if (existing.topologyId !== topology.topologyId) throw new Error('该 JSON 地址已被其他拓扑会话使用')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          allowCreate = true
        }
        await writeTopology(topology, allowCreate)
        return Response.json(topology, { headers: { 'cache-control': 'no-store' } })
      } catch (error) { return jsonError(error) }
    },
  }))
  ctx.effect(() => register({
    path: `${API}/retry-node`, methods: ['POST'], requestBody: 'buffered',
    fetch: async request => {
      try {
        const input = await readBody<{ statePath: string; nodeId: string }>(request)
        const statePath = validateStatePath(input.statePath)
        const run = active.get(statePath)
        if (!run) throw new Error('当前服务没有该流程的活动调度记录；服务重启后的恢复暂不支持')
        const node = run.topology.nodes.find(item => item.id === input.nodeId)
        if (!node || node.type !== 'subagent' || node.status !== 'blocked') throw new Error('只能重试受阻的子代理节点')
        if (node.executionMode === 'inline' && node.goalId) throw new Error('该节点仍关联当前会话的 Goal；请在执行会话中处理，完成该 Goal 后会自动继续')
        if (run.working) throw new Error('调度器正在处理节点，请稍后重试')
        node.status = 'pending'; delete node.diagnostic
        run.topology.phase = run.topology.nodes.some(item => item.status === 'blocked') ? 'blocked' : 'running'
        if (run.topology.phase === 'running') { delete run.topology.lastError; delete run.topology.notificationError }
        await save(run.topology)
        if (run.topology.phase === 'running') void dispatch(run).catch(error => fail(run, node, error))
        return Response.json(run.topology, { headers: { 'cache-control': 'no-store' } })
      } catch (error) { return jsonError(error) }
    },
  }))
  ctx.effect(() => register({
    path: `${API}/start`, methods: ['POST'], requestBody: 'buffered',
    fetch: async request => {
      try {
        const input = await readBody<{ statePath: string; goal: string; executionModes?: Record<string, ExecutionMode> }>(request)
        const statePath = validateStatePath(input.statePath)
        const topology = await readTopology(statePath)
        validate(topology)
        if (topology.phase === 'running' || topology.phase === 'blocked') throw new Error('该拓扑会话正在运行或等待处理，请使用节点重试')
        const goal = input.goal.trim()
        if (!goal) throw new Error('请填写主会话目标')
        const decisions = topology.nodes.filter(node => node.type !== 'main').map(node => {
          const configured = node.spec?.executionMode
          // Older topology JSON has no execution spec; keep its run choice explicit like new specs using ask.
          const options = configured?.options?.length ? configured.options : ['inline', 'agent']
          const defaultMode = configured?.default || 'ask'
          const requested = input.executionModes?.[node.id]
          const mode = defaultMode === 'ask' ? requested : defaultMode
          if (!mode) throw new Error(`节点“${node.name}”需要在启动前选择当前会话或子代理`)
          if (!options.includes(mode)) throw new Error(`节点“${node.name}”所选运行方式不在 spec 允许范围内`)
          if (!['inline', 'agent'].includes(mode)) throw new Error(`节点“${node.name}”选择了尚未接入的运行方式：${mode}`)
          return { node, mode, decidedBy: defaultMode === 'ask' ? 'user' as const : 'spec' as const }
        })
        if (!topology.workspaceId) throw new Error('请先为拓扑选择工作区并保存')
        const workspace = ctx.workspaceRegistry.get(topology.workspaceId)
        if (!workspace) throw new Error('所选工作区不存在，请重新选择并保存')
        const session = topology.sessionId ? { sessionId: topology.sessionId } : await ctx.sessionController.create({ workspaceId: topology.workspaceId })
        topology.sessionId = session.sessionId
        const agent = ctx.agents.get(session.sessionId)
        if (!agent) throw new Error('主会话的 Agent 不可用，请先打开该会话')
        const actualCwd = (agent as any).session?.header?.cwd
        const comparePath = (value: string) => { const resolved = path.resolve(value); return process.platform === 'win32' ? resolved.toLowerCase() : resolved }
        if (typeof actualCwd !== 'string' || comparePath(actualCwd) !== comparePath(workspace.path)) throw new Error('现有主会话的工作目录与所选工作区不一致，请使用该工作区创建新的拓扑会话')
        topology.workspacePath = workspace.path
        if (decisions.some(({ mode }) => mode === 'agent') && !ctx.subagents.getProvider('spawn')) throw new Error('DSH 未注册 spawn 子代理提供方')
        const existingGoal = ctx.goals.get(agent)
        if (existingGoal && existingGoal.phase !== 'complete') throw new Error('主会话已有未完成的 Goal，请先处理该目标')
        const runId = randomUUID()
        const startedAt = new Date().toISOString()
        for (const node of topology.nodes) {
          node.status = 'pending'; delete node.result; delete node.diagnostic; delete node.goalId
          if (node.type !== 'main') { delete node.sessionId; delete node.parentSessionId }
        }
        const executionDecisions = decisions.map(({ node, mode, decidedBy }) => {
          const decidedAt = startedAt
          node.executionMode = mode
          node.executionModeDecidedBy = decidedBy
          node.executionModeDecidedAt = decidedAt
          node.executionModeRunId = runId
          return { nodeId: node.id, mode, decidedBy, decidedAt }
        })
        topology.runs ||= []
        topology.runs.push({ runId, startedAt, executionDecisions })
        const root = topology.nodes[0]
        const objective = root.description.trim() || goal
        const goalView = ctx.goals.create(agent, { objective })
        root.goalId = goalView.id
        topology.goal = goal
        topology.phase = 'running'
        delete topology.lastError
        if (root) { root.status = 'running'; delete root.completionPending; root.updatedAt = new Date().toISOString() }
        // Save the new DSH session id before sending the prompt, so a rejected prompt does not lose the binding.
        await writeTopology(topology)
        const rootPromptText = `流程总目标：${goal}\n\n当前节点：${root.name}\n当前节点目标：${objective}\n请只完成当前节点目标，完成后将当前 Goal 标记为 complete。后续节点由编排器调度。`
        const run: ActiveRun = {
          topology, rootGoalId: goalView.id, runId, working: false, dirty: false,
          inlineCaptures: new Map([[root.id, { promptText: rootPromptText, started: false, messages: [], goalCompleted: false }]]), sessionTurns: new Map(),
        }
        active.set(statePath, run)
        try {
          await ctx.sessionController.prompt({
            requestId: randomUUID(), sessionId: session.sessionId, mode: 'queue',
            content: [{ type: 'text', text: rootPromptText }],
          }, request.signal)
          void dispatch(run).catch(error => fail(run, root, error))
        } catch (error) {
          active.delete(statePath)
          topology.phase = 'failed'; topology.lastError = error instanceof Error ? error.message : String(error)
          if (root) { root.status = 'failed'; root.updatedAt = new Date().toISOString() }
          await writeTopology(topology)
          throw error
        }
        return Response.json(topology, { status: 202, headers: { 'cache-control': 'no-store' } })
      } catch (error) { return jsonError(error) }
    },
  }))
  ctx.effect(() => register({
    path: `${API}/templates`, methods: ['GET', 'POST'], requestBody: 'buffered',
    fetch: async request => {
      try {
        if (request.method === 'GET') return Response.json({ fixed: listFixedTemplates(), custom: await readCustomTemplates() }, { headers: { 'cache-control': 'no-store' } })
        const template = await saveCustomTemplate(await readBody(request))
        return Response.json(template, { headers: { 'cache-control': 'no-store' } })
      } catch (error) { return jsonError(error) }
    },
  }))
  ctx.effect(() => register({
    path: `${API}/status`, methods: ['GET'], requestBody: 'buffered',
    fetch: async () => Response.json(
      { service: name, status: 'ready', stage: 'topology-workbench', provider: 'sessionController' },
      { headers: { 'cache-control': 'no-store' } },
    ),
  }))
  ctx.effect(() => register({
    path: `${API}/runs`, methods: ['GET', 'POST'], requestBody: 'buffered',
    fetch: async request => {
      if (request.method === 'POST') {
        try {
          const run = await orchestrator.start(await readBody<StartRunInput>(request))
          return Response.json(run, { status: 202, headers: { 'cache-control': 'no-store' } })
        } catch (error) { return jsonError(error) }
      }
      const runId = new URL(request.url).searchParams.get('runId')
      if (!runId) return jsonError(new Error('缺少 runId'), 400)
      const run = orchestrator.get(runId)
      return run
        ? Response.json(run, { headers: { 'cache-control': 'no-store' } })
        : jsonError(new Error('找不到本进程中的运行记录'), 404)
    },
  }))
  ctx.effect(() => register({
    path: `${API}/approval`, methods: ['POST'], requestBody: 'buffered',
    fetch: async request => {
      try {
        const decision = await orchestrator.decide(await readBody<ApprovalInput>(request))
        return Response.json(decision, { headers: { 'cache-control': 'no-store' } })
      } catch (error) { return jsonError(error) }
    },
  }))
}
