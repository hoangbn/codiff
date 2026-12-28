// @ts-check

const {
  EAGER_TEXT_FILE_LIMIT,
  MANUAL_TEXT_FILE_LIMIT,
  batchForCommandLine,
  bufferToTextFile,
  createSummary,
  formatBytes,
  git,
  gitBufferWithInput,
} = require('./common.cjs');

/**
 * @param {string} repoRoot
 * @param {string} ref
 * @param {ReadonlyArray<string>} paths
 * @param {NodeJS.ProcessEnv} [env]
 */
const readTreeEntries = async (repoRoot, ref, paths, env) => {
  /** @type {Map<string, {object: string; type: string}>} */
  const entries = new Map();
  const uniquePaths = new Set(paths);

  for (const pathChunk of batchForCommandLine([...uniquePaths], (path) => [path])) {
    const raw = await git(
      repoRoot,
      ['ls-tree', '-rz', ref, '--', ...pathChunk.map((path) => `:(literal)${path}`)],
      { env },
    );
    for (const record of raw.split('\0')) {
      if (!record) {
        continue;
      }

      const tabIndex = record.indexOf('\t');
      if (tabIndex === -1) {
        continue;
      }

      const [mode, type, object] = record.slice(0, tabIndex).split(' ');
      const path = record.slice(tabIndex + 1);
      // A path also matches everything beneath it.
      if (mode && type && object && uniquePaths.has(path)) {
        entries.set(path, { object, type });
      }
    }
  }

  return entries;
};

/**
 * @param {string} repoRoot
 * @param {ReadonlyArray<string>} objects
 * @param {NodeJS.ProcessEnv} [env]
 */
const readObjectSizes = async (repoRoot, objects, env) => {
  /** @type {Map<string, {size: number; type: string}>} */
  const sizes = new Map();
  const uniqueObjects = [...new Set(objects)];
  if (uniqueObjects.length === 0) {
    return sizes;
  }

  const output = (
    await gitBufferWithInput(
      repoRoot,
      ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
      `${uniqueObjects.join('\n')}\n`,
      { env },
    )
  ).toString('utf8');

  for (const line of output.split('\n')) {
    if (!line) {
      continue;
    }

    const [object, type, size] = line.split(' ');
    if (object && type && size && type !== 'missing') {
      sizes.set(object, {
        size: Number(size),
        type,
      });
    }
  }

  return sizes;
};

const OBJECT_BATCH_BYTES = 32 * 1024 * 1024;

/**
 * Read blobs in batches that stay small enough to hold in memory.
 *
 * @param {string} repoRoot
 * @param {ReadonlyArray<{object: string; size: number}>} objects
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {AsyncGenerator<Map<string, Buffer>>}
 */
const readObjectBatches = async function* (repoRoot, objects, env) {
  /** @type {Array<Array<{object: string; size: number}>>} */
  const batches = [];
  let batchSize = 0;
  for (const item of objects) {
    const batch = batches.at(-1);
    if (!batch || (batchSize > 0 && batchSize + item.size > OBJECT_BATCH_BYTES)) {
      batches.push([item]);
      batchSize = item.size;
    } else {
      batch.push(item);
      batchSize += item.size;
    }
  }

  for (const batch of batches) {
    const output = await gitBufferWithInput(
      repoRoot,
      ['cat-file', '--batch'],
      `${batch.map((item) => item.object).join('\n')}\n`,
      { env },
    );
    /** @type {Map<string, Buffer>} */
    const contents = new Map();
    let offset = 0;

    for (const item of batch) {
      const headerEnd = output.indexOf(10, offset);
      if (headerEnd === -1) {
        break;
      }

      const header = output.subarray(offset, headerEnd).toString('utf8');
      const [, type, sizeText] = header.split(' ');
      const size = Number(sizeText);
      const contentStart = headerEnd + 1;
      const contentEnd = contentStart + size;

      if (type === 'blob' && Number.isFinite(size)) {
        contents.set(item.object, output.subarray(contentStart, contentEnd));
      }

      offset = contentEnd + 1;
    }

    yield contents;
  }
};

/**
 * @param {string} repoRoot
 * @param {ReadonlyArray<{object: string; size: number}>} objects
 * @param {NodeJS.ProcessEnv} [env]
 */
const readObjectContents = async (repoRoot, objects, env) => {
  /** @type {Map<string, Buffer>} */
  const contents = new Map();
  for await (const batch of readObjectBatches(repoRoot, objects, env)) {
    for (const [object, buffer] of batch) {
      contents.set(object, buffer);
    }
  }
  return contents;
};

/**
 * @param {number} size
 * @param {number} limit
 * @returns {import('./common.cjs').FileContentResult}
 */
const createLargeBlobResult = (size, limit) => ({
  available: true,
  binary: false,
  loadState: size > MANUAL_TEXT_FILE_LIMIT ? 'too-large' : 'deferred',
  summary: createSummary(
    size > MANUAL_TEXT_FILE_LIMIT
      ? `File is ${formatBytes(size)}, so Codiff skipped rendering it.`
      : `File is ${formatBytes(size)} and will be loaded on demand.`,
    {
      canLoad: size <= MANUAL_TEXT_FILE_LIMIT,
      limit,
      size,
    },
  ),
});

/**
 * @param {string} path
 * @param {string} [ref]
 * @param {boolean} refScoped
 */
const createEmptyFileContent = (path, ref, refScoped = false) => ({
  available: false,
  binary: false,
  file: {
    cacheKey: refScoped ? `${ref}:${path}:empty` : `empty:${path}`,
    contents: '',
    name: path,
  },
});

/**
 * Read many files from one Git tree with a bounded number of Git processes.
 * `blobCacheKeys` keys contents by blob id instead of `ref` so unchanged files
 * keep their cache identity when `ref` is a transient snapshot tree.
 *
 * @param {string} repoRoot
 * @param {string} ref
 * @param {ReadonlyArray<string>} paths
 * @param {{blobCacheKeys?: boolean; env?: NodeJS.ProcessEnv; force?: boolean; refScopedEmptyCacheKey?: boolean}} [options]
 * @returns {Promise<Map<string, import('./common.cjs').FileContentResult>>}
 */
const readGitFiles = async (repoRoot, ref, paths, options = {}) => {
  const limit = options.force ? MANUAL_TEXT_FILE_LIMIT : EAGER_TEXT_FILE_LIMIT;
  const entries = await readTreeEntries(repoRoot, ref, paths, options.env);
  const sizes = await readObjectSizes(
    repoRoot,
    [...entries.values()].filter((entry) => entry.type === 'blob').map((entry) => entry.object),
    options.env,
  );
  const readableObjects = [...sizes.entries()]
    .map(([object, details]) =>
      details.type === 'blob' && details.size <= limit
        ? {
            object,
            size: details.size,
          }
        : null,
    )
    .filter((object) => object !== null);
  const contents = await readObjectContents(repoRoot, readableObjects, options.env);
  /** @type {Map<string, import('./common.cjs').FileContentResult>} */
  const files = new Map();

  for (const path of paths) {
    const entry = entries.get(path);
    if (!entry) {
      files.set(path, createEmptyFileContent(path, ref, options.refScopedEmptyCacheKey));
      continue;
    }

    const object = sizes.get(entry.object);
    if (!object || object.type !== 'blob') {
      files.set(path, createEmptyFileContent(path, ref, options.refScopedEmptyCacheKey));
      continue;
    }

    if (object.size > limit) {
      files.set(path, { ...createLargeBlobResult(object.size, limit), fingerprint: entry.object });
      continue;
    }

    const buffer = contents.get(entry.object);
    files.set(
      path,
      buffer
        ? {
            available: true,
            ...bufferToTextFile(
              path,
              buffer,
              `${options.blobCacheKeys ? entry.object : ref}:${path}`,
            ),
          }
        : createEmptyFileContent(path, ref, options.refScopedEmptyCacheKey),
    );
  }

  return files;
};

module.exports = {
  createEmptyFileContent,
  readGitFiles,
  readObjectBatches,
  readObjectSizes,
};
