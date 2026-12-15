/**
 * Executable architecture & MyFish safety boundary guards.
 * Replaces prose dependency rules previously maintained in docs/007-architecture.md and root AGENTS.md.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { approvalPolicyFor, DEFAULT_WORKER_PERMISSION_TIER } from '../src/app/worker-permissions.ts'
import { MYFISH_FILE_ATTEMPT_LIMIT, MYFISH_FILE_MAX_BYTES } from '../src/app/myfish-file-gate.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const IMPORT_RE = /(?:import|export)\s+(?:(type)\s+)?(?:[\s\S]*?from\s+)?['"]([^'"]+)['"]/g

const CLIENT_ALLOWED_VALUE_IMPORTS = new Set([
  'react',
  'react-dom',
  'react-dom/client',
  '../admission.ts',
  '../limits.ts',
  '../setup.ts',
  '../navigation.ts',
  '../sources/host.ts',
  '../core/errors.ts',
  '../core/reasons.ts',
  '../app/api.ts',
])

function listTsFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
}

describe('architecture & MyFish boundary guards', () => {
  it('keeps src/core pure: imports only inside src/core and node:crypto', () => {
    const violations: string[] = []
    for (const file of listTsFiles(join(ROOT, 'src/core'))) {
      const rel = relative(ROOT, file)
      const text = readFileSync(file, 'utf8')
      for (const match of text.matchAll(IMPORT_RE)) {
        const spec = match[2]!
        if (spec.startsWith('./') || spec.startsWith('../core/') || spec === 'node:crypto') continue
        violations.push(`${rel}: forbidden core import ${spec}`)
      }
    }
    expect(violations).toEqual([])
  })

  it('forbids runtime (non-type) imports from src/app inside src/sources', () => {
    const violations: string[] = []
    for (const file of listTsFiles(join(ROOT, 'src/sources'))) {
      const rel = relative(ROOT, file)
      const text = readFileSync(file, 'utf8')
      for (const match of text.matchAll(IMPORT_RE)) {
        const isType = Boolean(match[1])
        const spec = match[2]!
        if (!isType && (spec.includes('/app/') || spec.startsWith('../app'))) {
          violations.push(`${rel}: runtime import from app (${spec})`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('restricts src/client runtime imports to React, sibling client files, and the explicit shared value allowlist (requiring top-level import/export type for other modules)', () => {
    const violations: string[] = []
    for (const file of listTsFiles(join(ROOT, 'src/client'))) {
      const rel = relative(ROOT, file)
      const text = readFileSync(file, 'utf8')
      for (const match of text.matchAll(IMPORT_RE)) {
        const isTopLevelType = Boolean(match[1])
        const spec = match[2]!
        if (isTopLevelType || spec.startsWith('./') || CLIENT_ALLOWED_VALUE_IMPORTS.has(spec)) continue
        violations.push(`${rel}: disallowed runtime or non-top-level type import ${spec} (use top-level "import type" / "export type" for non-allowlisted modules)`)
      }
    }
    expect(violations).toEqual([])
  })

  it('keeps worker permission defaults fail-closed and MyFish file gate limits intact', () => {
    expect(DEFAULT_WORKER_PERMISSION_TIER).toBe('read-only')
    expect(approvalPolicyFor('read-only')).toBe('ask')
    expect(approvalPolicyFor('workspace-write')).toBe('ask')
    expect(MYFISH_FILE_MAX_BYTES).toBe(65_536)
    expect(MYFISH_FILE_ATTEMPT_LIMIT).toBe(4)
  })

  it('enforces post-ablation context budget (no redundant AGENTS.md or eliminated 007-architecture mirror)', () => {
    expect(existsSync(join(ROOT, 'AGENTS.md'))).toBe(false)
    expect(existsSync(join(ROOT, '.codeartsdoer/AGENTS.md'))).toBe(false)
    expect(existsSync(join(ROOT, 'docs/007-architecture.md'))).toBe(false)
  })
})
