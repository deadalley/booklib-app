import type { Adapter } from 'lowdb'
import { handleFileError } from '~/utils/error-handling'

export class ElectronAdapter<T> implements Adapter<T> {
  private filePath: string

  constructor(filePath: string) {
    this.filePath = filePath
  }

  // Returns null only when there is no file yet. Any other problem must throw:
  // the caller takes null for a new, empty library and would save that over
  // the real one.
  async read(): Promise<T | null> {
    if (typeof window === 'undefined' || !window.electronAPI) {
      throw new Error('ElectronAPI not available')
    }

    const exists = await window.electronAPI.fileExists(this.filePath)
    if (!exists) return null

    const data = await window.electronAPI.readFile(this.filePath)
    try {
      return JSON.parse(data) as T
    } catch {
      throw new Error(`Invalid JSON in ${this.filePath}`)
    }
  }

  async write(data: T): Promise<void> {
    try {
      // Check if we're in an Electron environment
      if (typeof window === 'undefined' || !window.electronAPI) {
        throw new Error('ElectronAPI not available')
      }

      // Ensure directory exists
      // Handle both Unix (/) and Windows (\) path separators for cross-platform compatibility
      const lastSlash = Math.max(
        this.filePath.lastIndexOf('/'),
        this.filePath.lastIndexOf('\\'),
      )
      const dirPath = lastSlash > 0 ? this.filePath.substring(0, lastSlash) : ''
      if (dirPath) {
        await window.electronAPI.ensureDir(dirPath)
      }

      // Write file
      const jsonData = JSON.stringify(data, null, 2)
      await window.electronAPI.writeFile(this.filePath, jsonData)
    } catch (error) {
      throw handleFileError('write', this.filePath, error)
    }
  }
}
