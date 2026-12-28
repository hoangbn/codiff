import { chmod, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import { git, withRepo } from '../../core/__tests__/helpers/git-state.ts';
import {
  createTemporaryDirectory,
  createTemporaryEnvironment,
} from '../../core/__tests__/helpers/resources.ts';

const require = createRequire(import.meta.url);
const { ghApi } = require('../git-state/pull-request.cjs') as {
  ghApi: (repo: string, args: ReadonlyArray<string>, input: unknown) => Promise<string>;
};
const { submitMergeRequestReview } = require('../git-state/merge-request.cjs') as {
  submitMergeRequestReview: (repo: string, request: unknown) => Promise<void>;
};

test.skipIf(process.platform === 'win32').each(['gh', 'glab'])(
  '%s exiting without reading its input reports its own error',
  async (command) => {
    await using directory = await createTemporaryDirectory('codiff-provider-input-');
    const executable = join(directory.path, command);
    // Answer reads, but quit before reading the body of a write.
    await writeFile(
      executable,
      `#!/bin/sh\ncase "$*" in *--input*) echo 'sign in first' >&2; exit 4 ;; esac\nprintf '%s' '{}'\n`,
    );
    await chmod(executable, 0o755);
    await withRepo(async (repo) => {
      await git(repo, ['remote', 'add', 'origin', 'https://gitlab.example.com/group/project.git']);
      using _environment = createTemporaryEnvironment({
        CODIFF_GH_PATH: executable,
        CODIFF_GLAB_PATH: executable,
        SHELL: undefined,
      });
      // More than a pipe holds, so the write cannot finish before the command exits.
      const body = 'x'.repeat(1024 * 1024);
      const write =
        command === 'gh'
          ? ghApi(repo, ['--input', '-', 'repos/acme/widgets'], { body })
          : submitMergeRequestReview(repo, {
              body,
              comments: [],
              event: 'REQUEST_CHANGES',
              source: {
                provider: 'gitlab',
                type: 'pull-request',
                url: 'https://gitlab.example.com/group/project/-/merge_requests/23',
              },
            });
      await expect(write).rejects.toThrow('sign in first');
    });
  },
);
