import { createHash } from 'node:crypto';
import { rm, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import {
  commitAll,
  git,
  type GitStateModule,
  withRepo,
  writeRepoFile,
} from '../../core/__tests__/helpers/git-state.ts';
import {
  createTemporaryDirectory,
  createTemporaryEnvironment,
} from '../../core/__tests__/helpers/resources.ts';
import type { ChangedFile, RepositoryState } from '../../core/types.ts';

const require = createRequire(import.meta.url);
const { readDiffSectionContent, readRepositoryState } =
  require('../git-state.cjs') as GitStateModule;
const { assertWalkthroughHunkIdsResolve, normalizeNarrativeWalkthrough } =
  require('../narrative-walkthrough.cjs') as {
    assertWalkthroughHunkIdsResolve: (input: unknown, files: ReadonlyArray<ChangedFile>) => void;
    normalizeNarrativeWalkthrough: (
      input: unknown,
      files: ReadonlyArray<ChangedFile>,
    ) => { chapters: Array<{ stops: Array<{ hunkIds: Array<string> }> }> };
  };
const { changeDraft, draftScope, readDrafts, saveReviewProgress, withReviewProgress } =
  require('../review-state.cjs') as {
    changeDraft: (scope: string, id: string, previous: string | null, draft: unknown) => boolean;
    draftScope: (state: RepositoryState) => string;
    readDrafts: (scope: string) => Array<{ id: string }>;
    saveReviewProgress: (change: unknown) => void;
    withReviewProgress: (state: RepositoryState) => RepositoryState;
  };

const walkthrough = (...hunkIds: ReadonlyArray<string>) => ({
  chapters: [
    {
      blurb: 'Change',
      id: 'chapter',
      stops: [
        {
          hunkIds,
          id: 'stop',
          importance: 'normal',
          prose: 'Why.',
          summary: 'What.',
          title: 'Stop',
        },
      ],
      title: 'Chapter',
    },
  ],
  focus: 'Focus',
  kind: 'narrative',
  support: [],
  title: 'Tour',
  version: 4,
});

const withBranch = (
  run: (context: {
    base: string;
    read: () => Promise<RepositoryState>;
    repo: string;
  }) => Promise<void>,
) =>
  withRepo(async (repo) => {
    await writeRepoFile(repo, 'value.txt', 'before\n');
    await commitAll(repo, 'base');
    const target = (await git(repo, ['branch', '--show-current'])).trim();
    const base = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    await git(repo, ['checkout', '-q', '-b', 'feature']);
    await writeRepoFile(repo, 'value.txt', 'committed\n');
    await commitAll(repo, 'change value');
    await run({
      base,
      read: () => readRepositoryState(repo, { ref: target, type: 'branch-working-tree' }),
      repo,
    });
  });

test('a branch walkthrough stops matching when its code changes, while comments keep their section', async () => {
  await withBranch(async ({ base, read, repo }) => {
    const blob = async () => (await git(repo, ['hash-object', '--', 'value.txt'])).trim();
    const head = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    const written = await read();
    const combinedId = `value.txt:combined:${base}:${await blob()}:h1`;
    // Committed files also answer to the commit, which is how the terminal names them.
    for (const id of [combinedId, `value.txt:${head}:h1`]) {
      const document = walkthrough(id);
      expect(() => assertWalkthroughHunkIdsResolve(document, written.files)).not.toThrow();
      expect(
        normalizeNarrativeWalkthrough(document, written.files).chapters[0].stops[0].hunkIds,
      ).toEqual([combinedId]);
    }

    await writeRepoFile(repo, 'value.txt', 'edited\n');
    const edited = await read();
    expect(edited.files[0].sections[0].id).toBe(written.files[0].sections[0].id);
    for (const id of [combinedId, `value.txt:${head}:h1`]) {
      expect(() => assertWalkthroughHunkIdsResolve(walkthrough(id), edited.files)).toThrow(
        'Unresolved hunk ids',
      );
    }
    const editedId = `value.txt:combined:${base}:${await blob()}:h1`;
    expect(() =>
      assertWalkthroughHunkIdsResolve(walkthrough(editedId), edited.files),
    ).not.toThrow();
    const loaded = await readDiffSectionContent(repo, {
      kind: 'combined',
      path: 'value.txt',
      source: edited.source,
    });
    expect(loaded.hunkScopes).toEqual(edited.files[0].sections[0].hunkScopes);

    // Committing the edit leaves its combined diff alone, so the walkthrough still fits.
    await commitAll(repo, 'commit the edit');
    expect(() => assertWalkthroughHunkIdsResolve(walkthrough(editedId), written.files)).toThrow(
      'Unresolved hunk ids',
    );
    const committed = await read();
    expect(() =>
      assertWalkthroughHunkIdsResolve(walkthrough(editedId), committed.files),
    ).not.toThrow();
  });
});

test('a branch walkthrough stops matching when Git stops calling its change a rename', async () => {
  await withRepo(async (repo) => {
    const contents = Array.from({ length: 20 }, (_, index) => `line ${index}\n`).join('');
    await writeRepoFile(repo, 'old.txt', contents);
    await commitAll(repo, 'base');
    const target = (await git(repo, ['branch', '--show-current'])).trim();
    await git(repo, ['checkout', '-q', '-b', 'feature']);
    await git(repo, ['mv', 'old.txt', 'new.txt']);
    await writeRepoFile(repo, 'new.txt', `${contents}last\n`);
    await commitAll(repo, 'move and edit');
    const head = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    const read = async () => {
      const state = await readRepositoryState(repo, { ref: target, type: 'branch-working-tree' });
      return { file: state.files.find(({ path }) => path === 'new.txt')!, state };
    };
    const renamed = await read();
    expect(renamed.file.status).toBe('renamed');
    const ids = [`${renamed.file.sections[0].hunkScopes![0]}:h1`, `new.txt:${head}:h1`];
    for (const id of ids) {
      expect(() =>
        assertWalkthroughHunkIdsResolve(walkthrough(id), renamed.state.files),
      ).not.toThrow();
    }

    // Bringing the old file back leaves `new.txt` alone, but its patch now adds every line.
    await writeRepoFile(repo, 'old.txt', contents);
    const added = await read();
    expect(added.file.status).toBe('added');
    expect(added.file.sections[0].patch).not.toBe(renamed.file.sections[0].patch);
    for (const id of ids) {
      expect(() => assertWalkthroughHunkIdsResolve(walkthrough(id), added.state.files), id).toThrow(
        'Unresolved hunk ids',
      );
    }
  });
});

test.skipIf(process.platform === 'win32')(
  'a branch walkthrough stops matching when a file becomes a link with the same contents',
  async () => {
    await withBranch(async ({ read, repo }) => {
      await writeRepoFile(repo, 'value.txt', 'destination');
      const edited = await read();
      const id = `${edited.files[0].sections[0].hunkScopes![0]}:h1`;
      expect(() => assertWalkthroughHunkIdsResolve(walkthrough(id), edited.files)).not.toThrow();
      await rm(join(repo, 'value.txt'));
      await symlink('destination', join(repo, 'value.txt'));
      const linked = await read();
      expect(linked.files[0].sections[0].patch).toContain('new file mode 120000');
      expect(() => assertWalkthroughHunkIdsResolve(walkthrough(id), linked.files)).toThrow(
        'Unresolved hunk ids',
      );
    });
  },
);

test('app drafts and viewed marks survive commits that leave the file alone, apart from the terminal', async () => {
  await using config = await createTemporaryDirectory('codiff-combined-state-');
  using _environment = createTemporaryEnvironment({ CODIFF_CONFIG_DIR: config.path });
  type SharedFile = ChangedFile & {
    reviewFingerprint: string;
    sharedViewedHunks?: ReadonlyArray<string>;
  };
  const getValueFile = (state: RepositoryState) =>
    withReviewProgress(state).files.find(({ path }) => path === 'value.txt') as SharedFile;
  const markViewed = (state: RepositoryState, id: string) => {
    const file = getValueFile(state);
    saveReviewProgress({
      fingerprint: file.reviewFingerprint,
      hunks: [{ changed: true, id, viewed: true }],
      path: file.path,
      root: state.root,
    });
  };
  await withBranch(async ({ read, repo }) => {
    const state = await read();
    const source = state.source as { baseRef: string; headRef: string; ref: string };
    const [section] = state.files[0].sections;
    // The terminal shows a committed file in the section of its commit.
    const readTerminal = () => readRepositoryState(repo, { ref: source.ref, type: 'branch' });
    const terminalState = await readTerminal();
    const [terminalSection] = terminalState.files[0].sections;
    expect(terminalSection.id).toBe(`value.txt:${source.headRef}`);
    // The scope the terminal writes in `crates/codiff/src/tui/drafts.rs`.
    const hash = createHash('sha256');
    for (const part of ['draft-v1', state.root, 'branch-working-tree', 'feature', source.ref]) {
      const length = Buffer.alloc(8);
      length.writeBigUInt64BE(BigInt(Buffer.byteLength(part)));
      hash.update(length).update(part);
    }
    const terminalScope = hash.digest('hex');
    const createDraft = (id: string, sectionId: string) => ({
      body: `from the ${id}`,
      filePath: 'value.txt',
      id,
      lineNumber: 1,
      sectionId,
      side: 'additions',
    });
    const appDraft = createDraft('app', section.id);
    const terminalDraft = createDraft('terminal', terminalSection.id);
    expect(changeDraft(draftScope(state), 'app', null, appDraft)).toBe(true);
    expect(changeDraft(terminalScope, 'terminal', null, terminalDraft)).toBe(true);

    const appHunk = `${section.hunkScopes![0]}:h1`;
    const terminalHunk = `${terminalSection.id}:h1`;
    markViewed(terminalState, terminalHunk);
    expect(getValueFile(state).sharedViewedHunks).toBeUndefined();
    markViewed(state, appHunk);
    expect(getValueFile(terminalState).sharedViewedHunks).toEqual([terminalHunk]);

    for (const path of ['later.txt', 'latest.txt']) {
      await writeRepoFile(repo, path, `${path}\n`);
      await commitAll(repo, path);
      const next = await read();
      expect((next.source as { headRef: string }).headRef).not.toBe(source.headRef);
      const file = getValueFile(next);
      expect(file.sharedViewedHunks).toEqual([appHunk]);
      expect(readDrafts(draftScope(next))).toEqual([appDraft]);
      expect(file.sections.map(({ id }) => id)).toContain(appDraft.sectionId);
      expect(readDrafts(terminalScope)).toEqual([terminalDraft]);
      expect(getValueFile(terminalState).sharedViewedHunks).toEqual([terminalHunk]);
    }
  });
});
