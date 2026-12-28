/**
 * R3 §3.3 — ArtifactPort: the controlled, immutable archive of task documents and their registered artifacts.
 *
 * Contract v1.0 §7 mapping: `publish`/`publish_status_only` seal bytes first and only then publish the manifest
 * `ready`; `prepare_delivery` builds the single-MD or bounded-ZIP package and a staging copy; `inspect` returns
 * metadata only (`read_for_execution` is intentionally NOT implemented in R3: historical consumption stays closed);
 * `revoke` denies durably first and cleans up asynchronously. The manifest hash is canonical JSON (keys sorted,
 * entries by relative_name, refs by id/revision/generation) excluding the hash itself and the mutable publication.
 *
 * No dependency is added: the bounded ZIP writer below is fixed mechanical code with its own CRC-32 and a
 * read-back verification pass (format, boundary, CRC) before any package hash is bound.
 */
import { createHash } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { isRequestedMarkdownFilename, key, MAX_REQUESTED_MARKDOWN_BYTES } from '../core/index.ts'
import type { ExecutionRef, ReportDocument, Ticket } from '../core/model.ts'
import { resolveWorkspacePath } from '../router/tool-profile.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'
import type { Effects } from './effects.ts'

/** The maximum document body the Report path accepts (R3 §3.2): 256 KiB UTF-8, never silently truncated. */
export const MAX_DOCUMENT_BYTES = 262_144
/** The verified file-action confirmation level of a QQ file send (R3 §3.4). */
export const FILE_ACTION_ACK = 'file_action_ack' as const

export type DocumentOriginV1 =
    | { kind: 'execution_report'; execution: ExecutionRef; report_revision: number }
    | {
        kind: 'ledger_status'; ticket_id: string; ledger_revision: number; last_execution?: { ticket_id: string; assignment_id: string; owner_epoch: number };
        last_report_revision?: number
    }

export interface ArtifactEntryV1 {
    artifact_id: string
    artifact_revision: number
    relative_name: string
    mime: string
    bytes: number
    sha256: string
    source_refs: { id: string; revision?: string; generation?: number }[]
}

export interface ArtifactManifestV1 {
    schema_version: 1
    manifest_id: string
    manifest_revision: number
    ticket_id: string
    origin: DocumentOriginV1
    subject_id: string
    audience: 'owner_private' | 'group' | 'task_private'
    /** Optional exact filename requested for a standalone Markdown result; included in the sealed manifest hash. */
    package_filename?: string
    entries: ArtifactEntryV1[]
    manifest_sha256: string
    created_at: string
    supersedes_manifest_id?: string
}

/** The independent publication/revocation control of one manifest (contract §7.1: `publication` is never baked into the manifest). */
export interface ArtifactPublicationV1 {
    manifest_id: string
    state: 'pending' | 'ready' | 'failed' | 'revoked'
    at: string
    failure?: string
    revocation?: { reason: string; at: string; cleanup_failed?: boolean }
}

/** A staging copy of a sealed package bound to one attempt (contract §8.4 `StagedRef`); never a model-facing path. */
export interface StagedRefV1 {
    staging_id: string
    attempt_id: string
    intent_id: string
    /** `local_path` keeps a staging copy under the state dir; `inline_base64` carries the bytes inline (D9, cross-container QQ). */
    mode: 'local_path' | 'inline_base64'
    bytes: number
    sha256: string
    expires_at: string
    remote_cleanup_required: boolean
    cleanup_failed?: boolean
}

/** The verified file capability of one channel target (contract §8.4): evidence-backed, never self-declared by the peer. */
export interface ChannelCapabilitiesV1 {
    schema_version: 1
    adapter_instance_id: string
    implementation: string
    backend_version: string
    target_digest: string
    text_enabled: boolean
    file_enabled: boolean
    staging_modes: ('local_path' | 'shared_path' | 'inline_base64')[]
    verified_max_file_bytes?: number
    /** The verified raw decoded inline limit (the wire limit is `verified_max_wire_bytes`, its base64 expansion). */
    verified_max_inline_bytes?: number
    verified_max_wire_bytes?: number
    allowed_mime: string[]
    evidence_refs: string[]
    verified_at?: string
    config_revision: number
}

export interface SealedDeliveryRefV1 {
    manifestId: string
    manifestRevision: number
    packageArtifactId: string
    bytes: number
    packageSha256: string
    filename: string
    mime: string
    stagingId: string
    stagingPath: string
    expiresAt: string
    /** How the channel receives the bytes: a staging path (`local_path`) or inline base64 (`inline_base64`, D9). Absent reads as `local_path`. */
    deliveryMode?: 'local_path' | 'inline_base64'
    /** Base64 of the sealed package bytes when `deliveryMode` is `inline_base64`; never present for `local_path`. */
    contentBase64?: string
}

/** D9: the default hard cap on one inline-base64 package (5 MiB of file bytes, before base64 expansion). */
export const INLINE_BASE64_MAX_BYTES = 5 * 1024 * 1024
/** D9: the inline-base64 wire size of `bytes` file bytes (base64 expansion plus the `base64://` scheme prefix). */
export const inlineBase64WireBytes = (bytes: number): number => 4 * Math.ceil(bytes / 3) + 9

/** Credential- and key-shaped entries never enter a package, whatever the report registered. */
const DENIED_NAME = /(^|[\\/])(\.git([\\/]|$)|\.env($|\.)|credentials(\.json)?$|id_rsa$|id_ed25519$|id_ecdsa$|known_hosts$|\.netrc$|\.git-credentials$|token\.json$)/i
const DENIED_EXT = /\.(pem|key|pfx|p12|kdbx|jks|keystore|log)$/i

/** Canonical JSON: object keys sorted recursively, arrays kept in order — the manifest hash's input (contract §7.1). */
export function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
    if (value !== null && typeof value === 'object') {
        const keys = Object.keys(value as Record<string, unknown>).sort()
        return `{${keys.map(name => `${JSON.stringify(name)}:${canonicalJson((value as Record<string, unknown>)[name])}`).join(',')}}`
    }
    return JSON.stringify(value) ?? 'null'
}

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

/** The manifest hash: canonical JSON of the immutable fields, excluding `manifest_sha256` and any publication state. */
export function manifestHash(manifest: Omit<ArtifactManifestV1, 'manifest_sha256'>): string {
    return sha256(canonicalJson(manifest))
}

// ---- Fixed mechanical ZIP (store method only), with CRC-32 and read-back verification (R3 §4.2). ----

const CRC_TABLE = (() => {
    const table = new Uint32Array(256)
    for (let i = 0; i < 256; i++) {
        let c = i
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
        table[i] = c >>> 0
    }
    return table
})()

function crc32(bytes: Buffer): number {
    let crc = 0xFFFFFFFF
    for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xFF]! ^ (crc >>> 8)
    return (crc ^ 0xFFFFFFFF) >>> 0
}

interface ZipEntry { name: string; bytes: Buffer }

/**
 * Build a store-method ZIP: UTF-8 names, fixed entry order (the caller sorts), local headers + central directory +
 * EOCD. Boundaries are checked while writing; the caller re-reads the result through `zipVerify` before its hash is
 * bound to any intent.
 */
export function zipCreate(entries: readonly ZipEntry[]): Buffer {
    if (entries.length === 0 || entries.length > 65_534) throw new Error('ZIP_ENTRY_COUNT_INVALID')
    const locals: Buffer[] = []
    const central: Buffer[] = []
    let offset = 0
    for (const entry of entries) {
        if (entry.name.length === 0 || entry.name.includes('\\') || entry.name.includes('..') || entry.name.startsWith('/')) {
            throw new Error('ZIP_ENTRY_NAME_INVALID')
        }
        const nameBytes = Buffer.from(entry.name, 'utf8')
        if (nameBytes.length > 0xFFFF || entry.bytes.length > 0xFFFFFFFF) throw new Error('ZIP_ENTRY_TOO_LARGE')
        const crc = crc32(entry.bytes)
        const local = Buffer.alloc(30 + nameBytes.length)
        local.writeUInt32LE(0x04034b50, 0)
        local.writeUInt16LE(20, 4) // version needed
        local.writeUInt16LE(0x0800, 6) // UTF-8 flag
        local.writeUInt16LE(0, 8) // stored
        local.writeUInt16LE(0, 10); local.writeUInt16LE(0x2821, 12) // fixed DOS time-ish stamp (deterministic)
        local.writeUInt32LE(crc, 14)
        local.writeUInt32LE(entry.bytes.length, 18)
        local.writeUInt32LE(entry.bytes.length, 22)
        local.writeUInt16LE(nameBytes.length, 26)
        local.writeUInt16LE(0, 28)
        nameBytes.copy(local, 30)
        const dir = Buffer.alloc(46 + nameBytes.length)
        dir.writeUInt32LE(0x02014b50, 0)
        dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6)
        dir.writeUInt16LE(0x0800, 8)
        dir.writeUInt16LE(0, 10)
        dir.writeUInt16LE(0, 12); dir.writeUInt16LE(0x2821, 14)
        dir.writeUInt32LE(crc, 16)
        dir.writeUInt32LE(entry.bytes.length, 20)
        dir.writeUInt32LE(entry.bytes.length, 24)
        dir.writeUInt16LE(nameBytes.length, 28)
        dir.writeUInt32LE(offset, 42)
        nameBytes.copy(dir, 46)
        locals.push(local, entry.bytes)
        central.push(dir)
        offset += local.length + entry.bytes.length
    }
    const centralBuf = Buffer.concat(central)
    if (offset > 0xFFFFFFFF || centralBuf.length > 0xFFFFFFFF) throw new Error('ZIP_TOO_LARGE')
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(entries.length, 8)
    eocd.writeUInt16LE(entries.length, 10)
    eocd.writeUInt32LE(centralBuf.length, 12)
    eocd.writeUInt32LE(offset, 16)
    return Buffer.concat([...locals, centralBuf, eocd])
}

/** Read back a package this module wrote: parse the central directory, check every entry's CRC, and refuse anything else. */
export function zipVerify(zip: Buffer): ZipEntry[] {
    if (zip.length < 22) throw new Error('ZIP_TRUNCATED')
    let eocd = -1
    for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65_536); i--) {
        if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
    }
    if (eocd < 0) throw new Error('ZIP_EOCD_MISSING')
    const count = zip.readUInt16LE(eocd + 10)
    const centralSize = zip.readUInt32LE(eocd + 12)
    const centralOffset = zip.readUInt32LE(eocd + 16)
    if (centralOffset + centralSize > zip.length) throw new Error('ZIP_BOUNDARY_INVALID')
    const entries: ZipEntry[] = []
    let cursor = centralOffset
    for (let i = 0; i < count; i++) {
        if (cursor + 46 > zip.length || zip.readUInt32LE(cursor) !== 0x02014b50) throw new Error('ZIP_CENTRAL_INVALID')
        const method = zip.readUInt16LE(cursor + 10)
        const crc = zip.readUInt32LE(cursor + 16)
        const compressedSize = zip.readUInt32LE(cursor + 20)
        const nameLength = zip.readUInt16LE(cursor + 28)
        const localOffset = zip.readUInt32LE(cursor + 42)
        const name = zip.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
        cursor += 46 + nameLength + zip.readUInt16LE(cursor + 30) + zip.readUInt16LE(cursor + 32)
        if (method !== 0) throw new Error('ZIP_METHOD_UNSUPPORTED')
        if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('ZIP_LOCAL_INVALID')
        const localNameLength = zip.readUInt16LE(localOffset + 26)
        const extraLength = zip.readUInt16LE(localOffset + 28)
        const dataStart = localOffset + 30 + localNameLength + extraLength
        if (dataStart + compressedSize > zip.length) throw new Error('ZIP_BOUNDARY_INVALID')
        const bytes = zip.subarray(dataStart, dataStart + compressedSize)
        if (crc32(bytes) !== crc) throw new Error('ZIP_CRC_MISMATCH')
        entries.push({ name, bytes: Buffer.from(bytes) })
    }
    return entries
}

/** Hard cap on characters returned by one `readSealedReportText` call (D4 #59). */
export const MAX_SEALED_REPORT_CHARS = 4_000
/** Default page size of `readSealedReportText` when the caller does not pass `maxChars`. */
export const DEFAULT_SEALED_REPORT_CHARS = MAX_SEALED_REPORT_CHARS

/** Stable failure codes of `readSealedReportText`; callers report a bounded notice instead of parsing messages. */
export type SealedReportReadCode =
    /** The ticket has no sealed manifest at all. */
    | 'NO_SEALED_REPORT'
    /** Manifests exist but none is published `ready`. */
    | 'ARTIFACT_NOT_READY'
    /** The latest ready manifest has no sealed package record. */
    | 'ARTIFACT_PACKAGE_MISSING'
    /** Package metadata/key is invalid, its mime is unknown, or its zip fails verification. */
    | 'ARTIFACT_PACKAGE_CORRUPT'
    /** The content-addressed package bytes are absent or unreadable. */
    | 'ARTIFACT_BLOB_MISSING'
    /** The package bytes no longer match their recorded size or SHA-256. */
    | 'ARTIFACT_BLOB_HASH_MISMATCH'

/**
 * Result of `readSealedReportText` (D4 #59): one bounded page of a ticket's latest ready sealed report, or a stable
 * failure code. `text` is the raw sealed document text — callers sanitize it before showing it to a model. `totalChars`
 * counts Unicode code points; `truncated` is true while more text follows the returned page. `filename` is the neutral
 * package basename; `entries`, present for zip packages, lists safe relative member names. No host absolute path is
 * ever returned.
 */
export interface SealedReportReadResult {
    ok: boolean
    text?: string
    totalChars?: number
    truncated?: boolean
    filename?: string
    entries?: string[]
    code?: SealedReportReadCode
}

const sealedReportFailure = (code: SealedReportReadCode): SealedReportReadResult => ({ ok: false, code })

/** A zip member name is safe only when it is a relative path with no drive, NUL, backslash, empty, `.` or `..` segment. */
function safePackageEntryName(name: string): boolean {
    if (name.length === 0 || name.length > 400 || name.includes('\\') || name.includes('\0') || name.startsWith('/')) return false
    if (/^[A-Za-z]:/u.test(name)) return false
    return name.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

/** Never echo a path-shaped package filename back to a caller. */
function safePackageFilename(filename: string, mime: string): string {
    return safePackageEntryName(filename) && !filename.includes('/')
        ? filename
        : mime === 'application/zip' ? 'report.zip' : 'report.md'
}

/** Text members readable from a zip package: text mimes and common plain-text/Markdown extensions. */
function isTextArtifact(name: string, mime: string): boolean {
    return mime.toLowerCase().startsWith('text/') || /\.(md|markdown|txt|csv|json|yaml|yml)$/iu.test(name)
}

/**
 * Read one bounded page of a ticket's latest ready sealed report (D4 #59): locate the ticket's latest manifest whose
 * publication is `ready`, load its package from `<stateDir>/artifacts/content/<sha256>` after checking the recorded
 * size and hash, and return either the single Markdown package text or, for a zip, the `index.md` plus manifest-listed
 * text members together with the safe relative file list. `maxChars` defaults to and can never exceed 4,000; `offset`
 * pages by Unicode code points. Missing manifests, packages or content, and corrupt content, return a structured
 * failure instead of throwing. Paths supplied by callers are never trusted or returned.
 */
export function readSealedReportText(store: Pick<Store, 'get' | 'keys'>, stateDir: string, ticketId: string,
    options: { offset?: number; maxChars?: number } = {}): SealedReportReadResult {
    const manifests: ArtifactManifestV1[] = []
    for (const name of store.keys(KV.artifacts.manifest.prefix)) {
        const manifest = store.get(KV.artifacts.manifest(name.slice(KV.artifacts.manifest.prefix.length)))
        if (manifest?.ticket_id === ticketId) manifests.push(manifest)
    }
    if (manifests.length === 0) return sealedReportFailure('NO_SEALED_REPORT')
    const ready = manifests
        .filter(manifest => store.get(KV.artifacts.publication(manifest.manifest_id))?.state === 'ready')
        .sort((a, b) => b.manifest_revision - a.manifest_revision || b.created_at.localeCompare(a.created_at))
    const manifest = ready[0]
    if (manifest === undefined) return sealedReportFailure('ARTIFACT_NOT_READY')
    const pkg = store.get(KV.artifacts.package(manifest.manifest_id))
    if (pkg === undefined) return sealedReportFailure('ARTIFACT_PACKAGE_MISSING')
    if (!/^[0-9a-f]{64}$/u.test(pkg.sha256)) return sealedReportFailure('ARTIFACT_PACKAGE_CORRUPT')
    let packageBytes: Buffer
    try {
        packageBytes = readFileSync(join(stateDir, 'artifacts', 'content', pkg.sha256))
    } catch {
        return sealedReportFailure('ARTIFACT_BLOB_MISSING')
    }
    if (packageBytes.length !== pkg.bytes || sha256(packageBytes) !== pkg.sha256) return sealedReportFailure('ARTIFACT_BLOB_HASH_MISMATCH')
    let reportText: string
    let entries: string[] | undefined
    if (pkg.mime === 'text/markdown') {
        reportText = packageBytes.toString('utf8')
    } else if (pkg.mime === 'application/zip') {
        let members: ZipEntry[]
        try {
            members = zipVerify(packageBytes)
        } catch {
            return sealedReportFailure('ARTIFACT_PACKAGE_CORRUPT')
        }
        const safeMembers = members.filter(member => safePackageEntryName(member.name))
        entries = safeMembers.map(member => member.name)
        const byName = new Map(safeMembers.map(member => [member.name, member.bytes]))
        const chunks: string[] = []
        const indexBytes = byName.get('index.md')
        if (indexBytes !== undefined) chunks.push(indexBytes.toString('utf8'))
        for (const entry of manifest.entries) {
            if (entry.relative_name === 'index.md' || !isTextArtifact(entry.relative_name, entry.mime)) continue
            const bytes = byName.get(entry.relative_name)
            if (bytes === undefined) continue
            chunks.push(`## ${entry.relative_name}\n\n${bytes.toString('utf8')}`)
        }
        reportText = chunks.join('\n\n')
    } else {
        return sealedReportFailure('ARTIFACT_PACKAGE_CORRUPT')
    }
    const maxChars = typeof options.maxChars === 'number' && Number.isFinite(options.maxChars)
        ? Math.max(1, Math.min(MAX_SEALED_REPORT_CHARS, Math.trunc(options.maxChars)))
        : DEFAULT_SEALED_REPORT_CHARS
    const offset = typeof options.offset === 'number' && Number.isFinite(options.offset)
        ? Math.max(0, Math.trunc(options.offset))
        : 0
    const chars = Array.from(reportText)
    const totalChars = chars.length
    const start = Math.min(offset, totalChars)
    const end = Math.min(totalChars, start + maxChars)
    return {
        ok: true, text: chars.slice(start, end).join(''), totalChars, truncated: end < totalChars,
        filename: safePackageFilename(pkg.filename, pkg.mime), ...(entries === undefined ? {} : { entries }),
    }
}

/** Host dependencies of the ArtifactPort. */
export interface ArtifactsHost {
    readonly store: Store
    readonly effects: Pick<Effects, 'enqueue' | 'handle'>
    /** The DSH state directory; the sealed archive and staging live only under it. */
    readonly stateDir: string
    now(): string
    /** The workspace root a ticket's registered artifacts are read from (the executor's own directory). */
    workspaceOf(ticketId: string): string | undefined
    /**
     * A4: the delivery limits a TICKET may use — its acceptance-time snapshot narrowed by the current settings (the
     * minimum of both per dimension). Never the raw settings alone: what a ticket was authorized to deliver does not
     * grow with the deployment's defaults, and a later narrowing applies to open tickets too.
     */
    limitsOf(ticket: Pick<Ticket, 'id' | 'deliveryConstraints'>): { maxFilesPerTask: number; maxTaskBytes: number; archiveQuotaBytes: number }
    /** Whether the ticket's original Mandate still holds under the current policy and the audience is still authorized. */
    authorizationHolds(ticket: Ticket): boolean
    /** Called after a manifest reached `ready` and its delivery intent was recorded on the one Outbox. */
    onPublished(info: { ticketId: string; manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string }): void
    /**
     * A4: a new manifest EXPANDS a previous one of the same origin (adds entries the approved set did not have). The host
     * re-checks the current authorization machine-side: every still-pending approval bound to the older manifest is
     * revoked, so an expansion can never ride an approval that was granted against a smaller manifest.
     */
    onManifestExpanded?(info: { ticketId: string; manifestId: string; manifestRevision: number; previousManifestId: string; expanded: readonly string[] }): void
    /** A8: the managed archive crossed its quota threshold (or dropped back below it) — an operational fact, never a task fact. */
    onQuotaAlert?(info: { exceeded: boolean; archiveBytes: number; limit: number; threshold: number; at: string }): void
}

export interface RegisteredArtifact { relative_name: string; mime: string }

const STAGING_EXPIRY_MS = 3_600_000
const STAGING_QUOTA_BYTES = 64 * 1024 * 1024
/** A8: the managed-archive usage fraction that raises the one-shot operational alert; dropping back below clears it. */
export const QUOTA_ALERT_THRESHOLD = 0.8

/**
 * The R3 ArtifactPort. Registration stays in the original Store (KV families under `artifact-*`); sealed bytes live
 * under `<stateDir>/artifacts/content/<sha256>` as regular files, and staging copies under `<stateDir>/artifacts/staging`.
 */
export class Artifacts {
    private readonly contentDir: string
    private readonly stagingDir: string
    constructor(private readonly host: ArtifactsHost) {
        this.contentDir = join(this.host.stateDir, 'artifacts', 'content')
        this.stagingDir = join(this.host.stateDir, 'artifacts', 'staging')
        mkdirSync(this.contentDir, { recursive: true, mode: 0o700 })
        mkdirSync(this.stagingDir, { recursive: true, mode: 0o700 })
        // R3 §3.2: the fixed-code publisher runs as an effect, never as a model round and never as an arbitrary tool.
        this.host.effects.handle('artifact_publish', payload => this.publishQueued(payload), { limit: () => 1, retry: [5000, 300_000] })
    }

    /** The effect handler: publish a reported document, or the ledger's mechanical status-only fallback. */
    private async publishQueued(payload: { ticketId: string; assignmentId?: string; mode: 'report' | 'status_only'; reason?: string }): Promise<void> {
        const ticket = this.host.store.tickets.get(payload.ticketId)
        if (ticket === undefined) return
        if (payload.mode === 'status_only') {
            const manifest = await this.publishStatusOnly(ticket, payload.reason ?? 'owner_unavailable')
            if (manifest !== undefined) this.sealPackageAndNotify(manifest)
            return
        }
        const assignment = payload.assignmentId === undefined ? undefined : ticket.assignments.find(item => item.id === payload.assignmentId)
        const document = assignment?.report?.document
        if (document === undefined) return
        const manifest = await this.publishFromDocument(ticket, assignment!, document)
        if (manifest !== undefined) this.sealPackageAndNotify(manifest)
    }

    /** After `ready`: build the deterministic package once, seal its bytes, and hand the delivery facts to the host. */
    private sealPackageAndNotify(manifest: ArtifactManifestV1): void {
        const publication = this.host.store.get(KV.artifacts.publication(manifest.manifest_id))
        if (publication?.state !== 'ready') return
        const pkg = this.buildPackage(manifest)
        this.sealBytes(pkg.packageSha256, pkg.bytes)
        this.host.store.set(KV.artifacts.package(manifest.manifest_id), {
            package_artifact_id: pkg.packageArtifactId, sha256: pkg.packageSha256,
            bytes: pkg.bytes.length, filename: pkg.filename, mime: pkg.mime
        })
        this.host.onPublished({
            ticketId: manifest.ticket_id, manifestId: manifest.manifest_id, manifestRevision: manifest.manifest_revision,
            filename: pkg.filename, bytes: pkg.bytes.length, packageSha256: pkg.packageSha256
        })
    }

    /** The deterministic package of one ready manifest: fixed sort, index + manifest for a ZIP, the raw report for a single Markdown. */
    private buildPackage(manifest: ArtifactManifestV1): { bytes: Buffer; mime: string; filename: string; packageSha256: string; packageArtifactId: string } {
        const parts: { name: string; bytes: Buffer }[] = []
        for (const entry of manifest.entries) {
            const path = join(this.contentDir, entry.sha256)
            if (!existsSync(path)) throw new Error('ARTIFACT_BLOB_MISSING')
            const bytes = readFileSync(path)
            if (sha256(bytes) !== entry.sha256 || bytes.length !== entry.bytes) throw new Error('ARTIFACT_BLOB_HASH_MISMATCH')
            parts.push({ name: entry.relative_name, bytes })
        }
        parts.sort((a, b) => a.name.localeCompare(b.name))
        const single = manifest.entries.length === 1 && manifest.entries[0]!.mime === 'text/markdown'
        const extension = single ? 'md' : 'zip'
        if (manifest.package_filename !== undefined) {
            if (!isRequestedMarkdownFilename(manifest.package_filename)) throw new Error('INVALID_DOCUMENT_FILENAME')
            if (!single) throw new Error('DOCUMENT_FILENAME_REQUIRES_STANDALONE_RESULT')
            if (parts[0]!.bytes.length > MAX_REQUESTED_MARKDOWN_BYTES) throw new Error('NAMED_MARKDOWN_TOO_LARGE')
        }
        const filename = manifest.package_filename ?? `task-${manifest.ticket_id.slice(0, 16)}-r${manifest.manifest_revision}.${extension}`
        let bytes: Buffer
        let mime: string
        if (single) bytes = parts[0]!.bytes, mime = 'text/markdown'
        else {
            const manifestJson = Buffer.from(canonicalJson({ ...manifest }), 'utf8')
            const index = Buffer.from(`# Task package\n\nTicket: ${manifest.ticket_id}\nManifest: ${manifest.manifest_id} r${manifest.manifest_revision}\n\n` +
                parts.map(part => `- ${part.name} (${part.bytes.length} bytes)`).join('\n') + '\n', 'utf8')
            // Fixed order: index, then the manifest record, then the entries by relative name; the package never contains its own hash.
            bytes = zipCreate([{ name: 'index.md', bytes: index }, { name: 'manifest.json', bytes: manifestJson },
            ...parts.map(part => ({ name: part.name, bytes: part.bytes }))])
            const verified = zipVerify(bytes)
            if (verified.length !== 2 + parts.length) throw new Error('ARTIFACT_PACKAGE_VERIFY_FAILED')
            mime = 'application/zip'
        }
        return { bytes, mime, filename, packageSha256: sha256(bytes), packageArtifactId: key('artifact-package', manifest.manifest_id) }
    }

    /** The audience of a ticket's documents: private task channel for group-origin work, owner private otherwise. */
    private audienceOf(ticket: Ticket): ArtifactManifestV1['audience'] {
        return ticket.taskChannel !== undefined ? 'task_private' : 'owner_private'
    }

    /** Seal one report's document and its registered artifacts; idempotent per origin + content, new content = new revision + supersedes. */
    async publishFromDocument(ticket: Ticket, assignment: { id: string; report?: { revision?: number; state?: string } }, document: ReportDocument): Promise<ArtifactManifestV1 | undefined> {
        if (!this.host.authorizationHolds(ticket)) return undefined
        // Contract §7.2: a `result` document matches its REGISTERED report — a result body on a report that is not ready
        // is refused here at the port as well, not only at the Report path.
        if (document.kind === 'result' && assignment.report?.state !== undefined && assignment.report.state !== 'ready') {
            throw new Error('RESULT_DOCUMENT_REQUIRES_READY')
        }
        if (Buffer.byteLength(document.body, 'utf8') > MAX_DOCUMENT_BYTES) throw new Error('DOCUMENT_TOO_LARGE')
        if (document.body.trim() === '') throw new Error('DOCUMENT_EMPTY')
        if (document.packageFilename !== undefined) {
            if (!isRequestedMarkdownFilename(document.packageFilename)) throw new Error('INVALID_DOCUMENT_FILENAME')
            if (document.kind !== 'result' || assignment.report?.state !== 'ready' || document.artifacts.length > 0) {
                throw new Error('DOCUMENT_FILENAME_REQUIRES_STANDALONE_RESULT')
            }
            if (Buffer.byteLength(document.body, 'utf8') > MAX_REQUESTED_MARKDOWN_BYTES) throw new Error('NAMED_MARKDOWN_TOO_LARGE')
        }
        const ownerEpoch = ticket.assignments.findIndex(item => item.id === assignment.id) + 1
        if (ownerEpoch === 0) throw new Error('ARTIFACT_ORIGIN_UNKNOWN')
        const revision = assignment.report?.revision ?? 1
        const origin: DocumentOriginV1 = {
            kind: 'execution_report',
            execution: { ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch }, report_revision: revision
        }
        // The manifest id binds origin AND content: the same source and bytes are idempotent, changed content is a new version.
        const contentKey = sha256(document.body + JSON.stringify(document.artifacts) + (document.packageFilename ?? ''))
        const manifestId = key('artifact', ticket.id, JSON.stringify(origin), document.kind, contentKey)
        const existing = this.host.store.get(KV.artifacts.manifest(manifestId))
        if (existing !== undefined) return existing
        const bodyEntry = { relative_name: 'report.md', mime: 'text/markdown', bytes: Buffer.from(document.body, 'utf8') }
        const sealed: { entry: Omit<ArtifactEntryV1, 'artifact_revision'>; bytes: Buffer }[] = [
            {
                entry: {
                    artifact_id: key('artifact-entry', manifestId, bodyEntry.relative_name), relative_name: bodyEntry.relative_name, mime: bodyEntry.mime,
                    bytes: bodyEntry.bytes.length, sha256: sha256(bodyEntry.bytes), source_refs: [{ id: ticket.origin.triggerId, generation: 1 }]
                }, bytes: bodyEntry.bytes
            },
        ]
        await this.sealRegistered(ticket, manifestId, document.artifacts, sealed)
        return this.writeManifest(ticket, manifestId, origin, sealed, document.kind, document.packageFilename)
    }

    /** The ledger's mechanical status-only fallback (R3 §3.2): no facts, no reconstructed Report, real references only. */
    async publishStatusOnly(ticket: Ticket, reason: string): Promise<ArtifactManifestV1 | undefined> {
        if (ticket.ledgerRevision === undefined) throw new Error('LEDGER_REVISION_MISSING')
        if (!this.host.authorizationHolds(ticket)) return undefined
        const last = ticket.assignments.at(-1)
        const lastRevision = [...ticket.assignments].reverse().find(item => item.report?.revision !== undefined)?.report?.revision
        const origin: DocumentOriginV1 = {
            kind: 'ledger_status', ticket_id: ticket.id, ledger_revision: ticket.ledgerRevision,
            ...(last !== undefined ? { last_execution: { ticket_id: ticket.id, assignment_id: last.id, owner_epoch: ticket.assignments.length } } : {}),
            ...(lastRevision !== undefined ? { last_report_revision: lastRevision } : {})
        }
        const manifestId = key('artifact', ticket.id, JSON.stringify(origin), 'status_only')
        const existing = this.host.store.get(KV.artifacts.manifest(manifestId))
        if (existing !== undefined) return existing
        const body = `# Task status\n\nTicket ${ticket.id.slice(0, 8)}… did not produce a result document. Reason: ${reason}.\nNo outcome is inferred; the task ledger remains the only authority.\n`
        const bytes = Buffer.from(body, 'utf8')
        const sealed = [{
            entry: {
                artifact_id: key('artifact-entry', manifestId, 'report.md'), relative_name: 'report.md', mime: 'text/markdown',
                bytes: bytes.length, sha256: sha256(bytes), source_refs: []
            }, bytes
        }]
        return this.writeManifest(ticket, manifestId, origin, sealed, 'status_only')
    }

    /** Copy the report's registered artifacts from the ticket workspace into the sealed archive (R3 §3.3 path rules). */
    private async sealRegistered(ticket: Ticket, manifestId: string, registered: readonly RegisteredArtifact[],
        sealed: { entry: Omit<ArtifactEntryV1, 'artifact_revision'>; bytes: Buffer }[]): Promise<void> {
        const workspace = this.host.workspaceOf(ticket.id)
        const limits = this.host.limitsOf(ticket)
        if (sealed.length - 1 + registered.length > limits.maxFilesPerTask) throw new Error('ARTIFACT_QUOTA_FILES')
        if (workspace === undefined) {
            if (registered.length) throw new Error('ARTIFACT_WORKSPACE_MISSING')
            return
        }
        for (const artifact of registered) {
            if (DENIED_NAME.test(artifact.relative_name) || DENIED_EXT.test(artifact.relative_name)) throw new Error('ARTIFACT_ENTRY_DENIED')
            const resolved = resolveWorkspacePath(workspace, artifact.relative_name, { realpath: p => { try { return existsSync(p) ? resolve(p) : p } catch { return p } }, isFile: p => { try { return statSync(p).isFile() } catch { return false } } })
            if (!resolved.ok) throw new Error(`ARTIFACT_PATH_${resolved.code}`)
            // Realpath containment + regular file + no symlink: the lstat check refuses a link even when its target is inside.
            const link = lstatSync(resolved.path)
            if (link.isSymbolicLink()) throw new Error('ARTIFACT_PATH_SYMLINK')
            if (!link.isFile()) throw new Error('ARTIFACT_PATH_NOT_REGULAR')
            const before = statSync(resolved.path)
            if (before.size > limits.maxTaskBytes) throw new Error('ARTIFACT_TOO_LARGE')
            const bytes = readFileSync(resolved.path)
            const after = statSync(resolved.path)
            // Read-during-change: a file that changed size or mtime between the two stats is refused, not sealed half-written.
            if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error('ARTIFACT_CONTENT_CHANGED')
            sealed.push({
                entry: {
                    artifact_id: key('artifact-entry', manifestId, artifact.relative_name), relative_name: artifact.relative_name,
                    mime: artifact.mime, bytes: bytes.length, sha256: sha256(bytes), source_refs: [{ id: ticket.origin.triggerId, generation: 1 }]
                }, bytes
            })
        }
    }

    /** Write the manifest and its publication atomically: bytes first (fsynced), then `ready`; a crash leaves an orphan, never a false ready. */
    private writeManifest(ticket: Ticket, manifestId: string, origin: DocumentOriginV1,
        sealed: { entry: Omit<ArtifactEntryV1, 'artifact_revision'>; bytes: Buffer }[], kind: 'result' | 'status_only', packageFilename?: string): ArtifactManifestV1 {
        const limits = this.host.limitsOf(ticket)
        const usage = this.host.store.get(KV.artifacts.taskUsage(ticket.id)) ?? { files: 0, bytes: 0, manifestIds: [] }
        const totalBytes = sealed.reduce((sum, item) => sum + item.bytes.length, 0)
        // Quota (R3 §3.3): a full archive stops NEW archives; a status-only fallback always keeps its reserve, and a
        // cancellation/revocation is never blocked by it.
        if (kind !== 'status_only' && (usage.files + sealed.length > limits.maxFilesPerTask
            || usage.bytes + totalBytes > limits.maxTaskBytes
            || this.archiveBytes() + totalBytes > limits.archiveQuotaBytes)) {
            throw new Error('ARTIFACT_QUOTA_EXCEEDED')
        }
        // Seal every entry: tmp + fsync + rename into the content-addressed archive; a same-hash blob already sealed is reused.
        for (const item of sealed) this.sealBytes(item.entry.sha256, item.bytes)
        const previous = [...usage.manifestIds].reverse()
            .map(id => this.host.store.get(KV.artifacts.manifest(id))).find(prior => prior !== undefined && JSON.stringify(prior.origin) === JSON.stringify(origin))
        const previousManifestId = previous?.manifest_id
        // A4: EXPANDING a manifest of the same origin (entries the approved set did not have) re-checks the CURRENT
        // authorization at this decision point and revokes the older manifest's pending approvals machine-side — an
        // expansion can never ride an approval granted against a smaller manifest, and never rides a lapsed grant.
        if (previous !== undefined) {
            const priorNames = new Set(previous.entries.map(entry => entry.relative_name))
            const expanded = sealed.map(item => item.entry.relative_name).filter(name => !priorNames.has(name))
            if (expanded.length > 0) {
                if (!this.host.authorizationHolds(ticket)) throw new Error('ARTIFACT_EXPANSION_UNAUTHORIZED')
                this.host.onManifestExpanded?.({
                    ticketId: ticket.id, manifestId, manifestRevision: usage.manifestIds.length + 1,
                    previousManifestId: previous.manifest_id, expanded
                })
            }
        }
        const manifestRevision = usage.manifestIds.length + 1
        const base = {
            schema_version: 1 as const, manifest_id: manifestId, manifest_revision: manifestRevision, ticket_id: ticket.id, origin,
            subject_id: ticket.id, audience: this.audienceOf(ticket),
            ...(packageFilename !== undefined ? { package_filename: packageFilename } : {}),
            entries: sealed.map((item, index) => ({ ...item.entry, artifact_revision: 1 })),
            created_at: this.host.now(), ...(previousManifestId !== undefined ? { supersedes_manifest_id: previousManifestId } : {})
        }
        const manifest: ArtifactManifestV1 = { ...base, manifest_sha256: manifestHash(base) }
        this.host.store.atomic(() => {
            const recorded = this.host.store.get(KV.artifacts.manifest(manifestId))
            if (recorded !== undefined) { return }
            this.host.store.set(KV.artifacts.manifest(manifestId), manifest)
            this.host.store.set(KV.artifacts.publication(manifestId), { manifest_id: manifestId, state: 'pending', at: this.host.now() })
            for (const item of sealed) this.host.store.set(KV.artifacts.blob(item.entry.sha256), { bytes: item.bytes.length, mime: item.entry.mime, at: this.host.now() })
            this.host.store.set(KV.artifacts.taskUsage(ticket.id), {
                files: usage.files + sealed.length, bytes: usage.bytes + totalBytes,
                manifestIds: [...usage.manifestIds, manifestId]
            })
        })
        // Bytes are sealed and durable before `ready` is published (contract §7.3): the ready write is its own atomic step.
        this.host.store.set(KV.artifacts.publication(manifestId), { manifest_id: manifestId, state: 'ready', at: this.host.now() })
        this.host.store.set(KV.artifacts.quota, { archiveBytes: this.archiveBytes() + totalBytes, blobBytes: this.archiveBytes() + totalBytes, at: this.host.now() })
        // A8: the archive's usage may have crossed the operational threshold — raise the one-shot alert there.
        this.updateQuotaAlert(limits.archiveQuotaBytes)
        return manifest
    }

    /** Copy bytes into the content-addressed archive (0600, tmp+fsync+rename); an identical hash already sealed is reused. */
    private sealBytes(hash: string, bytes: Buffer): void {
        const target = join(this.contentDir, hash)
        if (existsSync(target)) {
            const existing = statSync(target)
            if (existing.isFile() && existing.size === bytes.length) return
            throw new Error('ARTIFACT_SEAL_HASH_CONFLICT')
        }
        const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
        writeFileSync(tmp, bytes, { mode: 0o600 })
        const fd = openSync(tmp, 'r')
        try { fsyncSync(fd) } finally { closeSync(fd) }
        renameSync(tmp, target)
    }

    private archiveBytes(): number {
        return this.host.store.get(KV.artifacts.quota)?.archiveBytes ?? 0
    }

    /**
     * A8: the full TaskDocument metadata view (contract §7.1 DTO) — every field the contract names except the body and
     * anything path-shaped (R3 §3.3 / RT21: metadata only; `read_for_execution` stays closed). `artifact_ids` come from
     * the sealed entries; a "no permission" and a "not found" are the same `undefined`.
     */
    inspect(manifestId: string): {
        schema_version: 1
        document_id: string
        document_kind: 'result' | 'status_only'
        execution_outcome: string | undefined
        manifest_id: string
        manifest_revision: number
        ticket_id: string
        subject_id: string
        audience: ArtifactManifestV1['audience']
        origin: DocumentOriginV1
        created_at: string
        manifest_sha256: string
        supersedes_manifest_id?: string
        publication: ArtifactPublicationV1['state']
        source_refs: { id: string; revision?: string; generation?: number }[]
        artifact_ids: string[]
        entries: { artifact_id: string; relative_name: string; mime: string; bytes: number; sha256: string }[]
        unresolved_effect_ids: string[]
        package?: { package_artifact_id: string; sha256: string; bytes: number; filename: string; mime: string }
    } | undefined {
        const manifest = this.host.store.get(KV.artifacts.manifest(manifestId))
        const publication = this.host.store.get(KV.artifacts.publication(manifestId))
        if (manifest === undefined || publication === undefined) return undefined
        // The report the origin names (execution_report), else the latest document-bearing report (ledger_status fallback).
        const ticket = this.host.store.tickets.get(manifest.ticket_id)
        const reported = [...(ticket?.assignments ?? [])].reverse().find(assignment => assignment.report?.document !== undefined
            && (manifest.origin.kind === 'ledger_status' || assignment.id === manifest.origin.execution.assignmentId))?.report
        return {
            schema_version: 1,
            document_id: manifest.manifest_id,
            document_kind: manifest.origin.kind === 'ledger_status' ? 'status_only' : reported?.document?.kind ?? 'result',
            execution_outcome: reported?.document?.execution_outcome,
            manifest_id: manifest.manifest_id,
            manifest_revision: manifest.manifest_revision,
            ticket_id: manifest.ticket_id,
            subject_id: manifest.subject_id,
            audience: manifest.audience,
            origin: manifest.origin,
            created_at: manifest.created_at,
            manifest_sha256: manifest.manifest_sha256,
            ...(manifest.supersedes_manifest_id !== undefined ? { supersedes_manifest_id: manifest.supersedes_manifest_id } : {}),
            publication: publication.state,
            source_refs: reported?.document?.source_refs ?? manifest.entries.flatMap(entry => entry.source_refs),
            artifact_ids: manifest.entries.map(entry => entry.artifact_id),
            entries: manifest.entries.map(entry => ({ artifact_id: entry.artifact_id, relative_name: entry.relative_name, mime: entry.mime, bytes: entry.bytes, sha256: entry.sha256 })),
            unresolved_effect_ids: reported?.document?.unresolved_effect_ids ?? reported?.unresolvedEffects ?? [],
            ...(this.#packageOf(manifestId)),
        }
    }

    /** The sealed package's metadata, when the manifest is ready and its package was built (metadata only, never bytes). */
    #packageOf(manifestId: string): { package: { package_artifact_id: string; sha256: string; bytes: number; filename: string; mime: string } } | {} {
        const pkg = this.host.store.get(KV.artifacts.package(manifestId))
        return pkg === undefined ? {} : { package: pkg }
    }

    /**
     * Stage the sealed package for one attempt (contract §8.2 `stage`): the package bytes were built deterministically
     * and sealed at publish time; staging copies exactly those bytes and verifies the hash again. Stage success is
     * staging — never a send (R3 §3.4).
     */
    prepareDelivery(manifestId: string, attemptId: string, intentId: string, deliveryMode: 'local_path' | 'inline_base64' = 'local_path'): SealedDeliveryRefV1 {
        const publication = this.host.store.get(KV.artifacts.publication(manifestId))
        const pkg = this.host.store.get(KV.artifacts.package(manifestId))
        if (publication === undefined || publication.state !== 'ready' || pkg === undefined) throw new Error('ARTIFACT_NOT_READY')
        const packageBytes = readFileSync(join(this.contentDir, pkg.sha256))
        if (sha256(packageBytes) !== pkg.sha256 || packageBytes.length !== pkg.bytes) throw new Error('ARTIFACT_BLOB_HASH_MISMATCH')
        const expiresAt = new Date(Date.parse(this.host.now()) + STAGING_EXPIRY_MS).toISOString()
        // D9 (#48): `inline_base64` carries the sealed package bytes with the delivery ref instead of a local path
        // staging copy only the same host can read (a Docker NapCat cannot); the 5 MiB hard cap is enforced here too.
        if (deliveryMode === 'inline_base64') {
            if (packageBytes.length > INLINE_BASE64_MAX_BYTES) throw new Error('INLINE_BASE64_TOO_LARGE')
            const stagingId = key('artifact-staging', manifestId, attemptId)
            const staged: StagedRefV1 = {
                staging_id: stagingId, attempt_id: attemptId, intent_id: intentId, mode: 'inline_base64',
                bytes: packageBytes.length, sha256: pkg.sha256, expires_at: expiresAt, remote_cleanup_required: false
            }
            this.host.store.set(KV.artifacts.staging(stagingId), staged)
            return {
                manifestId, manifestRevision: 0, packageArtifactId: pkg.package_artifact_id, bytes: packageBytes.length,
                packageSha256: pkg.sha256, filename: pkg.filename, mime: pkg.mime, stagingId, stagingPath: '', expiresAt,
                deliveryMode: 'inline_base64', contentBase64: packageBytes.toString('base64')
            }
        }
        // Staging quota: live staging copies are bounded; a full staging area refuses a new stage instead of evicting.
        const live = this.host.store.keys(KV.artifacts.staging.prefix)
            .map(name => this.host.store.get(KV.artifacts.staging(name.slice(KV.artifacts.staging.prefix.length))))
            .filter((staged): staged is StagedRefV1 => staged !== undefined && staged.mode === 'local_path')
        const stagingBytes = live.reduce((sum, staged) => sum + staged.bytes, 0)
        if (stagingBytes + packageBytes.length > STAGING_QUOTA_BYTES) throw new Error('STAGING_QUOTA_EXCEEDED')
        const stagingId = key('artifact-staging', manifestId, attemptId)
        const stagingPath = join(this.stagingDir, stagingId)
        const tmp = `${stagingPath}.tmp-${process.pid}-${Date.now()}`
        writeFileSync(tmp, packageBytes, { mode: 0o600 })
        const fd = openSync(tmp, 'r')
        try { fsyncSync(fd) } finally { closeSync(fd) }
        renameSync(tmp, stagingPath)
        const staged: StagedRefV1 = {
            staging_id: stagingId, attempt_id: attemptId, intent_id: intentId, mode: 'local_path',
            bytes: packageBytes.length, sha256: pkg.sha256, expires_at: expiresAt, remote_cleanup_required: false
        }
        this.host.store.set(KV.artifacts.staging(stagingId), staged)
        return {
            manifestId, manifestRevision: 0, packageArtifactId: pkg.package_artifact_id, bytes: packageBytes.length,
            packageSha256: pkg.sha256, filename: pkg.filename, mime: pkg.mime, stagingId, stagingPath, expiresAt,
            deliveryMode: 'local_path'
        }
    }

    /** Release one attempt's staging copy; the sealed document and the source files are never touched (R3 §3.4). */
    releaseStage(stagingId: string): { released: boolean; cleanup_failed?: boolean } {
        const staged = this.host.store.get(KV.artifacts.staging(stagingId))
        if (staged === undefined) return { released: false }
        // An inline staging record never wrote a file; releasing only drops its ledger entry.
        if (staged.mode === 'inline_base64') {
            this.host.store.delete(KV.artifacts.staging(stagingId))
            return { released: true }
        }
        try { rmSync(join(this.stagingDir, stagingId), { force: true }) } catch {
            // A8: a failed cleanup is a durable OPS TODO — visible until a later release succeeds, never silently retried away.
            this.host.store.set(KV.artifacts.staging(stagingId), { ...staged, cleanup_failed: true })
            this.host.store.set(KV.artifacts.stagingCleanupFailed(stagingId), { staging_id: stagingId, bytes: staged.bytes, failed_at: this.host.now() })
            return { released: false, cleanup_failed: true }
        }
        this.host.store.delete(KV.artifacts.staging(stagingId))
        this.host.store.delete(KV.artifacts.stagingCleanupFailed(stagingId))
        return { released: true }
    }

    /** A8: the operational pending-view — staging copies whose cleanup failed, and the archive quota alert state. */
    opsPending(): { stagingCleanupFailed: { staging_id: string; bytes: number; failed_at: string }[]; quotaAlert?: { exceeded: boolean; at: string } } {
        return {
            stagingCleanupFailed: this.host.store.keys(KV.artifacts.stagingCleanupFailed.prefix)
                .map(name => this.host.store.get(KV.artifacts.stagingCleanupFailed(name.slice(KV.artifacts.stagingCleanupFailed.prefix.length))))
                .filter((entry): entry is { staging_id: string; bytes: number; failed_at: string } => entry !== undefined),
            quotaAlert: this.host.store.get(KV.artifacts.quotaAlert),
        }
    }

    /** A8: re-evaluate the one-shot archive-quota alert against `limit`; crossing raises once, dropping below clears. */
    private updateQuotaAlert(limit: number): void {
        const usage = this.archiveBytes()
        const exceeded = limit > 0 && usage >= limit * QUOTA_ALERT_THRESHOLD
        const alert = this.host.store.get(KV.artifacts.quotaAlert)
        if (exceeded && alert?.exceeded !== true) {
            const at = this.host.now()
            this.host.store.set(KV.artifacts.quotaAlert, { exceeded: true, at })
            this.host.onQuotaAlert?.({ exceeded: true, archiveBytes: usage, limit, threshold: QUOTA_ALERT_THRESHOLD, at })
        } else if (!exceeded && alert?.exceeded === true) {
            const at = this.host.now()
            this.host.store.set(KV.artifacts.quotaAlert, { exceeded: false, at })
            this.host.onQuotaAlert?.({ exceeded: false, archiveBytes: usage, limit, threshold: QUOTA_ALERT_THRESHOLD, at })
        }
    }

    /** Revoke a manifest: durable deny first, then an asynchronous best-effort cleanup whose failure stays visible (R3 §3.3). */
    revoke(manifestId: string, reason: string): { state: string } {
        const publication = this.host.store.get(KV.artifacts.publication(manifestId))
        if (publication === undefined) return { state: 'missing' }
        if (publication.state === 'revoked') return { state: 'revoked' }
        // Deny first: the revoked manifest can never be prepared, inspected as deliverable, or re-published.
        this.host.store.set(KV.artifacts.publication(manifestId), { ...publication, state: 'revoked', revocation: { reason, at: this.host.now() } })
        const manifest = this.host.store.get(KV.artifacts.manifest(manifestId))
        const releasedBytes = manifest?.entries.reduce((sum, entry) => sum + entry.bytes, 0) ?? 0
        this.host.store.afterCommit(() => {
            if (manifest === undefined) return
            let failed = false
            for (const entry of manifest.entries) {
                try { unlinkSync(join(this.contentDir, entry.sha256)) } catch { failed = true }
            }
            if (failed) {
                const current = this.host.store.get(KV.artifacts.publication(manifestId))
                if (current !== undefined) this.host.store.set(KV.artifacts.publication(manifestId), { ...current, revocation: { reason, at: this.host.now(), cleanup_failed: true } })
                return
            }
            this.host.store.set(KV.artifacts.quota, { archiveBytes: Math.max(0, this.archiveBytes() - releasedBytes), blobBytes: Math.max(0, this.archiveBytes() - releasedBytes), at: this.host.now() })
            // A8: the release may drop usage back below the alert threshold — clear the one-shot alert there.
            const ticket = this.host.store.tickets.get(manifest.ticket_id)
            if (ticket !== undefined) this.updateQuotaAlert(this.host.limitsOf(ticket).archiveQuotaBytes)
        })
        return { state: 'revoked' }
    }

    /** Startup reconciliation (contract §7.3): pending manifests converge on file evidence; orphans fail without re-running anything. */
    reconcile(): { ready: number; failed: number; stagingReleased: number } {
        let ready = 0, failed = 0, stagingReleased = 0
        for (const name of this.host.store.keys(KV.artifacts.manifest.prefix)) {
            const id = name.slice(KV.artifacts.manifest.prefix.length)
            const publication = this.host.store.get(KV.artifacts.publication(id))
            const manifest = this.host.store.get(KV.artifacts.manifest(id))
            if (publication === undefined || manifest === undefined || publication.state !== 'pending') continue
            const complete = manifest.entries.every(entry => {
                try {
                    const path = join(this.contentDir, entry.sha256)
                    return existsSync(path) && statSync(path).size === entry.bytes && sha256(readFileSync(path)) === entry.sha256
                } catch { return false }
            })
            this.host.store.set(KV.artifacts.publication(id), complete
                ? { manifest_id: id, state: 'ready', at: this.host.now() }
                : { manifest_id: id, state: 'failed', at: this.host.now(), failure: 'sealed bytes missing or changed; the task is not re-run' })
            complete ? ready++ : failed++
        }
        for (const name of this.host.store.keys(KV.artifacts.staging.prefix)) {
            const id = name.slice(KV.artifacts.staging.prefix.length)
            const staged = this.host.store.get(KV.artifacts.staging(id))
            if (staged === undefined) continue
            if (Date.parse(staged.expires_at) <= Date.parse(this.host.now())) {
                const released = this.releaseStage(id)
                if (released.released) stagingReleased++
            }
        }
        return { ready, failed, stagingReleased }
    }
}
