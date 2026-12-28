import { readFileSync } from 'node:fs';
import { readdir, stat, utimes } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import type { DiffSection, DiffSectionContentRequest, RepositoryState } from '../types.ts';
import {
  commitAll,
  git,
  type GitStateModule,
  withRepo,
  writeRepoFile,
} from './helpers/git-state.ts';
import { createTemporaryDirectory, createTemporaryEnvironment } from './helpers/resources.ts';

const require = createRequire(import.meta.url);
const {
  captureRepositoryContent,
  readDiffSectionContent,
  readRepositoryState,
  readWalkthroughRepositoryState,
} = require('../../electron/git-state.cjs') as GitStateModule & {
  captureRepositoryContent: (
    state: RepositoryState,
    directory: string,
  ) => Promise<{ readSection: (request: DiffSectionContentRequest) => Promise<DiffSection> }>;
};

/** Everything a read must leave alone. Git may refresh the times of an object it reuses. */
const readGitDirectory = async (repo: string) => {
  const root = join(repo, '.git');
  const paths = (await readdir(root, { recursive: true })).sort();
  return Promise.all(
    paths.map(async (path) => {
      const absolute = join(root, path);
      const metadata = await stat(absolute, { bigint: true });
      return {
        contents: metadata.isFile() ? readFileSync(absolute).toString('hex') : null,
        path,
        times: /^objects[\\/]/.test(path) ? null : `${metadata.mtimeNs}:${metadata.ctimeNs}`,
      };
    }),
  );
};

test('reviews write no refs, objects or index changes to the source repository', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, '.gitattributes', '*.dat diff=cv\n');
    await writeRepoFile(repo, 'data.dat', 'base\n');
    await writeRepoFile(repo, 'touched.txt', 'same\n');
    await commitAll(repo, 'base');
    const target = (await git(repo, ['branch', '--show-current'])).trim();
    const base = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    await git(repo, ['checkout', '-q', '-b', 'feature']);
    await writeRepoFile(repo, 'data.dat', 'committed\n');
    await commitAll(repo, 'change data');
    const head = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    await git(repo, ['config', 'diff.cv.textconv', 'od -c']);
    await git(repo, ['config', 'diff.cv.cachetextconv', 'true']);
    const clean = await readGitDirectory(repo);
    const committed = await readWalkthroughRepositoryState(repo);
    expect(committed.files[0].sections[0].patch).toContain('0000000');
    expect(await readGitDirectory(repo)).toEqual(clean);

    await writeRepoFile(repo, 'data.dat', 'staged\n');
    await git(repo, ['add', '.']);
    await writeRepoFile(repo, 'data.dat', 'working\n');
    // A new time without new contents is what makes Git refresh the index.
    const later = new Date(Date.now() + 60_000);
    await utimes(join(repo, 'touched.txt'), later, later);

    const before = await readGitDirectory(repo);
    for (const source of [
      { type: 'working-tree' },
      { ref: head, type: 'commit' },
      { base, head, symmetric: false, type: 'range' },
      { ref: target, type: 'branch' },
      { ref: target, type: 'branch-working-tree' },
    ] as const) {
      const state = await readRepositoryState(repo, source);
      const file = state.files.find(({ path }) => path === 'data.dat')!;
      for (const section of file.sections) {
        const request = {
          force: true,
          kind: section.kind,
          path: file.path,
          showWhitespace: true,
          source: state.source,
        };
        const loaded = await readDiffSectionContent(repo, request);
        expect(loaded.patch).toContain('0000000');
        if (source.type === 'working-tree' || source.type === 'branch-working-tree') {
          await using directory = await createTemporaryDirectory('codiff-read-only-');
          const captured = await captureRepositoryContent(state, directory.path);
          expect((await captured.readSection(request)).patch).toBe(loaded.patch);
        }
      }
      expect(await readGitDirectory(repo), source.type).toEqual(before);
    }
    await readWalkthroughRepositoryState(repo);
    expect(await readGitDirectory(repo)).toEqual(before);
    await git(repo, ['fsck', '--strict']);
    expect((await git(repo, ['rev-list', '--all'])).trim().split('\n')).toHaveLength(2);
  });
});

test('reviews with many long paths stay inside the Windows command line limit', async () => {
  await withRepo(async (repo) => {
    const directory = 'nested-directory-with-a-long-name/'.repeat(8);
    const paths = Array.from(
      { length: 140 },
      (_, index) => `${directory}file-${index.toString().padStart(4, '0')}.txt`,
    );
    for (const path of paths) {
      await writeRepoFile(repo, path, `${path}\n`);
    }
    await commitAll(repo, 'base');
    const base = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    await git(repo, ['checkout', '-q', '-b', 'feature']);
    for (const path of paths) {
      await writeRepoFile(repo, path, `${path}\nchanged\n`);
    }
    // Removed from the index but still on disk, so a snapshot has to look for each one.
    await git(repo, ['rm', '-q', '-r', '--cached', '.']);
    await using captures = await createTemporaryDirectory('codiff-long-paths-');
    const tracePath = join(captures.path, 'trace.jsonl');
    using _environment = createTemporaryEnvironment({ GIT_TRACE2_EVENT: tracePath });
    for (const type of ['branch-working-tree', 'working-tree'] as const) {
      const state = await readRepositoryState(repo, { ref: base, type });
      expect(state.files.length).toBeGreaterThanOrEqual(140);
      await using directory = await createTemporaryDirectory('codiff-long-paths-');
      const captured = await captureRepositoryContent(state, directory.path);
      const file = state.files.at(-1)!;
      const section = await captured.readSection({
        force: true,
        kind: file.sections.at(-1)!.kind,
        path: file.path,
        showWhitespace: true,
        source: state.source,
      });
      expect(section.newFile?.contents).toBe(`${file.path}\nchanged\n`);
    }
    const longest = readFileSync(tracePath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { argv?: ReadonlyArray<string>; event: string })
      .filter(({ event }) => event === 'start')
      .map(({ argv = [] }) => argv.reduce((total, argument) => total + argument.length + 3, 0));
    expect(Math.max(...longest)).toBeLessThan(32_767);
  });
}, 60_000);

test('the untracked-file placeholder exports only public summary fields', async () => {
  await withRepo(async (repo) => {
    await commitAllEmpty(repo);
    await Promise.all(
      Array.from({ length: 1002 }, (_, index) => writeRepoFile(repo, `new/${index}.txt`, 'new\n')),
    );
    for (const type of ['working-tree', 'branch-working-tree'] as const) {
      const state = await readRepositoryState(repo, { ref: 'HEAD', type });
      const placeholder = state.files.find(({ path }) => path.includes('not shown'))!;
      expect(placeholder.sections[0].loadState).toBe('directory');
      expect(placeholder.sections[0].summary).toEqual({
        canLoad: false,
        fileCount: 2,
        reason: '2 untracked files are not shown.',
      });
    }
  });
}, 30_000);

const commitAllEmpty = (repo: string) => git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
