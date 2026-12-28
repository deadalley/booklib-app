import fs from 'node:fs/promises'

const RETRIES = 5
const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Tries again a few times: on Windows, antivirus and search indexers can
// briefly lock a file and make operations on it fail with EPERM/EBUSY.
async function retryWhileLocked<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= RETRIES || !code || !RETRYABLE_CODES.has(code)) {
        throw error
      }
      await sleep(50 * 2 ** attempt)
    }
  }
}

export function renameWithRetry(from: string, to: string): Promise<void> {
  return retryWhileLocked(() => fs.rename(from, to))
}

export function readTextFile(filePath: string): Promise<string> {
  return retryWhileLocked(() => fs.readFile(filePath, 'utf-8'))
}

// False only when the file isn't there. Not being able to tell is an error:
// callers create a new file when there is none.
export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await retryWhileLocked(() => fs.access(filePath))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

// Writes the whole file or nothing: the data goes to a temp file next to the
// target, is flushed to disk, then renamed over the target. A crash mid-write
// leaves the previous file intact instead of a truncated one.
export async function atomicWriteFile(
  filePath: string,
  data: string | Uint8Array,
): Promise<void> {
  const tmpPath = `${filePath}.tmp`

  try {
    const handle = await fs.open(tmpPath, 'w')
    try {
      await handle.writeFile(data, typeof data === 'string' ? 'utf-8' : null)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await renameWithRetry(tmpPath, filePath)
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => {})
    throw error
  }
}
