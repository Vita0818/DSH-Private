import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { createDesktopPrivateSession, privateDesktopHostEnvironment } from '../src/private-session.ts'

const worker = fileURLToPath(new URL('../src/private-session-cleanup.ts', import.meta.url))

function fixture(): string {
  const parent = mkdtempSync(join(tmpdir(), 'dsh-private-test-'))
  onTestFinished(() => { rmSync(parent, { recursive: true, force: true }) })
  return parent
}

it.skipIf(process.platform === 'win32')('starts each run fresh and reads only the saved connection inputs', () => {
  const parent = fixture()
  const ordinary = join(parent, 'ordinary')
  mkdirSync(join(ordinary, 'profiles', 'desktop'), { recursive: true })
  mkdirSync(join(ordinary, 'sessions'))
  writeFileSync(join(ordinary, 'sessions', 'old.jsonl'), 'Ordinary history')
  writeFileSync(join(ordinary, '.credentials.yaml'), 'fixture: existing', { mode: 0o600 })
  writeFileSync(join(ordinary, '.env'), 'DEEPSEEK_API_KEY=keyless-fixture')
  writeFileSync(join(ordinary, 'profiles', 'desktop', 'cordis.patch.yml'),
    '- id: llm-pi-ai\n  config: { providers: {} }\n- id: session-persistence-jsonl\n  config: { root: /ordinary }\n')
  writeFileSync(join(ordinary, 'settings.yaml'), 'llm-deepseek: { baseURL: http://127.0.0.1:8081 }\n')
  const first = createDesktopPrivateSession(ordinary, parent)
  writeFileSync(join(first.home, '.credentials.yaml'), 'fixture: edited inside the run')
  writeFileSync(join(first.userData, 'cache'), 'Run cache')
  const second = createDesktopPrivateSession(ordinary, parent)

  expect(first.root).not.toBe(second.root)
  expect(statSync(second.root).mode & 0o777).toBe(0o700)
  expect(statSync(join(second.home, '.credentials.yaml')).mode & 0o777).toBe(0o600)
  expect(existsSync(join(second.home, 'sessions'))).toBe(false)
  expect(existsSync(join(second.userData, 'cache'))).toBe(false)
  const models = readFileSync(join(second.home, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')
  expect(models).toContain('llm-pi-ai')
  expect(models).not.toContain('/ordinary')
  expect(models).toContain('http://127.0.0.1:8081')
  expect(readFileSync(join(second.home, '.credentials.yaml'), 'utf8')).toBe('fixture: existing')
  expect(readFileSync(join(ordinary, '.credentials.yaml'), 'utf8')).toBe('fixture: existing')
  expect(readFileSync(join(ordinary, 'sessions', 'old.jsonl'), 'utf8')).toBe('Ordinary history')

  const environment = privateDesktopHostEnvironment({ DSH_HOME: ordinary, TMPDIR: ordinary, PATH: '/bin' }, second)
  expect(environment).toMatchObject({
    DSH_HOME: second.home,
    TMPDIR: second.temp,
    DSH_AGENTS_HOME: second.agents,
    DSH_DESKTOP_CONNECTIONS: join(ordinary, 'desktop-connections'),
    XDG_CACHE_HOME: join(second.root, 'cache'),
    DSH_TELEMETRY_DISABLED: '1',
    PATH: '/bin',
  })
  for (const path of ['native-cache', 'cache', 'config', 'data', 'state']) {
    expect(statSync(join(second.root, path)).mode & 0o777).toBe(0o700)
  }
})

it.skipIf(process.platform === 'win32')('uses saved model preferences and keeps an explicit reset across launches', () => {
  const parent = fixture()
  const ordinary = join(parent, 'ordinary')
  const saved = join(ordinary, 'desktop-connections')
  mkdirSync(saved, { recursive: true, mode: 0o700 })
  writeFileSync(join(ordinary, 'cordis.patch.yml'), '- id: agent-default-model\n  config: { model: old-model }\n')
  const models = join(saved, 'models.json')
  writeFileSync(models, JSON.stringify([{ id: 'agent-default-model', config: { model: 'saved-model' } }]), { mode: 0o600 })
  const first = createDesktopPrivateSession(ordinary, parent)
  expect(readFileSync(join(first.home, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')).toContain('saved-model')
  writeFileSync(models, '[]\n', { mode: 0o600 })
  const reset = createDesktopPrivateSession(ordinary, parent)
  expect(existsSync(join(reset.home, 'profiles', 'desktop', 'cordis.patch.yml'))).toBe(false)
})

it.skipIf(process.platform === 'win32')('keeps run data while its owner is connected and removes it on disconnect', async () => {
  const parent = fixture()
  const session = createDesktopPrivateSession(join(parent, 'empty-seed'), parent)
  writeFileSync(join(session.home, 'conversation'), 'Private conversation')
  writeFileSync(join(session.userData, 'cache'), 'Private cache')
  writeFileSync(join(parent, 'external-file'), 'Deliberate external output')
  symlinkSync(join(parent, 'external-file'), join(session.home, 'link'))
  const child = spawn(process.execPath, [worker, session.root], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  onTestFinished(() => { child.kill() })
  const exit = once(child, 'exit')
  const [message] = await once(child, 'message') as [unknown]
  expect(message).toBe('ready')
  expect(existsSync(join(session.home, 'conversation'))).toBe(true)
  child.disconnect()
  await expect(exit).resolves.toEqual([0, null])
  expect(existsSync(session.root)).toBe(false)
  expect(readFileSync(join(parent, 'external-file'), 'utf8')).toBe('Deliberate external output')
})

it.skipIf(process.platform === 'win32')('refuses a symlink as a cleanup root', async () => {
  const parent = fixture()
  const target = join(parent, 'ordinary')
  mkdirSync(target)
  writeFileSync(join(target, 'history'), 'Keep')
  const link = join(parent, 'dsh-private-ABC123')
  symlinkSync(target, link)
  const child = spawn(process.execPath, [worker, link], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  onTestFinished(() => { child.kill() })
  const [code] = await once(child, 'exit') as [number | null]
  expect(code).not.toBe(0)
  expect(readFileSync(join(target, 'history'), 'utf8')).toBe('Keep')
})

it.skipIf(process.platform === 'win32')('leaves a replacement directory intact at the cleanup path', async () => {
  const parent = fixture()
  const session = createDesktopPrivateSession(join(parent, 'empty-seed'), parent)
  const child = spawn(process.execPath, [worker, session.root], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  onTestFinished(() => { child.kill() })
  const exit = once(child, 'exit') as Promise<[number | null]>
  await once(child, 'message')
  renameSync(session.root, join(parent, 'run-moved'))
  mkdirSync(session.root, { mode: 0o700 })
  writeFileSync(join(session.root, 'external-file'), 'Keep')
  child.disconnect()
  const [code] = await exit
  expect(code).not.toBe(0)
  expect(readFileSync(join(session.root, 'external-file'), 'utf8')).toBe('Keep')
})
