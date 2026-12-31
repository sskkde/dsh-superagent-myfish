/**
 * Sticker library module (T02): local store, SSRF-safe ingest/review/auto-fill service, and the shared
 * `StickerConsolePort` used by the unified console and Runtime. Kept free of http.ts / runtime.ts imports.
 */
export * from './store.ts'
export * from './ingest.ts'
