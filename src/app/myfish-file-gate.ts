/**
 * R4/R5 artifact delivery gate: the M34 single-batch permit governed only the R3 batch and is closed; this batch's
 * contract authorizes file delivery on its own bounded terms — owner-private targets only, at most four attempts in
 * total (failed and unknown outcomes occupy a slot and are never resent), one non-sensitive Markdown file of at most
 * 65,536 bytes per intent, and a single delivery attempt per intent recorded by the delivery ledger.
 */
import type { OutboundMessage } from '../core/index.ts'
import type { Store } from './store.ts'

export const MYFISH_FILE_ATTEMPT_LIMIT = 4
export const MYFISH_FILE_MAX_BYTES = 65_536
const MYFISH_FILE_ATTEMPTS_KEY = 'myfish.file-attempts'

export interface MyFishFileGate {
  verifyIntent(intentId: string, receipt: { ticketId?: string; channel: OutboundMessage['channel']; artifact?: OutboundMessage['artifact'] }):
    { ok: true } | { ok: false; code: string }
}

export function createMyFishFileGate(store: Store): MyFishFileGate {
  return {
    verifyIntent: (intentId, receipt) => {
      const artifact = receipt.artifact
      if (artifact === undefined) return { ok: false, code: 'FILE_INTENT_NOT_ARTIFACT' }
      // The batch's file budget covers owner-private delivery only; a group file is never authorized by this gate.
      if (receipt.channel.address?.kind !== 'private') return { ok: false, code: 'FILE_TARGET_NOT_PRIVATE' }
      if (!artifact.filename.toLowerCase().endsWith('.md')) return { ok: false, code: 'FILE_NOT_MARKDOWN' }
      if (artifact.bytes <= 0 || artifact.bytes > MYFISH_FILE_MAX_BYTES) return { ok: false, code: 'FILE_OVERSIZE' }
      if ((store.deliveries.get(intentId)?.attempts ?? 0) > 0) return { ok: false, code: 'FILE_ATTEMPT_CONSUMED' }
      const used = typeof store.get(MYFISH_FILE_ATTEMPTS_KEY) === 'number' ? store.get<number>(MYFISH_FILE_ATTEMPTS_KEY)! : 0
      if (used >= MYFISH_FILE_ATTEMPT_LIMIT) return { ok: false, code: 'FILE_BUDGET_EXCEEDED' }
      // One slot per accepted intent, accepted or failed: the counter is written here, before any submit, so an
      // unknown-outcome delivery can never sneak past the budget.
      store.set(MYFISH_FILE_ATTEMPTS_KEY, used + 1)
      return { ok: true }
    },
  }
}
