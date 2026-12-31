/**
 * T06 #88: chat sticker library page — capacity meters, drag/drop or file-picker upload with a client-side ≤ 5 MiB /
 * format pre-check, tag filter bar (All + the fallback `待整理`), thumbnail grid, inline tag editing and confirmed delete.
 * Image bytes are read through the owner-bound `GET console/stickers/:id/preview` JSON data URL route, never a
 * filesystem path.
 */
import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react'
import { STICKER_CONSOLE_MAX_TAGS, STICKER_CONSOLE_MAX_TAG_LENGTH, STICKER_CONSOLE_MAX_UPLOAD_BYTES } from '../app/api.ts'
import { usePoll, type ConsoleStickerItemView, type ConsoleStickerPreviewView, type ConsoleStickersInstalledView,
  type ConsoleStickersView, type ConsoleStickerUploadView } from './api.ts'
import { Button, Icon, Input, Pill, Tag } from './controls.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { usePanel } from './provider.tsx'
import { formatBytes } from './qq.tsx'
import { errorText, type T } from './text.ts'
import { ConfirmButton, Hint, LoadState, Section, When } from './widgets.tsx'

/** Formats accepted by the sticker library (mirrored from the host whitelist for the client pre-check). */
export const STICKER_UPLOAD_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
export const STICKER_UPLOAD_ACCEPT = STICKER_UPLOAD_MIME_TYPES.join(',')

/** Narrow the sticker list response to its installed shape; `{ installed: false }` renders the degraded card. */
export function stickerInstalled(view: ConsoleStickersView): view is ConsoleStickersInstalledView {
  return view.installed === true
}

/** Split a comma/space separated tag draft into normalized, de-duplicated tags (max 3, each ≤ 12 characters). */
export function parseStickerTagsInput(value: string, max = STICKER_CONSOLE_MAX_TAGS): string[] {
  const tags: string[] = []
  for (const raw of value.split(/[\s,，、#]+/u)) {
    const tag = raw.trim().replace(/^#+/, '').trim().slice(0, STICKER_CONSOLE_MAX_TAG_LENGTH)
    if (tag.length === 0 || tags.includes(tag)) continue
    tags.push(tag)
    if (tags.length >= max) break
  }
  return tags
}

/** Client-side upload pre-check; the host re-validates magic bytes, dimensions and capacity regardless. */
export function stickerUploadRejection(file: { name: string; size: number; type: string },
  maxBytes = STICKER_CONSOLE_MAX_UPLOAD_BYTES): 'too_large' | 'invalid_format' | null {
  const type = file.type.toLowerCase()
  const mimeOk = (STICKER_UPLOAD_MIME_TYPES as readonly string[]).includes(type)
  const extensionOk = /\.(png|jpe?g|gif|webp)$/iu.test(file.name)
  if (!mimeOk && !(type === '' && extensionOk)) return 'invalid_format'
  if (file.size <= 0) return 'invalid_format'
  if (file.size > maxBytes) return 'too_large'
  return null
}

/** Percentage of a capacity quota for meter widths, clamped to 0–100 and safe for zero/unknown limits. */
export function stickerCapacityPercent(used: number, max: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(max) || max <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((used / max) * 100)))
}

/** Translate a closed host rejection reason code, falling back to the code itself. */
export function stickerReasonText(t: T, reason: string): string {
  const key = `stickerReject.${reason}` as DshSuperagentKey
  const text = t(key)
  return text === key ? reason : text
}

function readFileAsDataUrl(file: File, failureMessage: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error(failureMessage))
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error(failureMessage))
    reader.readAsDataURL(file)
  })
}

function StickerUploader({ onUploaded }: { onUploaded: () => Promise<void> }) {
  const { t, call, notify } = usePanel()
  const [tags, setTags] = useState('')
  const [busy, setBusy] = useState(false)
  const [drag, setDrag] = useState(false)
  const input = useRef<HTMLInputElement>(null)

  const upload = async (files: readonly File[]) => {
    if (files.length === 0 || busy) return
    const chosen = parseStickerTagsInput(tags)
    setBusy(true)
    let uploaded = 0
    try {
      for (const file of files) {
        const rejection = stickerUploadRejection(file)
        if (rejection !== null) {
          notify(t('stickers.uploadRejected', { name: file.name, reason: stickerReasonText(t, rejection) }))
          continue
        }
        try {
          const dataUrl = await readFileAsDataUrl(file, t('stickers.readFailed'))
          const result: ConsoleStickerUploadView = await call('POST console/stickers', {
            body: { dataBase64: dataUrl, filename: file.name, ...(chosen.length > 0 ? { tags: chosen } : {}) },
          })
          if (!result.ok) {
            notify(t('stickers.uploadRejected', { name: file.name, reason: stickerReasonText(t, result.reason) }))
            continue
          }
          uploaded += 1
        } catch (failure) {
          notify(t('stickers.uploadRejected', { name: file.name, reason: errorText(failure) }))
        }
      }
      if (uploaded > 0) {
        notify(t('stickers.uploaded', { count: uploaded }))
        await onUploaded()
      }
    } finally {
      setBusy(false)
      if (input.current) input.current.value = ''
    }
  }

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDrag(false)
    if (busy) return
    void upload(Array.from(event.dataTransfer.files))
  }
  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    if (!busy) setDrag(true)
  }
  const onPick = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? [])
    void upload(files)
  }

  return <div className="dt-stickers-upload">
    <div className={drag ? 'dt-stickers-drop dt-stickers-drop-active' : 'dt-stickers-drop'}
      role="group" aria-label={t('stickers.upload')}
      onDragOver={onDragOver} onDragEnter={onDragOver} onDragLeave={() => setDrag(false)} onDrop={onDrop}>
      <p className="dt-hint">{busy ? t('stickers.uploading') : drag ? t('stickers.uploadDrop') : t('stickers.uploadHint')}</p>
      <input ref={input} className="dt-stickers-file" type="file" accept={STICKER_UPLOAD_ACCEPT} multiple
        aria-label={t('stickers.chooseFiles')} onChange={onPick} />
      <Button variant="outline" size="sm" icon={<Icon name="plus" size={14} />} disabled={busy}
        onClick={() => input.current?.click()}>{t('stickers.chooseFiles')}</Button>
    </div>
    <div className="dt-stickers-upload-tags">
      <label className="dt-field">
        <span>{t('stickers.tagsLabel')}</span>
        <Input value={tags} onChange={event => setTags(event.target.value)} placeholder={t('stickers.tagsPlaceholder')}
          maxLength={60} disabled={busy} aria-label={t('stickers.tagsLabel')} />
        <small>{t('stickers.autoTagHint')}</small>
      </label>
    </div>
  </div>
}

function StickerThumbnail({ id, name }: { id: string; name: string }) {
  const { t, call } = usePanel()
  const [preview, setPreview] = useState<ConsoleStickerPreviewView>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    setPreview(undefined)
    setFailed(false)
    call('GET console/stickers/:id/preview', { id }).then(value => {
      if (active) setPreview(value)
    }, () => {
      if (active) setFailed(true)
    })
    return () => { active = false }
  }, [call, id])
  if (failed) {
    return <div className="dt-stickers-thumb dt-stickers-thumb-missing" role="img" aria-label={t('stickers.previewFailed')}>
      <Icon name="alert" size={18} />
    </div>
  }
  if (preview === undefined) return <div className="dt-stickers-thumb dt-stickers-thumb-loading" aria-hidden="true" />
  return <div className="dt-stickers-thumb"><img src={preview.dataUrl} alt={t('stickers.previewAlt', { name })} loading="lazy" /></div>
}

function StickerCard({ sticker, fallbackTag, onChanged }: {
  sticker: ConsoleStickerItemView; fallbackTag: string; onChanged: () => Promise<void>
}) {
  const { t, call, notify } = usePanel()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(sticker.tags.join(', '))
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (!editing) setDraft(sticker.tags.join(', ')) }, [sticker.tags, editing])

  const save = async () => {
    if (busy) return
    setBusy(true)
    try {
      await call('PUT console/stickers/:id/tags', { id: sticker.id, body: { tags: parseStickerTagsInput(draft) } })
      notify(t('stickers.tagsUpdated'))
      setEditing(false)
      await onChanged()
    } catch (failure) {
      notify(errorText(failure))
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    await call('DELETE console/stickers/:id', { id: sticker.id })
    notify(t('stickers.deleted'))
    await onChanged()
  }

  return <li className="dt-stickers-item">
    <StickerThumbnail id={sticker.id} name={sticker.filename} />
    <div className="dt-stickers-item-body">
      <div className="dt-stickers-item-name" title={sticker.filename}>{sticker.filename}</div>
      <div className="dt-row-meta"><span>{formatBytes(sticker.bytes)}</span><span>{sticker.mime}</span><When at={sticker.createdAt} /></div>
      {editing
        ? <div className="dt-stickers-edit">
          <Input value={draft} onChange={event => setDraft(event.target.value)} placeholder={t('stickers.tagsPlaceholder')}
            aria-label={t('stickers.editTags')} maxLength={60} disabled={busy} />
          <Button variant="primary" size="sm" disabled={busy} onClick={() => { void save() }}>{t('stickers.saveTags')}</Button>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setEditing(false); setDraft(sticker.tags.join(', ')) }}>
            {t('cancel')}
          </Button>
        </div>
        : <div className="dt-stickers-tags">
          {sticker.tags.map(tag => <Tag key={tag} tone={tag === fallbackTag ? 'warning' : 'outline'}>{tag}</Tag>)}
          <Button variant="ghost" size="sm" icon={<Icon name="settings" size={14} />} onClick={() => setEditing(true)}>
            {t('stickers.editTags')}
          </Button>
        </div>}
      <div className="dt-stickers-actions">
        <ConfirmButton label={t('stickers.delete')} title={t('stickers.deleteTitle')} icon="trash"
          message={t('stickers.deleteConfirm', { name: sticker.filename })} onConfirm={remove} />
      </div>
    </div>
  </li>
}

function StickersDegraded() {
  const { t } = usePanel()
  return <section className="dt-card" aria-label={t('stickers.title')}>
    <div className="dt-card-head"><div className="dt-row-main"><div className="dt-row-title">
      <span className="dt-card-title">{t('stickers.title')}</span></div></div>
      <Tag tone="neutral">{t('console.state.not_installed')}</Tag></div>
    <p className="dt-hint">{t('stickers.notInstalled')}</p>
  </section>
}

export function StickersPage() {
  const { t, call } = usePanel()
  const [tag, setTag] = useState<string | undefined>(undefined)
  const { data, error, reload } = usePoll(
    () => call('GET console/stickers', tag === undefined ? undefined : { query: { tag } }),
    [call, tag], 15000)
  if (data === undefined) return <div className="dt-form"><LoadState error={error} loading /></div>
  if (!stickerInstalled(data)) return <div className="dt-form"><StickersDegraded /></div>
  const capacity = data.capacity
  const countPercent = stickerCapacityPercent(capacity.count, capacity.maxCount)
  const bytesPercent = stickerCapacityPercent(capacity.totalBytes, capacity.maxTotalBytes)
  return <div className="dt-form">
    {error && <p className="dt-error" role="status">{error.message}</p>}
    <p className="dt-hint">{t('stickers.intro')}</p>
    <Section title={t('stickers.capacity')} count={t('stickers.count', { count: capacity.count, max: capacity.maxCount })}>
      <div className="dt-stickers-meter" role="meter" aria-label={t('stickers.countLabel')}
        aria-valuemin={0} aria-valuemax={capacity.maxCount} aria-valuenow={capacity.count}>
        <span className="dt-stickers-meter-fill" style={{ width: `${countPercent}%` }} />
      </div>
      <div className="dt-stickers-meter" role="meter" aria-label={t('stickers.bytesLabel')}
        aria-valuemin={0} aria-valuemax={capacity.maxTotalBytes} aria-valuenow={capacity.totalBytes}>
        <span className="dt-stickers-meter-fill" style={{ width: `${bytesPercent}%` }} />
      </div>
      <div className="dt-stats">
        <span className="dt-stat"><span className="dt-stat-label">{t('stickers.countLabel')}</span>
          <span className="dt-stat-value">{t('stickers.count', { count: capacity.count, max: capacity.maxCount })}</span></span>
        <span className="dt-stat"><span className="dt-stat-label">{t('stickers.bytesLabel')}</span>
          <span className="dt-stat-value">{formatBytes(capacity.totalBytes)} / {formatBytes(capacity.maxTotalBytes)}</span></span>
        <span className="dt-stat"><span className="dt-stat-label">{t('stickers.maxImage')}</span>
          <span className="dt-stat-value">{formatBytes(capacity.maxImageBytes)}</span></span>
      </div>
    </Section>
    <Section title={t('stickers.upload')}>
      <StickerUploader onUploaded={reload} />
    </Section>
    <Section title={t('stickers.library')} count={data.stickers.length}>
      <div className="dt-filters dt-stickers-filters" role="group" aria-label={t('stickers.filter')}>
        <Pill active={tag === undefined} onClick={() => setTag(undefined)}>{t('stickers.all')}</Pill>
        {data.tags.map(item => <Pill key={item.tag} active={tag === item.tag} onClick={() => setTag(item.tag)}>
          {item.fallback ? t('stickers.unsorted') : item.tag} ({item.count})
        </Pill>)}
      </div>
      {data.stickers.length === 0
        ? <Hint>{tag === undefined ? t('stickers.empty') : t('stickers.emptyFiltered')}</Hint>
        : <ul className="dt-stickers-grid">
          {data.stickers.map(sticker => <StickerCard key={sticker.id} sticker={sticker} fallbackTag={data.fallbackTag}
            onChanged={reload} />)}
        </ul>}
    </Section>
  </div>
}
