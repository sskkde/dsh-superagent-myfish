import { describe, expect, it } from 'vitest'
import type { PromptSection } from '@deepseek-ai/dsh-system-prompt'
import { GUARD_CODES, digestOf, installProfile, profileGuard, type GuardContext, type ToolHost } from '../src/router/tool-profile.ts'
import { RoleSessions, type RoleOpenInput, type RoleSessionHost, type RoleSnapshot } from '../src/router/role-sessions.ts'

function guardContext(overrides: Partial<GuardContext> = {}): GuardContext {
    return {
        policyEpoch: 1,
        expectedEpoch: 1,
        admissionDenied: false,
        terminal: false,
        argsDigest: 'digest-a',
        expectedArgsDigest: 'digest-a',
        dispatchCount: 0,
        maxDispatches: 8,
        elapsedMs: 0,
        maxElapsedMs: 10_000,
        ...overrides,
    }
}

function fakeToolHost() {
    const guards: ((execution: { tool?: string; name?: string; arguments?: unknown }) => string | undefined)[] = []
    const host: ToolHost = {
        tools: {
            restrict: () => () => {},
            guard: guard => { guards.push(guard); return () => {} },
        },
    }
    return { host, guards }
}

describe('active trigger batch guard', () => {
    it('allows the active digest set and distinguishes inactive triggers from legacy argument mismatches', () => {
        const firstDigest = digestOf({ trigger_id: 'trigger-1' })
        const secondDigest = digestOf({ trigger_id: 'trigger-2' })
        const active = new Set([firstDigest, secondDigest])
        expect(profileGuard(guardContext({ argsDigest: secondDigest, expectedArgsDigests: active }))).toBeUndefined()
        expect(profileGuard(guardContext({ argsDigest: 'not-active', expectedArgsDigests: active })))
            .toBe(GUARD_CODES.triggerNotInActiveBatch)
        expect(profileGuard(guardContext({ argsDigest: 'not-active' }))).toBe(GUARD_CODES.args)

        const fake = fakeToolHost()
        let legacyDigestReads = 0
        const state = {
            reserveDispatch: () => true,
            expectedEpoch: () => 1,
            admissionDenied: () => false,
            terminal: () => false,
            expectedArgsDigest: () => { legacyDigestReads++; return firstDigest },
            expectedArgsDigests: () => active,
            projectArguments: (_toolName: string, args: unknown) => ({ trigger_id: (args as { trigger_id?: unknown }).trigger_id }),
            dispatchCount: () => 0,
            maxDispatches: () => 8,
            elapsedMs: () => 0,
            maxElapsedMs: () => 10_000,
        }
        installProfile(fake.host, { tools: ['brain_decide'], hash: 'batch-profile' },
            { argsDigest: firstDigest, policyEpoch: 1, ticketId: 'logical-1' }, state)
        const guard = fake.guards[0]
        if (guard === undefined) throw new Error('installProfile did not register a guard')
        expect(guard({ tool: 'brain_decide', arguments: { trigger_id: 'trigger-1', kind: 'ignore' } })).toBeUndefined()
        expect(guard({ tool: 'brain_decide', arguments: { trigger_id: 'trigger-2', kind: 'accept' } })).toBeUndefined()
        expect(guard({ tool: 'brain_decide', arguments: { trigger_id: 'trigger-3', kind: 'ignore' } }))
            .toBe(GUARD_CODES.triggerNotInActiveBatch)
        expect(legacyDigestReads).toBe(0)

        const legacy = fakeToolHost()
        installProfile(legacy.host, { tools: ['brain_decide'], hash: 'single-profile' },
            { argsDigest: firstDigest, policyEpoch: 1, ticketId: 'logical-1' }, {
                reserveDispatch: () => true,
                expectedEpoch: () => 1,
                admissionDenied: () => false,
                terminal: () => false,
                expectedArgsDigest: () => firstDigest,
                projectArguments: (_toolName: string, args: unknown) => ({ trigger_id: (args as { trigger_id?: unknown }).trigger_id }),
                dispatchCount: () => 0,
                maxDispatches: () => 8,
                elapsedMs: () => 0,
                maxElapsedMs: () => 10_000,
            })
        const legacyGuard = legacy.guards[0]
        if (legacyGuard === undefined) throw new Error('legacy installProfile did not register a guard')
        expect(legacyGuard({ tool: 'brain_decide', arguments: { trigger_id: 'trigger-1' } })).toBeUndefined()
        expect(legacyGuard({ tool: 'brain_decide', arguments: { trigger_id: 'trigger-3' } })).toBe(GUARD_CODES.args)
    })
})

interface FakeCreateOptions {
    readonly sessionId: string
    readonly setup: (agentCtx: unknown, agent: unknown) => Promise<unknown>
}

function makeSessionFixture() {
    let diary: NonNullable<RoleSnapshot['diary']> = [
        { entry_id: 'diary-1', at: '2026-12-01T00:00:00.000Z', text: 'DIARY_ONE' },
    ]
    let expressions: NonNullable<RoleSnapshot['expressionSamples']> = [
        { sample_id: 'expression-1', text: 'EXPRESSION_ONE' },
    ]
    const promptBySession = new Map<string, PromptSection>()
    const manifests = new Map<string, { schema_version: 1; fingerprints: readonly string[] }>()
    const withdrawalCalls: { logicalSessionId: string; reason: string }[] = []
    let generation = 1
    let activeSessionId = ''
    let sessions!: RoleSessions

    const agentCtx: ToolHost & {
        systemPrompt: {
            section(section: PromptSection): () => void
            suppressRuntimeContext(): () => void
        }
    } = {
        systemPrompt: {
            section: section => {
                promptBySession.set(activeSessionId, section)
                return () => promptBySession.delete(activeSessionId)
            },
            suppressRuntimeContext: () => () => {},
        },
        tools: { restrict: () => () => {}, guard: () => () => {} },
    }

    const host: RoleSessionHost = {
        agents: {
            create: async raw => {
                const options = raw as FakeCreateOptions
                activeSessionId = options.sessionId
                await options.setup(agentCtx, { id: activeSessionId })
                return { agent: { id: activeSessionId } }
            },
        },
        snapshot: input => {
            const diarySection = ['Diary', ...diary.map(entry => `· [${entry.at}] ${entry.text}`)].join('\n')
            const expressionSection = ['Expressions', ...expressions.map(sample => `· ${sample.text}`)].join('\n')
            return {
                revision: `snapshot-${input.at}`,
                personaRevision: 'persona-r1',
                diaryRevision: `diary-${diary.length}`,
                moodRevision: 'mood-r1',
                sections: [
                    { id: 'identity', text: 'DIALOGUE_IDENTITY' },
                    { id: 'persona-behavior', text: 'DIALOGUE_PERSONA' },
                    { id: 'diary', text: diarySection },
                    { id: 'expression-samples', text: expressionSection },
                ],
                diary,
                expressionSamples: expressions,
                personaSources: [],
            }
        },
        bindPersonaSources: () => true,
        profile: () => undefined,
        loadPromptMaterialManifest: sessionId => manifests.get(sessionId),
        savePromptMaterialManifest: (sessionId, manifest) => { manifests.set(sessionId, manifest) },
        onPromptMaterialWithdrawal: (logicalSessionId, _agentSessionId, reason) => {
            withdrawalCalls.push({ logicalSessionId, reason })
            generation++
        },
        admissionDenied: () => false,
        terminal: () => false,
        dispatchCount: () => 0,
        maxDispatches: () => 8,
        elapsedMs: () => 0,
        maxElapsedMs: () => 10_000,
        expectedArgsDigest: () => 'single-digest',
        policyEpoch: () => 1,
    }
    sessions = new RoleSessions(host)
    const input: RoleOpenInput = {
        logicalSessionId: 'dialogue:private:test-owner',
        role: 'dialogue',
        purpose: 'chat',
        generation,
        audience: 'private',
        at: '2026-12-22T00:00:00.000Z',
    }
    const assembledSystemMessage = (sessionId: string): string => {
        const section = promptBySession.get(sessionId)
        if (section === undefined) throw new Error('fake system/message section missing')
        return typeof section.text === 'function' ? section.text({} as never) : section.text
    }
    return {
        host,
        sessions,
        input,
        assembledSystemMessage,
        manifests,
        withdrawalCalls,
        get generation() { return generation },
        setDiary(value: NonNullable<RoleSnapshot['diary']>) { diary = value },
        setExpressions(value: NonNullable<RoleSnapshot['expressionSamples']>) { expressions = value },
    }
}

describe('Dialogue generation prompt lock', () => {
    it('keeps the same system/message text after same-generation diary and expression additions', async () => {
        const fixture = makeSessionFixture()
        const first = await fixture.sessions.open(fixture.input)
        const initialSystemMessage = fixture.assembledSystemMessage(first.agentSessionId)
        expect(initialSystemMessage).toContain('DIARY_ONE')
        expect(initialSystemMessage).toContain('EXPRESSION_ONE')

        fixture.setDiary([
            { entry_id: 'diary-1', at: '2026-12-01T00:00:00.000Z', text: 'DIARY_ONE' },
            { entry_id: 'diary-2', at: '2026-12-02T00:00:00.000Z', text: 'DIARY_TWO' },
        ])
        fixture.setExpressions([
            { sample_id: 'expression-1', text: 'EXPRESSION_ONE' },
            { sample_id: 'expression-2', text: 'EXPRESSION_TWO' },
        ])
        const repeated = await fixture.sessions.open({ ...fixture.input, at: '2026-12-22T00:01:00.000Z' })
        expect(repeated.agentSessionId).toBe(first.agentSessionId)
        expect(repeated.generation).toBe(first.generation)
        expect(fixture.assembledSystemMessage(repeated.agentSessionId)).toBe(initialSystemMessage)
        expect(fixture.assembledSystemMessage(repeated.agentSessionId)).not.toContain('DIARY_TWO')
        expect(fixture.assembledSystemMessage(repeated.agentSessionId)).not.toContain('EXPRESSION_TWO')
        expect(fixture.manifests.get(first.agentSessionId)?.fingerprints).toHaveLength(4)
    })

    it.each(['diary', 'expression'] as const)('immediately invokes the E03 withdrawal path when an exposed %s item disappears', async material => {
        const fixture = makeSessionFixture()
        const first = await fixture.sessions.open(fixture.input)
        if (material === 'diary') fixture.setDiary([])
        else fixture.setExpressions([])

        await expect(fixture.sessions.open({ ...fixture.input, at: '2026-12-22T00:02:00.000Z' }))
            .rejects.toThrow('ROLE_PROMPT_MATERIAL_WITHDRAWN')
        expect(fixture.withdrawalCalls).toHaveLength(1)
        expect(fixture.withdrawalCalls[0]?.logicalSessionId).toBe(fixture.input.logicalSessionId)
        expect(fixture.generation).toBe(2)
        expect(fixture.sessions.current(first.key)).toBeUndefined()

        const next = await fixture.sessions.open({ ...fixture.input, generation: fixture.generation, at: '2026-12-22T00:03:00.000Z' })
        expect(next.generation).toBe(2)
        expect(next.agentSessionId).not.toBe(first.agentSessionId)
    })
})
