# DSH LM Markdown Preview

DSH 原生 Markdown 预览扩展的独立项目。它通过 DSH 的文档预览注册表覆盖内置 Markdown 渲染器，使用 DSH 共享的 `MarkdownText` 组件渲染正文，并在右侧文档面板提供可折叠目录和“引用当前章节”按钮。

左侧会话仍由 DSH 自己渲染。扩展不依赖 VS Code、LM Markdown 扩展或 `dsh-vscode-bridge`；章节引用通过 DSH 当前会话的输入动作追加到草稿，操作不会自动发送消息。

## 环境

- Node.js `>=24.9.0`
- DSH `>=0.2.2-rc.3`

## 构建

```sh
npm run build
```

DSH 插件包由根目录的 `package.json` 和 `cordis.patch.yml` 描述。客户端代码注册 `md`、`markdown` 文件预览器，并在 DSH 会话右侧文档面板显示目录和正文。

## 设计原型

静态交互 Demo 位于 [`docs/design/visual-demo/dsh-preview/index.html`](docs/design/visual-demo/dsh-preview/index.html)。它用于查看“左侧聊天、右侧 Markdown 预览、目录折叠”的布局，不代表运行中的 DSH 集成状态。

## 当前限制

- 预览标题与行范围按 Markdown ATX 标题计算；没有标题的文件会显示正文，引用范围从第 1 行开始。
- 图片、公式、代码高亮等正文能力由 DSH 自带的 `MarkdownText` 决定；本项目不复制 LM Markdown 私有渲染器。
- 插件安装与运行时验证尚未执行。
