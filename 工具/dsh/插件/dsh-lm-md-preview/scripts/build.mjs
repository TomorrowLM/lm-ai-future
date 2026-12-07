import { mkdir, readFile, writeFile } from 'node:fs/promises'

const root = new URL('../', import.meta.url)
await mkdir(new URL('lib/', root), { recursive: true })
const host = await readFile(new URL('src/index.js', root), 'utf8')
const client = await readFile(new URL('src/client.js', root), 'utf8')
await writeFile(new URL('lib/index.js', root), host)
await writeFile(new URL('lib/client.js', root), `window.__ModuleLoader__.load({ id: 'dsh-lm-md-preview', factory: (require) => {\n${client}\nreturn { apply, inject }\n} })\n`)
