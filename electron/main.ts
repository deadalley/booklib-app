import * as Sentry from '@sentry/electron/main'
import { app, BrowserWindow, dialog, ipcMain, net, protocol } from 'electron'
import path from 'node:path'
import fs from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'url'
import { handleFileError } from '../utils/error-handling'
import { logger } from '../utils/logger'
import { COVER_PROTOCOL, CoverStore, downloadCoverImage } from './covers'
import { EbookStore, type EbookFormat } from './ebooks'
import { atomicWriteFile, fileExists, readTextFile } from './fs-utils'

const isDevelopment = process.env.NODE_ENV === 'development'

// Only report errors when a DSN is configured (e.g. in release builds).
if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || 'development',
    beforeSend(event) {
      if (isDevelopment) {
        logger.debug({ event }, 'Sentry main process event')
      }
      return event
    },
  })
}

process.on('uncaughtException', (error) => {
  logger.error({ error }, 'Uncaught Exception in main process')
  Sentry.captureException(error)
})

process.on('unhandledRejection', (reason, promise) => {
  logger.error({ reason, promise }, 'Unhandled Rejection in main process')
  Sentry.captureException(reason)
})

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
// The built directory structure
//
// ├─┬ dist-electron
// │ ├─┬ main
// │ │ └── index.js
// │ ├─┬ preload
// │ │ └── index.js
// │ ├─┬ renderer
// │ │ └── index.html
process.env.APP_ROOT = path.join(__dirname, '..')

export const MAIN_DIST = path.join(process.env.APP_ROOT, 'dist-electron')
export const RENDERER_DIST = path.join(process.env.APP_ROOT, '.output/public')

process.env.VITE_PUBLIC = process.env.VITE_DEV_SERVER_URL
  ? path.join(process.env.APP_ROOT, 'public')
  : RENDERER_DIST

let win: BrowserWindow | null

// Must run before the app is ready. `standard` + `secure` let <img> tags load
// booklib-cover:// URLs like any https resource.
protocol.registerSchemesAsPrivileged([
  {
    scheme: COVER_PROTOCOL,
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
])

let coverStore: CoverStore
let ebookStore: EbookStore

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 832,
    minWidth: 400,
    minHeight: 500,
    title: 'BookLib',
    icon: path.join(process.env.VITE_PUBLIC || RENDERER_DIST, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(MAIN_DIST, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      // NODE_ENV is not set in packaged apps, so rely on app.isPackaged
      webSecurity: app.isPackaged,
    },
    show: false, // Don't show until ready to avoid flash
  })

  // Add debugging for loading events
  if (isDevelopment) {
    win.webContents.on(
      'did-fail-load',
      (event, errorCode, errorDescription, validatedURL) => {
        logger.error(
          { errorCode, errorDescription, validatedURL },
          'Failed to load page',
        )
      },
    )

    win.webContents.on('did-finish-load', () => {
      logger.debug('Page finished loading')
    })

    win.webContents.on(
      'console-message',
      (event, level, message, _line, _sourceId) => {
        logger.debug({ level, message }, 'Console message from renderer')
      },
    )
  }

  if (process.env.VITE_DEV_SERVER_URL) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL)
    if (isDevelopment) {
      win.webContents.openDevTools()
    }
  } else {
    const vitePublic = process.env.VITE_PUBLIC || RENDERER_DIST
    const htmlPath = path.join(vitePublic, '200.html')
    if (isDevelopment) {
      logger.debug({ htmlPath }, 'Loading file from path')
    }
    win
      .loadFile(htmlPath)
      .then(() => {
        if (isDevelopment) {
          logger.debug('File loaded successfully')
        }
      })
      .catch((error) => {
        logger.error({ error, htmlPath }, 'Failed to load file')
      })
  }

  // Show window when ready
  win.once('ready-to-show', () => {
    win?.show()
    win?.focus()
  })
}

function initIpc() {
  ipcMain.handle('app-start-time', () => new Date().toLocaleString())

  // Database file operations
  ipcMain.handle('db:getPath', () => {
    const userDataPath = app.getPath('userData')
    return path.join(userDataPath, 'booklib-data.json')
  })

  ipcMain.handle('file:read', async (_, filePath: string) => {
    try {
      return await readTextFile(filePath)
    } catch (error) {
      logger.error({ error, filePath }, 'File read error')
      Sentry.captureException(error)
      throw handleFileError('read', filePath, error)
    }
  })

  ipcMain.handle('file:write', async (_, filePath: string, data: string) => {
    try {
      await atomicWriteFile(filePath, data)
    } catch (error) {
      logger.error({ error, filePath }, 'File write error')
      Sentry.captureException(error)
      throw handleFileError('write', filePath, error)
    }
  })

  ipcMain.handle('file:exists', async (_, filePath: string) => {
    try {
      return await fileExists(filePath)
    } catch (error) {
      logger.error({ error, filePath }, 'File check error')
      Sentry.captureException(error)
      throw handleFileError('read', filePath, error)
    }
  })

  ipcMain.handle('dir:ensure', async (_, dirPath: string) => {
    try {
      await fs.mkdir(dirPath, { recursive: true })
    } catch (error) {
      logger.error({ error, dirPath }, 'Directory creation error')
      Sentry.captureException(error)
      throw handleFileError('ensure', dirPath, error)
    }
  })

  // File names in a folder (backups, the sync folder). Missing folder: none.
  ipcMain.handle('dir:list', async (_, dirPath: string) => {
    try {
      return await fs.readdir(dirPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      logger.error({ error, dirPath }, 'Directory list error')
      throw handleFileError('read', dirPath, error)
    }
  })

  ipcMain.handle('file:delete', async (_, filePath: string) => {
    try {
      await fs.rm(filePath, { force: true })
    } catch (error) {
      logger.error({ error, filePath }, 'File delete error')
      throw handleFileError('write', filePath, error)
    }
  })

  // The folder BookLib syncs through (e.g. inside Dropbox or Syncthing)
  ipcMain.handle('dialog:pickFolder', async () => {
    const options: Electron.OpenDialogOptions = {
      title: 'Choose a sync folder',
      buttonLabel: 'Use this folder',
      properties: ['openDirectory', 'createDirectory'],
    }
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  // Book covers
  ipcMain.handle(
    'cover:save',
    async (_, id: string, bytes: Uint8Array, mimeType: string) => {
      try {
        return await coverStore.save(id, bytes, mimeType)
      } catch (error) {
        logger.error({ error, id, mimeType }, 'Cover save error')
        Sentry.captureException(error)
        throw error
      }
    },
  )

  // A cover found by an ISBN lookup. Fetched here rather than in the
  // renderer, where the image hosts' missing CORS headers would block it.
  ipcMain.handle('cover:download', async (_, id: string, url: string) => {
    try {
      const { bytes, mimeType } = await downloadCoverImage(url, (target) =>
        net.fetch(target),
      )
      return await coverStore.save(id, bytes, mimeType)
    } catch (error) {
      logger.error({ error, id, url }, 'Cover download error')
      Sentry.captureException(error)
      throw error
    }
  })

  // Ebook files for the built-in reader
  ipcMain.handle(
    'ebook:save',
    async (_, id: string, format: EbookFormat, bytes: Uint8Array) => {
      try {
        await ebookStore.save(id, format, bytes)
      } catch (error) {
        logger.error({ error, id, format }, 'Ebook save error')
        Sentry.captureException(error)
        throw error
      }
    },
  )
  ipcMain.handle('ebook:read', (_, id: string, format: EbookFormat) =>
    ebookStore.read(id, format),
  )
  ipcMain.handle('ebook:delete', async (_, id: string) => {
    try {
      await ebookStore.delete(id)
    } catch (error) {
      logger.error({ error, id }, 'Ebook delete error')
      throw error
    }
  })

  ipcMain.handle('cover:delete', async (_, id: string) => {
    try {
      await coverStore.delete(id)
    } catch (error) {
      logger.error({ error, id }, 'Cover delete error')
      Sentry.captureException(error)
      throw error
    }
  })

  ipcMain.handle('cover:rename', async (_, fromId: string, toId: string) => {
    try {
      return await coverStore.rename(fromId, toId)
    } catch (error) {
      logger.error({ error, fromId, toId }, 'Cover rename error')
      Sentry.captureException(error)
      throw error
    }
  })
}

function initCovers() {
  coverStore = new CoverStore(path.join(app.getPath('userData'), 'covers'))
  ebookStore = new EbookStore(path.join(app.getPath('userData'), 'ebooks'))

  protocol.handle(COVER_PROTOCOL, async (request) => {
    const filePath = coverStore.resolveUrl(request.url)
    if (!filePath) return new Response(null, { status: 404 })

    try {
      await fs.access(filePath)
    } catch {
      return new Response(null, { status: 404 })
    }
    return net.fetch(pathToFileURL(filePath).toString())
  })

  coverStore.removeStaleTempCovers().catch((error) => {
    logger.error({ error }, 'Failed to remove stale temp covers')
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
    win = null
  }
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})

app.whenReady().then(() => {
  initCovers()
  initIpc()
  createWindow()
})
