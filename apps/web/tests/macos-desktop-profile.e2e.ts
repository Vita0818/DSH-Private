import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { ToolCallId, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import type {} from '@deepseek-ai/dsh-web'
import { fixtureUserPrompts, launchWebScaffold, webSnapshotMode } from './scaffold.ts'

const profiles = [
  { name: 'macOS', patch: fileURLToPath(new URL('../../desktop-host/macos-profile.patch.yml', import.meta.url)) },
  { name: 'Linux', patch: fileURLToPath(new URL('../../desktop-host/linux-profile.patch.yml', import.meta.url)) },
]
const desktopHost = fileURLToPath(new URL('../../desktop-host/package.json', import.meta.url))
const fixture = fileURLToPath(new URL('../../../snapshots/web/macos-desktop-profile/session.v4.jsonl', import.meta.url))

it.skipIf(process.platform === 'win32' || webSnapshotMode() === 'record').each(profiles)(
  'replays a shell turn and calls web search with the $name private Desktop preset',
  async ({ patch }) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-desktop-profile-replay-'))
    vi.stubEnv('DSH_WEB_SEARCH_PROVIDER', 'desktop-test-search')
    vi.stubEnv('DSH_DESKTOP_PRIVATE_ROOT', root)
    try {
      const portablePatch = join(root, 'portable.patch.yml')
      await writeFile(portablePatch, '- id: ui-cua\n  disabled: true\n')
      const scaffold = await launchWebScaffold({
        extraOverlayPath: [patch, portablePatch], extraInstallAnchors: [desktopHost], replayFixture: fixture,
      })
      try {
        const queries: string[] = []
        scaffold.ctx.web.registerSearchProvider({
          id: 'desktop-test-search',
          available: () => true,
          search: ({ query }) => {
            queries.push(query)
            return Promise.resolve({ content: 'Desktop search result', sources: [], truncated: false })
          },
        })
        expect((await scaffold.ctx.agentPresets.remoteExportList()).presets.map(preset => preset.id)).toEqual(['standard'])
        expect(scaffold.ctx.settings.describe().find(row => row.ns === 'ui-settings-account')?.value)
          .toMatchObject({ step: 'done' })
        const modelSelection = { provider: 'deepseek-official', model: 'deepseek-v4-flash' }
        const handle = await scaffold.ctx.agents.create({
          sessionId: SessionId('desktop-profile-replay'),
          meta: { cwd: scaffold.workspaceCwd, agentPreset: 'standard' },
          agentOptions: modelSelection,
          setup: agentCtx => scaffold.ctx.agentPresets.mount(agentCtx).then(() => undefined),
        })
        try {
          const names = scaffold.ctx.tools.getAll(handle.agent).map(tool => tool.name)
          expect(names).toEqual(expect.arrayContaining([
            'bash', 'glob', 'grep', 'read', 'write', 'edit', 'web_search', 'web_fetch', 'browser_start',
          ]))
          expect(names.some(name => name.startsWith('mcp__playwright-mcp__'))).toBe(false)
          expect(names.filter(name => /^(?:office_|schedule_|subagent|team_task_)/u.test(name))).toEqual([])

          const prompts = fixtureUserPrompts(await readFile(fixture, 'utf8'))
          expect(prompts).toHaveLength(1)
          const settled = scaffold.whenTurnSettled()
          handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: prompts[0]! }], source: { kind: 'user' } }))
          await settled
          const results = handle.agent.session.snapshotEvents().filter(event => event.type === 'tool/result')
          expect(results).toHaveLength(1)
          expect(JSON.stringify(results[0])).toContain('WEB_E2E_OK')

          const signal = AbortSignal.timeout(5_000)
          const search = await executeToolFixture(scaffold.ctx, {
            agent: handle.agent,
            callId: ToolCallId('desktop-search'),
            name: 'web_search',
            arguments: { queries: ['Desktop smoke query'] },
            signal,
          })
          expect(search.isError, JSON.stringify(search.content)).toBe(false)
          expect(search.content).toContainEqual(expect.objectContaining({
            type: 'text',
            text: expect.stringContaining('Desktop search result') as string,
          }))
          expect(queries).toEqual(['Desktop smoke query'])
        } finally {
          await handle.dispose()
        }
      } finally {
        await scaffold.close()
      }
    } finally {
      vi.unstubAllEnvs()
      await rm(root, { recursive: true, force: true })
    }
  },
  60_000,
)
