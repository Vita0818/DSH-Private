/** Local credentials for saved models and accounts in the private Desktop profile. */

import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import { loadOptionalPatches } from '@deepseek-ai/dsh-app-boot'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { CredentialProvider, credentialKeyScope, type CredentialKey, type CredentialRecord, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import { CREDENTIALS_FILENAME, LocalCredentialProvider, parseCredentialsDocument } from '@deepseek-ai/dsh-credentials-local'

const modelRecordScopes = new Set(['deepseek-account-platform', 'llm-pi-ai'])

function recordIsRetained(key: CredentialKey): boolean {
  return modelRecordScopes.has(credentialKeyScope(key))
}

/** Read the ordinary model credential-reference fields owned by the supported adapters. */
function collectReferences(value: unknown, refs: Set<string>): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return
  const config = value as Record<string, unknown>
  if (typeof config.apiKeyEnv === 'string') refs.add(config.apiKeyEnv)
  const providers = config.providers
  if (providers === null || typeof providers !== 'object' || Array.isArray(providers)) return
  for (const provider of Object.values(providers as Record<string, unknown>)) {
    if (provider !== null && typeof provider === 'object' && 'apiKeyEnv' in provider && typeof provider.apiKeyEnv === 'string') {
      refs.add(provider.apiKeyEnv)
    }
  }
}

/** Read the persistence locations supplied by the private Desktop shell. */
export function desktopModelStorage() {
  const directory = process.env.DSH_DESKTOP_PRIVATE_ROOT ? process.env.DSH_DESKTOP_CONNECTIONS : undefined
  if (!directory) return undefined
  const ids = (process.env.DSH_DESKTOP_MODEL_ENTRIES ?? '').split(',').filter(Boolean)
  if (ids.length === 0) throw new Error('Desktop model storage requires its model profile entry ids')
  return { directory, ids }
}

/** Route model credentials to a second instance of the ordinary local credentials provider. */
export class DesktopModelCredentials extends CredentialProvider {
  static inject = ['loader', 'profileContext']
  private transient!: CredentialProvider
  private retained!: CredentialProvider
  private readonly storage: NonNullable<ReturnType<typeof desktopModelStorage>>
  private readonly initialRefs = new Set(['DEEPSEEK_API_KEY'])

  constructor(ctx: Context) {
    super(ctx)
    const storage = desktopModelStorage()
    if (storage === undefined) throw new Error('Desktop model credentials require a private Desktop store')
    this.storage = storage
  }

  async [Service.init](): Promise<void> {
    const storage = this.storage
    const profile = this.ctx.profileContext
    for (const row of loadOptionalPatches('dsh', profile.patchPath) ?? []) {
      if (row.insert === undefined && typeof row.id === 'string' && storage.ids.includes(row.id)) collectReferences(row.config, this.initialRefs)
    }
    const local = this.ctx.isolate('credentials')
    await local.plugin(LocalCredentialProvider)
    const transient = local.get('credentials')
    if (transient === undefined || transient === this) throw new Error('Private credentials could not be started')
    this.transient = transient

    const filename = join(storage.directory, 'credentials.yaml')
    await mkdir(storage.directory, { recursive: true, mode: 0o700 })
    await withFileLock(filename, async () => {
      try {
        await readFile(filename, 'utf8')
        return
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      const source = join(profile.home, CREDENTIALS_FILENAME)
      let text: string
      try { text = await readFile(source, 'utf8') }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        text = 'version: 1\nrefs: {}\n'
      }
      const initial = parseCredentialsDocument(text, source)
      const refs = Object.fromEntries([...initial.refs].filter(([ref]) => this.initialRefs.has(ref)))
      const records = Object.fromEntries([...initial.records].filter(([key]) => recordIsRetained(key as CredentialKey)))
      await writeFileAtomic(filename, `${JSON.stringify({ version: 1, refs, records }, null, 2)}\n`, { mode: 0o600 })
    })

    const persistent = this.ctx.isolate('credentials')
    await persistent.plugin(LocalCredentialProvider, { path: filename })
    const retained = persistent.get('credentials')
    if (retained === undefined || retained === this || retained === this.transient) {
      throw new Error('Saved model credentials could not be started')
    }
    this.retained = retained
  }

  private async referenceStore(ref: CredentialRef): Promise<CredentialProvider> {
    const refs = new Set(this.initialRefs)
    const ids = this.storage.ids
    for (const entry of this.ctx.loader.entries()) {
      if (ids.includes(entry.options.id)) collectReferences(entry.options.config, refs)
    }
    if (refs.has(ref) || (await this.retained.describe(ref)).source === 'file') return this.retained
    return this.transient
  }

  private recordStore(key: CredentialKey): CredentialProvider {
    return recordIsRetained(key) ? this.retained : this.transient
  }

  override async resolve(ref: CredentialRef) { return (await this.referenceStore(ref)).resolve(ref) }
  override async describe(ref: CredentialRef) { return (await this.referenceStore(ref)).describe(ref) }
  override async set(ref: CredentialRef, value: string) { await (await this.referenceStore(ref)).set(ref, value) }
  override async unset(ref: CredentialRef) { await (await this.referenceStore(ref)).unset(ref) }
  override readRecord(key: CredentialKey) { return this.recordStore(key).readRecord(key) }
  override describeRecord(key: CredentialKey) { return this.recordStore(key).describeRecord(key) }
  override modifyRecord(key: CredentialKey, change: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>) {
    return this.recordStore(key).modifyRecord(key, change)
  }
  override deleteRecord(key: CredentialKey) { return this.recordStore(key).deleteRecord(key) }
  override async listRecords() {
    const [transient, retained] = await Promise.all([this.transient.listRecords(), this.retained.listRecords()])
    return [...transient.filter(({ key }) => !recordIsRetained(key)), ...retained.filter(({ key }) => recordIsRetained(key))]
  }
}
