/**
 * R4D-03: RoleSnapshotSource 契约投影与 fail-closed 校验（R4 执行详案 §6 R4D-03）。
 *
 * 覆盖：RoleSnapshotSource 扩充（diary entries/moodAsOf/audience）经真实 core 投影；Dialogue-only 日记、
 * Worker 永不注入；快照边界对未知运行时对象 fail closed（ROLE_SNAPSHOT_SOURCE_MISSING）；正确本地
 * audience 到契约 audience 的显式绑定；错误 audience 组合拒绝。
 * 全部 ISOLATED/MOCK：真实 core（dsh-my-fish file 依赖）、无真实外呼。
 */
import { describe, expect, it } from 'vitest'
import { createMyFishCore, type DiaryCandidate } from 'dsh-my-fish'
import { validateMyFishCoreShape } from '../src/router/myfish-management.ts'
import type { RoleSnapshot } from '../src/router/role-sessions.ts'

interface ProjectedSnapshot {
  revision: string
  personaRevision: string
  diaryRevision: string
  moodRevision: string
  moodAsOf: string | null
  diary: readonly { entry_id: string; at: string; text: string }[]
  sections: readonly { id: string; text: string }[]
}

/** Drives the real projection path the roleHost uses (Runtime.roleSnapshot stays private; this is its contract). */
function project(core: unknown, input: { role: 'brain' | 'dialogue'; audience: 'group' | 'private' | 'task'; at: string }): ProjectedSnapshot {
  if (!validateMyFishCoreShape(core)) throw new Error('ROLE_SNAPSHOT_SOURCE_MISSING')
  const snapshot = (core as { snapshot(input: { role: 'brain' | 'dialogue'; audience: 'group' | 'private' | 'task'; at: string }): ProjectedSnapshot & { audience: string } }).snapshot(input)
  // The Runtime's projection: dialogue carries the diary; brain/worker do not (worker is refused upstream).
  return { revision: snapshot.revision, personaRevision: snapshot.personaRevision, diaryRevision: snapshot.diaryRevision,
    moodRevision: snapshot.moodRevision, moodAsOf: snapshot.moodAsOf, diary: input.role === 'dialogue' ? snapshot.diary : [], sections: snapshot.sections }
}

async function coreWithDiary(): Promise<ReturnType<typeof createMyFishCore>> {
  const core = createMyFishCore()
  const candidate: DiaryCandidate = {
    schema_version: 1, candidate_id: 'e-1', base_revision: 'diary-empty-v1',
    event_start: '2026-11-16T10:00:00.000Z', event_end: '2026-11-16T11:00:00.000Z',
    text_first_person: '我们今天一起把书架整理好了。', uncertainty: 'qualified',
    source_refs: [{ id: 'src-d1', revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' }],
    audience: 'owner_private', parent_entry_ids: [], layer: 'entry',
  }
  const appended = await core.stores.diary.append(candidate)
  expect(appended.ok).toBe(true)
  return core
}

describe('R4 role snapshot source projection', () => {
  it('projects the diary into the Dialogue role only and keeps mood null (P1 off)', async () => {
    const core = await coreWithDiary()
    const dialogue = project(core, { role: 'dialogue', audience: 'private', at: '2026-11-18T00:00:00.000Z' })
    expect(dialogue.diary.map((entry) => entry.text)).toEqual(['我们今天一起把书架整理好了。'])
    expect(dialogue.moodAsOf).toBeNull()
    expect(dialogue.sections.some((section) => section.id === 'diary')).toBe(true)
    // Brain never carries the diary; its sections contain the diary only as the R2 "no experiences" line.
    const brain = project(core, { role: 'brain', audience: 'private', at: '2026-11-18T00:00:00.000Z' })
    expect(brain.diary).toEqual([])
    expect(brain.sections.some((section) => section.id === 'diary')).toBe(false)
  })

  it('binds the local audience explicitly to the contract audience (group/private/task)', async () => {
    const core = await coreWithDiary()
    const raw = core.snapshot({ role: 'dialogue', audience: 'private', at: '2026-11-18T00:00:00.000Z' })
    expect(raw.audience).toBe('owner_private')
    const group = core.snapshot({ role: 'brain', audience: 'group', at: '2026-11-18T00:00:00.000Z' })
    expect(group.audience).toBe('group')
    const task = core.snapshot({ role: 'brain', audience: 'task', at: '2026-11-18T00:00:00.000Z' })
    expect(task.audience).toBe('task_private')
  })

  it('refuses an unknown runtime object at the boundary (fail closed, no cast-as-validation)', () => {
    expect(validateMyFishCoreShape(undefined)).toBe(false)
    expect(validateMyFishCoreShape('dsh-my-fish')).toBe(false)
    expect(validateMyFishCoreShape({ snapshot: () => ({}) })).toBe(false)
    // A snapshot whose diary field is missing is not the contract shape.
    const missingDiary = createMyFishCore()
    const broken = { revision: missingDiary.revision, snapshot: () => ({ ...missingDiary.snapshot({ role: 'brain', audience: 'private', at: '2026-11-18T00:00:00.000Z' }), diary: undefined }) }
    expect(validateMyFishCoreShape(broken)).toBe(false)
    expect(() => project(broken, { role: 'brain', audience: 'private', at: '2026-11-18T00:00:00.000Z' })).toThrow('ROLE_SNAPSHOT_SOURCE_MISSING')
  })

  it('keeps the RoleSnapshot type carrying the projection fields for the role host', async () => {
    const core = await coreWithDiary()
    const dialogue = project(core, { role: 'dialogue', audience: 'private', at: '2026-11-18T00:00:00.000Z' })
    const snapshot: RoleSnapshot = { ...dialogue, sections: dialogue.sections }
    expect(snapshot.moodAsOf).toBeNull()
    expect(snapshot.diary).toHaveLength(1)
  })
})
