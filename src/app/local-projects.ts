/** Local project registry: canonical directories, immutable project revisions, and availability checks. */
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { UserError } from '../core/errors.ts'
import { key } from '../core/ids.ts'

export type LocalProjects = Record<string, string>

/** Deterministic revision of the current project-name → canonical-directory mapping. */
export const localProjectsRevision = (projects: LocalProjects): string =>
  key('local-projects', JSON.stringify(Object.entries(projects).sort(([left], [right]) => left.localeCompare(right))))

/** Resolve one registered project to its canonical existing directory, or fail with a user-visible reason. */
export function canonicalProjectDirectory(project: string, directory: string): string {
  if (!isAbsolute(directory)) throw new UserError('localProjectUnavailable', { project, directory })
  try {
    if (!statSync(directory).isDirectory()) throw new Error('not a directory')
    return realpathSync(directory)
  } catch {
    throw new UserError('localProjectUnavailable', { project, directory })
  }
}

/** Canonicalize every registered project directory; a missing or non-directory target refuses the whole save. */
export function canonicalLocalProjects(projects: LocalProjects): LocalProjects {
  return Object.fromEntries(Object.entries(projects).map(([project, directory]) => [project, canonicalProjectDirectory(project, directory)]))
}
