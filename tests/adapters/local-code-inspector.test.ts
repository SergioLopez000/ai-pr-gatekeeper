import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  LocalCodeInspectorAdapter,
  WorkspaceAccessDeniedError,
} from '../../src/adapters/local-repo/local-code-inspector.adapter.js';

describe('LocalCodeInspectorAdapter', () => {
  let workspaceRoot = '';
  let outsideDir = '';
  let inspector: LocalCodeInspectorAdapter;

  before(async () => {
    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gatekeeper-inspector-'));
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gatekeeper-outside-'));

    await fs.mkdir(path.join(workspaceRoot, 'src', 'billing'), { recursive: true });
    await fs.mkdir(path.join(workspaceRoot, '.git'), { recursive: true });
    await fs.mkdir(path.join(workspaceRoot, 'node_modules', 'pkg'), { recursive: true });

    await fs.writeFile(
      path.join(workspaceRoot, 'src', 'billing', 'invoice.ts'),
      [
        'export function calculateTotal($amount: number): number {',
        '  const tax = $amount * 0.21;',
        '  return $amount + tax;',
        '}',
      ].join('\n'),
      'utf8'
    );
    await fs.writeFile(
      path.join(workspaceRoot, 'src', 'index.ts'),
      'export { calculateTotal } from "./billing/invoice.js";\n',
      'utf8'
    );
    await fs.writeFile(path.join(workspaceRoot, '.env'), 'SECRET_KEY=supersecret\n', 'utf8');
    await fs.writeFile(path.join(workspaceRoot, '.git', 'config'), '[core]\n', 'utf8');
    await fs.writeFile(
      path.join(workspaceRoot, 'node_modules', 'pkg', 'index.js'),
      'calculateTotal($amount)\n',
      'utf8'
    );

    const outsideSecretPath = path.join(outsideDir, 'secret.txt');
    await fs.writeFile(outsideSecretPath, 'OUTSIDE_SECRET=12345\n', 'utf8');
    await fs.symlink(outsideSecretPath, path.join(workspaceRoot, 'src', 'escaped-link.txt'));
    await fs.symlink(
      path.join(workspaceRoot, '.env'),
      path.join(workspaceRoot, 'src', 'env-alias.txt')
    );

    inspector = new LocalCodeInspectorAdapter({ workspaceRoot });
  });

  after(async () => {
    if (workspaceRoot) {
      await fs.rm(workspaceRoot, { recursive: true, force: true });
    }
    if (outsideDir) {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('reads bounded line slices safely from workspace files', async () => {
    const slice = await inspector.readFileSlice({
      path: 'src/billing/invoice.ts',
      startLine: 2,
      endLine: 3,
    });

    assert.equal(slice.path, 'src/billing/invoice.ts');
    assert.equal(slice.startLine, 2);
    assert.equal(slice.endLine, 3);
    assert.equal(
      slice.content,
      ['  const tax = $amount * 0.21;', '  return $amount + tax;'].join('\n')
    );
  });

  it('lists directories while omitting .git, node_modules, .env, and escaping symlinks', async () => {
    const rootEntries = await inspector.listDirectory({ relativePath: '.' });
    assert.deepEqual(rootEntries, ['src/']);

    const srcEntries = await inspector.listDirectory({ relativePath: 'src' });
    assert.deepEqual(srcEntries, ['billing/', 'index.ts']);
  });

  it('searches literal symbol references including regex metacharacters without searching excluded directories', async () => {
    const matches = await inspector.searchSymbolReferences({
      symbol: 'calculateTotal($amount',
    });

    assert.equal(matches.length, 1);
    assert.equal(matches[0]?.filePath, 'src/billing/invoice.ts');
    assert.equal(matches[0]?.line, 1);
    assert.match(matches[0]?.preview ?? '', /calculateTotal\(\$amount/);
  });

  it('blocks path traversal, restricted files, and symlinks pointing outside or to restricted files', async () => {
    await assert.rejects(
      () =>
        inspector.readFileSlice({
          path: '../../etc/hosts',
          startLine: 1,
          endLine: 5,
        }),
      WorkspaceAccessDeniedError
    );

    await assert.rejects(
      () =>
        inspector.readFileSlice({
          path: '.env',
          startLine: 1,
          endLine: 5,
        }),
      WorkspaceAccessDeniedError
    );

    await assert.rejects(
      () =>
        inspector.readFileSlice({
          path: '.git/config',
          startLine: 1,
          endLine: 5,
        }),
      WorkspaceAccessDeniedError
    );

    await assert.rejects(
      () =>
        inspector.readFileSlice({
          path: 'src/escaped-link.txt',
          startLine: 1,
          endLine: 5,
        }),
      WorkspaceAccessDeniedError
    );

    await assert.rejects(
      () =>
        inspector.readFileSlice({
          path: 'src/env-alias.txt',
          startLine: 1,
          endLine: 5,
        }),
      WorkspaceAccessDeniedError
    );
  });
});
