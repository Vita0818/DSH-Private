/** Retained profile configs written beside the profile patch, and rollback when the retained file rejects the write. */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { FiberState } from '@deepseek-ai/cordis'
import { editorProfile, PROBE, TEMPLATE } from './profile-fixture.ts'

function retainedPath(home: string): string {
  return join(home, 'desktop-connections', 'models.json')
}

it('writes retained profile configs, keeps other stored ids, and deletes a reset config', async () => {
  const { ctx, profile, row, read } = await editorProfile({
    bundle: [{ id: 'base', name: PROBE, config: { label: 'bundle' } }],
  })
  const filename = retainedPath(profile.home)
  ctx.configEditor.retainEntries(filename, ['base', 'other'])
  await ctx.configEditor.editRow(row('base'), () => ({ label: 'profile' }))
  expect(read()).toContain('label: profile')
  expect(statSync(join(profile.home, 'desktop-connections')).mode & 0o777).toBe(0o700)
  expect(statSync(filename).mode & 0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(filename, 'utf8'))).toEqual([{ id: 'base', config: { label: 'profile' } }])

  writeFileSync(filename, JSON.stringify([
    { id: 'base', config: { label: 'profile' } },
    { id: 'other', config: { label: 'kept' } },
  ]), { mode: 0o600 })
  await ctx.configEditor.editRow(row('base'), () => ({ label: 'second' }))
  expect(JSON.parse(readFileSync(filename, 'utf8'))).toEqual([
    { id: 'base', config: { label: 'second' } },
    { id: 'other', config: { label: 'kept' } },
  ])

  await ctx.configEditor.editRow(row('base'), (_current, inherited) => inherited)
  expect(read()).toBe(TEMPLATE)
  expect(JSON.parse(readFileSync(filename, 'utf8'))).toEqual([{ id: 'other', config: { label: 'kept' } }])
})

it('leaves the retained file untouched for rows outside retention and for home patch edits', async () => {
  const { ctx, profile, row, read } = await editorProfile({
    bundle: [
      { id: 'base', name: PROBE, config: { label: 'bundle' } },
      { id: 'other', name: PROBE, config: { label: 'bundle' } },
      { id: 'third', name: PROBE, config: { label: 'bundle' } },
    ],
    home: '- id: base\n  config:\n    label: home\n',
  })
  const filename = retainedPath(profile.home)
  ctx.configEditor.retainEntries(filename, ['other'])
  await ctx.configEditor.editRow(row('base'), () => ({ label: 'home-edited' }))
  expect(readFileSync(join(profile.home, 'cordis.patch.yml'), 'utf8')).toContain('label: home-edited')
  expect(existsSync(filename)).toBe(false)
  await ctx.configEditor.editRow(row('third'), () => ({ label: 'profile-edited' }))
  expect(read()).toContain('label: profile-edited')
  expect(existsSync(filename)).toBe(false)
  await ctx.configEditor.editRow(row('other'), () => ({ label: 'retained-edited' }))
  expect(JSON.parse(readFileSync(filename, 'utf8'))).toEqual([{ id: 'other', config: { label: 'retained-edited' } }])
})

it('refuses duplicate retention registration', async () => {
  const { ctx, profile } = await editorProfile()
  const filename = retainedPath(profile.home)
  ctx.configEditor.retainEntries(filename, ['base'])
  expect(() => { ctx.configEditor.retainEntries(filename, ['base']) }).toThrow('Configuration retention is already configured')
})

it('rejects a retained config changed by another instance and restores the profile patch', async () => {
  const patch = '- id: base\n  config:\n    label: old\n'
  const { ctx, profile, row, read } = await editorProfile({
    bundle: [{ id: 'base', name: PROBE, config: { label: 'bundle' } }],
    patch,
  })
  const filename = retainedPath(profile.home)
  mkdirSync(join(profile.home, 'desktop-connections'), { recursive: true })
  const stored = '[{"id":"base","config":{"label":"other-instance"}}]\n'
  writeFileSync(filename, stored, { mode: 0o600 })
  ctx.configEditor.retainEntries(filename, ['base'])
  await expect(ctx.configEditor.editRow(row('base'), () => ({ label: 'new' })))
    .rejects.toThrow('Configuration for "base" changed in another Desktop instance')
  expect(read()).toBe(patch)
  expect(readFileSync(filename, 'utf8')).toBe(stored)
  expect(row('base').fiber?.state).toBe(FiberState.ACTIVE)
  expect(row('base').options.config).toEqual({ label: 'old' })
})

it.each([
  ['not valid JSON', '{not json', 'Retained configuration is not valid JSON'],
  ['not a list', '{}', 'Retained configuration must be a list'],
  ['a non-object config', '[{"id":"base","config":[]}]', 'Retained configuration must be an object'],
])('rejects a retained file that is %s and restores the profile patch', async (_case, stored, message) => {
  const patch = '- id: base\n  config:\n    label: old\n'
  const { ctx, profile, row, read } = await editorProfile({
    bundle: [{ id: 'base', name: PROBE, config: { label: 'bundle' } }],
    patch,
  })
  const filename = retainedPath(profile.home)
  mkdirSync(join(profile.home, 'desktop-connections'), { recursive: true })
  writeFileSync(filename, stored, { mode: 0o600 })
  ctx.configEditor.retainEntries(filename, ['base'])
  await expect(ctx.configEditor.editRow(row('base'), () => ({ label: 'new' }))).rejects.toThrow(message)
  expect(read()).toBe(patch)
  expect(readFileSync(filename, 'utf8')).toBe(stored)
})

it('does not write retained configs when the profile reconciliation rejects the change', async () => {
  const { ctx, profile, row, read } = await editorProfile({
    bundle: [{ id: 'base', name: PROBE, config: { label: 'bundle' } }],
  })
  const filename = retainedPath(profile.home)
  ctx.configEditor.retainEntries(filename, ['base'])
  await expect(ctx.configEditor.editRow(row('base'), () => ({ fail: 'refused' }))).rejects.toThrow('base (cordis:probe): Error: refused')
  expect(read()).toBe(TEMPLATE)
  expect(existsSync(filename)).toBe(false)
})

it('restores the profile patch when writing the retained file fails after reconciliation', async () => {
  const patch = '- id: base\n  config:\n    label: old\n'
  const { ctx, profile, row, read } = await editorProfile({
    bundle: [{ id: 'base', name: PROBE, config: { label: 'bundle' } }],
    patch,
  })
  const filename = retainedPath(profile.home)
  mkdirSync(filename, { recursive: true })
  ctx.configEditor.retainEntries(filename, ['base'])
  await expect(ctx.configEditor.editRow(row('base'), () => ({ label: 'new' }))).rejects.toThrow()
  expect(read()).toBe(patch)
  expect(row('base').fiber?.state).toBe(FiberState.ACTIVE)
  expect(row('base').options.config).toEqual({ label: 'old' })
})
