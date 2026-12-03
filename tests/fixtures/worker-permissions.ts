import type { Session } from '@deepseek-ai/dsh-session'
import type { SandboxPolicyResolver } from '../../src/app/worker-permissions.ts'

export function fakeSandboxPolicy(): SandboxPolicyResolver & { readonly defaultMode: 'read-only' } {
  return {
    defaultMode: 'read-only',
    resolve(request) {
      const session = request.session
      const events = session?.snapshotEvents() ?? []
      let mode = 'read-only'
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (event?.type === 'sandbox/mode') { mode = event.data.mode; break }
      }
      return { mode, workspaceRoot: session?.header.cwd ?? '', ...(session === undefined ? {} : { sessionId: session.id }) }
    },
  }
}
