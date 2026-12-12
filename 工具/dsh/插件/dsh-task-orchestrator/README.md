# DSH 拓扑编排

DSH Web 侧栏插件提供拓扑会话列表、新建入口、模板空间、节点编辑和启动操作。模板空间包含只读固定模板与可编辑自定义模板；`index.html` 仍是独立的画布交互原型，运行中的侧栏界面由 `src/client.ts` 提供。

## 当前切片

- 每条拓扑会话使用独立 JSON 文件，保存拓扑节点、绑定的 DSH sessionId 和节点状态；浏览器本地目录索引仅保存已登记 JSON 路径。
- 首次启动时调用 DSH Session Controller `create`，先将返回的 sessionId 写回拓扑 JSON，再调用 `prompt` 向主会话提交目标；已有 sessionId 时复用。
- 模板按“需求分析 → 技术方案 → 实现计划 → 编码实现 → 测试验收 → 收尾交付”生成顺序节点，可修改节点名称和目标。
- 固定模板只能查看或复制；自定义模板可编辑节点、依赖、执行会话、Hook 定义和输出文件。模板库保存在 DSH 用户目录 `.dsh/task-ort/templates.json`，供各工作区共享；创建拓扑时将模板节点复制为会话 JSON 快照。
- 每个非主节点在启动前按 spec 选择“当前会话”或“子代理”；无执行 spec 的旧 JSON 按运行时选择处理。选择结果写入当前拓扑 JSON 的运行记录。
- 中控按全部前置依赖成功后调度节点。当前会话节点通过 DSH Goal 执行；监听 Goal 状态及 Session turn 事件，确认关联 turn 结束后记录助手实际文本并推进。Goal 可跨多个 turn 续跑。
- 子代理节点通过 `ctx.subagents.startActivation()` 启动，并校验结构化结果中的状态与摘要后再推进；受阻或失败会停止后续调度。
- 为 lm-spec 节点和任务提供 `lm_spec_start_subagent` 与 `lm_spec_subagent_status`：启动参数提供 `nodeId` 或 `taskId` 时立即返回真实 `childId`；activation 进入 `completed` 或 `failed` 后，插件通过 `SessionController.prompt` 把终态通知排入发起它的主会话。主会话随后查询状态、检查节点 outputs 或确认任务已提交并执行审查。两种 ID 不能同时传；都不传时保持原有等待结果行为。状态记录仅在当前插件进程内有效，插件重启后无法查询旧 activation。
- inline 节点若关联的 Goal 受阻，需在该执行会话中处理；Goal 完成后会自动继续。未创建本节点 Goal 的外部阻塞可在解除后重试。
- Hook 定义可保存到模板和拓扑 JSON，但执行尚未接入；带 Hook 的拓扑在启动校验阶段会被拒绝。人工确认、自定义节点、动态子代理以及结果文件写出也尚未接入。
- JSON 文件采用临时文件写入；新拓扑不会覆盖已存在的其他拓扑文件。损坏或不兼容 JSON 会显示错误。
- 活动调度记录只保存在 DSH 进程内；JSON 保存运行状态，但服务重启后尚不能从 JSON 恢复并继续调度。`index.html` 是独立画布原型，实际 React 侧栏由 `src/client.ts` 提供。
- Session Controller API 已在 DSH 0.2.2-rc.3 类型声明中确认；隔离 profile 中的实际浏览器认证和真实模型调用仍需手动验收，自动化测试用 stub 验证请求契约。

## 构建与测试

需要 Node.js 24.9 或更高版本及 DSH 0.2.2-rc.3 Web 环境。

```powershell
npm run build
npm test
```

构建脚本使用 Node 实验性 `stripTypeScriptTypes`，不执行 TypeScript 类型检查。测试覆盖路由注册/卸载、创建/复用主会话、旧拓扑的运行方式选择、inline 多轮 Goal 与真实助手结果、inline 受阻重试边界，以及子代理成功和失败状态转换。
