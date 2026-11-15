/**
 * 测试替身，不冒充真实模型；`sent`/`ok` 只是测试层观察，不代表真实模型或渠道事实。
 * FakeLlmAdapter implements the RC2 LlmAdapter contract: its required method is
 * `stream(options: GenerateOptions): AsyncIterable<StreamChunk>` (from the pinned
 * @deepseek-ai/dsh-llm/lib/types/index.d.ts). Emitted chunk shapes follow the
 * corresponding d.ts; they have not been validated on a real model route.
 * This fixture does not access the network, environment variables, or credentials.
 */
import { writeFileSync } from 'node:fs'
import { LlmAdapter, type GenerateOptions, type LlmProviderInfo, type LlmRuntime, type StreamChunk } from '@deepseek-ai/dsh-llm'

export type FakeProviderRequest = {
  provider: string
  model: string
  system: string
  messages: unknown[]
  tools: { name: string; description?: string; parameters?: unknown }[]
  at: string
}

export type FakeProviderReply =
  | { type: 'text'; text: string }
  | { type: 'tool-call'; name: string; arguments?: unknown; id?: string }

export type FakeProviderFailureMode = 'throw' | 'hang' | 'malformed'

export type FakeProviderScriptStep = FakeProviderReply | { type: 'failure'; mode: FakeProviderFailureMode }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(block => isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : '').join('')
}

function requestSystem(options: GenerateOptions): string {
  if (typeof options.system === 'string') return options.system
  const systemMessage = options.messages.find(message => isRecord(message) && message.role === 'system')
  return isRecord(systemMessage) ? contentText(systemMessage.content) : ''
}

function argumentsJson(value: unknown): string {
  if (typeof value === 'string') return value
  const serialized = JSON.stringify(value ?? {})
  return serialized ?? '{}'
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  const error = new Error('fake provider hang ended by AbortSignal')
  error.name = 'AbortError'
  return error
}

async function waitForAbort(signal?: AbortSignal): Promise<never> {
  if (signal?.aborted) throw abortError(signal)
  return new Promise<never>((_resolve, reject) => {
    if (!signal) return // Intentional hang when no cancellation signal is supplied.
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort)
      reject(abortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
}

export class FakeLlmAdapter extends LlmAdapter {
  readonly requests: FakeProviderRequest[] = []
  private readonly script: FakeProviderScriptStep[]

  constructor(script: readonly FakeProviderScriptStep[] = []) {
    super()
    this.script = [...script]
  }

  enqueue(...steps: FakeProviderScriptStep[]): this {
    this.script.push(...steps)
    return this
  }

  enqueueText(text: string): this {
    return this.enqueue({ type: 'text', text })
  }

  enqueueToolCall(name: string, args: unknown = {}, id?: string): this {
    return this.enqueue({ type: 'tool-call', name, arguments: args, ...(id === undefined ? {} : { id }) })
  }

  failNext(mode: FakeProviderFailureMode): this {
    return this.enqueue({ type: 'failure', mode })
  }

  writeRequests(file: string): void {
    writeFileSync(file, `${JSON.stringify(this.requests, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'MyFish Fake Provider (test only)' }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push({
      provider: options.provider,
      model: options.model,
      system: requestSystem(options),
      messages: options.messages.map(message => message),
      tools: (options.tools ?? []).map(tool => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
      at: new Date().toISOString(),
    })

    const step = this.script.shift() ?? { type: 'text' as const, text: '' }
    if (step.type === 'failure') {
      if (step.mode === 'throw') throw new Error('fake provider scripted throw')
      if (step.mode === 'hang') await waitForAbort(options.signal)
      // Deliberately emits a bad chunk to exercise malformed-provider handling.
      yield { type: 'fake-malformed-chunk' } as unknown as StreamChunk
      return
    }

    if (step.type === 'text') {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: step.text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: step.text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    const callId = step.id ?? `fake-tool-call-${this.requests.length}`
    const args = argumentsJson(step.arguments)
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id: callId as never, name: step.name, argumentsDelta: args }
    yield {
      type: 'block-end', index: 0,
      block: { type: 'tool-call', id: callId as never, name: step.name, arguments: args },
    }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

export function registerFakeProvider(
  llm: Pick<LlmRuntime, 'registerAdapter'>,
  { route = 'fake-myfish' }: { route?: string } = {},
): { adapter: FakeLlmAdapter; dispose: ReturnType<LlmRuntime['registerAdapter']> } {
  const adapter = new FakeLlmAdapter()
  const dispose = llm.registerAdapter([route], adapter)
  return { adapter, dispose }
}
