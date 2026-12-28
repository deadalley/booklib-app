import { v4 as uuidv4 } from 'uuid'
import type {
  Database,
  DeleteAuthorParams,
  UpdateAuthorParams,
  DeleteCollectionParams,
  GetBooksQuerySearchParams,
  GetOrderedBooksQuerySearchParams,
  LibraryIntegrityResult,
} from '~/types/api'
import type { Author } from '~/types/author'
import type { Book } from '~/types/book'
import type { Collection } from '~/types/collection'
import type { AuthorDB, BookDB, CollectionDB, GoalDB } from '~/types/database'
import type { Goal } from '~/types/goal'
import {
  bookToDbBook,
  dbAuthorToAuthor,
  dbBookToBook,
  dbCollectionToCollection,
  dbGoalToGoal,
  DEFAULT_COLLECTIONS,
  DEFAULT_COLLECTIONS_INIT,
  goalToDbGoal,
  CURRENT_DB_VERSION,
  logger,
  migrateWishlistToCollection,
  now,
  runMigrations,
} from '../utils'
import type { DatabaseClient } from './database-client'
import {
  createDatabaseClient,
  replaceUnopenableDatabase,
} from './database-client'
import { ebookFormatOf, getEbookFiles } from './ebooks'
import { withProgressStatus } from '~/utils/book-progress'

export class BookLibDataManagementService {
  private client: DatabaseClient | null = null
  private dbPath: string | null = null
  private isInitialized = false
  private initPromise: Promise<void> | null = null

  constructor(dbPath?: string) {
    if (dbPath) {
      this.dbPath = dbPath
    }
  }

  private async getDefaultDbPath(): Promise<string> {
    // For Electron app, use app data directory
    if (import.meta.client && 'electronAPI' in window) {
      return window.electronAPI.getDbPath()
    }
    // For Node.js environment (local development), use a local file
    if (typeof window === 'undefined' && typeof process !== 'undefined') {
      return './booklib-data.json'
    }
    // Android app: path inside the app's private data directory.
    // Web app: unused, since data lives in localStorage.
    return 'booklib-data.json'
  }

  private getDbSeed({
    authors = [],
    books = [],
    collections = [],
    collectionBooks = [],
  }: {
    authors?: Database['authors']
    books?: Database['books']
    collections?: Database['collections']
    collectionBooks?: Database['collection-book']
  }): Database {
    return {
      version: CURRENT_DB_VERSION,
      authors: [...authors],
      books: [...books],
      collections: DEFAULT_COLLECTIONS_INIT.map((c) => ({
        ...c,
        created_at: now(),
      })).concat(collections),
      'collection-book': [...collectionBooks],
      goals: [],
    }
  }

  initialize(): Promise<void> {
    if (this.isInitialized) return Promise.resolve()
    // Share a single in-flight initialisation between concurrent callers
    if (!this.initPromise) {
      this.initPromise = this.doInitialize().catch((error) => {
        this.initPromise = null
        throw error
      })
    }
    return this.initPromise
  }

  private async doInitialize(): Promise<void> {
    try {
      if (!this.dbPath) {
        this.dbPath = await this.getDefaultDbPath()
      }

      this.client = await createDatabaseClient(this.dbPath, this.getDbSeed({}))

      await this.client.read()
      if (runMigrations(this.client.data)) {
        await this.client.write()
      }

      this.isInitialized = true
    } catch (error) {
      logger.error('Failed to initialize database:', undefined, error)
      throw error
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.isInitialized) {
      await this.initialize()
    }
  }

  /**
   * Resolves an author reference to an author id. `value` may be an existing
   * author id or, for new authors, the author's name (a new author is created).
   */
  private resolveAuthorId(value: string | null): AuthorDB['id'] | null {
    if (!value || !this.client) return null
    const authors = this.client.data.authors
    const existing =
      authors.find((a) => a.id === value) ??
      authors.find(
        (a) => a.name.trim().toLowerCase() === value.trim().toLowerCase(),
      )
    if (existing) return existing.id

    const author: AuthorDB = {
      id: uuidv4(),
      name: value.trim(),
      created_at: now(),
    }
    authors.push(author)
    return author.id
  }

  /** Removes goal entries that point at books which no longer exist. */
  private removeGoalBookReferences(bookIds: BookDB['id'][]) {
    if (!this.client || !bookIds.length) return
    const removed = new Set(bookIds)
    this.client.data.goals = this.client.data.goals.map((goal) => ({
      ...goal,
      entries: goal.entries.filter(
        (entry) => !entry.book_id || !removed.has(entry.book_id),
      ),
    }))
  }

  private get electronAPI() {
    return typeof window !== 'undefined' && 'electronAPI' in window
      ? window.electronAPI
      : null
  }

  // Authors
  async getAuthors(): Promise<Author[]> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()
    const data = this.client.data.authors
    return data.map(dbAuthorToAuthor)
  }

  async updateAuthor(
    id: AuthorDB['id'],
    params: UpdateAuthorParams,
  ): Promise<Author | null> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()

    const author = this.client.data.authors.find((a) => a.id === id)
    if (!author) return null

    if (params.name !== undefined) {
      author.name = params.name
    }

    if (params.bookIds !== undefined) {
      const bookIds = new Set(params.bookIds)

      this.client.data.books = this.client.data.books.map((book) => {
        if (bookIds.has(book.id)) return { ...book, author_id: id }
        if (book.author_id === id) return { ...book, author_id: null }
        return book
      })
    }

    await this.client.write()
    return dbAuthorToAuthor(author)
  }

  async deleteAuthor(
    id: AuthorDB['id'],
    params: DeleteAuthorParams,
  ): Promise<AuthorDB['id']> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()

    this.client.data.authors = this.client.data.authors.filter(
      (author) => author.id !== id,
    )

    // Goals scoped to this author no longer have an author filter
    this.client.data.goals = this.client.data.goals.map((goal) =>
      goal.author_id === id ? { ...goal, author_id: null } : goal,
    )

    const removedBookIds: BookDB['id'][] = []
    if (params.deleteBooks) {
      this.client.data.books = this.client.data.books.filter((book) => {
        if (book.author_id === id) removedBookIds.push(book.id)
        return book.author_id !== id
      })
      this.client.data['collection-book'] = this.client.data[
        'collection-book'
      ].filter(({ book_id }) => !removedBookIds.includes(book_id))
      this.removeGoalBookReferences(removedBookIds)
    } else {
      this.client.data.books = this.client.data.books.map((book) =>
        book.author_id === id ? { ...book, author_id: null } : book,
      )
    }

    await this.client.write()
    await Promise.all(
      removedBookIds.map((bookId) => this.deleteBookCoverFile(bookId)),
    )
    return id
  }

  // Books
  async getBook(id: BookDB['id']): Promise<Book | null> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()

    const book = this.client.data.books.find((book) => book.id === id)
    if (!book) return null

    const collections = this.client.data['collection-book']
      .filter(({ book_id }) => book_id === id)
      .map(({ collection_id }) =>
        this.client!.data.collections.find(({ id }) => id === collection_id),
      )
      .filter(Boolean) as CollectionDB[]

    return dbBookToBook(
      book,
      collections.map((c) => c.id),
    )
  }

  async getBooks(params: GetBooksQuerySearchParams): Promise<Book[]> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()

    let books = [...this.client.data.books]

    // Apply filters
    if (params.bookProgress) {
      books = books.filter(
        (book) => book.progress_status === params.bookProgress,
      )
    }

    // Apply pagination
    if (params.page !== undefined && params.pageSize !== undefined) {
      const start = (params.page - 1) * params.pageSize
      const end = start + params.pageSize
      books = books.slice(start, end)
    }

    // Map to Book objects with collections
    return books.map((book) => {
      const collections = this.client!.data['collection-book'].filter(
        ({ book_id }) => book_id === book.id,
      )
        .map(({ collection_id }) =>
          this.client!.data.collections.find(({ id }) => id === collection_id),
        )
        .filter(Boolean) as CollectionDB[]

      return dbBookToBook(
        book,
        collections.map((c) => c.id),
      )
    })
  }

  async createBook(
    book: Book & { tempCoverSrc?: string },
  ): Promise<Book | null> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()

    const authorId = this.resolveAuthorId(book.author ?? null)

    const bookDb: BookDB = {
      ...bookToDbBook(book),
      id: book.id ?? uuidv4(),
      author_id: authorId,
      created_at: book.createdAt || now(),
    }

    // A cover uploaded before the book existed is stored under its temp id
    if (book.tempCoverSrc && this.electronAPI) {
      bookDb.cover_src =
        (await this.electronAPI.renameCover(book.tempCoverSrc, bookDb.id)) ??
        bookDb.cover_src
    }

    const collections = book.collections

    // Add book
    this.client.data.books.push(bookDb)

    // Add collection relationships, each at the end of its collection
    this.setBookCollections(bookDb.id, collections)

    await this.client.write()

    return this.getBook(bookDb.id)
  }

  async updateBook(
    id: BookDB['id'],
    book: Partial<Book>,
  ): Promise<Book | null> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()
    if (!this.patchBook(id, book)) return null
    await this.client.write()

    return this.getBook(id)
  }

  /**
   * Updates several books with one read and one write. `patchFor` gets each
   * stored book and returns the changes for it (same patch semantics as
   * updateBook), so changes can depend on the book, e.g. adding a genre.
   * Returns how many books were updated.
   */
  async updateBooks(
    ids: BookDB['id'][],
    patchFor: (book: Book) => Partial<Book>,
  ): Promise<number> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()

    let updated = 0
    for (const id of ids) {
      const stored = this.client.data.books.find((book) => book.id === id)
      if (!stored) continue
      const collections = this.client.data['collection-book']
        .filter(({ book_id }) => book_id === id)
        .map(({ collection_id }) => collection_id)
      if (this.patchBook(id, patchFor(dbBookToBook(stored, collections)))) {
        updated++
      }
    }

    if (updated) await this.client.write()
    return updated
  }

  /** Applies a patch to a loaded book in memory; the caller writes. */
  /**
   * Sets which collections a book is in. Collections it was already in keep
   * its place (a collection's order is its reading priority, e.g. the To Be
   * Read queue); a collection it joins gets it at the end.
   */
  private setBookCollections(
    bookId: BookDB['id'],
    collectionIds: CollectionDB['id'][],
  ) {
    if (!this.client) throw new Error('Database not initialized')
    const links = this.client.data['collection-book']
    const current = new Map(
      links
        .filter(({ book_id }) => book_id === bookId)
        .map((link) => [link.collection_id, link.order]),
    )
    const wanted = [...new Set(collectionIds)]

    const others = links.filter(({ book_id }) => book_id !== bookId)
    const nextOrder = (collectionId: string) =>
      Math.max(
        -1,
        ...others
          .filter(({ collection_id }) => collection_id === collectionId)
          .map(({ order }) => order ?? 0),
      ) + 1

    this.client.data['collection-book'] = [
      ...others,
      ...wanted.map((collectionId) => ({
        book_id: bookId,
        collection_id: collectionId,
        order: current.get(collectionId) ?? nextOrder(collectionId),
      })),
    ]
  }

  private patchBook(id: BookDB['id'], book: Partial<Book>): boolean {
    if (!this.client) throw new Error('Database not initialized')

    const bookIndex = this.client.data.books.findIndex((b) => b.id === id)
    if (bookIndex === -1) return false

    const existingBook = this.client.data.books[bookIndex]

    if (!existingBook) {
      throw new Error('Book not found')
    }

    // `book` is a patch: only the provided keys change, everything else is
    // kept from the stored book.
    const existingCollections = this.client.data['collection-book']
      .filter(({ book_id }) => book_id === id)
      .map(({ collection_id }) => collection_id)
    const current = dbBookToBook(existingBook, existingCollections)
    const merged: Book = {
      ...current,
      ...book,
      progress: { ...current.progress, ...(book.progress ?? {}) },
    }

    let authorId = existingBook.author_id
    if ('author' in book) {
      authorId = this.resolveAuthorId(book.author ?? null)
    }

    const updatedBookDb: BookDB = {
      ...existingBook,
      ...bookToDbBook(merged),
      id,
      author_id: authorId,
      // The cover is owned by updateBookCover/deleteBookCover. The edit form
      // can submit a stale coverSrc from before an upload, so never take it here.
      cover_src: existingBook.cover_src,
      created_at: existingBook.created_at,
    }

    this.client.data.books[bookIndex] = updatedBookDb

    if (book.collections !== undefined) {
      this.setBookCollections(id, book.collections)
    }

    return true
  }

  async deleteBook(id: BookDB['id']): Promise<BookDB['id'] | null> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()

    const bookExists = this.client.data.books.some((book) => book.id === id)
    if (!bookExists) return null

    // Remove book
    this.client.data.books = this.client.data.books.filter(
      (book) => book.id !== id,
    )

    // Remove collection relationships
    this.client.data['collection-book'] = this.client.data[
      'collection-book'
    ].filter(({ book_id }) => book_id !== id)

    this.removeGoalBookReferences([id])

    await this.client.write()
    await this.deleteBookCoverFile(id)
    await this.deleteEbookFile(id)
    return id
  }

  async deleteBooks(ids: BookDB['id'][]): Promise<BookDB['id'][]> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()

    const deletedIds: BookDB['id'][] = []

    ids.forEach((id) => {
      const bookExists = this.client!.data.books.some((book) => book.id === id)
      if (bookExists) deletedIds.push(id)
    })

    // Remove books
    this.client.data.books = this.client.data.books.filter(
      (book) => !ids.includes(book.id),
    )

    // Remove collection relationships
    this.client.data['collection-book'] = this.client.data[
      'collection-book'
    ].filter(({ book_id }) => !ids.includes(book_id))

    this.removeGoalBookReferences(deletedIds)

    await this.client.write()
    await Promise.all(
      deletedIds.flatMap((id) => [
        this.deleteBookCoverFile(id),
        this.deleteEbookFile(id),
      ]),
    )
    return deletedIds
  }

  async getBookCount(): Promise<number> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()
    return this.client.data.books.length
  }

  async getLatestBooks(): Promise<Book[]> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()

    const books = [...this.client.data.books]
      .sort(
        (a, b) =>
          new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
      )
      .slice(0, 10)

    return books.map((book) => {
      const collections = this.client!.data['collection-book'].filter(
        ({ book_id }) => book_id === book.id,
      )
        .map(({ collection_id }) =>
          this.client!.data.collections.find(({ id }) => id === collection_id),
        )
        .filter(Boolean) as CollectionDB[]

      return dbBookToBook(
        book,
        collections.map((c) => c.id),
      )
    })
  }

  async getOrderedBooks(
    params: GetOrderedBooksQuerySearchParams,
  ): Promise<Book[]> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()

    const books = [...this.client.data.books]
      .filter((book) => book[params.property] != null)
      .sort((a, b) => {
        const aVal = a[params.property] as number
        const bVal = b[params.property] as number
        return bVal - aVal
      })
      .slice(0, params.count || 10)

    return books.map((book) => {
      const collections = this.client!.data['collection-book'].filter(
        ({ book_id }) => book_id === book.id,
      )
        .map(({ collection_id }) =>
          this.client!.data.collections.find(({ id }) => id === collection_id),
        )
        .filter(Boolean) as CollectionDB[]

      return dbBookToBook(
        book,
        collections.map((c) => c.id),
      )
    })
  }

  // Book Covers
  // Cover images are only stored in the Electron app: the main process keeps
  // them in <userData>/covers and serves them through booklib-cover:// URLs,
  // which are saved in `cover_src`. `id` is a book id, or the temporary
  // `temp-<uuid>` id of a book that has not been created yet.
  async getBookCover(id: BookDB['id']): Promise<string | null> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()
    return (
      this.client.data.books.find((book) => book.id === id)?.cover_src ?? null
    )
  }

  async updateBookCover(id: BookDB['id'], file: File): Promise<string | null> {
    const electronAPI = this.electronAPI
    if (!electronAPI) {
      throw new Error('Book covers are only supported in the desktop app')
    }

    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    const bytes = new Uint8Array(await file.arrayBuffer())
    const coverSrc = await electronAPI.saveCover(id, bytes, file.type)

    await this.client.read()
    const book = this.client.data.books.find((book) => book.id === id)
    if (book) {
      book.cover_src = coverSrc
      await this.client.write()
    }

    return coverSrc
  }

  /**
   * Saves a cover found by an ISBN lookup (desktop app only). Returns the
   * cover's URL, or null when covers are not supported here.
   */
  async downloadBookCover(
    id: BookDB['id'],
    url: string,
  ): Promise<string | null> {
    const electronAPI = this.electronAPI
    if (!electronAPI) return null

    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    const coverSrc = await electronAPI.downloadCover(id, url)

    await this.client.read()
    const book = this.client.data.books.find((book) => book.id === id)
    if (book) {
      book.cover_src = coverSrc
      await this.client.write()
    }

    return coverSrc
  }

  // A leftover ebook file must not block deleting the book itself
  private async deleteEbookFile(id: BookDB['id']): Promise<void> {
    try {
      await getEbookFiles().remove(id)
    } catch (error) {
      logger.error({ error, id }, 'Failed to delete ebook file')
    }
  }

  /** Stores an EPUB or PDF for a book and notes it on the book */
  async attachEbook(id: BookDB['id'], file: File): Promise<Book | null> {
    const format = ebookFormatOf(file)
    if (!format) throw new Error('Only EPUB and PDF files can be read here')
    await getEbookFiles().save(
      id,
      format,
      new Uint8Array(await file.arrayBuffer()),
    )
    return this.updateBook(id, {
      ebook: {
        format,
        fileName: file.name,
        size: file.size,
        addedAt: now(),
        location: null,
        progress: 0,
      },
    })
  }

  async readEbook(id: BookDB['id']): Promise<Uint8Array> {
    const book = await this.getBook(id)
    if (!book?.ebook) throw new Error('This book has no ebook file')
    return getEbookFiles().read(id, book.ebook.format)
  }

  async removeEbook(id: BookDB['id']): Promise<void> {
    await getEbookFiles().remove(id)
    await this.updateBook(id, { ebook: null })
  }

  /**
   * Where reading stopped. Moving forward also updates the current page and
   * marks an unstarted book as being read.
   */
  async saveReadingPosition(
    id: BookDB['id'],
    {
      location,
      progress,
      page,
    }: { location: string; progress: number; page?: number },
  ): Promise<void> {
    const book = await this.getBook(id)
    if (!book?.ebook) return
    const patch: Partial<Book> = {
      ebook: { ...book.ebook, location, progress },
    }
    const currentPage = book.progress.currentPage ?? 0
    const started = !!book.progress.status
    const forward = !!page && page > currentPage
    if (forward || !started) {
      // Status first: it returns the whole progress, page and all
      const base = started
        ? book.progress
        : withProgressStatus(book.progress, 'reading')
      patch.progress = { ...base, ...(forward ? { currentPage: page } : {}) }
    }
    await this.updateBook(id, patch)
  }

  // Removes the image file only; callers that keep the book update `cover_src`.
  private async deleteBookCoverFile(id: BookDB['id']): Promise<void> {
    try {
      await this.electronAPI?.deleteCover(id)
    } catch (error) {
      // A leftover image must not block deleting the book itself
      logger.error({ error, id }, 'Failed to delete book cover')
    }
  }

  async deleteBookCover(id: BookDB['id']): Promise<void> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.electronAPI?.deleteCover(id)

    await this.client.read()
    const book = this.client.data.books.find((book) => book.id === id)
    if (book?.cover_src) {
      book.cover_src = null
      await this.client.write()
    }
  }

  // Collections
  async getCollection(id: CollectionDB['id']): Promise<Collection | null> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()

    const collection = this.client.data.collections.find((c) => c.id === id)
    if (!collection) return null

    const collectionBooks = this.client.data['collection-book'].filter(
      ({ collection_id }) => collection_id === id,
    )

    return dbCollectionToCollection(collection, collectionBooks)
  }

  async getCollections(): Promise<Collection[]> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()

    return this.client.data.collections.map((collection) => {
      const collectionBooks = this.client!.data['collection-book'].filter(
        ({ collection_id }) => collection_id === collection.id,
      )

      return dbCollectionToCollection(collection, collectionBooks)
    })
  }

  async getCollectionCount(): Promise<number> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()
    return this.client.data.collections.length
  }

  async createCollection(collection: Collection): Promise<Collection | null> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    const collectionDb: CollectionDB = {
      id: collection.id ?? uuidv4(),
      name: collection.name,
      created_at: collection.createdAt || now(),
    }

    await this.client.read()

    // Add collection
    this.client.data.collections.push(collectionDb)

    // Add book relationships
    collection.books.forEach((book, index) => {
      this.client!.data['collection-book'].push({
        book_id: book.id,
        collection_id: collectionDb.id,
        order: book.order ?? index,
      })
    })

    await this.client.write()

    return this.getCollection(collectionDb.id)
  }

  async updateCollection(
    id: CollectionDB['id'],
    collection: Partial<Collection>,
  ): Promise<Collection | null> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()

    const collectionIndex = this.client.data.collections.findIndex(
      (c) => c.id === id,
    )
    if (collectionIndex === -1) return null

    const existingCollection = this.client.data.collections[collectionIndex]

    if (!existingCollection) {
      throw new Error('Collection not found')
    }

    // Update collection data
    const updatedCollectionDb: CollectionDB = {
      ...existingCollection,
      name:
        collection.name !== undefined
          ? collection.name
          : existingCollection.name,
    }

    this.client.data.collections[collectionIndex] = updatedCollectionDb

    // Update book relationships if provided
    if (collection.books !== undefined) {
      // Remove existing collection-book relationships
      this.client.data['collection-book'] = this.client.data[
        'collection-book'
      ].filter(({ collection_id }) => collection_id !== id)

      // Add new book relationships
      collection.books.forEach((book, index) => {
        this.client!.data['collection-book'].push({
          book_id: book.id,
          collection_id: id,
          order: book.order ?? index,
        })
      })
    }

    await this.client.write()

    return this.getCollection(id)
  }

  async deleteCollection(
    id: CollectionDB['id'],
    params: DeleteCollectionParams,
  ): Promise<CollectionDB['id'] | null> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()

    const collectionExists = this.client.data.collections.some(
      (c) => c.id === id,
    )
    if (!collectionExists) return null

    // Get books in this collection
    const booksInCollection = this.client.data['collection-book']
      .filter(({ collection_id }) => collection_id === id)
      .map(({ book_id }) => book_id)

    if (params.deleteBooks) {
      // Delete books in this collection
      await this.deleteBooks(booksInCollection)
    }

    // Remove collection
    this.client.data.collections = this.client.data.collections.filter(
      (c) => c.id !== id,
    )

    // Remove collection relationships
    this.client.data['collection-book'] = this.client.data[
      'collection-book'
    ].filter(({ collection_id }) => collection_id !== id)

    await this.client.write()
    return id
  }

  // Goals
  async getGoals(): Promise<Goal[]> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()
    return this.client.data.goals.map(dbGoalToGoal)
  }

  async createGoal(goal: Goal): Promise<Goal | null> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    const goalDb: GoalDB = {
      ...goalToDbGoal(goal),
      id: goal.id ?? uuidv4(),
      created_at: goal.createdAt || now(),
    }

    await this.client.read()

    const existingGoalIndex = this.client.data.goals.findIndex(
      (g) => g.id === goalDb.id,
    )
    if (existingGoalIndex >= 0) {
      this.client.data.goals[existingGoalIndex] = goalDb
    } else {
      this.client.data.goals.push(goalDb)
    }

    await this.client.write()

    const createdGoal = this.client.data.goals.find((g) => g.id === goalDb.id)
    return createdGoal ? dbGoalToGoal(createdGoal) : null
  }

  async deleteGoal(id: GoalDB['id']): Promise<GoalDB['id'] | null> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()

    const goalExists = this.client.data.goals.some((g) => g.id === id)
    if (!goalExists) return null

    this.client.data.goals = this.client.data.goals.filter((g) => g.id !== id)
    await this.client.write()

    return id
  }

  // Library Management
  async isLibraryEmpty(): Promise<boolean> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()
    return this.client.data.books.length === 0
  }

  async resetLibrary(): Promise<void> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    this.client.data = this.getDbSeed({})
    await this.client.write()
  }

  async checkLibraryIntegrity(): Promise<LibraryIntegrityResult> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()

    const result: LibraryIntegrityResult = {
      books: [],
      collections: [],
      authors: [],
    }

    // Check for orphaned collection-book relationships
    this.client.data['collection-book'].forEach(
      ({ book_id, collection_id }) => {
        const bookExists = this.client!.data.books.some((b) => b.id === book_id)
        const collectionExists = this.client!.data.collections.some(
          (c) => c.id === collection_id,
        )

        if (!bookExists) {
          result.books.push(
            `Book ${book_id} referenced in collection-book but doesn't exist`,
          )
        }
        if (!collectionExists) {
          result.collections.push(
            `Collection ${collection_id} referenced in collection-book but doesn't exist`,
          )
        }
      },
    )

    // Check for orphaned author references
    this.client.data.books.forEach((book) => {
      if (book.author_id) {
        const authorExists = this.client!.data.authors.some(
          (a) => a.id === book.author_id,
        )
        if (!authorExists) {
          result.authors.push(
            `Author ${book.author_id} referenced in book ${book.id} but doesn't exist`,
          )
        }
      }
    })

    return result
  }

  /**
   * Adds books in a single write. `book.author` may be an author id or a name;
   * authors are matched by name and created when missing. Collections the
   * library has (e.g. To Be Read from a Goodreads "to-read" shelf) are kept,
   * each book joining the end of the collection.
   */
  async importBooks(books: Book[]): Promise<number> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()
    const collectionIds = new Set(
      this.client.data.collections.map(({ id }) => id),
    )

    for (const book of books) {
      const id = uuidv4()
      this.client.data.books.push({
        ...bookToDbBook({ ...book, collections: [] }),
        id,
        author_id: this.resolveAuthorId(book.author ?? null),
        created_at: book.createdAt || now(),
        collections: [],
      })
      this.setBookCollections(
        id,
        (book.collections ?? []).filter((collectionId) =>
          collectionIds.has(collectionId),
        ),
      )
    }

    await this.client.write()
    return books.length
  }

  /**
   * Restores a full library backup by merging it into the current library.
   * Every imported entity gets a new id and all references between them
   * (book authors, collection memberships, goal entries) are remapped, so
   * nothing is orphaned. Authors and collections are matched by name.
   */
  async importLibrary(data: Database): Promise<void> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()
    const db = this.client.data
    const key = (value: string) => value.trim().toLowerCase()

    const authorIds = new Map<string, string>()
    const authorsByName = new Map(db.authors.map((a) => [key(a.name), a.id]))
    for (const author of data.authors ?? []) {
      const existing = authorsByName.get(key(author.name))
      if (existing) {
        authorIds.set(author.id, existing)
      } else {
        const id = uuidv4()
        db.authors.push({ ...author, id })
        authorsByName.set(key(author.name), id)
        authorIds.set(author.id, id)
      }
    }

    const collectionIds = new Map<string, string>()
    const collectionsByName = new Map(
      db.collections.map((c) => [key(c.name), c.id]),
    )
    for (const collection of data.collections ?? []) {
      if (DEFAULT_COLLECTIONS.includes(collection.id)) {
        collectionIds.set(collection.id, collection.id)
        continue
      }
      const existing = collectionsByName.get(key(collection.name))
      if (existing) {
        collectionIds.set(collection.id, existing)
      } else {
        const id = uuidv4()
        db.collections.push({ ...collection, id })
        collectionsByName.set(key(collection.name), id)
        collectionIds.set(collection.id, id)
      }
    }

    const bookIds = new Map<string, string>()
    for (const book of data.books ?? []) {
      const id = uuidv4()
      bookIds.set(book.id, id)
      db.books.push({
        ...book,
        id,
        author_id: book.author_id
          ? (authorIds.get(book.author_id) ?? null)
          : null,
        collections: (book.collections ?? [])
          .map((c) => collectionIds.get(c))
          .filter((c): c is string => !!c),
        created_at: book.created_at || now(),
      })
    }

    const memberships = new Set(
      db['collection-book'].map((cb) => `${cb.collection_id}|${cb.book_id}`),
    )
    for (const link of data['collection-book'] ?? []) {
      const bookId = bookIds.get(link.book_id)
      const collectionId = collectionIds.get(link.collection_id)
      if (!bookId || !collectionId) continue
      const linkKey = `${collectionId}|${bookId}`
      if (memberships.has(linkKey)) continue
      memberships.add(linkKey)
      db['collection-book'].push({
        ...link,
        book_id: bookId,
        collection_id: collectionId,
      })
    }

    for (const goal of data.goals ?? []) {
      db.goals.push({
        ...goal,
        id: uuidv4(),
        author_id: goal.author_id
          ? (authorIds.get(goal.author_id) ?? null)
          : null,
        entries: goal.entries
          .filter((entry) => !entry.book_id || bookIds.has(entry.book_id))
          .map((entry) => ({
            ...entry,
            id: uuidv4(),
            ...(entry.book_id ? { book_id: bookIds.get(entry.book_id) } : {}),
          })),
        created_at: goal.created_at || now(),
      })
    }

    migrateWishlistToCollection(db)
    await this.client.write()
  }

  /** Where the library file is (desktop and Android); the web uses storage */
  async getLibraryPath(): Promise<string> {
    if (!this.dbPath) this.dbPath = await this.getDefaultDbPath()
    return this.dbPath
  }

  /**
   * Replaces the whole library, e.g. restoring a backup. Everything that
   * differs counts as changed now, so a sync carries the restore to other
   * devices instead of undoing it.
   */
  async replaceLibrary(data: Database): Promise<void> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')
    if (!isLibraryData(data)) throw new Error('This isn’t a BookLib library')

    await this.client.read()
    const deletions = this.client.data.deletions ?? []
    const next: Database = structuredClone(data)
    next.deletions = deletions
    runMigrations(next)
    this.client.data = next
    await this.client.write()
  }

  /**
   * Replaces a library that can't be opened with a backup, keeping a copy of
   * it. Unlike `replaceLibrary`, records keep the times they were changed on:
   * a sync folder may have newer versions, which should win.
   */
  async recoverLibrary(data: Database): Promise<void> {
    // It may only have been locked for a moment
    const opens = await this.initialize().then(
      () => true,
      () => false,
    )
    if (opens) {
      throw new Error(
        'your library can be opened again, so it wasn’t replaced. Choose “Try again”',
      )
    }
    if (!isLibraryData(data)) throw new Error('This isn’t a BookLib library')

    const next: Database = structuredClone(data)
    runMigrations(next)
    await replaceUnopenableDatabase(await this.getLibraryPath(), next)
    await this.initialize()
  }

  /** Applies a library merged by sync, keeping its change times */
  async applySyncedLibrary(data: Database): Promise<void> {
    await this.ensureInitialized()
    if (!this.client?.writeSynced) throw new Error('Database not initialized')
    runMigrations(data)
    await this.client.writeSynced(data)
  }

  async exportLibrary(): Promise<Database> {
    await this.ensureInitialized()
    if (!this.client) throw new Error('Database not initialized')

    await this.client.read()
    return this.client.data
  }

  // External API (Google Books)
  async searchGoogleBooks(query: string): Promise<unknown> {
    // This would need to be implemented using client-side fetch
    // Since Google Books API can be called directly from the client
    try {
      const response = await fetch(
        `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(query)}`,
      )
      return await response.json()
    } catch (error) {
      logger.error('Failed to search Google Books:', undefined, error)
      throw error
    }
  }
}

/** Whether `value` looks like a saved library (a backup or sync file) */
export function isLibraryData(value: unknown): value is Database {
  const data = value as Partial<Database> | null
  return (
    !!data &&
    typeof data === 'object' &&
    Array.isArray(data.books) &&
    Array.isArray(data.authors) &&
    Array.isArray(data.collections) &&
    Array.isArray(data['collection-book']) &&
    Array.isArray(data.goals)
  )
}

// Create a singleton instance
let dataManagementService: BookLibDataManagementService | null = null

export function useBookLibService(): BookLibDataManagementService {
  if (!dataManagementService) {
    dataManagementService = new BookLibDataManagementService()
  }
  return dataManagementService
}
