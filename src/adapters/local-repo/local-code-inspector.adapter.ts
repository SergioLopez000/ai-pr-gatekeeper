import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {
  CodeInspectorPort,
  FileSlice,
  SymbolMatch,
} from '../../domain/ports/code-inspector.port.js';
import { sanitizeUntrustedText } from '../../application/security/untrusted-content-guard.js';

/**
 * Error thrown when a read-only workspace operation attempts path traversal,
 * symlink escape, or access to restricted files such as `.git` or `.env`.
 */
export class WorkspaceAccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceAccessDeniedError';
  }
}

/**
 * Configuration options for `LocalCodeInspectorAdapter`.
 */
export interface LocalCodeInspectorOptions {
  readonly workspaceRoot: string;
  readonly maxSliceLines?: number;
  readonly maxFileBytes?: number;
}

const DEFAULT_MAX_SLICE_LINES = 200;
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const MAX_SYMBOL_LENGTH = 120;
const DEFAULT_MAX_SEARCH_RESULTS = 20;

const BLOCKED_PATH_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)node_modules(\/|$)/i,
  /(^|\/)\.env(\.[^/]+)?$/i,
];

const SEARCH_EXCLUDED_DIRS = new Set(['.git', 'node_modules', 'dist']);

function isBlockedRelativePath(normalizedPath: string): boolean {
  if (normalizedPath === '' || normalizedPath === '.') {
    return false;
  }
  return BLOCKED_PATH_PATTERNS.some((pattern) => pattern.test(normalizedPath));
}

function isEnvFileName(name: string): boolean {
  return /^\.env(\.[^/]+)?$/i.test(name);
}

/**
 * Read-only, symlink-safe implementation of `CodeInspectorPort` operating on a
 * checked-out repository directory.
 */
export class LocalCodeInspectorAdapter implements CodeInspectorPort {
  private readonly workspaceRoot: string;
  private readonly maxSliceLines: number;
  private readonly maxFileBytes: number;

  constructor(options: LocalCodeInspectorOptions) {
    this.workspaceRoot = options.workspaceRoot;
    this.maxSliceLines = options.maxSliceLines ?? DEFAULT_MAX_SLICE_LINES;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  }

  async readFileSlice(params: {
    readonly path: string;
    readonly startLine: number;
    readonly endLine: number;
  }): Promise<FileSlice> {
    if (!Number.isInteger(params.startLine) || params.startLine < 1) {
      throw new Error('startLine must be an integer >= 1.');
    }
    if (!Number.isInteger(params.endLine) || params.endLine < params.startLine) {
      throw new Error('endLine must be an integer >= startLine.');
    }

    const { absolutePath, normalizedRelativePath } = await this.resolveSafePath(
      params.path,
      { allowRoot: false }
    );

    const stats = await fs.stat(absolutePath);
    if (!stats.isFile()) {
      throw new Error(`Target path is not a regular file: ${normalizedRelativePath}`);
    }
    if (stats.size > this.maxFileBytes) {
      throw new Error(
        `File exceeds maximum readable size (${stats.size} > ${this.maxFileBytes} bytes): ${normalizedRelativePath}`
      );
    }

    const buffer = await fs.readFile(absolutePath);
    if (buffer.includes(0x00)) {
      throw new Error(`Binary files cannot be inspected: ${normalizedRelativePath}`);
    }

    const effectiveEndLine = Math.min(
      params.endLine,
      params.startLine + this.maxSliceLines - 1
    );

    const normalizedText = buffer.toString('utf8').replace(/\r\n?/g, '\n');
    const allLines = normalizedText.split('\n');
    const slicedLines = allLines.slice(params.startLine - 1, effectiveEndLine);
    const sanitized = sanitizeUntrustedText(slicedLines.join('\n'), {
      maxChars: Number.MAX_SAFE_INTEGER,
    }).sanitized;

    const actualEndLine =
      slicedLines.length === 0 ? params.startLine - 1 : params.startLine + slicedLines.length - 1;

    return {
      path: normalizedRelativePath,
      startLine: params.startLine,
      endLine: actualEndLine,
      content: sanitized,
    };
  }

  async listDirectory(params: { readonly relativePath: string }): Promise<readonly string[]> {
    const { absolutePath, realRoot } = await this.resolveSafePath(params.relativePath, {
      allowRoot: true,
    });

    const stats = await fs.stat(absolutePath);
    if (!stats.isDirectory()) {
      throw new Error(`Target path is not a directory: ${params.relativePath}`);
    }

    const entries = await fs.readdir(absolutePath, { withFileTypes: true });
    const visibleEntries: string[] = [];

    for (const entry of entries) {
      if (
        entry.name === '.git' ||
        entry.name === 'node_modules' ||
        isEnvFileName(entry.name)
      ) {
        continue;
      }

      const entryPath = path.join(absolutePath, entry.name);
      let isDirectory = entry.isDirectory();

      if (entry.isSymbolicLink()) {
        try {
          const resolvedEntry = await fs.realpath(entryPath);
          if (!this.isInsideRoot(realRoot, resolvedEntry)) {
            continue;
          }
          const relativeResolved = path.relative(realRoot, resolvedEntry).replace(/\\/g, '/');
          if (isBlockedRelativePath(relativeResolved)) {
            continue;
          }
          const targetStat = await fs.stat(resolvedEntry);
          isDirectory = targetStat.isDirectory();
        } catch {
          continue;
        }
      }

      visibleEntries.push(isDirectory ? `${entry.name}/` : entry.name);
    }

    return visibleEntries.sort((a, b) => a.localeCompare(b));
  }

  async searchSymbolReferences(params: {
    readonly symbol: string;
    readonly maxResults?: number;
  }): Promise<readonly SymbolMatch[]> {
    const symbol = params.symbol.trim();
    if (symbol.length === 0) {
      throw new Error('Search symbol must not be empty.');
    }
    if (symbol.length > MAX_SYMBOL_LENGTH) {
      throw new Error(`Search symbol exceeds maximum length of ${MAX_SYMBOL_LENGTH} characters.`);
    }

    const maxResults = Math.max(1, params.maxResults ?? DEFAULT_MAX_SEARCH_RESULTS);
    const realRoot = await fs.realpath(this.workspaceRoot);
    const matches: SymbolMatch[] = [];

    await this.walkAndSearch(realRoot, realRoot, symbol, maxResults, matches);
    return matches;
  }

  private async walkAndSearch(
    realRoot: string,
    currentDir: string,
    symbol: string,
    maxResults: number,
    matches: SymbolMatch[]
  ): Promise<void> {
    if (matches.length >= maxResults) {
      return;
    }

    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (matches.length >= maxResults) {
        return;
      }

      if (entry.isSymbolicLink()) {
        continue;
      }

      if (entry.isDirectory()) {
        if (SEARCH_EXCLUDED_DIRS.has(entry.name)) {
          continue;
        }
        await this.walkAndSearch(
          realRoot,
          path.join(currentDir, entry.name),
          symbol,
          maxResults,
          matches
        );
        continue;
      }

      if (!entry.isFile() || isEnvFileName(entry.name)) {
        continue;
      }

      const fullPath = path.join(currentDir, entry.name);
      const stats = await fs.stat(fullPath);
      if (stats.size > this.maxFileBytes) {
        continue;
      }

      const buffer = await fs.readFile(fullPath);
      if (buffer.includes(0x00)) {
        continue;
      }

      const relativePath = path.relative(realRoot, fullPath).replace(/\\/g, '/');
      if (isBlockedRelativePath(relativePath)) {
        continue;
      }

      const lines = buffer.toString('utf8').replace(/\r\n?/g, '\n').split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (line !== undefined && line.includes(symbol)) {
          const preview = sanitizeUntrustedText(line.trim(), { maxChars: 200 }).sanitized;
          matches.push({
            filePath: relativePath,
            line: index + 1,
            preview,
          });
          if (matches.length >= maxResults) {
            return;
          }
        }
      }
    }
  }

  private async resolveSafePath(
    rawPath: string,
    options: { readonly allowRoot: boolean }
  ): Promise<{
    readonly absolutePath: string;
    readonly normalizedRelativePath: string;
    readonly realRoot: string;
  }> {
    if (rawPath.includes('\0')) {
      throw new WorkspaceAccessDeniedError('Path contains null bytes.');
    }

    const trimmed = rawPath.trim().replace(/\\/g, '/');
    const normalizedInput = trimmed === '' ? '.' : trimmed;

    if (path.isAbsolute(normalizedInput) || normalizedInput.startsWith('/')) {
      throw new WorkspaceAccessDeniedError(`Absolute paths are not allowed: ${rawPath}`);
    }

    const realRoot = await fs.realpath(this.workspaceRoot);
    const lexicalCandidate = path.resolve(realRoot, normalizedInput);

    if (!this.isInsideRoot(realRoot, lexicalCandidate)) {
      throw new WorkspaceAccessDeniedError(`Path escapes workspace root: ${rawPath}`);
    }

    const lexicalRelative = path.relative(realRoot, lexicalCandidate).replace(/\\/g, '/');
    if (!options.allowRoot && (lexicalRelative === '' || lexicalRelative === '.')) {
      throw new WorkspaceAccessDeniedError('File path must target a file inside the workspace.');
    }

    if (isBlockedRelativePath(lexicalRelative)) {
      throw new WorkspaceAccessDeniedError(`Access to restricted path is denied: ${rawPath}`);
    }

    let realCandidate: string;
    try {
      realCandidate = await fs.realpath(lexicalCandidate);
    } catch (error) {
      const lstat = await fs.lstat(lexicalCandidate).catch(() => null);
      if (lstat?.isSymbolicLink()) {
        throw new WorkspaceAccessDeniedError(
          `Symlink target cannot be resolved safely inside workspace: ${rawPath}`
        );
      }
      throw error;
    }

    if (!this.isInsideRoot(realRoot, realCandidate)) {
      throw new WorkspaceAccessDeniedError(
        `Resolved path escapes workspace root (symlink escape blocked): ${rawPath}`
      );
    }

    const realRelative = path.relative(realRoot, realCandidate).replace(/\\/g, '/');
    if (isBlockedRelativePath(realRelative)) {
      throw new WorkspaceAccessDeniedError(
        `Resolved path targets restricted location: ${realRelative}`
      );
    }

    return {
      absolutePath: realCandidate,
      normalizedRelativePath: realRelative === '' ? '.' : realRelative,
      realRoot,
    };
  }

  private isInsideRoot(realRoot: string, candidate: string): boolean {
    return candidate === realRoot || candidate.startsWith(`${realRoot}${path.sep}`);
  }
}
