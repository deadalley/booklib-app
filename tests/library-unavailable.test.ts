import type { Page } from '@playwright/test'
import { expect, makeBook, makeDb, test } from './fixtures'

/*
 * The desktop app, simulated, starting with a damaged library file. Files are
 * kept in localStorage, so they survive a reload.
 */

const DB_PATH = '/data/booklib-data.json'
const TITLE = 'Your library can’t be opened'
const DAMAGED = '{"books": ['
const library = JSON.stringify(makeDb({ books: [makeBook('Piranesi')] }))

async function openDamaged(page: Page, others: Record<string, string> = {}) {
  await page.addInitScript(
    (seed) => {
      const KEY = 'test-files'
      localStorage.setItem(
        KEY,
        localStorage.getItem(KEY) ?? JSON.stringify(seed),
      )
      const all = (): Record<string, string> =>
        JSON.parse(localStorage.getItem(KEY)!)
      ;(window as unknown as { electronAPI: unknown }).electronAPI = {
        getDbPath: async () => '/data/booklib-data.json',
        fileExists: async (path: string) => path in all(),
        readFile: async (path: string) => all()[path],
        writeFile: async (path: string, data: string) =>
          localStorage.setItem(KEY, JSON.stringify({ ...all(), [path]: data })),
        ensureDir: async () => null,
        listDir: async (dir: string) =>
          Object.keys(all())
            .filter((path) => path.startsWith(`${dir}/`))
            .map((path) => path.slice(dir.length + 1)),
        deleteFile: async () => null,
      }
    },
    { [DB_PATH]: DAMAGED, ...others },
  )
  await page.goto('/library/books')
}

const files = (page: Page): Promise<Record<string, string>> =>
  page.evaluate(() => JSON.parse(localStorage.getItem('test-files')!))

test('says so when the library cannot be opened, and tries again', async ({
  page,
}) => {
  await openDamaged(page)

  const message = page.getByRole('alert')
  await expect(message).toContainText(TITLE)
  await expect(message).toContainText('booklib-data.json')
  await expect(page.getByRole('navigation')).toHaveCount(0)
  await expect(
    message.getByRole('button', { name: 'Restore a backup' }),
  ).toHaveCount(0)
  expect(await files(page)).toEqual({ [DB_PATH]: DAMAGED })

  // Repaired by other means
  await page.evaluate(
    ([path, text]) =>
      localStorage.setItem('test-files', JSON.stringify({ [path!]: text })),
    [DB_PATH, library],
  )
  await message.getByRole('button', { name: 'Try again' }).click()

  await expect(page.getByText('Piranesi').first()).toBeVisible()
  await expect(page.getByText(TITLE)).toHaveCount(0)
})

test('restores the chosen backup and keeps the damaged library', async ({
  page,
}) => {
  const older = JSON.stringify(makeDb({ books: [makeBook('Kindred')] }))
  const backups = '/data/backups/booklib-backup_2026-11-'
  await openDamaged(page, {
    [`${backups}20T10-00-00-000Z_auto_1.json`]: older,
    [`${backups}21T10-00-00-000Z_auto_1.json`]: library,
  })

  await page.getByRole('button', { name: 'Restore a backup' }).click()
  const dialog = page.getByRole('dialog')
  // Newest first, and chosen
  const options = dialog.getByRole('radio')
  await expect(options).toHaveCount(2)
  await expect(options.first()).toContainText('21 Nov 2026')
  await expect(options.first()).toBeChecked()
  await options.last().click()
  await expect(options.last()).toBeChecked()
  await dialog.getByRole('button', { name: 'Restore' }).click()

  await expect(page.getByText('Kindred').first()).toBeVisible()
  await expect(page.getByText(TITLE)).toHaveCount(0)
  const kept = Object.entries(await files(page)).filter(([path]) =>
    path.startsWith(`${DB_PATH}.damaged-`),
  )
  expect(kept.map(([, text]) => text)).toEqual([DAMAGED])
})
