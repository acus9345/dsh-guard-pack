import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lineDiff, planFor, resolveOnPath, runPlan } from '../src/formatters.ts'
import { apply as applyPlugin, noteFor } from '../src/index.ts'
import { matchesAny } from '../src/shared/glob.ts'

const ALL = ['prettier', 'biome', 'dprint', 'ruff', 'black', 'gofmt', 'rustfmt', 'clang-format']

// A stand-in for Prettier: collapses runs of spaces and makes quotes double, or fails on "SYNTAX ERROR".
const FAKE_PRETTIER = `const fs = require('node:fs')
const file = process.argv.at(-1)
const text = fs.readFileSync(file, 'utf8')
if (text.includes('SYNTAX ERROR')) { console.error('[error] ' + file + ': SyntaxError: Unexpected token (1:5)'); process.exit(2) }
fs.writeFileSync(file, text.replace(/ {2,}/g, ' ').replace(/'/g, '"'))
`

function workspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-format-'))
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), content)
  }
  return dir
}

test('picks Prettier only when the project configures and installs it', () => {
  const ws = workspace({ 'package.json': '{"prettier":{}}', 'node_modules/prettier/bin/prettier.cjs': FAKE_PRETTIER, 'src/a.ts': '' })
  const bare = workspace({ 'src/a.ts': '', 'node_modules/prettier/bin/prettier.cjs': FAKE_PRETTIER })
  const notInstalled = workspace({ '.prettierrc': '{}', 'src/a.ts': '' })
  try {
    assert.equal(planFor(join(ws, 'src/a.ts'), ws, ALL)?.formatter, 'prettier')
    assert.equal(planFor(join(ws, 'src/a.ts'), ws, ALL.filter(f => f !== 'prettier')), undefined)
    assert.equal(planFor(join(ws, 'src/a.py'), ws, ALL), undefined)
    assert.equal(planFor(join(bare, 'src/a.ts'), bare, ALL), undefined, 'no config, no formatting')
    assert.equal(planFor(join(notInstalled, 'src/a.ts'), notInstalled, ALL), undefined, 'never downloads')
  } finally {
    for (const d of [ws, bare, notInstalled]) rmSync(d, { recursive: true, force: true })
  }
})

test('the closest config wins: Biome in a sub-package over Prettier at the root', () => {
  const ws = workspace({
    '.prettierrc': '{}',
    'node_modules/prettier/bin/prettier.cjs': FAKE_PRETTIER,
    'node_modules/@biomejs/biome/bin/biome': '',
    'packages/app/biome.json': '{}',
    'packages/app/src/x.ts': '',
  })
  try {
    assert.equal(planFor(join(ws, 'packages/app/src/x.ts'), ws, ALL)?.formatter, 'biome')
    assert.equal(planFor(join(ws, 'x.ts'), ws, ALL)?.formatter, 'prettier')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('custom formatters come first and get the file path', () => {
  const ws = workspace({ 'a.php': '' })
  try {
    const plan = planFor(join(ws, 'a.php'), ws, ALL, [{ files: ['*.php'], command: 'php-cs-fixer fix {file} --quiet' }], matchesAny)
    assert.equal(plan?.formatter, 'custom')
    assert.match(plan!.shell!, /^php-cs-fixer fix ["'].*a\.php["'] --quiet$/)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('runPlan reports changed, unchanged and failed runs', async () => {
  const ws = workspace({ '.prettierrc': '{}', 'node_modules/prettier/bin/prettier.cjs': FAKE_PRETTIER, 'a.ts': "const a  =  'x'\nconst b = 1\n", 'b.ts': 'const b = 1\n', 'c.ts': 'SYNTAX ERROR' })
  try {
    const changed = await runPlan(planFor(join(ws, 'a.ts'), ws, ALL)!, join(ws, 'a.ts'), 10_000)
    assert.deepEqual(changed, { formatter: 'prettier', status: 'changed', linesChanged: 1, output: '' })
    assert.equal(readFileSync(join(ws, 'a.ts'), 'utf8'), 'const a = "x"\nconst b = 1\n')
    assert.equal((await runPlan(planFor(join(ws, 'b.ts'), ws, ALL)!, join(ws, 'b.ts'), 10_000)).status, 'unchanged')
    const failed = await runPlan(planFor(join(ws, 'c.ts'), ws, ALL)!, join(ws, 'c.ts'), 10_000)
    assert.equal(failed.status, 'failed')
    assert.match(failed.output, /SyntaxError: Unexpected token/)
    const custom = await runPlan({ formatter: 'custom', file: '', args: [], shell: `node -e "process.exit(3)"`, cwd: ws }, join(ws, 'b.ts'), 10_000)
    assert.equal(custom.status, 'failed')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('notes for the model', () => {
  assert.match(noteFor('src/a.ts', { formatter: 'prettier', status: 'changed', linesChanged: 3, output: '' }, { reportChanges: true, reportErrors: true })!, /prettier reformatted src\/a\.ts \(3 lines changed\)\. Re-read the file/)
  assert.equal(noteFor('a', { formatter: 'prettier', status: 'unchanged', linesChanged: 0, output: '' }, { reportChanges: true, reportErrors: true }), undefined)
  assert.equal(noteFor('a', { formatter: 'ruff', status: 'failed', linesChanged: 0, output: 'boom' }, { reportChanges: true, reportErrors: false }), undefined)
  assert.equal(lineDiff('a\nb\nc', 'a\nB\nc\nd'), 2)
})

test('post-execute formats the edited file and appends a note', async () => {
  const ws = workspace({ '.prettierrc': '{}', 'node_modules/prettier/bin/prettier.cjs': FAKE_PRETTIER, 'src/a.ts': "let x  = 'y'\n" })
  try {
    let listener: ((...a: any[]) => Promise<any>) | undefined
    const ctx = { on: (_e: string, fn: typeof listener) => { listener = fn }, logger: { warn() {} } }
    applyPlugin(ctx as never, { formatters: ALL, custom: [], ignore: ['**/node_modules/**'], tools: ['write', 'edit'], timeoutMs: 10_000, reportChanges: true, reportErrors: true } as never)
    const exec = { name: 'edit', arguments: { file_path: 'src/a.ts', old_string: 'x', new_string: 'x' }, agent: { session: { header: { cwd: ws } } } }
    const ok = { isError: false, value: null, content: [{ type: 'text', text: 'Edited src/a.ts' }] }
    const decision = await listener!(exec, ok, async () => ({ kind: 'accept' }))
    assert.equal(decision.content[0].text, 'Edited src/a.ts')
    assert.match(decision.content[1].text, /^\n\n\[dsh-format-after-edit\] prettier reformatted src\/a\.ts/)
    assert.equal(readFileSync(join(ws, 'src/a.ts'), 'utf8'), 'let x = "y"\n')
    const failed = await listener!(exec, { isError: true, error: { message: 'no' }, content: [] }, async () => ({ kind: 'accept' }))
    assert.equal(failed.content, undefined, 'failed edits are left alone')
    const read = await listener!({ ...exec, name: 'read' }, ok, async () => ({ kind: 'accept' }))
    assert.equal(read.content, undefined, 'other tools are left alone')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('planFor finds config for forward-slash absolute paths and skips paths outside workspace', async () => {
  const ws = workspace({ '.prettierrc': '{}', 'node_modules/prettier/bin/prettier.cjs': FAKE_PRETTIER, 'src/a.ts': "let x  = 'y'\n" })
  const outside = workspace({ 'b.ts': "let b  = 'c'\n" })
  try {
    const forward = join(ws, 'src/a.ts').replace(/\\/g, '/')
    assert.equal(planFor(forward, ws, ALL)?.formatter, 'prettier')

    let listener: ((...a: any[]) => Promise<any>) | undefined
    const ctx = { on: (_e: string, fn: typeof listener) => { listener = fn }, logger: { warn() {} } }
    applyPlugin(ctx as never, { formatters: ALL, custom: [], ignore: [], tools: ['write', 'edit'], timeoutMs: 10_000, reportChanges: true, reportErrors: true } as never)
    const exec = { name: 'edit', arguments: { file_path: join(outside, 'b.ts'), old_string: 'b', new_string: 'b' }, agent: { session: { header: { cwd: ws } } } }
    const ok = { isError: false, value: null, content: [{ type: 'text', text: 'ok' }] }
    const decision = await listener!(exec, ok, async () => ({ kind: 'accept' }))
    assert.equal(decision.content, undefined, 'outside-workspace edits are not formatted')
    assert.equal(readFileSync(join(outside, 'b.ts'), 'utf8'), "let b  = 'c'\n")
    assert.equal(planFor(join(outside, 'b.ts'), ws, ALL, [{ files: ['*.ts'], command: 'fmt {file}' }], matchesAny), undefined)
  } finally {
    rmSync(ws, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('custom formatter preserves $ in filenames and resolveOnPath ignores directories', () => {
  const ws = workspace({ 'src/routes/$page.ts': '', 'bin/fakefmt/keep': '' })
  const prevPath = process.env.PATH
  try {
    const file = join(ws, 'src/routes/$page.ts')
    const plan = planFor(file, ws, ALL, [{ files: ['**/*.ts'], command: 'fmt {file}' }], matchesAny)
    assert.ok(plan?.shell?.includes('$page.ts'), `expected literal $page.ts in: ${plan?.shell}`)
    process.env.PATH = join(ws, 'bin')
    assert.equal(resolveOnPath('fakefmt'), undefined)
  } finally {
    process.env.PATH = prevPath
    rmSync(ws, { recursive: true, force: true })
  }
})

test('a custom formatter that hangs is stopped at the timeout, with everything it started', async () => {
  const ws = workspace({ 'a.php': '', 'hang.mjs': "import { writeFileSync } from 'node:fs'\nsetTimeout(() => writeFileSync('survived', ''), 4000)\n" })
  try {
    const started = Date.now()
    // `&& echo` keeps the shell alive as a parent on every platform.
    const outcome = await runPlan({ formatter: 'custom', file: '', args: [], shell: 'node hang.mjs && echo done', cwd: ws }, join(ws, 'a.php'), 1000)
    assert.ok(Date.now() - started < 3500, `took ${Date.now() - started} ms`)
    assert.equal(outcome.status, 'failed')
    assert.match(outcome.output, /timed out after 1000 ms/)
    await new Promise(r => setTimeout(r, 4500 - (Date.now() - started)))
    assert.equal(existsSync(join(ws, 'survived')), false)
  } finally {
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('rustfmt gets the edition a crate inherits from its workspace', () => {
  const ws = workspace({
    'Cargo.toml': '[workspace]\nmembers = ["a", "b", "c"]\n\n[workspace.package]\nedition = "2024"\n',
    'a/Cargo.toml': '[package]\nname = "a"\nedition.workspace = true\n',
    'b/Cargo.toml': '[package]\nname = "b"\nedition = { workspace = true }\n',
    'c/Cargo.toml': '[package]\nname = "c"\nedition = "2018"\n',
    'bin/rustfmt': '',
  })
  const prevPath = process.env.PATH
  try {
    process.env.PATH = join(ws, 'bin')
    const edition = (crate: string) => planFor(join(ws, crate, 'src/lib.rs'), ws, ALL)?.args[1]
    assert.deepEqual(['a', 'b', 'c'].map(edition), ['2024', '2024', '2018'])
  } finally {
    process.env.PATH = prevPath
    rmSync(ws, { recursive: true, force: true })
  }
})
