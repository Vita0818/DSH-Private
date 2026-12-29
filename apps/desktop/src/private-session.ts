/** Storage and cleanup for one private Desktop process. */

import { spawn } from 'node:child_process'
import { chmodSync, closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dump, JSON_SCHEMA, load } from 'js-yaml'

const MODEL_SETTINGS_ENTRIES = [
  'agent-default-model',
  'llm-deepseek',
  'llm-deepseek-account',
  'llm-pi-ai',
] as const

const MODEL_ROWS = new Set<string>(MODEL_SETTINGS_ENTRIES)
const WEB_ROWS = new Set([
  'web',
  'web-search-deepseek',
  'web-deepseek-api',
])

/** Paths owned by one private application launch. */
export interface DesktopPrivateSession {
  readonly root: string
  readonly home: string
  readonly connections: string
  readonly userData: string
  readonly logs: string
  readonly crashDumps: string
  readonly temp: string
  readonly agents: string
}

function readSeed(file: string, credential = false): string | undefined {
  try {
    const source = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(source)
      if (!stat.isFile() || (credential && (stat.mode & 0o077) !== 0)) return undefined
      return readFileSync(source, 'utf8')
    } finally {
      closeSync(source)
    }
  }
  catch (_error) {
    // Saved connection configuration is optional. The private run may configure its own connection.
    return undefined
  }
}

function parseSeed(file: string): unknown {
  const text = readSeed(file)
  if (text === undefined) return undefined
  try { return load(text, { schema: JSON_SCHEMA }) }
  catch (_error) {
    // Custom expressions and malformed overrides stay in the ordinary profile.
    return undefined
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

interface ConnectionPatch {
  id: string
  config: Record<string, unknown>
}

function pickConnectionPatches(value: unknown, entries: ReadonlySet<string>): ConnectionPatch[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item: unknown) => {
    const row = asRecord(item)
    const config = asRecord(row?.config)
    return typeof row?.id === 'string' && entries.has(row.id) && config !== undefined ? [{ id: row.id, config }] : []
  })
}

function readSavedModels(connections: string): ConnectionPatch[] | undefined {
  const file = join(connections, 'models.json')
  let text: string
  try { text = readFileSync(file, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let saved: unknown
  try { saved = JSON.parse(text) }
  catch { throw new Error('Saved Desktop model settings are not valid JSON') }
  const rows = pickConnectionPatches(saved, MODEL_ROWS)
  if (!Array.isArray(saved) || rows.length !== saved.length) throw new Error('Desktop model settings have an unsupported format')
  return rows
}

function seedConnections(source: string, session: DesktopPrivateSession): void {
  const destination = session.home
  for (const name of ['.credentials.yaml', '.env']) {
    const text = readSeed(join(source, name), name === '.credentials.yaml')
    if (text !== undefined) writeFileSync(join(destination, name), text, { mode: 0o600, flag: 'wx' })
  }
  const legacy = Object.entries(asRecord(parseSeed(join(source, 'settings.yaml'))) ?? {})
  const webSettings = Object.fromEntries(legacy.filter(([id]) => WEB_ROWS.has(id)))
  if (Object.keys(webSettings).length > 0) {
    writeFileSync(join(destination, 'settings.yaml'), dump(webSettings), { mode: 0o600, flag: 'wx' })
  }
  const sources = ['profiles/desktop/cordis.patch.yml', 'cordis.patch.yml'].map(name => parseSeed(join(source, name)))
  const webPatches = sources.flatMap(rows => pickConnectionPatches(rows, WEB_ROWS))
  if (webPatches.length > 0) writeFileSync(join(destination, 'cordis.patch.yml'), dump(webPatches), { mode: 0o600, flag: 'wx' })

  const models = readSavedModels(session.connections) ?? [
    ...new Map([
      ...pickConnectionPatches(legacy.map(([id, config]) => ({ id, config })), MODEL_ROWS),
      ...sources.flatMap(rows => pickConnectionPatches(rows, MODEL_ROWS)),
    ].map(row => [row.id, row])).values(),
  ]
  if (models.length > 0) {
    const profile = join(destination, 'profiles', 'desktop')
    mkdirSync(profile, { recursive: true, mode: 0o700 })
    writeFileSync(join(profile, 'cordis.patch.yml'), dump(models), { mode: 0o600, flag: 'wx' })
  }
}

/**
 * Allocate a fresh run directory and seed static connection configuration.
 * @param connectionHome - Read-only source for the saved model and web connection settings.
 * @param parent - Location for the private directory. Production uses the operating system's temporary directory.
 * @returns Canonical paths whose contents the application owns for this launch.
 */
export function createDesktopPrivateSession(connectionHome: string, parent = tmpdir()): DesktopPrivateSession {
  const root = mkdtempSync(join(realpathSync(parent), 'dsh-private-'))
  const session = {
    root,
    home: join(root, 'dsh'),
    connections: join(connectionHome, 'desktop-connections'),
    userData: join(root, 'electron'),
    logs: join(root, 'logs'),
    crashDumps: join(root, 'crashes'),
    temp: join(root, 'tmp'),
    agents: join(root, 'agents'),
  }
  try {
    chmodSync(root, 0o700)
    for (const path of [
      session.home, session.userData, session.logs, session.crashDumps, session.temp, session.agents,
      join(root, 'native-cache'), join(root, 'cache'), join(root, 'config'), join(root, 'data'), join(root, 'state'),
    ]) {
      mkdirSync(path, { mode: 0o700 })
    }
    seedConnections(connectionHome, session)
    return session
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  }
}

/**
 * Start a detached cleanup process whose lifetime is tied to the main process's IPC channel.
 * @param root - Directory created for the current application launch.
 * @returns Resolves when cleanup can run after the main process exits.
 */
export function startDesktopPrivateCleanup(root: string): Promise<void> {
  const worker = fileURLToPath(new URL('./private-session-cleanup.js', import.meta.url))
  const child = spawn(process.execPath, [worker, root], {
    detached: true,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  })
  child.unref()
  child.channel?.unref()
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('Private Desktop cleanup did not start'))
    }, 10_000)
    child.once('message', (message: unknown) => {
      clearTimeout(timer)
      if (message === 'ready') resolve()
      else reject(new Error('Private Desktop cleanup sent an invalid response'))
    })
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      reject(new Error(`Private Desktop cleanup exited (${String(code ?? signal)})`))
    })
  }).catch((error: unknown) => {
    rmSync(root, { recursive: true, force: true })
    throw error
  })
}

/**
 * Apply private storage and telemetry context to the Host and its child tools.
 * @param environment - Environment inherited from Desktop and its login shell.
 * @param session - Private directories for this launch.
 * @returns Host environment with writable application caches inside the session.
 */
export function privateDesktopHostEnvironment(
  environment: NodeJS.ProcessEnv, session: DesktopPrivateSession,
): NodeJS.ProcessEnv {
  return {
    ...environment,
    DSH_HOME: session.home,
    DSH_AGENTS_HOME: session.agents,
    DSH_DESKTOP_PRIVATE_ROOT: session.root,
    DSH_DESKTOP_CONNECTIONS: session.connections,
    DSH_DESKTOP_MODEL_ENTRIES: MODEL_SETTINGS_ENTRIES.join(','),
    DSH_TELEMETRY_DISABLED: '1',
    NARB_NATIVE_CACHE_DIR: join(session.root, 'native-cache'),
    TMPDIR: session.temp,
    TMP: session.temp,
    TEMP: session.temp,
    XDG_CACHE_HOME: join(session.root, 'cache'),
    XDG_CONFIG_HOME: join(session.root, 'config'),
    XDG_DATA_HOME: join(session.root, 'data'),
    XDG_STATE_HOME: join(session.root, 'state'),
  }
}
