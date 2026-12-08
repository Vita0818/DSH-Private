/** Remove the run directory after the owning application process disconnects. */

import { once } from 'node:events'
import { lstat, rm } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'

async function main(): Promise<void> {
  const root = process.argv[2]
  if (typeof process.send !== 'function' || root === undefined || !isAbsolute(root)
    || !/^dsh-private-[A-Za-z0-9]{6}$/u.test(basename(root))) {
    throw new Error('Invalid private Desktop cleanup request')
  }
  const directory = await lstat(root)
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0) {
    throw new Error('Private Desktop directory has invalid ownership or permissions')
  }
  if (process.connected) {
    const disconnected = once(process, 'disconnect')
    process.send('ready', () => undefined)
    await disconnected
  }
  const remaining = await lstat(root).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (remaining === undefined) return
  if (remaining.dev !== directory.dev || remaining.ino !== directory.ino) {
    throw new Error('Private Desktop directory was replaced before cleanup')
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

if (import.meta.main) await main()
