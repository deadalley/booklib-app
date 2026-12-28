import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '~/types/api'
import { BookLibDataManagementService } from './data-management'

const PATH = '/data/booklib-data.json'
const DAMAGED = '{"books": ['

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

const backup = {
  authors: [],
  books: [],
  collections: [
    {
      id: 'c1',
      name: 'Shelf',
      created_at: '',
      updated_at: '2026-01-01T00:00:00.000Z',
    },
  ],
  'collection-book': [],
  goals: [],
} as unknown as Database

const copies = () => [...files.keys()].filter((path) => path !== PATH)

describe('recovering a library that cannot be opened', () => {
  let service: BookLibDataManagementService

  beforeEach(() => {
    files.clear()
    vi.stubGlobal('electronAPI', electronAPI)
    service = new BookLibDataManagementService()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('replaces it with a backup and keeps a copy', async () => {
    files.set(PATH, DAMAGED)

    await service.recoverLibrary(backup)

    const names = (await service.getCollections()).map(({ name }) => name)
    expect(names).toContain('Shelf')
    expect(copies()).toEqual([
      expect.stringMatching(/^\/data\/booklib-data\.json\.damaged-/),
    ])
    expect(files.get(copies()[0]!)).toBe(DAMAGED)
  })

  it('keeps when records were changed, so newer ones in a sync folder win', async () => {
    files.set(PATH, DAMAGED)

    await service.recoverLibrary(backup)

    const [collection] = JSON.parse(files.get(PATH)!).collections
    expect(collection.updated_at).toBe('2026-01-01T00:00:00.000Z')
  })

  it('replaces nothing when a copy cannot be kept', async () => {
    files.set(PATH, DAMAGED)
    electronAPI.writeFile.mockRejectedValueOnce(new Error('ENOSPC'))

    await expect(service.recoverLibrary(backup)).rejects.toThrow('ENOSPC')

    expect([...files]).toEqual([[PATH, DAMAGED]])
  })

  it('replaces nothing when the library can be opened again', async () => {
    const healthy = JSON.stringify({ ...backup, version: 1, collections: [] })
    files.set(PATH, healthy)
    await service.initialize()
    const before = [...files]

    await expect(
      new BookLibDataManagementService().recoverLibrary(backup),
    ).rejects.toThrow(/can be opened again/)

    expect([...files]).toEqual(before)
  })

  it('replaces nothing with something that is not a library', async () => {
    files.set(PATH, DAMAGED)

    await expect(
      service.recoverLibrary({ books: [] } as unknown as Database),
    ).rejects.toThrow(/isn’t a BookLib library/)

    expect([...files]).toEqual([[PATH, DAMAGED]])
  })
})
