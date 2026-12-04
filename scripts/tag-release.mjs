// Creates the release tag for the version in package.json, after checking
// it is safe to: you are on main, with nothing uncommitted, level with
// origin/main, and the release passes the same checks the publish workflow
// runs (scripts/check-release-tag.mjs).
//
//   npm run release:tag
//
// The tag is annotated, and signed when git has a signing key configured
// (user.signingkey). It is created under your own git identity. Nothing is
// pushed: the script prints the two steps that publish the release, so
// that last decision stays yours.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { releaseTagProblems } from './check-release-tag.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function fail(message) {
  console.error(`Not tagging: ${message}`);
  process.exit(1);
}

const { version, repository } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url)),
);
const tag = `v${version}`;

if (git('rev-parse', '--abbrev-ref', 'HEAD') !== 'main') fail('switch to main first.');
if (git('status', '--porcelain') !== '') fail('commit or stash your changes first.');

git('fetch', '--quiet', 'origin', 'main', '--tags');
if (git('rev-parse', 'HEAD') !== git('rev-parse', 'origin/main')) {
  fail('main is not level with origin/main; run git pull --ff-only first.');
}
if (git('tag', '--list', tag) !== '') fail(`${tag} already exists.`);

const problems = releaseTagProblems(tag, { requireTagExists: false });
if (problems.length > 0) fail(`\n  ${problems.join('\n  ')}`);

let signed = false;
try {
  signed = git('config', '--get', 'user.signingkey') !== '';
} catch {
  // No signing key configured: an annotated, unsigned tag.
}
git('tag', signed ? '-s' : '-a', tag, '-m', tag);

const repo = String(repository?.url ?? '')
  .replace(/^git\+/, '')
  .replace(/\.git$/, '');
console.log(`Created ${signed ? 'signed' : 'annotated'} tag ${tag} at ${git('rev-parse', '--short', 'HEAD')}.

Next:
  1. git push origin ${tag}
  2. Publish a release for it: ${repo}/releases/new?tag=${tag}&title=${tag}
     The publish workflow then checks, builds, publishes to npm (after your
     approval of the npm-release environment) and attaches the signed assets.`);
