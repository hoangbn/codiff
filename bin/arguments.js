import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import reviewSource from '../electron/review-source.cjs';
import gitRevision from './git-revision.cjs';
import launchSelectors from './launch-selectors.cjs';

const { parseReviewUrl, resolveReviewUrl } = reviewSource;
const { getCommitRevision } = gitRevision;
const {
  getReviewPositionals,
  resolveRangeCandidate,
  validateReviewSelectors,
  validateSourceFlags,
} = launchSelectors;

export const flagDefinitions = [
  {
    description: 'Print desktop-source-v1 launch capabilities, then exit.',
    name: 'capabilities',
    type: 'boolean',
  },
  {
    name: 'inbox',
    short: 'i',
    type: 'boolean',
    description: 'Open the Inbox.',
  },
  {
    name: 'app',
    short: 'a',
    type: 'boolean',
    description: 'Open the desktop app for this review.',
  },
  {
    name: 'tui',
    short: 't',
    type: 'boolean',
    description: 'Open the terminal for this review (--terminal also works).',
  },
  {
    argument: '<codex|claude|opencode|pi|agy>',
    description: 'Override the agent backend for this session.',
    name: 'agent',
    type: 'string',
  },
  {
    argument: '<id>',
    description: 'Attach Antigravity session metadata to a walkthrough.',
    name: 'agy-session',
    type: 'string',
  },
  {
    argument: '<ref>',
    // With the source given as a flag, the positional argument can only be the
    // repository path.
    consumesSource: true,
    description: 'Review the current branch against a target branch.',
    name: 'branch',
    type: 'string',
  },
  {
    argument: '<id>',
    description: 'Attach Claude Code session metadata to a walkthrough.',
    name: 'claude-session',
    type: 'string',
  },
  {
    argument: '<ref>',
    consumesSource: true,
    description: 'Review a specific commit.',
    name: 'commit',
    type: 'string',
  },
  {
    argument: '<id>',
    description: 'Attach Codex session metadata to a walkthrough.',
    name: 'codex-session',
    type: 'string',
  },
  {
    argument: '<bash|fish|zsh>',
    description: 'Print a shell completion script, then exit.',
    name: 'completions',
    type: 'string',
  },
  { description: 'Show this help message and exit.', name: 'help', short: 'h', type: 'boolean' },
  {
    argument: '<id>',
    description: 'Attach OpenCode session metadata to a walkthrough.',
    name: 'opencode-session',
    type: 'string',
  },
  {
    argument: '<id>',
    description: 'Attach Pi session metadata to a walkthrough.',
    name: 'pi-session',
    type: 'string',
  },
  {
    argument: '<name>',
    description: 'Use a named Git remote for a numbered pull or merge request.',
    name: 'remote',
    type: 'string',
  },
  {
    description: 'Share a walkthrough, then print its URL.',
    name: 'share',
    type: 'boolean',
  },
  {
    hidden: true,
    name: 'public',
    type: 'boolean',
  },
  {
    description: 'Show version number and exit.',
    name: 'version',
    short: 'v',
    type: 'boolean',
  },
  {
    description: 'Start an LLM walkthrough; use HEAD when there are no local changes.',
    name: 'walkthrough',
    short: 'w',
    type: 'boolean',
  },
  {
    argument: '<file>',
    description: 'Seed a walkthrough with Codex conversation context JSON.',
    name: 'walkthrough-context',
    type: 'string',
  },
  {
    argument: '<file>',
    description: 'Open a pre-authored narrative walkthrough JSON file.',
    name: 'walkthrough-file',
    type: 'string',
  },
  {
    description: 'Serve a private local review and print its URL.',
    name: 'web',
    type: 'boolean',
  },
  {
    description: 'Print the narrative walkthrough authoring guide and schema, then exit.',
    name: 'walkthrough-guide',
    type: 'boolean',
  },
];

const usageExamples = [
  { command: 'codiff inbox list --json', description: 'Query the local Inbox.' },
  { command: 'codiff', description: 'Review staged and unstaged changes.' },
  { command: 'codiff /path/to/repo', description: 'Review changes in a specific repository.' },
  { command: 'codiff --tui [target]', description: 'Open a terminal review.' },
  { command: 'codiff main', description: 'Review the current branch against main.' },
  { command: 'codiff a1b2c3d', description: 'Review a specific commit.' },
  { command: "codiff '#75'", description: 'Review pull request #75.' },
  { command: 'codiff pr 75', description: 'Review pull request #75 (alternate syntax).' },
  { command: 'codiff pr 75 --remote upstream', description: 'Review #75 on the upstream remote.' },
  {
    command: 'codiff pr owner:feature',
    description: 'Review the open pull request for a branch.',
  },
  { command: 'codiff mr 75', description: 'Review GitLab merge request !75.' },
  { command: 'codiff update', description: 'Update Codiff to the latest release.' },
  { command: 'codiff setup rex', description: 'Open terminal reviews in Rex with shift+cmd+r.' },
  { command: 'codiff setup skill', description: 'Install the Codiff skill for your agents.' },
  { command: 'codiff -w', description: 'Walk through local changes, or HEAD when clean.' },
  { command: 'codiff -w a1b2c3d', description: 'Generate a narrative walkthrough for a commit.' },
  { command: 'codiff --share', description: 'Share local changes, or HEAD when clean.' },
  { command: 'codiff --share HEAD', description: 'Share a walkthrough for a commit.' },
];

export const getReviewSource = ({
  branchRef,
  commitRef,
  pullRequestProvider,
  pullRequestUrl,
  range,
}) =>
  range
    ? {
        base: range.base,
        head: range.head,
        symmetric: range.symmetric,
        type: 'range',
      }
    : pullRequestUrl
      ? {
          ...(pullRequestProvider ? { provider: pullRequestProvider } : {}),
          type: 'pull-request',
          url: pullRequestUrl,
        }
      : commitRef
        ? { ref: commitRef, type: 'commit' }
        : branchRef
          ? { ref: branchRef, type: 'branch-working-tree' }
          : undefined;

const parseArgsOptions = Object.fromEntries(
  flagDefinitions.map(({ name, short, type }) => [name, { type, ...(short ? { short } : {}) }]),
);

const ansi = {
  blueBold: '\u001b[1;34m',
  gray: '\u001b[90m',
  reset: '\u001b[0m',
};

const blueBold = (text) => `${ansi.blueBold}${text}${ansi.reset}`;
const gray = (text) => `${ansi.gray}${text}${ansi.reset}`;

export const formatHelpText = (version) => {
  const flagLines = flagDefinitions
    .filter(({ hidden }) => !hidden)
    .map(({ argument, description, name, short }) => {
      const label = `--${name}${argument ? ` ${argument}` : ''}${short ? `, -${short}` : ''}`;
      return { description, label };
    });
  const flagPad = Math.max(...flagLines.map(({ label }) => label.length)) + 2;

  const examplePad = Math.max(...usageExamples.map(({ command }) => command.length)) + 2;

  const lines = [
    `${blueBold(`codiff v${version}`)} ${gray('A fast local diff viewer.')}`,
    '',
    `${blueBold('Usage:')} ${gray('codiff [options] [<ref> | <pr> | <url>] [path]')}`,
    '',
    blueBold('Options:'),
    ...flagLines.map(
      ({ description, label }) =>
        `  ${label}${' '.repeat(flagPad - label.length)}${gray(description)}`,
    ),
    '',
    blueBold('Examples:'),
    ...usageExamples.map(
      ({ command, description }) =>
        `  ${command}${' '.repeat(examplePad - command.length)}${gray(description)}`,
    ),
    '',
  ];

  return lines.join('\n');
};

const commitHashPattern = /^[0-9a-f]{4,64}$/i;
const headCommitRefPattern = /^(?:HEAD|@)(?:(?:[~^]\d*)|\^\{[^}]+\}|@\{[^}]+\})*$/;
const pullRequestNumberPattern = /^#([1-9]\d*)$/;
const revisionSyntaxPattern = /(?:\^|~|@\{[^}]+\})/;

const isCommitRefArgument = (arg) =>
  !existsSync(resolve(arg)) &&
  (commitHashPattern.test(arg) ||
    headCommitRefPattern.test(arg) ||
    revisionSyntaxPattern.test(arg));

const isExplicitPathArgument = (arg) =>
  arg.startsWith('/') || arg.startsWith('./') || arg.startsWith('../');

// `base...head` (symmetric / merge-base) or `base..head` (direct) range syntax.
const rangeArgumentPattern = /^([^.].*?)(\.\.\.?)([^.].*)$/s;
const parseRangeArgument = (arg) => {
  if (isExplicitPathArgument(arg)) {
    return null;
  }
  const match = arg.match(rangeArgumentPattern);
  if (!match) {
    return null;
  }
  return { base: match[1], head: match[3], symmetric: match[2] === '...' };
};

const gitSucceeds = (repositoryPath, args) => {
  try {
    execFileSync('git', ['-C', repositoryPath, ...args], {
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
};

const isGitRepository = (repositoryPath) =>
  gitSucceeds(repositoryPath, ['rev-parse', '--show-toplevel']);

const isBranchRef = (repositoryPath, ref) =>
  gitSucceeds(repositoryPath, ['show-ref', '--verify', '--quiet', `refs/heads/${ref}`]) ||
  gitSucceeds(repositoryPath, ['show-ref', '--verify', '--quiet', `refs/remotes/${ref}`]);

const isCommitRef = (repositoryPath, ref) =>
  gitSucceeds(repositoryPath, ['rev-parse', '--verify', getCommitRevision(ref)]);

const resolveSourceCandidate = (repositoryPath, ref) =>
  isCommitRefArgument(ref) && isCommitRef(repositoryPath, ref)
    ? { commitRef: ref }
    : isBranchRef(repositoryPath, ref)
      ? { branchRef: ref }
      : isCommitRef(repositoryPath, ref) || isCommitRefArgument(ref)
        ? { commitRef: ref }
        : null;

const parsePullRequestNumberArgument = (arg) => {
  const match = arg.match(pullRequestNumberPattern);
  return match ? Number(match[1]) : null;
};

const parsePullRequestNumberValue = (arg) =>
  parsePullRequestNumberArgument(arg.startsWith('#') ? arg : `#${arg}`);

const getReviewProviderMarker = (arg) =>
  /^(?:pr|pull-request)$/i.test(arg)
    ? 'github'
    : /^(?:mr|merge-request)$/i.test(arg)
      ? 'gitlab'
      : null;

// Store the canonical form so pasted review tabs, queries and anchors never reach the Git layer.
const parsePullRequestUrlArgument = (arg) => parseReviewUrl(arg)?.url ?? null;

export const resolvePullRequestUrl = (repositoryPath, number, provider, remote) =>
  resolveReviewUrl(repositoryPath, number, provider, remote);

export const resolvePullRequestTargetUrl = ({
  branch,
  number,
  provider,
  remote = undefined,
  repositoryPath,
  url,
}) => {
  if (url) {
    return url;
  }
  if (branch) {
    if (provider !== 'github') {
      throw new Error('Pull request branch lookup is only supported for GitHub.');
    }

    const notFoundMessage = `Could not find an open GitHub pull request for branch "${branch}".`;
    let output;
    try {
      output = execFileSync('gh', ['pr', 'view', branch, '--json', 'state,url'], {
        cwd: repositoryPath,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      throw new Error(notFoundMessage);
    }

    try {
      const pullRequest = JSON.parse(output);
      const parsedUrl =
        pullRequest?.state === 'OPEN' && typeof pullRequest.url === 'string'
          ? parseReviewUrl(pullRequest.url)
          : null;
      if (parsedUrl?.provider === 'github') {
        return parsedUrl.url;
      }
    } catch {
      // Report invalid or unexpected `gh` output as a failed lookup.
    }
    throw new Error(notFoundMessage);
  }
  return number != null ? resolvePullRequestUrl(repositoryPath, number, provider, remote) : null;
};

export const parseArguments = (args) => {
  const { positionals, tokens, values } = parseArgs({
    allowPositionals: true,
    args,
    options: parseArgsOptions,
    strict: false,
    tokens: true,
  });

  let commitRef = typeof values.commit === 'string' ? values.commit : null;
  validateSourceFlags(tokens);
  let branchRef = typeof values.branch === 'string' ? values.branch : null;
  const agySessionId = typeof values['agy-session'] === 'string' ? values['agy-session'] : null;
  const codexSessionId =
    typeof values['codex-session'] === 'string' ? values['codex-session'] : null;
  const claudeSessionId =
    typeof values['claude-session'] === 'string' ? values['claude-session'] : null;
  const opencodeSessionId =
    typeof values['opencode-session'] === 'string' ? values['opencode-session'] : null;
  const piSessionId = typeof values['pi-session'] === 'string' ? values['pi-session'] : null;
  // `--completions` without a value parses as `true`; keep it as an empty shell
  // so the command can tell "no shell given" apart from "flag not used".
  const completionShell =
    typeof values.completions === 'string'
      ? values.completions
      : values.completions === true
        ? ''
        : null;
  const agentBackend =
    values.agent === 'codex' ||
    values.agent === 'claude' ||
    values.agent === 'opencode' ||
    values.agent === 'pi' ||
    values.agent === 'agy'
      ? values.agent
      : null;
  let pullRequestBranch = null;
  let pullRequestNumber = null;
  let pullRequestProvider = null;
  let pullRequestUrl = null;
  let providerSourceCount = 0;
  let requestedPath = null;
  let sourceCandidate = null;
  let rangeCandidate = null;
  const reviewPositionals = [];
  const walkthroughContextPath =
    typeof values['walkthrough-context'] === 'string' ? values['walkthrough-context'] : null;
  const walkthroughFilePath =
    typeof values['walkthrough-file'] === 'string' ? values['walkthrough-file'] : null;

  for (let index = 0; index < positionals.length; index += 1) {
    const arg = positionals[index];
    const parsedPullRequestUrl = parsePullRequestUrlArgument(arg);
    if (parsedPullRequestUrl) {
      providerSourceCount += 1;
      pullRequestUrl = parsedPullRequestUrl;
      continue;
    }

    const number = parsePullRequestNumberArgument(arg);
    if (number != null) {
      providerSourceCount += 1;
      pullRequestNumber = number;
      continue;
    }

    const markerProvider = getReviewProviderMarker(arg);
    if (markerProvider) {
      providerSourceCount += 1;
    }
    const nextValue = markerProvider ? positionals[index + 1] : null;
    const nextNumber = nextValue ? parsePullRequestNumberValue(nextValue) : null;
    if (nextNumber != null) {
      pullRequestNumber = nextNumber;
      pullRequestProvider = markerProvider;
      index += 1;
      continue;
    }
    const parsedNextValue =
      markerProvider && nextValue ? parsePullRequestUrlArgument(nextValue) : null;
    if (parsedNextValue) {
      pullRequestProvider = markerProvider;
      pullRequestUrl = parsedNextValue;
      index += 1;
      continue;
    }
    if (markerProvider === 'github' && nextValue) {
      if (isExplicitPathArgument(nextValue) || !nextValue.trim() || nextValue.startsWith('-')) {
        throw new Error('GitHub review source requires a number, URL, or branch.');
      }
      pullRequestBranch = nextValue;
      pullRequestProvider = markerProvider;
      index += 1;
      continue;
    }
    if (markerProvider) {
      throw new Error('Provider review source requires a valid target.');
    }

    reviewPositionals.push(arg);
  }

  const positionalInputs = getReviewPositionals(reviewPositionals);
  requestedPath = positionalInputs.repositoryPath ?? null;
  sourceCandidate = positionalInputs.sourceCandidates[0] ?? null;
  rangeCandidate = sourceCandidate && parseRangeArgument(sourceCandidate) ? sourceCandidate : null;
  validateReviewSelectors({
    branchRef,
    commitRef,
    positionalSources: positionalInputs.sourceCandidates,
    providerSourceCount,
  });
  const repositoryPath = resolve(requestedPath ?? process.cwd());
  const parsedRange = rangeCandidate ? parseRangeArgument(rangeCandidate) : null;
  const resolvedRange = resolveRangeCandidate(rangeCandidate, parsedRange, (ref) =>
    isCommitRef(repositoryPath, ref),
  );
  const range = resolvedRange.range ?? null;
  commitRef = resolvedRange.commitRef ?? commitRef;
  if (rangeCandidate && !range) {
    sourceCandidate = null;
  }
  if (parsedRange && !resolvedRange.commitRef && values.web === true) {
    const { base, head, symmetric } = parsedRange;
    if (!isCommitRef(repositoryPath, base) || !isCommitRef(repositoryPath, head)) {
      throw new Error(
        `Could not resolve range ${base}${symmetric ? '...' : '..'}${head}: both ends must be commits.`,
      );
    }
  }
  if (!range && !commitRef && !branchRef && sourceCandidate) {
    const source = resolveSourceCandidate(repositoryPath, sourceCandidate);
    if (source?.branchRef) {
      branchRef = source.branchRef;
    } else if (source?.commitRef) {
      commitRef = source.commitRef;
    } else if (requestedPath == null && existsSync(resolve(sourceCandidate))) {
      requestedPath = sourceCandidate;
    } else if (isGitRepository(repositoryPath)) {
      branchRef = sourceCandidate;
    } else if (requestedPath == null) {
      requestedPath = sourceCandidate;
    }
  }

  if (
    values.remote !== undefined &&
    (!values.remote || pullRequestNumber == null || pullRequestUrl)
  ) {
    throw new Error('Use --remote <name> with a numbered pull or merge request.');
  }

  return {
    ...(values.remote ? { remote: values.remote } : {}),
    ...(agentBackend ? { agentBackend } : {}),
    ...(agySessionId ? { agySessionId } : {}),
    ...(claudeSessionId ? { claudeSessionId } : {}),
    ...(codexSessionId ? { codexSessionId } : {}),
    ...(opencodeSessionId ? { opencodeSessionId } : {}),
    ...(piSessionId ? { piSessionId } : {}),
    ...(branchRef ? { branchRef } : {}),
    ...(range ? { range } : {}),
    commitRef,
    ...(completionShell === null ? {} : { completionShell }),
    help: values.help === true,
    ...(values.inbox === true ? { inbox: true } : {}),
    ...(pullRequestBranch ? { pullRequestBranch } : {}),
    pullRequestNumber,
    ...(pullRequestProvider ? { pullRequestProvider } : {}),
    pullRequestUrl,
    ...(values.public === true ? { public: true } : {}),
    requestedPath: resolve(requestedPath ?? process.cwd()),
    ...(values.share === true ? { share: true } : {}),
    version: values.version === true,
    ...(values.web === true ? { web: true } : {}),
    walkthrough: values.walkthrough === true || values.share === true,
    ...(values['walkthrough-guide'] === true ? { walkthroughGuide: true } : {}),
    ...(walkthroughContextPath ? { walkthroughContextPath: resolve(walkthroughContextPath) } : {}),
    ...(walkthroughFilePath ? { walkthroughFilePath: resolve(walkthroughFilePath) } : {}),
  };
};
