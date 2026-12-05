import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export class PathBoundError extends Error {
  readonly code = 'path_out_of_bounds';

  constructor(message: string, readonly path: string) {
    super(message);
    this.name = 'PathBoundError';
  }
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function normalizeRelativePath(input: string): string {
  if (typeof input !== 'string' || input.length === 0) {
    throw new PathBoundError('Path must be a non-empty string.', String(input));
  }
  if (input.includes('\0')) throw new PathBoundError('Path contains a NUL byte.', input);
  const slashed = input.replace(/\\/g, '/');
  if (slashed.startsWith('/') || /^[A-Za-z]:\//.test(slashed)) {
    throw new PathBoundError('Path must be relative to the workspace.', input);
  }
  const normalized = slashed.replace(/^\.\//, '').replace(/\/$/, '');
  if (normalized === '' || normalized === '.') return '.';
  const parts = normalized.split('/');
  if (parts.some((part) => part === '..')) {
    throw new PathBoundError('Path traversal is not allowed.', input);
  }
  return parts.filter((part) => part !== '' && part !== '.').join('/');
}

function isGitMetadataPath(normalized: string): boolean {
  const lower = normalized.toLowerCase();
  return lower === '.git' || lower.startsWith('.git/');
}

function isWorkflowPath(normalized: string): boolean {
  const lower = normalized.toLowerCase();
  return lower === '.github/workflows' || lower.startsWith('.github/workflows/');
}

function assertNeverWritable(normalized: string, original: string): void {
  // Case-insensitive filesystems (macOS/Windows runners) resolve `.GIT` and
  // `.GitHub/Workflows` to the protected directories. Compare case-folded on
  // every platform so the guarantee does not depend on the runner filesystem.
  if (isGitMetadataPath(normalized) || isWorkflowPath(normalized)) {
    throw new PathBoundError('Path is never writable.', original);
  }
}

export function isWritePathAllowed(relative: string, writePaths: readonly string[]): boolean {
  const normalized = normalizeRelativePath(relative);
  if (isGitMetadataPath(normalized) || isWorkflowPath(normalized)) return false;
  return writePaths.some((entry) => {
    const bound = normalizeRelativePath(entry);
    return bound === '.' || normalized === bound || normalized.startsWith(`${bound}/`);
  });
}

export function resolveWorkspacePath(
  workspace: string,
  input: string,
  options: { mustExist?: boolean; directory?: boolean } = {},
): { absolute: string; relative: string } {
  if (typeof input !== 'string' || input.length === 0 || input.includes('\0')) {
    throw new PathBoundError('Path is empty or contains a NUL byte.', String(input));
  }
  const root = realpathSync(workspace);
  const absolute = isAbsolute(input) ? resolve(input) : resolve(root, input);
  if (!inside(root, absolute)) {
    throw new PathBoundError('Path escapes the authorized workspace.', input);
  }
  const rel = relative(root, absolute).split(sep).join('/') || '.';
  if (options.mustExist) {
    if (!existsSync(absolute)) throw new PathBoundError('Path does not exist.', input);
    const real = realpathSync(absolute);
    if (!inside(root, real)) {
      throw new PathBoundError('Path resolves outside the authorized workspace.', input);
    }
    if (options.directory && !lstatSync(real).isDirectory()) {
      throw new PathBoundError('Path is not a directory.', input);
    }
    return { absolute: real, relative: rel };
  }
  return { absolute, relative: rel };
}

export function ensureSafeDirectory(workspace: string, relativeDir: string): string {
  const root = realpathSync(workspace);
  const normalized = normalizeRelativePath(relativeDir);
  if (normalized === '.') return root;
  assertNeverWritable(normalized, relativeDir);
  let current = root;
  for (const part of normalized.split('/')) {
    current = resolve(current, part);
    if (!inside(root, current)) {
      throw new PathBoundError('Directory escapes the authorized workspace.', relativeDir);
    }
    if (existsSync(current)) {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new PathBoundError('Output directory contains a symlink or non-directory.', relativeDir);
      }
    } else {
      mkdirSync(current, { mode: 0o700 });
    }
  }
  const real = realpathSync(current);
  if (!inside(root, real)) {
    throw new PathBoundError('Directory resolves outside the authorized workspace.', relativeDir);
  }
  return real;
}

export function writeWorkspaceFile(
  workspace: string,
  relativeFile: string,
  content: string | Buffer,
  options: { mode?: number; overwrite?: boolean; allowWritePaths?: readonly string[] } = {},
): string {
  const normalized = normalizeRelativePath(relativeFile);
  assertNeverWritable(normalized, relativeFile);
  if (options.allowWritePaths && !isWritePathAllowed(normalized, options.allowWritePaths)) {
    throw new PathBoundError('Write path is not explicitly authorized.', relativeFile);
  }
  const root = realpathSync(workspace);
  const parentRelative = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : '.';
  const parent = ensureSafeDirectory(root, parentRelative);
  const target = resolve(parent, normalized.slice(normalized.lastIndexOf('/') + 1));
  if (!inside(root, target)) {
    throw new PathBoundError('Write target escapes the authorized workspace.', relativeFile);
  }
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
    throw new PathBoundError('Refusing to write through a symbolic link.', relativeFile);
  }
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    (options.overwrite === false ? constants.O_EXCL : constants.O_TRUNC) |
    (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(target, flags, options.mode ?? 0o600);
  try {
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
  return target;
}

export function readWorkspaceFile(
  workspace: string,
  relativeFile: string,
  maxBytes: number,
): Buffer {
  const resolved = resolveWorkspacePath(workspace, relativeFile, { mustExist: true });
  const stat = lstatSync(resolved.absolute);
  if (!stat.isFile()) throw new PathBoundError('Input is not a regular file.', relativeFile);
  if (stat.size > maxBytes) {
    throw new PathBoundError(`Input exceeds the ${maxBytes}-byte limit.`, relativeFile);
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(resolved.absolute, flags);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function safeRelativeForOutput(workspace: string, absolute: string): string {
  const root = realpathSync(workspace);
  return relative(root, absolute).split(sep).join('/');
}

export function pathBasename(relative: string): string {
  const normalized = normalizeRelativePath(relative);
  const index = normalized.lastIndexOf('/');
  return index === -1 ? normalized : normalized.slice(index + 1);
}

export function parentRelative(relative: string): string {
  const normalized = normalizeRelativePath(relative);
  const index = normalized.lastIndexOf('/');
  return index === -1 ? '.' : normalized.slice(0, index);
}

export function joinRelative(...parts: string[]): string {
  return normalizeRelativePath(parts.filter(Boolean).join('/'));
}

export function ensureParentDirectory(workspace: string, relativeFile: string): string {
  return dirname(resolveWorkspacePath(workspace, relativeFile).absolute);
}
