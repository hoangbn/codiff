// @ts-check

const { z } = require('zod');
const { validateRepositoryPath } = require('./common.cjs');

// Revisions are passed to Git, so one must never read as an option.
const shaSchema = z.string().regex(/^[^-\s]\S*$/);
const commitIdPattern = /^(?:[a-f\d]{40}|[a-f\d]{64})$/i;
const commitIdSchema = z.string().regex(commitIdPattern, 'Expected a commit ID.');
const pathSchema = z.string().refine((path) => {
  try {
    return validateRepositoryPath(path) === path;
  } catch {
    return false;
  }
}, 'Invalid repository path.');
const repositorySchema = z.object({
  default_branch: z.string().optional(),
  full_name: z.string().optional(),
  name: z.string().optional(),
  owner: z.object({ login: z.string().optional() }).optional(),
});
const revisionSchema = z.object({
  ref: z.string().min(1).optional(),
  repo: repositorySchema.nullable().optional(),
  sha: shaSchema.optional(),
});
const githubMetadataSchema = z.object({
  base: revisionSchema.optional(),
  body: z.string().nullable().optional(),
  body_html: z.string().nullable().optional(),
  changed_files: z.number().optional(),
  head: revisionSchema.optional(),
  merged: z.boolean().optional(),
  node_id: z.string().optional(),
  number: z.number().optional(),
  title: z.string().optional(),
  user: z
    .object({
      avatar_url: z.url().optional(),
      html_url: z.url().optional(),
      login: z.string().optional(),
    })
    .optional(),
});
const githubFilesSchema = z.array(
  z.array(
    z.object({
      filename: pathSchema,
      patch: z.string().optional(),
      previous_filename: pathSchema.optional(),
      status: z.enum(['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged']),
    }),
  ),
);
const gitlabMetadataSchema = z.object({
  author: z
    .object({
      avatar_url: z.url().nullable().optional(),
      name: z.string().optional(),
      username: z.string().optional(),
      web_url: z.url().optional(),
    })
    .nullable()
    .optional(),
  description: z.string().nullable().optional(),
  diff_refs: z
    .object({
      base_sha: shaSchema.optional(),
      head_sha: shaSchema.optional(),
      start_sha: shaSchema.optional(),
    })
    .nullable()
    .optional(),
  sha: shaSchema.optional(),
  target_branch: z.string().min(1).optional(),
  title: z.string().optional(),
  web_url: z.url().optional(),
});
const gitlabDiffsSchema = z.array(
  z.object({
    deleted_file: z.boolean().optional(),
    diff: z.string(),
    new_file: z.boolean().optional(),
    new_path: pathSchema,
    old_path: pathSchema,
    renamed_file: z.boolean().optional(),
  }),
);
// A name such as `HEAD` can move, so only commit ids can pin a snapshot.
const snapshotSchema = z.object({
  baseSha: commitIdSchema.optional(),
  headSha: commitIdSchema.optional(),
});

/** @param {ReadonlyArray<string | undefined>} revisions */
const areCommitIds = (revisions) =>
  revisions.every((revision) => !revision || commitIdPattern.test(revision));

/** @param {{baseSha?: string; headSha?: string}} requested @param {{baseSha?: string; headSha?: string}} current @param {string} provider */
const assertProviderSnapshot = (requested, current, provider) => {
  const snapshot = snapshotSchema.parse(requested);
  snapshotSchema.parse(current);
  if (
    (snapshot.headSha && snapshot.headSha !== current.headSha) ||
    (snapshot.baseSha && snapshot.baseSha !== current.baseSha)
  ) {
    throw new Error(`${provider} review changed. Refresh the review before loading file contents.`);
  }
};

module.exports = {
  areCommitIds,
  assertProviderSnapshot,
  githubFilesSchema,
  githubMetadataSchema,
  gitlabDiffsSchema,
  gitlabMetadataSchema,
};
