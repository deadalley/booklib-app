/** Why the library couldn't be opened when the app started, or null */
export const useLibraryError = () =>
  useState<string | null>('library-error', () => null)
