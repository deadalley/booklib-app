import type { Adapter } from 'lowdb'
import { handleFileError } from '~/utils/error-handling'

type FilesystemModule = typeof import('@capacitor/filesystem')

// Loaded lazily so the web and Electron bundles never evaluate the plugin.
let filesystemModule: Promise<FilesystemModule> | null = null
function loadFilesystem(): Promise<FilesystemModule> {
  filesystemModule ??= import('@capacitor/filesystem')
  return filesystemModule
}

// The plugin's error code for a file that doesn't exist
const FILE_NOT_FOUND = 'OS-PLUG-FILE-0008'

/**
 * LowDB adapter for the Android app (Capacitor). The database is a JSON file
 * in the app's private data directory, which survives app updates and is not
 * cleared like WebView storage can be.
 *
 * Writes are crash-safe without relying on an atomic rename: the full content
 * is written to `<file>.tmp` first, then to the file itself, and the temp copy
 * is removed afterwards. If the app dies while the file itself is being
 * written, the next read finds it unreadable and recovers from the temp copy.
 */
export class CapacitorAdapter<T> implements Adapter<T> {
  private readonly tempPath: string

  constructor(private readonly filePath: string) {
    this.tempPath = `${filePath}.tmp`
  }

  // Returns null only when the file doesn't exist
  private async readText(path: string): Promise<string | null> {
    const { Filesystem, Directory, Encoding } = await loadFilesystem()
    try {
      const { data } = await Filesystem.readFile({
        path,
        directory: Directory.Data,
        encoding: Encoding.UTF8,
      })
      return typeof data === 'string' ? data : ''
    } catch (error) {
      if ((error as { code?: string }).code === FILE_NOT_FOUND) return null
      throw handleFileError('read', path, error)
    }
  }

  // Returns null only when there is no database yet. Any other problem must
  // throw: the caller takes null for a new, empty library and would save that
  // over the real one.
  async read(): Promise<T | null> {
    const text = await this.readText(this.filePath)
    if (text !== null) {
      try {
        return JSON.parse(text) as T
      } catch {
        // Half-written: recover from the temp copy below
      }
    }

    const tempText = await this.readText(this.tempPath)
    if (tempText !== null) {
      try {
        return JSON.parse(tempText) as T
      } catch {
        // Not usable either
      }
    }

    // A broken temp copy on its own is a first save that never finished
    if (text === null) return null
    throw new Error(`Invalid JSON in ${this.filePath}`)
  }

  /** Copies the file as it is, even if it isn't valid JSON */
  async copyTo(path: string): Promise<void> {
    const text = await this.readText(this.filePath)
    if (text === null) return
    const { Filesystem, Directory, Encoding } = await loadFilesystem()
    await Filesystem.writeFile({
      path,
      data: text,
      directory: Directory.Data,
      encoding: Encoding.UTF8,
    })
  }

  async write(data: T): Promise<void> {
    const { Filesystem, Directory, Encoding } = await loadFilesystem()
    const json = JSON.stringify(data, null, 2)
    try {
      for (const path of [this.tempPath, this.filePath]) {
        await Filesystem.writeFile({
          path,
          data: json,
          directory: Directory.Data,
          encoding: Encoding.UTF8,
          recursive: true,
        })
      }
    } catch (error) {
      throw handleFileError('write', this.filePath, error)
    }
    try {
      await Filesystem.deleteFile({
        path: this.tempPath,
        directory: Directory.Data,
      })
    } catch {
      // The main file is already saved; a leftover temp copy is harmless
    }
  }
}
