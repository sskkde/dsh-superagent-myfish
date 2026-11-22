/** Limits and syntax for an explicitly requested single-Markdown task package name. */
export const MAX_REQUESTED_MARKDOWN_BYTES = 65_536
export const MAX_REQUESTED_MARKDOWN_FILENAME_CHARS = 120

/** A requested package filename is a plain, path-free Markdown basename; it can never select a workspace path. */
export function isRequestedMarkdownFilename(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_REQUESTED_MARKDOWN_FILENAME_CHARS
    && /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(value)
    && !value.includes('..')
}
