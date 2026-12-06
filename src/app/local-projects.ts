/** Local project registry: canonical directories, immutable project revisions, and availability checks. */
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { UserError } from '../core/errors.ts'
import { key } from '../core/ids.ts'
import { ProjectNameSchema } from '../policy.ts'

export type LocalProjects = Record<string, string>

/** Deterministic revision of the current project-name → canonical-directory mapping. */
export const localProjectsRevision = (projects: LocalProjects): string =>
  key('local-projects', JSON.stringify(Object.entries(projects).sort(([left], [right]) => left.localeCompare(right))))

/** Deterministic revision of one project's canonical directory, independent of every other project. */
export const localProjectRevision = (project: string, canonicalDirectory: string): string =>
  key('local-project', JSON.stringify([project, canonicalDirectory]))

/** Deterministic revision of the configured managed projects root. */
export const projectsRootRevision = (canonicalRoot: string): string => key('local-projects-root', canonicalRoot)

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

/** Canonicalize the managed projects root; an empty, relative, missing or non-directory root is refused. */
export function canonicalProjectsRoot(root: string): string {
  if (root === '' || !isAbsolute(root)) throw new UserError('localProjectsRootUnavailable', { directory: root })
  try {
    if (!statSync(root).isDirectory()) throw new Error('not a directory')
    return realpathSync(root)
  } catch {
    throw new UserError('localProjectsRootUnavailable', { directory: root })
  }
}

/** Resolve a new managed project target that must not exist yet, strictly one directory below the canonical root. */
export function resolveManagedProjectTarget(projectsRoot: string, project: string): { root: string; directory: string } {
  ProjectNameSchema.parse(project)
  const root = canonicalProjectsRoot(projectsRoot)
  const directory = join(root, project)
  if (dirname(directory) !== root) throw new UserError('localProjectUnavailable', { project, directory })
  try {
    lstatSync(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { root, directory }
    throw new UserError('localProjectUnavailable', { project, directory })
  }
  throw new UserError('localProjectExists', { project, directory })
}
