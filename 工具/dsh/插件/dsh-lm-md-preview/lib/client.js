window.__ModuleLoader__.load({ id: 'dsh-lm-md-preview', factory: (require) => {
const React = require('react')
const { MarkdownText } = require('@deepseek-ai/dsh-client-ui-primitives')
const { fileMediaUrl, isAbsoluteWorkspacePath, pathPartsOf } = require('@deepseek-ai/dsh-util-workspace-path')

const h = React.createElement
const PREVIEW_ID = 'dsh-lm-md-preview/markdown'
const inject = ['slots', 'documentPreviews']
const panelStyle = {
  display: 'grid',
  gridTemplateColumns: 'minmax(170px, 24%) minmax(0, 1fr)',
  minHeight: '100%',
  color: 'var(--dsw-alias-label-primary, inherit)',
  background: 'var(--dsw-alias-bg-layer-1, transparent)',
}
const outlineStyle = {
  position: 'sticky',
  top: 0,
  alignSelf: 'start',
  maxHeight: '100vh',
  overflow: 'auto',
  padding: '14px 10px',
  borderRight: '1px solid var(--dsw-alias-border-l2, #8884)',
}
const bodyStyle = {
  minWidth: 0,
  padding: '12px clamp(16px, 4vw, 48px) 56px',
}
const toolbarStyle = {
  position: 'sticky',
  top: 0,
  zIndex: 2,
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  gap: 12,
  padding: '8px 0',
  borderBottom: '1px solid var(--dsw-alias-border-l2, #8884)',
  background: 'var(--dsw-alias-bg-layer-1, Canvas)',
}
const buttonStyle = {
  border: '1px solid var(--dsw-alias-border-l2, #8888)',
  borderRadius: 6,
  padding: '5px 9px',
  color: 'inherit',
  background: 'transparent',
  cursor: 'pointer',
}

function cleanHeading(source) {
  return source
    .replace(/!??\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[*_~]/g, '')
    .trim()
}

function headingsFrom(markdown) {
  const lines = markdown.split(/\r?\n/)
  const result = []
  let fence = ''
  let offset = 0
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]
    const fenceMatch = line.match(/^\s{0,3}(```+|~~~+)/)
    if (fenceMatch) {
      const marker = fenceMatch[1].slice(0, 3)
      fence = fence ? (fence === marker ? '' : fence) : marker
      offset += line.length + 1
      continue
    }
    if (!fence) {
      const match = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/)
      if (match) result.push({ level: match[1].length, title: cleanHeading(match[2]), line: lineIndex + 1, offset })
    }
    offset += line.length + 1
  }
  return result
}

function stripFrontmatter(source) {
  const match = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u.exec(source)
  if (!match) return source
  const prefix = match[0]
  return `${'\n'.repeat((prefix.match(/\n/g) || []).length)}${source.slice(prefix.length)}`
}

function markdownImageUrl(base, documentPath, destination) {
  const suffix = destination.search(/[?#]/u)
  let path
  try {
    path = decodeURIComponent(suffix === -1 ? destination : destination.slice(0, suffix))
  } catch {
    return undefined
  }
  if (!path) return undefined
  const windowsDrive = /^[a-z]:[/\\]/iu.test(path)
  if (!windowsDrive && /^[a-z][a-z\d+.-]*:/iu.test(path)) return undefined
  if (!isAbsoluteWorkspacePath(path)) {
    if (!documentPath) return undefined
    path = `${pathPartsOf(documentPath).directory}${path}`
  }
  return fileMediaUrl(base, path)
}

function OutlineItem({ heading, index, active, collapsed, onChoose }) {
  if (collapsed && heading.level > 1) return null
  return h('button', {
    type: 'button',
    onClick: () => onChoose(index),
    style: {
      display: 'block',
      width: '100%',
      padding: `6px 8px 6px ${8 + (heading.level - 1) * 12}px`,
      border: 0,
      borderLeft: active ? '2px solid var(--dsw-alias-brand, #4b8bf4)' : '2px solid transparent',
      textAlign: 'left',
      color: 'inherit',
      background: active ? 'var(--dsw-alias-bg-brand-soft, #4b8bf41a)' : 'transparent',
      cursor: 'pointer',
      font: 'inherit',
      fontSize: 13,
      lineHeight: 1.45,
    },
    title: heading.title,
  }, heading.title)
}

function MarkdownPreview(props) {
  const { content, resourceAddress, useResource, inputActions, useInput } = props
  const text = content?.kind === 'text' ? content.text : ''
  const markdown = React.useMemo(() => stripFrontmatter(text), [text])
  const headings = React.useMemo(() => headingsFrom(markdown), [markdown])
  const rootRef = React.useRef(null)
  const [tocOpen, setTocOpen] = React.useState(true)
  const [outlineCollapsed, setOutlineCollapsed] = React.useState(false)
  const [activeIndex, setActiveIndex] = React.useState(0)
  const file = useResource?.(resourceAddress)?.value
  const fullPath = file?.absolutePath || resourceAddress || 'document.md'
  const fileName = String(fullPath).split(/[\\/]/).filter(Boolean).pop() || 'document.md'
  const input = useInput?.()

  React.useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const rendered = [...root.querySelectorAll('h1,h2,h3,h4,h5,h6')]
    rendered.forEach((node, index) => {
      node.dataset.lmMdHeading = String(index)
      node.style.scrollMarginTop = '18px'
    })
    if (!rendered.length) return
    const observer = new IntersectionObserver(entries => {
      const visible = entries.filter(entry => entry.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0]
      if (visible) setActiveIndex(Number(visible.target.dataset.lmMdHeading) || 0)
    }, { rootMargin: '-8% 0px -78% 0px', threshold: 0 })
    rendered.forEach(node => observer.observe(node))
    return () => observer.disconnect()
  }, [text, headings.length])

  function chooseHeading(index) {
    rootRef.current?.querySelector(`[data-lm-md-heading="${index}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  function insertReference() {
    if (!inputActions || !input) return
    const heading = headings[activeIndex]
    const fromLine = heading?.line || 1
    const next = headings.slice(activeIndex + 1).find(item => item.level <= (heading?.level || 1))
    const toLine = next ? next.line - 1 : Math.max(fromLine, text.split(/\r?\n/).length)
    const reference = `@${fileName}:${fromLine}-${toLine}`
    const prefix = input.draft ? (input.draft.endsWith('\n') ? '' : '\n') : ''
    const span = { start: input.draft.length, end: input.draft.length, draftRev: input.draftRev }
    const inserted = inputActions.insertText(`${prefix}${reference}`, span)
    if (!inserted) return
    inputActions.persistDraft?.()
  }

  if (content?.kind !== 'text') return null

  return h('div', { style: panelStyle, 'data-dsh-lm-md-preview': true },
    h('aside', { style: { ...outlineStyle, display: tocOpen ? 'block' : 'none' }, 'aria-label': 'Markdown 目录' },
      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 8 } },
        h('strong', null, '目录'),
        h('button', { type: 'button', style: buttonStyle, onClick: () => setOutlineCollapsed(value => !value), title: outlineCollapsed ? '展开全部标题' : '折叠子标题' }, outlineCollapsed ? '展开' : '折叠'),
      ),
      headings.length ? headings.map((heading, index) => h(OutlineItem, { key: `${index}-${heading.title}`, heading, index, active: index === activeIndex, collapsed: outlineCollapsed, onChoose: chooseHeading }))
        : h('p', { style: { opacity: 0.65, fontSize: 13 } }, '此文档没有 Markdown 标题'),
    ),
    h('main', { style: bodyStyle },
      h('div', { style: toolbarStyle },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 } },
          h('button', { type: 'button', style: buttonStyle, onClick: () => setTocOpen(value => !value), 'aria-expanded': tocOpen }, tocOpen ? '隐藏目录' : '显示目录'),
          h('strong', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, fileName),
        ),
        h('button', { type: 'button', style: buttonStyle, onClick: insertReference }, '引用当前章节'),
      ),
      h('div', { ref: rootRef, style: { minWidth: 0, lineHeight: 1.75, overflowWrap: 'anywhere' } },
        h(MarkdownText, {
          text: markdown,
          streaming: !content.eof,
          pathImages: { resolve: destination => markdownImageUrl(document.baseURI, file?.absolutePath, destination) },
          labels: {
            code: { copyLabel: '复制', copiedLabel: '已复制', toolbarLabels: { codeLabel: '代码块', wrapLabel: '自动换行', unwrapLabel: '取消自动换行' } },
            footnotes: '脚注',
          },
        }),
      ),
    ),
  )
}

function apply(ctx) {
  const definition = {
    id: PREVIEW_ID,
    extensions: ['md', 'markdown'],
    priority: 'extension',
    title: () => 'LM Markdown',
    loading: 'text-pages',
    wrap: false,
  }
  ctx.effect(() => ctx.documentPreviews.register(definition), 'dsh-lm-md-preview: markdown renderer')
  ctx.effect(() => ctx.slots.inject('sidebar.right.tab.document', () => ctx.slots.register(
    { name: 'sidebar.right.tab.document', key: PREVIEW_ID }, MarkdownPreview,
  )), 'dsh-lm-md-preview: document body')
}



return { apply, inject }
} })
