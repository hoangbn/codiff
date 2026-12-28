import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import type {
  DiffImageContentRequest,
  DiffImageContentResult,
  DiffSection,
  DiffSectionContentRequest,
  RepositoryState,
} from '../types.ts';
import { commitAll, git, withRepo, writeRepoFile } from './helpers/git-state.ts';
import { createTemporaryDirectory, createTemporaryEnvironment } from './helpers/resources.ts';

const require = createRequire(import.meta.url);
const { captureRepositoryContent, readDiffSectionContent, readRepositoryState } =
  require('../../electron/git-state.cjs') as {
    captureRepositoryContent: (
      state: RepositoryState,
      directory: string,
    ) => Promise<{
      readImage: (request: DiffImageContentRequest) => Promise<DiffImageContentResult>;
      readSection: (request: DiffSectionContentRequest) => Promise<DiffSection>;
    }>;
    readDiffSectionContent: (
      repo: string,
      request: DiffSectionContentRequest,
    ) => Promise<DiffSection>;
    readRepositoryState: (
      repo: string,
      source: RepositoryState['source'],
    ) => Promise<RepositoryState>;
  };

test.each(['working-tree', 'branch-working-tree'] as const)(
  '%s captured content keeps staged, working and renamed revisions after the original changes',
  async (type) => {
    await withRepo(async (repo) => {
      await writeRepoFile(repo, 'report.md', 'base\n');
      await writeRepoFile(repo, 'old.txt', 'renamed content\n');
      await commitAll(repo, 'base');
      const base = (await git(repo, ['rev-parse', 'HEAD'])).trim();
      await git(repo, ['mv', 'old.txt', 'new.txt']);
      await writeRepoFile(repo, 'report.md', 'staged\n');
      await git(repo, ['add', 'report.md']);
      await writeRepoFile(repo, 'report.md', 'working\n');
      const state = await readRepositoryState(repo, { ref: base, type });
      await using directory = await createTemporaryDirectory('codiff-content-snapshot-');
      const captured = await captureRepositoryContent(state, directory.path);
      await writeRepoFile(repo, 'report.md', 'newer\n');
      await commitAll(repo, 'advance original');
      for (const [kind, oldContents, newContents] of type === 'working-tree'
        ? ([
            ['staged', 'base\n', 'staged\n'],
            ['unstaged', 'staged\n', 'working\n'],
          ] as const)
        : ([['combined', 'base\n', 'working\n']] as const)) {
        const section = await captured.readSection({
          force: true,
          kind,
          path: 'report.md',
          source: state.source,
        });
        expect(section.oldFile?.contents).toBe(oldContents);
        expect(section.newFile?.contents).toBe(newContents);
        expect(section.patch).toContain(`+${newContents.trim()}`);
      }
      const rename = await captured.readSection({
        kind: type === 'working-tree' ? 'staged' : 'combined',
        path: 'new.txt',
        source: state.source,
      });
      expect(rename.oldFile?.name).toBe('old.txt');
      expect(rename.newFile?.contents).toBe('renamed content\n');
      expect(rename.patch).toContain('rename from old.txt');
    });
  },
);

const renderingCases = [
  ['filemode', 'working-tree'],
  ['symlinks', 'working-tree'],
  ['attributes-eol', 'working-tree'],
  ['attributes-info', 'working-tree'],
  ['autocrlf', 'working-tree'],
  ['attributes-driver', 'working-tree'],
  ['attributes-driver', 'branch-working-tree'],
  ['orderfile', 'working-tree'],
  ['orderfile', 'branch-working-tree'],
  ['textconv', 'working-tree'],
  ['textconv', 'branch-working-tree'],
  ['clean-filter', 'working-tree'],
  ['clean-filter', 'branch-working-tree'],
] as const;

test.each(renderingCases)(
  '%s retains native %s patch semantics after source settings and bytes change',
  async (scenario, type) => {
    await withRepo(async (repo) => {
      const path = 'nested/report[1]*?.txt';
      const base =
        'SECTION chosen\n' + Array.from({ length: 30 }, (_, i) => `body ${i}\n`).join('');
      const changed = base.replace('body 20\n', 'changed 20\n');
      const attributePath =
        scenario === 'attributes-info' ? '.git/info/attributes' : 'nested/.gitattributes';
      if (scenario.startsWith('attributes-')) {
        await writeRepoFile(
          repo,
          attributePath,
          scenario === 'attributes-driver' ? '*.txt diff=custom\n' : '*.txt text eol=lf\n',
        );
      }
      if (scenario === 'attributes-driver') {
        await git(repo, ['config', 'diff.custom.xfuncname', '^SECTION.*']);
      }
      if (scenario === 'autocrlf') {
        await git(repo, ['config', 'core.autocrlf', 'true']);
      }
      if (scenario === 'orderfile') {
        await writeRepoFile(repo, 'order.txt', `${path}\n`);
        await git(repo, ['config', 'diff.orderFile', 'order.txt']);
      }
      if (scenario === 'textconv' || scenario === 'clean-filter') {
        await writeRepoFile(repo, 'rules.sed', 's/body/converted/g\n');
        await writeRepoFile(
          repo,
          attributePath,
          scenario === 'textconv' ? '*.txt diff=custom\n' : '*.txt filter=custom\n',
        );
        await git(repo, [
          'config',
          scenario === 'textconv' ? 'diff.custom.textconv' : 'filter.custom.clean',
          'sed -f rules.sed',
        ]);
        if (scenario === 'clean-filter') {
          await git(repo, ['config', 'filter.custom.required', 'true']);
        }
      }
      await writeRepoFile(repo, path, base);
      if (scenario === 'filemode') {
        await chmod(join(repo, path), 0o755);
      }
      if (scenario === 'symlinks') {
        await unlink(join(repo, path));
        await symlink('old-target', join(repo, path));
      }
      await commitAll(repo, 'base');
      const ref = (await git(repo, ['rev-parse', 'HEAD'])).trim();
      if (scenario === 'filemode') {
        await git(repo, ['config', 'core.filemode', 'false']);
        await chmod(join(repo, path), 0o644);
      }
      if (scenario === 'symlinks') {
        await git(repo, ['config', 'core.symlinks', 'false']);
        await unlink(join(repo, path));
      }
      await writeRepoFile(
        repo,
        path,
        scenario === 'symlinks'
          ? 'new-target'
          : scenario === 'attributes-driver' || scenario === 'filemode'
            ? changed
            : changed.replaceAll('\n', '\r\n'),
      );
      const state = await readRepositoryState(repo, { ref, type });
      const request: DiffSectionContentRequest = {
        force: true,
        kind: type === 'working-tree' ? 'unstaged' : 'combined',
        path,
        source: state.source,
      };
      const native = await readDiffSectionContent(repo, request);
      const nativeWithoutWhitespace =
        scenario === 'textconv' || scenario === 'clean-filter'
          ? await readDiffSectionContent(repo, { ...request, showWhitespace: false })
          : null;
      expect(native.patch).toContain(scenario === 'symlinks' ? '+new-target' : '+changed 20');
      if (scenario === 'attributes-driver') {
        expect(native.patch).toContain('@@ -19,7 +19,7 @@ SECTION chosen');
      }
      if (scenario === 'textconv' || scenario === 'clean-filter') {
        expect(native.patch).toContain('-converted 20');
      }
      await using directory = await createTemporaryDirectory('codiff-content-snapshot-');
      const captured = await captureRepositoryContent(state, directory.path);
      await writeRepoFile(repo, path, 'later bytes\n');
      await writeRepoFile(repo, attributePath, '# later attributes\n');
      await writeRepoFile(repo, 'order.txt', 'later.txt\n');
      await writeRepoFile(repo, 'rules.sed', 's/body/later/g\n');
      await git(repo, ['config', 'core.filemode', 'true']);
      await git(repo, ['config', 'core.symlinks', 'true']);
      await git(repo, ['config', 'core.autocrlf', 'false']);
      await git(repo, ['config', 'diff.custom.xfuncname', '^later.*']);
      const frozen = await captured.readSection(request);
      expect(frozen.patch).toBe(native.patch);
      expect(frozen.oldFile?.contents).toBe(native.oldFile?.contents);
      expect(frozen.newFile?.contents).toBe(native.newFile?.contents);
      if (nativeWithoutWhitespace) {
        expect((await captured.readSection({ ...request, showWhitespace: false })).patch).toBe(
          nativeWithoutWhitespace.patch,
        );
      }
    });
  },
);

test.each(['working-tree', 'branch-working-tree'] as const)(
  '%s capture starts as many Git processes for many files as for a few',
  async (type) => {
    const countProcesses = async (total: number) => {
      let started = 0;
      await withRepo(async (repo) => {
        const paths = Array.from({ length: total }, (_, index) => `file-${index}.txt`);
        for (const path of paths) {
          await writeRepoFile(repo, path, `base ${path}\n`);
        }
        await commitAll(repo, 'base');
        const ref = (await git(repo, ['rev-parse', 'HEAD'])).trim();
        for (const path of paths) {
          await writeRepoFile(repo, path, `staged ${path}\n`);
        }
        await git(repo, ['add', '.']);
        for (const path of paths) {
          await writeRepoFile(repo, path, `working ${path}\n`);
        }
        const state = await readRepositoryState(repo, { ref, type });
        await using directory = await createTemporaryDirectory('codiff-process-count-');
        await using traces = await createTemporaryDirectory('codiff-process-trace-');
        const trace = join(traces.path, 'trace.jsonl');
        const capture = async () => {
          using _environment = createTemporaryEnvironment({ GIT_TRACE2_EVENT: trace });
          return await captureRepositoryContent(state, directory.path);
        };
        const captured = await capture();
        started = readFileSync(trace, 'utf8').match(/"event":"start"/g)!.length;
        await git(repo, ['reset', '-q', '--hard']);
        for (const path of paths) {
          const section = await captured.readSection({
            force: true,
            kind: type === 'working-tree' ? 'unstaged' : 'combined',
            path,
            source: state.source,
          });
          expect(section.oldFile?.contents).toBe(
            `${type === 'working-tree' ? 'staged' : 'base'} ${path}\n`,
          );
          expect(section.newFile?.contents).toBe(`working ${path}\n`);
          expect(section.hunkScopes).toEqual(
            state.files.find((file) => file.path === path)!.sections[0].hunkScopes,
          );
        }
      });
      return started;
    };
    expect(await countProcesses(40)).toBe(await countProcesses(4));
  },
  60_000,
);

test('capture keeps binary, empty and shared contents, and reports a missing object', async () => {
  await withRepo(async (repo) => {
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 10, 255, 10]);
    await writeFile(join(repo, 'image.png'), image);
    await writeRepoFile(repo, 'empty.txt', '');
    await writeRepoFile(repo, 'first.txt', 'shared\n');
    await writeRepoFile(repo, 'second.txt', 'shared\n');
    await commitAll(repo, 'base');
    const ref = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    await writeFile(join(repo, 'image.png'), Buffer.concat([image, image]));
    for (const path of ['empty.txt', 'first.txt', 'second.txt']) {
      await writeRepoFile(repo, path, `new ${path}\n`);
    }
    const state = await readRepositoryState(repo, { ref, type: 'branch-working-tree' });
    await using directory = await createTemporaryDirectory('codiff-capture-contents-');
    const captured = await captureRepositoryContent(state, directory.path);
    const read = (path: string) =>
      captured.readSection({ force: true, kind: 'combined', path, source: state.source });
    expect((await read('empty.txt')).oldFile?.contents).toBe('');
    expect((await read('first.txt')).oldFile?.contents).toBe('shared\n');
    expect((await read('second.txt')).oldFile?.contents).toBe('shared\n');
    const images = await captured.readImage({
      kind: 'combined',
      path: 'image.png',
      source: state.source,
    });
    expect(images).toMatchObject({
      newImage: {
        dataUrl: `data:image/png;base64,${Buffer.concat([image, image]).toString('base64')}`,
      },
      oldImage: { dataUrl: `data:image/png;base64,${image.toString('base64')}` },
    });

    const object = (await git(repo, ['rev-parse', 'HEAD:first.txt'])).trim();
    await unlink(join(repo, '.git', 'objects', object.slice(0, 2), object.slice(2)));
    await using missing = await createTemporaryDirectory('codiff-capture-missing-');
    await expect(captureRepositoryContent(state, missing.path)).rejects.toThrow(
      'could not get object info',
    );
  });
});

test('capture keeps an image at the size limit and leaves out a larger one', async () => {
  await withRepo(async (repo) => {
    const limit = 32 * 1024 * 1024;
    await writeFile(join(repo, 'fits.png'), Buffer.alloc(limit));
    await writeFile(join(repo, 'large.png'), Buffer.alloc(limit + 1));
    await commitAll(repo, 'base');
    const ref = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    await writeFile(join(repo, 'fits.png'), 'small');
    await writeFile(join(repo, 'large.png'), 'small');
    const state = await readRepositoryState(repo, { ref, type: 'branch-working-tree' });
    await using directory = await createTemporaryDirectory('codiff-capture-limit-');
    const captured = await captureRepositoryContent(state, directory.path);
    const read = (path: string) =>
      captured.readImage({ kind: 'combined', path, source: state.source });
    expect(await read('fits.png')).toMatchObject({ status: 'ready' });
    expect(await read('large.png')).toEqual({
      reason: 'Image exceeds the Codiff image size limit.',
      status: 'unavailable',
    });
  });
});

test('capture reports an object whose contents are damaged', async () => {
  await withRepo(async (repo) => {
    // Random contents, so cutting the file short leaves its header readable.
    await writeFile(join(repo, 'image.png'), randomBytes(100_000));
    await commitAll(repo, 'base');
    const ref = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    await writeFile(join(repo, 'image.png'), 'small');
    const state = await readRepositoryState(repo, { ref, type: 'branch-working-tree' });
    const object = (await git(repo, ['rev-parse', 'HEAD:image.png'])).trim();
    const objectPath = join(repo, '.git', 'objects', object.slice(0, 2), object.slice(2));
    await chmod(objectPath, 0o644);
    await truncate(objectPath, 50_000);
    await using directory = await createTemporaryDirectory('codiff-capture-damaged-');
    await expect(captureRepositoryContent(state, directory.path)).rejects.toThrow(object);
  });
});
