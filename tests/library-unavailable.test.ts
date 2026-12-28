import { expect, makeBook, makeDb, test } from './fixtures'

/*
 * The desktop app, simulated, with a library file that can't be opened until
 * localStorage says it's repaired.
 */

const library = JSON.stringify(makeDb({ books: [makeBook('Piranesi')] }))

test('says so when the library cannot be opened, and tries again', async ({
  page,
}) => {
  await page.addInitScript((text) => {
    const write = async () => localStorage.setItem('test-written', 'yes')
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      getDbPath: async () => '/data/booklib-data.json',
      fileExists: async () => true,
      readFile: async () =>
        localStorage.getItem('test-repaired') ? text : text.slice(0, 40),
      writeFile: write,
      ensureDir: async () => null,
      listDir: async () => [],
      deleteFile: async () => null,
    }
  }, library)
  await page.goto('/library/books')

  const message = page.getByRole('alert')
  await expect(message).toContainText('Your library can’t be opened')
  await expect(message).toContainText('booklib-data.json')
  await expect(page.getByRole('navigation')).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('test-written'))).toBe(
    null,
  )

  await page.evaluate(() => localStorage.setItem('test-repaired', 'yes'))
  await message.getByRole('button', { name: 'Try again' }).click()

  await expect(message).toHaveCount(0)
  await expect(page.getByText('Piranesi').first()).toBeVisible()
})
