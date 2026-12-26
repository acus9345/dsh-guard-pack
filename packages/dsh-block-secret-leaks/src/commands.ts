/**
 * Shell command analysis: commands that would print, copy, upload or commit
 * secrets, or that carry a secret value literally.
 */
import { splitCommands, type ShellDialect, type SimpleCommand } from './shared/shell.ts'
import { findSecrets, isSecretName, mask, type KnownSecret, type TokenPattern } from './secrets.ts'

export const COMMAND_RULES = ['read-secret-file', 'copy-secret-file', 'upload-secret-file', 'dump-env', 'echo-secret-var', 'git-add-secret', 'literal-secret'] as const
export type CommandRule = typeof COMMAND_RULES[number]

/** One reason a command was stopped. */
export interface CommandFinding {
  rule: CommandRule
  /** What the command would do, e.g. "prints .env". */
  detail: string
  /** What to do instead. */
  fix: string
}

export interface AnalyzeOptions {
  dialect: ShellDialect
  /** Is this path (as written in the command) a secret file? */
  isSecretFile: (path: string) => boolean
  /** Secret values to look for literally in the command. */
  known: readonly KnownSecret[]
  /** Extra token patterns. */
  extraPatterns?: readonly TokenPattern[]
  /** Paths `git add -A` would stage (changed or untracked, not ignored). Called lazily. */
  stageable?: () => string[]
  /** Variable-name test; defaults to the built-in secret-name rule. */
  isSecretVar?: (name: string) => boolean
  disabledRules?: readonly CommandRule[]
}

const READERS = new Set([
  'cat', 'less', 'more', 'head', 'tail', 'bat', 'batcat', 'nl', 'tac', 'type', 'gc', 'get-content', 'select-string', 'sls',
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'awk', 'gawk', 'sed', 'cut', 'sort', 'uniq', 'strings', 'xxd', 'od', 'hexdump',
  'base64', 'openssl', 'jq', 'yq', 'diff', 'format-hex', 'fhx', 'more.com', 'findstr',
])
const GREPPERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'select-string', 'sls'])
const ENV_PS_READERS = new Set(['get-childitem', 'gci', 'ls', 'dir', 'get-item', 'gi', 'get-content', 'gc', 'cat', 'type'])
const COPIERS = new Set(['cp', 'copy', 'copy-item', 'cpi', 'mv', 'move', 'move-item', 'mi', 'rsync', 'scp', 'install', 'xcopy', 'robocopy'])
const UPLOADERS = new Set(['curl', 'wget', 'http', 'https', 'xh', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm'])
const PRINTERS = new Set(['echo', 'printf', 'print', 'write-output', 'write-host', 'write-information', 'write-warning', 'write-error', 'echo.exe', 'say'])
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'pwsh.exe', 'powershell.exe', 'cmd', 'cmd.exe'])
const PS_SHELLS = new Set(['pwsh', 'powershell', 'pwsh.exe', 'powershell.exe'])
/** A reader piped into one of these only sees variable names. */
const VALUE_STRIPPERS = [
  /\bcut\s+(?:-d\s*['"]?=['"]?\s+-f\s*['"]?1(?:$|[\s'"])|-f\s*['"]?1(?:$|[\s'"])\s+-d\s*['"]?=)/,
  /\bsed\s+-?E?\s*['"]s\/=\.\*\/(?:\/|[^/&\\;]*\/g?['"])/,
  /-replace\s+['"]=\.\*['"]/,
  /\.Split\(\s*['"]=['"]\s*\)\[0\]/,
  /-split\s+['"]=['"]\s*\)\[0\]/,
  /\bawk\s+-F\s*['"]?=['"]?\s+['"]\{\s*print\s+\$1\s*\}['"]/,
]

/** Readers whose first operand is a pattern, filter or script, with the options that take values (and how many). */
const PATTERN_FIRST: Record<string, Readonly<Record<string, number>>> = {
  jq: { '--arg': 2, '--argjson': 2, '--indent': 1, '-L': 1 },
  yq: { '--indent': 1, '-I': 1, '-o': 1, '-p': 1 },
  sed: { '-l': 1 },
  awk: { '-F': 1, '-v': 1 },
  gawk: { '-F': 1, '-v': 1 },
  'select-string': { '-context': 1, '-encoding': 1, '-include': 1, '-exclude': 1 },
  sls: { '-context': 1, '-encoding': 1, '-include': 1, '-exclude': 1 },
  findstr: {},
}
const GREP_VALUES: Readonly<Record<string, number>> = {
  '-A': 1, '-B': 1, '-C': 1, '-m': 1, '-d': 1, '-g': 1, '-t': 1, '-T': 1, '-j': 1,
  '--after-context': 1, '--before-context': 1, '--context': 1, '--max-count': 1, '--glob': 1, '--iglob': 1, '--type': 1, '--include': 1, '--exclude': 1, '--exclude-dir': 1,
}

/** The arguments of a reader that may be files: `process.env` in `grep process.env src` is a pattern. */
function fileArgs(name: string, args: readonly string[]): string[] {
  const values = Object.hasOwn(PATTERN_FIRST, name) ? PATTERN_FIRST[name]! : GREPPERS.has(name) ? GREP_VALUES : undefined
  if (values === undefined) return [...args]
  const ps = name === 'select-string' || name === 'sls'
  // Options that hold the pattern themselves, so every operand is a file.
  const inline = ps ? /^-pattern(?=$|:)/i
    : name === 'findstr' ? /^\/[cg]:/i
    : name === 'awk' || name === 'gawk' ? /^(?:-f|--file)/
    : name === 'jq' || name === 'yq' ? /^(?:-f|--from-file)/
    : /^(?:-[abchHilLnoqrsuvwxyzEFGPRUVZ]*[ef]|(?:--regexp|--expression|--file)(?=$|=))/
  const out: string[] = []
  let pattern = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    const option = ps ? a.toLowerCase() : a
    const held = inline.exec(a)?.[0]
    if (held !== undefined) {
      pattern = true
      // `-e KEY` holds it in the next word, `-eKEY` and `--regexp=KEY` in this one.
      if (held === a && name !== 'findstr') i++
    } else if (Object.hasOwn(values, option)) i += values[option]!
    else out.push(a)
  }
  if (pattern) return out
  const first = out.findIndex((a, i) => !a.startsWith('-') && !(name === 'findstr' && a.startsWith('/')) && !(name === 'yq' && /^(?:e|ea|eval|eval-all)$/.test(a))
    // `-Path .env` before the pattern names the file.
    && !(ps && /^-(?:path|literalpath)$/i.test(out[i - 1] ?? '')))
  return out.filter((_, i) => i !== first)
}

/** Does a grep-like command only answer yes/no, a count or file names? */
function isQuietGrep(name: string, args: readonly string[]): boolean {
  if (name === 'select-string' || name === 'sls') return args.some(a => /^-q(?:uiet)?$/i.test(a))
  // Short options may be combined (`-qE`, `-iq`), but not after one that takes a value (`-eq`). In rg, -L follows links.
  const short = name === 'rg' ? /^-[abhHinosuvwxzFPSUN0]*[qcl]/ : /^-[abhHinorsuvwxyzEFGPRUVZ]*[qclL]/
  return args.some(a => short.test(a) || /^--(?:quiet|silent|count|count-matches|files-with-matches|files-without-match)$/.test(a))
}

/** `text` without its single-quoted parts, where `$NAME` is not expanded. */
function withoutLiterals(text: string): string {
  return text.replace(/"(?:[^"\\`]|[\\`][\s\S])*"|'[^']*'/g, m => (m.startsWith("'") ? "''" : m))
}

const lower = (s: string): string => s.toLowerCase().replace(/^.*[\\/]/, '')
const writesToFile = (cmd: SimpleCommand): boolean =>
  cmd.redirects.some(r => r.op === '>' || r.op === '>>' || r.op === '&>')

function isValueStripper(cmd: SimpleCommand, dialect: ShellDialect, envOnly: boolean): boolean {
  const name = lower(cmd.argv[0] ?? '')
  if (name === 'cut' && cmd.argv.includes('--complement')) return false
  if (VALUE_STRIPPERS.some(re => re.test(cmd.text))) return true
  if (envOnly && dialect === 'powershell') {
    if (name === 'select-object' || name === 'select') {
      const cols = cmd.argv.slice(1).filter(a => !/^(?:-property|-expandproperty|-expand|--)$/i.test(a))
      return cols.length === 1 && /^(?:name|key)$/i.test(cols[0]!)
    }
    if ((name === 'foreach-object' || name === 'foreach' || name === '%') && /\b(?:foreach-object|foreach|%)\s*(?:\{\s*\$_\.(?:name|key)\s*\}|(?:-\w+\s+)*(?:name|key)\b)/i.test(cmd.text)) {
      return !/\.value\b/i.test(cmd.text)
    }
  }
  return false
}

function hasDownstreamStripper(cmd: SimpleCommand, pipeline: readonly SimpleCommand[], index: number, dialect: ShellDialect, envOnly: boolean): boolean {
  if (writesToFile(cmd) || !cmd.stdoutPiped) return false
  for (let j = index + 1; j < pipeline.length; j++) {
    const downstream = pipeline[j]!
    const dName = lower(downstream.argv[0] ?? '')
    if (UPLOADERS.has(dName) || dName === 'tee') return false
    if (isValueStripper(downstream, dialect, envOnly)) return true
    if (writesToFile(downstream) || !downstream.stdoutPiped) return false
  }
  return false
}

/** Shell keywords that may stand before a command: `then cat .env`. */
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{'])

const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
  exec: new Set(['-a']),
  sudo: new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-r', '--role', '-t', '--type', '-C', '--close-from', '-D', '--chdir', '-R', '--chroot', '-T', '--command-timeout', '-U', '--other-user']),
  nice: new Set(['-n', '--adjustment']),
  timeout: new Set(['-s', '--signal', '-k', '--kill-after']),
  stdbuf: new Set(['-i', '--input', '-o', '--output', '-e', '--error']),
}

/** Strip transparent command prefixes (`env VAR=1 ...`, `sudo ...`, `nohup ...`, `timeout 5 ...`) to expose the real command. */
function unwrapPrefix(argv: readonly string[], dialect: ShellDialect): string[] {
  let cur = [...argv]
  for (let depth = 0; depth < 8 && cur.length > 0; depth++) {
    const name = lower(cur[0]!)
    if (dialect !== 'posix') break
    if (KEYWORDS.has(name)) { cur = cur.slice(1); continue }
    if (name === 'command' && cur.slice(1).some(a => a === '-v' || a === '-V')) break
    if (!['env', 'command', 'exec', 'sudo', 'nohup', 'time', 'nice', 'timeout', 'stdbuf'].includes(name)) break
    const takesVal = WRAPPER_VALUE_FLAGS[name]
    const allowEnvAssign = name === 'env' || name === 'sudo'
    let i = 1
    while (i < cur.length) {
      const a = cur[i]!
      if (a === '--') { i++; break }
      if (a.startsWith('-')) {
        if (takesVal?.has(a) && i + 1 < cur.length) { i += 2; continue }
        i++
        continue
      }
      if (allowEnvAssign && /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) { i++; continue }
      break
    }
    if (name === 'timeout' && i < cur.length) i++
    if (i >= cur.length) break
    cur = cur.slice(i)
  }
  return cur
}

const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--exec-path', '--config-env'])

/** `git commit` options whose value is not a path to commit. */
const GIT_COMMIT_TEXT = /^(?:-[a-zA-Z]*[mFCct]|--(?:message|file|author|date|template|fixup|squash|reuse-message|reedit-message|trailer|cleanup))$/

function gitSubcommand(args: readonly string[]): { sub: string; rest: string[] } | undefined {
  let i = 0
  while (i < args.length) {
    const a = args[i]!
    if (a === '--') { i++; break }
    if (a.startsWith('-')) {
      if (GIT_VALUE_FLAGS.has(a) && i + 1 < args.length) { i += 2; continue }
      i++
      continue
    }
    return { sub: a, rest: args.slice(i + 1) }
  }
  return undefined
}

/** Extract inner commands from `$(...)` (POSIX + PowerShell) and backticks (POSIX) outside literal single quotes. */
function extractSubstitutions(command: string, dialect: ShellDialect): string[] {
  const out: string[] = []
  const esc = dialect === 'powershell' ? '`' : '\\'
  let inDouble = false
  let i = 0
  while (i < command.length) {
    const ch = command[i]!
    if (ch === esc && i + 1 < command.length) { i += 2; continue }
    if (!inDouble && ch === "'") {
      const end = command.indexOf("'", i + 1)
      i = end === -1 ? command.length : end + 1
      continue
    }
    if (!inDouble && ch === '#' && (i === 0 || /\s/.test(command[i - 1]!))) {
      const end = command.indexOf('\n', i)
      i = end === -1 ? command.length : end + 1
      continue
    }
    if (ch === '"') { inDouble = !inDouble; i++; continue }
    if (dialect === 'posix' && ch === '`') {
      let j = i + 1
      while (j < command.length && command[j] !== '`') {
        if (command[j] === '\\' && j + 1 < command.length) j += 2
        else j++
      }
      if (j < command.length) {
        const inner = command.slice(i + 1, j)
        out.push(inner, ...extractSubstitutions(inner, dialect))
        i = j + 1
        continue
      }
    }
    if (ch === '$' && command[i + 1] === '(') {
      let depth = 1
      let j = i + 2
      let subDouble = false
      while (j < command.length && depth > 0) {
        const c = command[j]!
        if (c === esc && j + 1 < command.length) { j += 2; continue }
        if (!subDouble && c === "'") {
          const end = command.indexOf("'", j + 1)
          j = end === -1 ? command.length : end + 1
          continue
        }
        if (c === '"') { subDouble = !subDouble; j++; continue }
        if (!subDouble && c === '(') depth++
        else if (!subDouble && c === ')') depth--
        j++
      }
      if (depth === 0) {
        const inner = command.slice(i + 2, j - 1)
        out.push(inner, ...extractSubstitutions(inner, dialect))
        i = j
        continue
      }
    }
    i++
  }
  return out
}

/**
 * Bodies of PowerShell script blocks (`if (...) { ... }`, `ForEach-Object { ... }`), which hold commands of
 * their own. Hashtables, `${...}` and blocks whose result is assigned are left out.
 */
function extractScriptBlocks(command: string): string[] {
  const out: string[] = []
  const open: Array<{ start: number; skip: boolean }> = []
  let statement = 0
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (ch === '`') i++
    else if (ch === "'") i = command.indexOf("'", i + 1) === -1 ? command.length : command.indexOf("'", i + 1)
    else if (ch === '"') {
      for (i++; i < command.length && command[i] !== '"'; i++) if (command[i] === '`') i++
    } else if (ch === '{') {
      const skip = /[$@]/.test(command[i - 1] ?? '') || /^\s*\$[\w:.]+\s*\+?=/.test(command.slice(statement, i)) || (open.at(-1)?.skip ?? false)
      open.push({ start: i + 1, skip })
      statement = i + 1
    } else if (ch === '}') {
      const block = open.pop()
      if (block !== undefined && !block.skip) out.push(command.slice(block.start, i))
    } else if (ch === ';' || ch === '\n') statement = i + 1
  }
  return out
}

/**
 * Analyze a command line.
 * @param command - raw command text.
 * @param options - dialect, secret-file test, known secrets.
 * @returns findings; empty when the command is fine.
 */
export function analyzeCommand(command: string, options: AnalyzeOptions): CommandFinding[] {
  const disabled = new Set(options.disabledRules ?? [])
  const isSecretVar = options.isSecretVar ?? isSecretName
  // `.env*` expands to .env, `.env.example*` does not.
  const isSecretArg = (path: string): boolean => options.isSecretFile(path.replace(/[*?]+$/, ''))
  const findings: CommandFinding[] = []
  const add = (f: CommandFinding): void => {
    if (!disabled.has(f.rule) && !findings.some(x => x.rule === f.rule && x.detail === f.detail)) findings.push(f)
  }

  const literal = findSecrets(command, options.known, options.extraPatterns)
  for (const s of literal) {
    add({
      rule: 'literal-secret',
      detail: `contains ${s.label} (${mask(s.value)}) written out in full`,
      fix: s.name !== undefined
        ? `refer to it as ${options.dialect === 'powershell' ? `$env:${s.name}` : `"$${s.name}"`} so the value stays out of the conversation`
        : 'read it from an environment variable instead of writing the value into the command',
    })
  }

  const visit = (cmd: SimpleCommand, dialect: ShellDialect, pipeline: readonly SimpleCommand[], index: number): void => {
    const unwrapped = unwrapPrefix(cmd.argv, dialect)
    const [first, ...args] = unwrapped
    if (first === undefined) return
    const name = lower(first)

    const inputSecrets = cmd.redirects.filter(r => (r.op === '<' || r.op === '<&') && options.isSecretFile(r.target)).map(r => r.target)
    const reportInputSecrets = (): void => {
      if (inputSecrets.length > 0 && !hasDownstreamStripper(cmd, pipeline, index, dialect, false)) {
        add({
          rule: 'read-secret-file',
          detail: `prints ${inputSecrets.join(', ')}, which holds secrets`,
          fix: `to see which variables exist without their values, run \`${dialect === 'powershell' ? `(Get-Content ${inputSecrets[0]}) -replace '=.*', '='` : `cut -d= -f1 ${inputSecrets[0]}`}\`, or ask the user about the value you need`,
        })
      }
    }

    // Nested shells and eval/iex: `bash -c "..."`, `bash -lc "..."`, `pwsh -Command "..."`, `eval "..."`.
    if (SHELLS.has(name)) {
      const isPs = PS_SHELLS.has(name)
      const flagRe = isPs ? /^(?:-c|-command|-commandwithargs)$/i : name.startsWith('cmd') ? /^\/c$/i : /^-[a-z]*c$/
      const flag = args.findIndex(a => flagRe.test(a))
      if (flag >= 0 && args[flag + 1] !== undefined) {
        const nested: ShellDialect = isPs ? 'powershell' : 'posix'
        const innerRaw = args.slice(flag + 1).join(' ')
        const innerCmds = splitCommands(innerRaw, nested)
        for (let i = 0; i < innerCmds.length; i++) visit(innerCmds[i]!, nested, innerCmds, i)
        for (const sub of extractSubstitutions(innerRaw, nested)) {
          const subCmds = splitCommands(sub, nested)
          for (let i = 0; i < subCmds.length; i++) visit(subCmds[i]!, nested, subCmds, i)
        }
      }
      reportInputSecrets()
      return
    }
    if ((dialect === 'posix' && name === 'eval' || dialect === 'powershell' && (name === 'iex' || name === 'invoke-expression')) && args.length > 0) {
      const innerRaw = args.join(' ')
      const innerCmds = splitCommands(innerRaw, dialect)
      for (let i = 0; i < innerCmds.length; i++) visit(innerCmds[i]!, dialect, innerCmds, i)
      for (const sub of extractSubstitutions(innerRaw, dialect)) {
        const subCmds = splitCommands(sub, dialect)
        for (let i = 0; i < subCmds.length; i++) visit(subCmds[i]!, dialect, subCmds, i)
      }
      reportInputSecrets()
      return
    }

    const secretArgs = fileArgs(name, args).filter(a => {
      if (!a.startsWith('-')) return isSecretArg(stripRef(a))
      const psPath = dialect === 'powershell' ? /^-(?:path|literalpath):(.+)$/i.exec(a) : null
      return psPath !== null && options.isSecretFile(psPath[1]!)
    })
    const gitCmd = name === 'git' ? gitSubcommand(args) : undefined

    if (READERS.has(name) || gitCmd?.sub === 'show' || inputSecrets.length > 0) {
      const gitShowFiles = gitCmd?.sub === 'show'
        ? gitCmd.rest.filter(a => !a.startsWith('-') && a.includes(':') && options.isSecretFile(a.split(':').slice(1).join(':')))
        : []
      const files = [...secretArgs, ...inputSecrets, ...gitShowFiles]
      const quiet = GREPPERS.has(name) ? isQuietGrep(name, args) : args.some(a => /^(?:-q|--quiet|--silent)$/.test(a))
      const inPlace = name === 'sed' && args.some(a => /^-i/.test(a) || a === '--in-place')
      const namesOnly = name === 'cut'
        && !args.includes('--complement')
        && /(?:^|\s)(?:-f\s*['"]?1|-f1)(?:$|[\s'"])/.test(cmd.text)
        && /(?:^|\s)(?:-d\s*['"]?=|-d=)/.test(cmd.text)
      let stripped = dialect === 'powershell' && !cmd.stdoutPiped && !writesToFile(cmd) && /-replace\s+['"]=\.\*['"]/.test(cmd.text)
      if (!stripped) stripped = (name === 'sed' || name === 'awk') && isValueStripper(cmd, dialect, false) || hasDownstreamStripper(cmd, pipeline, index, dialect, false)
      if (files.length > 0 && !quiet && !inPlace && !namesOnly && !stripped) {
        add({
          rule: 'read-secret-file',
          detail: `prints ${files.join(', ')}, which holds secrets`,
          fix: `to see which variables exist without their values, run \`${dialect === 'powershell' ? `(Get-Content ${files[0]}) -replace '=.*', '='` : `cut -d= -f1 ${files[0]}`}\`, or ask the user about the value you need`,
        })
      }
    }

    if (COPIERS.has(name) && secretArgs.length > 0) {
      let explicitDest: string | undefined
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!
        const eq = /^--target-directory=(.+)$/i.exec(a) ?? /^-(?:destination|dest):(.+)$/i.exec(a)
        if (eq !== null) { explicitDest = eq[1]!; break }
        if (/^(?:-t|--target-directory|-destination|-dest)$/i.test(a) && args[i + 1] !== undefined) {
          explicitDest = args[i + 1]!
          break
        }
      }
      const positional = args.filter(a => !a.startsWith('-'))
      const dest = explicitDest ?? positional.at(-1)
      const remote = dest !== undefined && /^[^/\\]*[^/\\:]:/.test(dest) && !/^[a-z]:[\\/]/i.test(dest)
      const sources = explicitDest !== undefined
        ? secretArgs.filter(a => a !== explicitDest)
        : positional.slice(0, -1).filter(a => isSecretArg(stripRef(a)))
      if (dest !== undefined && sources.length > 0 && (remote || !options.isSecretFile(dest))) {
        add({
          rule: remote ? 'upload-secret-file' : 'copy-secret-file',
          detail: remote ? `sends ${sources.join(', ')} to ${dest}` : `copies ${sources.join(', ')} to ${dest}, which is not treated as a secret file`,
          fix: dest.toLowerCase().includes('example')
            ? `write ${dest} by hand with the variable names and placeholder values, never the real ones`
            : 'keep secrets in git-ignored env files; ask the user if a secret has to go somewhere else',
        })
      }
    }

    if (UPLOADERS.has(name)) {
      const uploads: string[] = []
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!
        // `-d @.env`, `-d@.env`, `--data-binary @.env`, `-F file=@.env;type=text/plain`, `-F field=<.env`
        const at = /^(?:(?:-[a-zA-Z]|[^=@<]*=)?@|[^=@<]*=<)([^;&|\s]+)/.exec(a)
        if (at !== null && options.isSecretFile(at[1]!)) uploads.push(at[1]!)
        const eq = /^(?:--(?:upload-file|post-file|body-file)=|-(?:infile|upload-file|post-file|body-file):)([^;&|\s]+)$/i.exec(a)
        if (eq !== null && options.isSecretFile(eq[1]!)) uploads.push(eq[1]!)
        if (/^-T(.+)$/.test(a)) {
          const target = a.slice(2)
          if (options.isSecretFile(target)) uploads.push(target)
        }
        // `-T .env`, `--upload-file .env`, `-InFile .env`
        const next = args[i + 1]
        if (/^(?:-T|--upload-file|-infile|--post-file|--body-file)$/i.test(a) && next !== undefined && options.isSecretFile(next)) uploads.push(next)
      }
      if (uploads.length > 0) {
        add({ rule: 'upload-secret-file', detail: `uploads ${uploads.join(', ')}`, fix: 'never send env files over the network; ask the user if a request needs a credential' })
      }
    }

    // Environment dumps.
    const dumpsAll =
      (name === 'env' || name === 'printenv') && args.every(a => a.startsWith('-')) ||
      name === 'set' && args.length === 0 && dialect === 'posix' ||
      name === 'export' && (args.length === 0 || args.every(a => a === '-p')) ||
      name === 'declare' && args.length > 0 && args.every(a => /^-[a-z]*[xp][a-z]*$/.test(a)) ||
      ENV_PS_READERS.has(name) && args.some(a => /^env:\\?(?:\*|.*[*?])$/i.test(a) || /^env:\\?$/i.test(a)) ||
      /\[(?:system\.)?environment\]::getenvironmentvariables\(/i.test(cmd.text)
    if (dumpsAll && !hasDownstreamStripper(cmd, pipeline, index, dialect, true)) {
      add({
        rule: 'dump-env',
        detail: 'prints every environment variable, including secrets',
        fix: dialect === 'powershell'
          ? 'print only what you need, like `$env:NODE_ENV`, or list names with `Get-ChildItem env: | Select-Object Name`'
          : 'print only what you need, like `printenv NODE_ENV`, or list names with `env | cut -d= -f1`',
      })
    }
    if (name === 'printenv' && args.some(a => !a.startsWith('-') && isSecretVar(a))) {
      const vars = args.filter(a => !a.startsWith('-') && isSecretVar(a))
      add({ rule: 'echo-secret-var', detail: `prints ${vars.join(', ')}`, fix: `check that it is set without printing it: \`[ -n "$${vars[0]}" ] && echo set\`` })
    }
    if (dialect === 'powershell' && ENV_PS_READERS.has(name)) {
      const psEnvVars = args
        .map(a => /^env:\\?([A-Za-z_][A-Za-z0-9_]*)$/i.exec(a)?.[1])
        .filter((v): v is string => v !== undefined && isSecretVar(v))
      if (psEnvVars.length > 0) {
        add({ rule: 'echo-secret-var', detail: `prints ${psEnvVars.join(', ')}`, fix: `check that it is set without printing it: \`[bool]$env:${psEnvVars[0]}\`` })
      }
    }

    // Printing secret variables.
    const printed = PRINTERS.has(name)
      || /^\$\{?env:/i.test(first)
      || dialect === 'powershell' && !first.startsWith('[') && args[0] !== '=' && /\$\{?env:/i.test(first)
    if (printed) {
      const psNestedEnv = dialect === 'powershell'
        ? args.map(a => /^env:\\?([A-Za-z_][A-Za-z0-9_]*)$/i.exec(a)?.[1]).filter((v): v is string => v !== undefined && isSecretVar(v))
        : []
      const vars = [...new Set([...secretVars(withoutLiterals(cmd.text), isSecretVar), ...psNestedEnv])]
      if (vars.length > 0) {
        add({
          rule: 'echo-secret-var',
          detail: `prints ${vars.join(', ')}`,
          fix: dialect === 'powershell'
            ? `check that it is set without printing it: \`[bool]$env:${vars[0]}\``
            : `check that it is set without printing it: \`[ -n "$${vars[0]}" ] && echo set\``,
        })
      }
    }

    // Committing secrets.
    if (gitCmd !== undefined && (gitCmd.sub === 'add' || gitCmd.sub === 'commit' || gitCmd.sub === 'stage')) {
      const rest = gitCmd.rest
      const forced = rest.includes('-f') || rest.includes('--force')
      // The word after `-m` or `--author` is text, even when it ends in "process.env".
      const explicit = rest.filter((a, i) => !a.startsWith('-') && !(gitCmd.sub === 'commit' && GIT_COMMIT_TEXT.test(rest[i - 1] ?? '')) && isSecretArg(a))
      const all =
        (gitCmd.sub === 'add' || gitCmd.sub === 'stage') && rest.some(a => a === '-A' || a === '--all' || a === '.' || a === ':/' || a === '*' || a === '-u' || a === '--update') ||
        gitCmd.sub === 'commit' && rest.some(a => /^-[a-zA-Z]*a[a-zA-Z]*$/.test(a) || a === '--all')
      const staged = all && options.stageable ? options.stageable().filter(p => options.isSecretFile(p)) : []
      const hits = [...new Set([...explicit, ...staged])]
      if (hits.length > 0) {
        add({
          rule: 'git-add-secret',
          detail: `would commit ${hits.join(', ')}${forced ? ' (forced past .gitignore)' : ''}`,
          fix: `add ${hits.join(', ')} to .gitignore and stage the other files by name`,
        })
      }
    }
  }

  // `[Environment]::GetEnvironmentVariable("X")` prints X in PowerShell; the splitter breaks it at the parentheses.
  const getters = [...command.matchAll(/\[(?:system\.)?environment\]::getenvironmentvariable\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/gi)].map(m => m[1]!).filter(isSecretVar)
  if (getters.length > 0) {
    add({ rule: 'echo-secret-var', detail: `prints ${getters.join(', ')}`, fix: `check that it is set without printing it: \`[bool]$env:${getters[0]}\`` })
  }

  const cmds = splitCommands(command, options.dialect)
  for (let i = 0; i < cmds.length; i++) visit(cmds[i]!, options.dialect, cmds, i)
  const blocks = options.dialect === 'powershell' ? extractScriptBlocks(command) : []
  for (const sub of [...blocks, ...extractSubstitutions(command, options.dialect)]) {
    const subCmds = splitCommands(sub, options.dialect)
    for (let i = 0; i < subCmds.length; i++) visit(subCmds[i]!, options.dialect, subCmds, i)
  }
  return findings
}

/** `git show HEAD:.env` style refs and `@file` arguments reduce to the path. */
function stripRef(arg: string): string {
  return arg.replace(/^@/, '')
}

/** Secret-looking variables referenced in a command: `$NAME`, `${NAME}`, `$env:NAME`, `%NAME%`, `GetEnvironmentVariable('NAME')`. */
export function secretVars(text: string, isSecretVar: (name: string) => boolean): string[] {
  const names = new Set<string>()
  for (const m of text.matchAll(/\$\{?(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}?|%([A-Za-z_][A-Za-z0-9_]*)%|GetEnvironmentVariable\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/gi)) {
    const n = m[1] ?? m[2] ?? m[3]
    if (n !== undefined && isSecretVar(n)) names.add(n)
  }
  return [...names]
}
