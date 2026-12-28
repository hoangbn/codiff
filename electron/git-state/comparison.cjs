// @ts-check

const {
  BINARY_DIFF_MARKER,
  batchForCommandLine,
  fileSort,
  getFingerprint,
  getWhitespaceDiffArgs,
  gitPatch,
  readGitImageFile,
  summarizeContent,
  validateRepositoryPath,
} = require('./common.cjs');
const { createEmptyFileContent, readGitFiles } = require('./git-files.cjs');
const { splitFilePatches } = require('./working-tree.cjs');

/**
 * @typedef {import('../../core/types.ts').ChangedFile} ChangedFile
 * @typedef {import('../../core/types.ts').DiffImageContentResult} DiffImageContentResult
 * @typedef {import('../../core/types.ts').DiffSection} DiffSection
 * @typedef {import('../../core/types.ts').RepositoryState} RepositoryState
 * @typedef {import('../../core/types.ts').ReviewSource} ReviewSource
 * @typedef {import('./common.cjs').StatusItem} StatusItem
 * @typedef {Pick<StatusItem, 'oldPath' | 'path' | 'status'>} ComparisonItem
 * @typedef {{
 *   blobCacheKeys?: boolean;
 *   env?: NodeJS.ProcessEnv;
 *   force?: boolean;
 *   literalPaths?: boolean;
 *   section?: {
 *     headRef?: string;
 *     kind: DiffSection['kind'];
 *     pendingPaths?: ReadonlySet<string>;
 *     ref: string;
 *   };
 *   showWhitespace?: boolean;
 * }} ComparisonOptions
 */

/**
 * @param {ReadonlyArray<Pick<StatusItem, 'oldPath' | 'path'>>} items
 * @param {ComparisonOptions} options
 */
const getPathspec = (items, options) => {
  const paths = [
    ...new Set(items.flatMap((item) => (item.oldPath ? [item.oldPath, item.path] : [item.path]))),
  ];
  return options.literalPaths ? paths.map((path) => `:(literal)${path}`) : paths;
};

/**
 * @param {string} newRef
 * @param {string | undefined} oldRef
 * @param {ReadonlyArray<Pick<StatusItem, 'oldPath' | 'path'>>} items
 * @param {ComparisonOptions} options
 */
const createComparisonPatchArgs = (newRef, oldRef, items, options) => [
  ...(oldRef ? ['diff'] : ['show', '--format=']),
  '--patch',
  '--no-ext-diff',
  '--find-renames',
  // Override settings that change how Git prints paths, so each patch names its file.
  '--submodule=short',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  ...getWhitespaceDiffArgs(options),
  ...(oldRef ? [oldRef] : []),
  newRef,
  '--',
  ...getPathspec(items, options),
];

/**
 * Read patches with the file each belongs to. A Git path also matches everything
 * beneath it, so a file replaced by a directory brings patches nobody asked for.
 *
 * @param {string} repoRoot
 * @param {string} newRef
 * @param {string | undefined} oldRef
 * @param {ReadonlyArray<Pick<StatusItem, 'oldPath' | 'path'>>} items
 * @param {ComparisonOptions} options
 */
const readFilePatches = async (repoRoot, newRef, oldRef, items, options) =>
  splitFilePatches(
    await gitPatch(repoRoot, createComparisonPatchArgs(newRef, oldRef, items, options), {
      env: options.env,
    }),
  );

/**
 * @param {string} repoRoot
 * @param {string} newRef
 * @param {string | undefined} oldRef
 * @param {Pick<StatusItem, 'oldPath' | 'path'>} item
 * @param {ComparisonOptions} options
 */
const readComparisonPatch = async (repoRoot, newRef, oldRef, item, options) =>
  (await readFilePatches(repoRoot, newRef, oldRef, [item], options)).get(item.path)?.patch ?? '';

/**
 * @param {string} repoRoot
 * @param {string} newRef
 * @param {string | undefined} oldRef
 * @param {ReadonlyArray<Pick<StatusItem, 'oldPath' | 'path'>>} items
 * @param {ComparisonOptions} options
 */
const readComparisonPatches = async (repoRoot, newRef, oldRef, items, options) => {
  /** @type {Map<string, string>} */
  const patches = new Map();

  for (const batch of batchForCommandLine(items, (item) =>
    item.oldPath ? [item.oldPath, item.path] : [item.path],
  )) {
    const found = await readFilePatches(repoRoot, newRef, oldRef, batch, options);
    await Promise.all(
      batch.map(async (item) => {
        const file = found.get(item.path);
        patches.set(
          item.path,
          // Git can pair renames differently when it sees only part of the files.
          file && file.oldPath === item.oldPath
            ? file.patch
            : await readComparisonPatch(repoRoot, newRef, oldRef, item, options),
        );
      }),
    );
  }

  return patches;
};

/**
 * `ref` identifies the section and scopes its fingerprint; it is the compared
 * ref unless the caller supplies a stable identity through `options.section`.
 * @param {string} ref
 * @param {ComparisonItem} item
 * @param {import('./common.cjs').FileContentResult} oldFile
 * @param {import('./common.cjs').FileContentResult} newFile
 * @param {string} patch
 * @param {DiffSection['kind']} [kind]
 * @param {string} [baseRef]
 */
const createComparisonFile = (ref, item, oldFile, newFile, patch, kind = 'commit', baseRef) => {
  const summary = summarizeContent(oldFile, newFile);

  return {
    fingerprint: getFingerprint(
      `${ref}\n${item.status}\n${item.oldPath || ''}\n${summary.loadState || 'ready'}\n${
        summary.summary?.reason || ''
      }\n${summary.summary?.fingerprint || ''}\n${patch}\n${oldFile.file?.contents || ''}\n${
        newFile.file?.contents || ''
      }${kind === 'combined' ? `\n${oldFile.fingerprint || ''}\n${newFile.fingerprint || ''}` : ''}`,
    ),
    oldPath: item.oldPath,
    path: item.path,
    sections: [
      {
        binary: summary.binary || BINARY_DIFF_MARKER.test(patch),
        id: `${item.path}:${ref}`,
        kind,
        loadState: summary.loadState,
        newFile: newFile.file,
        oldFile: oldFile.file,
        patch,
        // A combined section's ref names only its base, so it cannot identify the current contents.
        ...(!patch && kind === 'commit' ? { reviewIdentity: `${baseRef || ''}..${ref}` } : {}),
        summary: summary.summary,
      },
    ],
    status: item.status,
  };
};

/**
 * @param {string} newRef
 * @param {ComparisonItem} item
 * @param {import('./common.cjs').FileContentResult} oldFile
 * @param {import('./common.cjs').FileContentResult} newFile
 * @param {string} patch
 * @param {ComparisonOptions} options
 * @param {string} [baseRef]
 */
const createComparisonFileWithOptions = (
  newRef,
  item,
  oldFile,
  newFile,
  patch,
  options,
  baseRef,
) => {
  const { section } = options;
  const file = createComparisonFile(
    section?.ref ?? newRef,
    item,
    oldFile,
    newFile,
    patch,
    section?.kind,
    baseRef,
  );
  if (!section) {
    return file;
  }
  // The section's id stays put while its file is edited, so comments keep their place.
  // Hunk ids must not: they name the contents they were written for.
  const { headRef, pendingPaths } = section;
  const committed =
    headRef &&
    pendingPaths &&
    !pendingPaths.has(item.path) &&
    !(item.oldPath && pendingPaths.has(item.oldPath));
  const hunkScopes = [
    `${item.path}:${section.ref}:${newFile.object ?? 'deleted'}`,
    ...(committed ? [`${item.path}:${headRef}`] : []),
  ];
  return { ...file, sections: [{ ...file.sections[0], hunkScopes }] };
};

/**
 * @param {Map<string, ReturnType<typeof createEmptyFileContent> | import('./common.cjs').FileContentResult>} oldFiles
 * @param {string | undefined} oldRef
 * @param {Pick<StatusItem, 'oldPath' | 'path'>} item
 */
const getOldComparisonFile = (oldFiles, oldRef, item) =>
  oldRef
    ? oldFiles.get(item.oldPath || item.path) || createEmptyFileContent(item.oldPath || item.path)
    : createEmptyFileContent(item.oldPath || item.path);

/**
 * @param {string} repoRoot
 * @param {string} newRef
 * @param {string | undefined} oldRef
 * @param {ReadonlyArray<ComparisonItem>} status
 * @param {ComparisonOptions} options
 */
const readComparisonFiles = async (repoRoot, newRef, oldRef, status, options) => {
  const readOptions = {
    blobCacheKeys: options.blobCacheKeys,
    env: options.env,
    force: options.force,
  };
  const [oldFiles, newFiles] = await Promise.all([
    oldRef
      ? readGitFiles(
          repoRoot,
          oldRef,
          status.map((item) => item.oldPath || item.path),
          readOptions,
        )
      : Promise.resolve(new Map()),
    readGitFiles(
      repoRoot,
      newRef,
      status.map((item) => item.path),
      readOptions,
    ),
  ]);

  return { newFiles, oldFiles };
};

/**
 * @param {{
 *   launchPath: string;
 *   newRef: string;
 *   oldRef?: string;
 *   options?: ComparisonOptions;
 *   repoRoot: string;
 *   source: ReviewSource;
 *   status: ReadonlyArray<ComparisonItem>;
 * }} input
 * @returns {Promise<RepositoryState>}
 */
const readComparisonState = async ({
  launchPath,
  newRef,
  oldRef,
  options = {},
  repoRoot,
  source,
  status,
}) => {
  const { oldFiles, newFiles } = await readComparisonFiles(
    repoRoot,
    newRef,
    oldRef,
    status,
    options,
  );
  const readyItems = status.filter((item) => {
    const oldFile = getOldComparisonFile(oldFiles, oldRef, item);
    const newFile = newFiles.get(item.path) || createEmptyFileContent(item.path);
    return summarizeContent(oldFile, newFile).loadState === 'ready';
  });
  const patches = await readComparisonPatches(repoRoot, newRef, oldRef, readyItems, options);
  /** @type {Array<ChangedFile>} */
  const files = status
    .map((item) =>
      createComparisonFileWithOptions(
        newRef,
        item,
        getOldComparisonFile(oldFiles, oldRef, item),
        newFiles.get(item.path) || createEmptyFileContent(item.path),
        patches.get(item.path) || '',
        options,
        oldRef,
      ),
    )
    .sort(fileSort);

  return {
    files,
    generatedAt: Date.now(),
    launchPath,
    root: repoRoot,
    source,
  };
};

/**
 * @param {string} repoRoot
 * @param {string} newRef
 * @param {string | undefined} oldRef
 * @param {ReadonlyArray<ComparisonItem>} status
 * @param {string} requestedPath
 * @param {string} sourceLabel
 * @param {ComparisonOptions} [options]
 */
const readComparisonSectionContent = async (
  repoRoot,
  newRef,
  oldRef,
  status,
  requestedPath,
  sourceLabel,
  options = {},
) => {
  const path = validateRepositoryPath(requestedPath);
  const item = status.find((candidate) => candidate.path === path);
  if (!item) {
    throw new Error(`File is not part of this ${sourceLabel}.`);
  }

  const { oldFiles, newFiles } = await readComparisonFiles(
    repoRoot,
    newRef,
    oldRef,
    [item],
    options,
  );
  const oldFile = getOldComparisonFile(oldFiles, oldRef, item);
  const newFile = newFiles.get(item.path) || createEmptyFileContent(item.path);
  const summary = summarizeContent(oldFile, newFile);
  const patch =
    summary.loadState === 'ready'
      ? await readComparisonPatch(repoRoot, newRef, oldRef, item, options)
      : '';

  return createComparisonFileWithOptions(newRef, item, oldFile, newFile, patch, options, oldRef)
    .sections[0];
};

/**
 * @param {string} repoRoot
 * @param {string} newRef
 * @param {string | undefined} oldRef
 * @param {ReadonlyArray<ComparisonItem>} status
 * @param {string} requestedPath
 * @param {string} sourceLabel
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<DiffImageContentResult>}
 */
const readComparisonImageContent = async (
  repoRoot,
  newRef,
  oldRef,
  status,
  requestedPath,
  sourceLabel,
  env,
) => {
  try {
    const path = validateRepositoryPath(requestedPath);
    const item = status.find((candidate) => candidate.path === path);
    if (!item) {
      throw new Error(`File is not part of this ${sourceLabel}.`);
    }

    const [oldImage, newImage] = await Promise.all([
      oldRef ? readGitImageFile(repoRoot, oldRef, item.oldPath || item.path, env) : undefined,
      readGitImageFile(repoRoot, newRef, item.path, env),
    ]);

    if (!oldImage && !newImage) {
      return {
        reason: 'Codiff could not load either side of this image.',
        status: 'unavailable',
      };
    }

    return {
      ...(newImage ? { newImage } : {}),
      ...(oldImage ? { oldImage } : {}),
      status: 'ready',
    };
  } catch (error) {
    return {
      reason: error instanceof Error ? error.message : 'Codiff could not load this image.',
      status: 'unavailable',
    };
  }
};

module.exports = {
  readComparisonImageContent,
  readComparisonSectionContent,
  readComparisonState,
};
