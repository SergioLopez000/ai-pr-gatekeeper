/**
 * Line-bounded file slice returned by a read-only code inspector.
 */
export interface FileSlice {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
}

/**
 * Single symbol reference match within the checked-out repository.
 */
export interface SymbolMatch {
  readonly filePath: string;
  readonly line: number;
  readonly preview: string;
}

/**
 * Read-only sandboxed repository inspection port exposed to the AI reviewer.
 * Implementations must strictly prevent path traversal outside the workspace root.
 */
export interface CodeInspectorPort {
  readFileSlice(params: {
    readonly path: string;
    readonly startLine: number;
    readonly endLine: number;
  }): Promise<FileSlice>;

  searchSymbolReferences(params: {
    readonly symbol: string;
    readonly maxResults?: number;
  }): Promise<readonly SymbolMatch[]>;

  listDirectory(params: { readonly relativePath: string }): Promise<readonly string[]>;
}
