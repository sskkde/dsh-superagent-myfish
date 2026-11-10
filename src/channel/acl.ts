/**
 * R1-W1-3：宿主侧 ACL —— 在 transport auth 与受众之上再做主体/会话白名单。
 *
 * - 私聊只允许 owner 名单内的 actor，且必须是 owner_private 受众；
 * - 群聊只允许会话名单内的 group，且必须是 group 受众；
 * - 任何不一致都拒绝，不进入账本。
 */
import type { AudienceV1, AuthContextV1 } from '../contract/schema-v1.ts'

export interface ChannelPolicy {
  owner_ids: string[]
  allowed_groups: string[]
}

export type AclFailure = 'OWNER_NOT_ALLOWED' | 'GROUP_NOT_ALLOWED' | 'AUDIENCE_MISMATCH'

export type AclResult = { ok: true } | { ok: false; code: AclFailure }

export function authorize(auth: AuthContextV1, audience: AudienceV1, policy: ChannelPolicy): AclResult {
  if (audience.kind === 'owner_private') {
    if (auth.channel !== 'private' || !auth.owner_private) return { ok: false, code: 'AUDIENCE_MISMATCH' }
    return policy.owner_ids.includes(auth.actor_id) ? { ok: true } : { ok: false, code: 'OWNER_NOT_ALLOWED' }
  }
  if (audience.kind === 'group') {
    if (auth.channel !== 'group' || !auth.group) return { ok: false, code: 'AUDIENCE_MISMATCH' }
    return policy.allowed_groups.includes(audience.id ?? '') ? { ok: true } : { ok: false, code: 'GROUP_NOT_ALLOWED' }
  }
  return { ok: false, code: 'AUDIENCE_MISMATCH' }
}
