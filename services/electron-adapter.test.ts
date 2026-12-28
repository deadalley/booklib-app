import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ElectronAdapter } from './electron-adapter'
import { BookLibDataManagementService } from './data-management'

const PATH = '/data/booklib-data.json'

// In-memory stand-in for the main process's file handlers
const files = new Map<string, string>()

const electronAPI = {
  getDbPath: vi.fn(async () => PATH),
  fileExists: vi.fn(async (path: string) => files.has(path)),
  readFile: vi.fn(async (path: string) => files.get(path)!),
  writeFile: vi.fn(async (path: string, data: string) => {
    files.set(path, data)
  }),
  ensureDir: vi.fn(async () => {}),
}

const locked = () => new Error('EBUSY: resource busy or locked')

describe('ElectronAdapter', () => {
  beforeEach(() => {
    files.clear()
    vi.stubGlobal('electronAPI', electronAPI)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('returns null when there is no database yet', async () => {
    expect(await new ElectronAdapter(PATH).read()).toBeNull()
  })

  it('writes the database and reads it back', async () => {
    const adapter = new ElectronAdapter<{ books: string[] }>(PATH)

    await adapter.write({ books: ['Kindred'] })

    expect(await adapter.read()).toEqual({ books: ['Kindred'] })
  })

  it('rejects when the database exists but cannot be read', async () => {
    files.set(PATH, '{}')
    electronAPI.readFile.mockRejectedValueOnce(locked())

    await expect(new ElectronAdapter(PATH).read()).rejects.toThrow(/EBUSY/)
  })

  it('rejects when it cannot tell whether the database exists', async () => {
    electronAPI.fileExists.mockRejectedValueOnce(locked())

    await expect(new ElectronAdapter(PATH).read()).rejects.toThrow(/EBUSY/)
  })

  it('rejects when the database is not valid JSON', async () => {
    files.set(PATH, '{"books": [')

    await expect(new ElectronAdapter(PATH).read()).rejects.toThrow(
      /Invalid JSON/,
    )
  })

  it('never replaces a library that cannot be read', async () => {
    const service = new BookLibDataManagementService()
    const shelf = { books: [], createdAt: '' }
    await service.createCollection({ ...shelf, id: 'c1', name: 'Shelf' })
    const saved = files.get(PATH)
    electronAPI.readFile.mockRejectedValueOnce(locked())

    await expect(
      service.createCollection({ ...shelf, id: 'c2', name: 'New' }),
    ).rejects.toThrow(/EBUSY/)

    expect(saved).toContain('Shelf')
    expect(files.get(PATH)).toBe(saved)
  })
})
