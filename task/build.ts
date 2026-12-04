// Builds host/*.js from code/*.ts for the published package. Node will
// not strip types from files inside node_modules, so an installed copy
// needs JavaScript. A checkout runs code/ directly and needs no build.
//
//   node --no-warnings task/build.ts
//
// No compiler to install: Node's own type stripper turns each file into
// JavaScript (the code uses only erasable TypeScript), and relative
// imports of ./x.ts become ./x.js.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import path from 'node:path'

const root = path.join(import.meta.dirname, '..')
const source = path.join(root, 'code')
const target = path.join(root, 'host')

mkdirSync(target, { recursive: true })
const names = readdirSync(source).filter(name => name.endsWith('.ts'))
for (const name of names) {
  const typed = readFileSync(path.join(source, name), 'utf8')
  const plain = stripTypeScriptTypes(typed, { mode: 'strip' }).replace(
    /(from\s+|import\s*\(\s*)(['"])(\.{1,2}\/[^'"]+)\.ts\2/g,
    '$1$2$3.js$2',
  )
  if (/from\s+['"]\.{1,2}\/[^'"]+\.ts['"]/.test(plain)) throw new Error(`${name}: an import still names a .ts file`)
  writeFileSync(path.join(target, name.replace(/\.ts$/, '.js')), plain)
}
console.log(`built ${names.length} files into host/`)
