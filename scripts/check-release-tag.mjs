// Refuses to release anything that isn't a deliberate release of main.
//
//   node scripts/check-release-tag.mjs v0.6.1
//
// Run by the publish workflow before it installs anything, and by
// `npm run release:tag` before it creates the tag. A release tag must:
//
//  - be vMAJOR.MINOR.PATCH, matching package.json's version exactly;
//  - be an annotated tag (a lightweight tag records no tagger or date);
//  - point at a commit that is already on main;
//  - have a CHANGELOG.md entry ("## X.Y.Z — date").
//
// Pre-releases are refused: npm would publish them under the `latest`
// dist-tag, straight to every user, unless told otherwise.
//
// Exits non-zero, listing every problem found.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

/** Runs git in the repository; returns trimmed stdout, or null on failure. */
function git(...args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Every reason `tag` is not a releasable tag, or an empty list.
 * `requireTagExists: false` checks a tag about to be created at HEAD.
 */
export function releaseTagProblems(tag, { requireTagExists = true } = {}) {
  const problems = [];
  const { version } = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url)),
  );
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');

  if (!/^v\d+\.\d+\.\d+$/.test(tag)) {
    problems.push(
      `"${tag}" is not vMAJOR.MINOR.PATCH (pre-releases are not published here).`,
    );
  }
  if (tag !== `v${version}`) {
    problems.push(`"${tag}" does not match package.json's version, ${version}.`);
  }

  const escaped = version.replaceAll('.', '\\.');
  if (!new RegExp(`^## ${escaped} — \\d{4}-\\d{2}-\\d{2}$`, 'm').test(changelog)) {
    problems.push(`CHANGELOG.md has no "## ${version} — YYYY-MM-DD" entry.`);
  }

  let commit = git('rev-parse', 'HEAD');
  if (requireTagExists) {
    const type = git('cat-file', '-t', `refs/tags/${tag}`);
    if (type === null) {
      problems.push(`tag ${tag} does not exist.`);
    } else if (type !== 'tag') {
      problems.push(`${tag} is a lightweight tag; create it with git tag -a (or -s).`);
    }
    commit = git('rev-list', '-n', '1', tag) ?? commit;
  }

  const main = git('rev-parse', '--verify', '--quiet', 'origin/main');
  if (main === null) {
    problems.push('origin/main is not available to compare against; fetch it first.');
  } else if (
    commit === null ||
    git('merge-base', '--is-ancestor', commit, main) === null
  ) {
    problems.push(
      `${tag} points at ${commit ?? 'an unknown commit'}, which is not on main.`,
    );
  }

  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const tag = process.argv[2] ?? '';
  const problems = releaseTagProblems(tag);
  if (problems.length > 0) {
    console.error(
      `Refusing to release ${tag || '(no tag given)'}:\n  ${problems.join('\n  ')}`,
    );
    process.exit(1);
  }
  console.log(`${tag} is a release of main, matching package.json and CHANGELOG.md.`);
}
