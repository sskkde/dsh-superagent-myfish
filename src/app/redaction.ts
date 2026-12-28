/**
 * Zero-dependency redaction for text that may leave this host (progress notices, OpenViking summaries,
 * result delivery, ticket-report excerpts). It intentionally imports no Node APIs and adds no packages.
 */

const REDACTED = '[redacted]'
const PATH_MARK = '[path]'
const STACK_MARK = '[stack]'

export type RedactionAudience = 'private' | 'group'

export interface RedactionOptions {
  /** `group` additionally hides intranet addresses and private host identifiers. */
  audience?: RedactionAudience
}

function redactPemPrivateKeys(text: string): string {
  return text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gu,
    REDACTED,
  )
}

function redactStackLines(text: string): string {
  return text.replace(
    /^[ \t]*at\s+(?:[^\r\n()]*\([^\r\n()]*:\d+:\d+\)|(?:async\s+)?[^\s()]+:\d+:\d+)[ \t\r]*$/gmu,
    STACK_MARK,
  )
}

function redactUrlCredentials(text: string): string {
  return text.replace(
    /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s/@?#]+)@/gu,
    (_match, scheme: string) => `${scheme}${REDACTED}@`,
  )
}

function looksLikeBasicCredentials(token: string): boolean {
  return token.length >= 8 && token.length % 4 === 0
}

function redactAuthorizationSchemes(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, `Bearer ${REDACTED}`)
    .replace(/\bBasic\s+([A-Za-z0-9+/=]+)/giu, (match, token: string) => (
      looksLikeBasicCredentials(token) ? `Basic ${REDACTED}` : match
    ))
}

function redactKnownTokens(text: string): string {
  return text
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, REDACTED)
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})/gu, REDACTED)
    .replace(/\bAIza[A-Za-z0-9_-]{8,}/gu, REDACTED)
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu, REDACTED)
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}/gu, REDACTED)
    .replace(/\bxapp-[A-Za-z0-9-]{8,}/gu, REDACTED)
}

function redactJwts(text: string): string {
  return text.replace(/\beyJ[A-Za-z0-9_=-]+\.[A-Za-z0-9_=-]+\.[A-Za-z0-9_=-]*/gu, REDACTED)
}

function redactSensitiveAssignments(text: string): string {
  return text.replace(
    /(["']?)(api[_-]?key|secret[_-]?key|private[_-]?key|access[_-]?key|token|secret|password|passwd|authorization)(\1)(\s*[:=]\s*)(?:(Bearer|Basic)\s+)?("[^"\r\n]*"|'[^'\r\n]*'|[^\s"',;)}&]+)/giu,
    (_match, quote: string, key: string, closingQuote: string, separator: string, scheme: string | undefined) => (
      `${quote}${key}${closingQuote}${separator}${scheme === undefined ? '' : `${scheme} `}${REDACTED}`
    ),
  )
}

function redactAbsolutePaths(text: string): string {
  return text
    .replace(/\bfile:\/\/[^\s"'`<>)\]},;]*/giu, `file://${PATH_MARK}`)
    .replace(/\b[A-Za-z]:\\[^\s"'`<>)\]},;]+/gu, PATH_MARK)
    .replace(/(?<![A-Za-z0-9_.\/~<>\]}-])\/[A-Za-z0-9._~@%+-][A-Za-z0-9._~@%+\/-]*/gu, PATH_MARK)
}

function redactPrivateNetwork(text: string): string {
  const octet = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'
  const privateIpv4 = new RegExp(
    `(?<![\\d.])(?:10\\.${octet}\\.${octet}\\.${octet}` +
      `|127\\.${octet}\\.${octet}\\.${octet}` +
      `|169\\.254\\.${octet}\\.${octet}` +
      `|192\\.168\\.${octet}\\.${octet}` +
      `|172\\.(?:1[6-9]|2\\d|3[01])\\.${octet}\\.${octet}` +
      `|100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.${octet}\\.${octet})(?!\\d|\\.\\d)`,
    'gu',
  )
  return text
    .replace(privateIpv4, REDACTED)
    .replace(/(?<![0-9A-Fa-f:])(?:\[::1\]|::1(?![0-9A-Fa-f:]))/gu, REDACTED)
    .replace(/(?<![0-9A-Fa-f:])\[?(?:f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)[0-9a-f:]+\]?(?![0-9A-Fa-f])/giu, REDACTED)
    .replace(/\b(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+(?:home\.arpa|localhost|localdomain|local|lan|home|internal|intranet|corp|private)\b/giu, REDACTED)
    .replace(/\blocalhost\b/giu, REDACTED)
    .replace(/(?<![A-Za-z0-9.-])[a-z][a-z0-9]*(?:-[a-z0-9]+)*-\d+(?![A-Za-z0-9.-])/gu, REDACTED)
}

/**
 * Full text sanitizer shared by every delivery path: removes credentials, secrets, stack frames, and host paths.
 * It does not collapse whitespace and does not rewrite inline code; callers layer those policies on top.
 */
export function redactSecretsAndPaths(text: string, options: RedactionOptions = {}): string {
  let sanitized = text
  sanitized = redactPemPrivateKeys(sanitized)
  sanitized = redactStackLines(sanitized)
  sanitized = redactUrlCredentials(sanitized)
  sanitized = redactAuthorizationSchemes(sanitized)
  sanitized = redactKnownTokens(sanitized)
  sanitized = redactJwts(sanitized)
  sanitized = redactSensitiveAssignments(sanitized)
  sanitized = redactAbsolutePaths(sanitized)
  if (options.audience === 'group') sanitized = redactPrivateNetwork(sanitized)
  return sanitized
}

/**
 * OpenViking context summary redaction (compatibility entry point): full credential/path rules plus
 * whitespace folding and trimming.
 */
export function sanitizeOpenVikingSummary(text: string): string {
  return redactSecretsAndPaths(text).replace(/\s+/g, ' ').trim()
}

/**
 * Strict status/progress notice redaction: inline code always becomes `[command]`, host paths become `[path]`,
 * then the OpenViking summary rules apply before truncation.
 */
export function sanitizeProgressText(text: string, max: number): string {
  return sanitizeOpenVikingSummary(text.replace(/`[^`]*`/gu, '[command]')).slice(0, max)
}

/**
 * Result-delivery redaction: keeps inline-code technical entities (hostnames, models, versions, service names,
 * and owner-private LAN addresses), while still masking credentials, stack lines, and host paths inside inline code.
 * `audience: 'group'` additionally masks intranet addresses and private host identifiers.
 */
export function sanitizeResultDeliveryText(
  text: string,
  max: number,
  options: RedactionOptions = {},
): string {
  return redactSecretsAndPaths(text, options).trim().slice(0, max)
}
