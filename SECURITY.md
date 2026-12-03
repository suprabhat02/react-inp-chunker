# Security policy

## Supported versions

Security fixes land on the latest minor release. There are no long-term
support branches: upgrade to the current version to receive them.

| Version                                                                     | Supported |
| --------------------------------------------------------------------------- | --------- |
| The [latest minor release](https://www.npmjs.com/package/react-inp-chunker) | Yes       |
| Anything older                                                              | No        |

## Reporting a vulnerability

Report privately through GitHub's
[security advisories](https://github.com/suprabhat02/react-inp-chunker/security/advisories/new)
rather than opening a public issue.

Expect an acknowledgement within three working days and an assessment
within seven. If a fix is needed, you will be credited in the advisory and
the changelog unless you ask not to be.

## What this package can and cannot do

It is a scheduler. It runs a function you supply, in slices, on the main
thread. It does not touch the network, the DOM, storage, or the clipboard,
has no runtime dependencies, and reads nothing from its environment beyond
feature detection: `scheduler.yield`, `MessageChannel`,
`navigator.scheduling.isInputPending`, `performance.now` and, in the
non-production build, `process.env.NODE_ENV`.

The practical consequence: a vulnerability here would have to be in the
scheduling logic itself — work that never finishes, work that runs after
cancellation, or a task that cannot be stopped. Those are the cases the
test suite is built around, and the ones worth reporting.

## Supply chain

- Releases are published from CI through npm Trusted Publishing (OIDC).
  No long-lived npm token exists to leak.
- Building and publishing are separate jobs. The build job installs
  dependencies, runs the full verify suite and packs the tarball with
  read-only permissions, no OIDC token and no dependency cache. The publish
  job installs nothing and runs no package scripts: it checks the tarball's
  SHA-256 against the build job's and publishes exactly that file. It runs
  in a protected `npm-release` environment that only release tags can
  deploy to, after the maintainer approves it.
- Before anything is installed, the publish workflow refuses a tag that is
  not an annotated `vX.Y.Z` tag on `main`, matching `package.json` and
  carrying a changelog entry (`scripts/check-release-tag.mjs`).
- The release workflow never commits, tags or pushes. Every change to the
  repository is a human commit; release tags are created locally with
  `npm run release:tag`.
- Every release carries [npm provenance](https://docs.npmjs.com/generating-provenance-statements),
  so you can verify the commit and workflow that built it:

  ```sh
  npm audit signatures
  gh attestation verify "$(npm pack react-inp-chunker --silent)" -R suprabhat02/react-inp-chunker
  ```

- Every GitHub Action is pinned to a commit SHA, not a tag.
- CI fails on any known vulnerability, in runtime or development
  dependencies, at any severity.
- Every release (0.4.0 onward) carries a CycloneDX SBOM as a release
  asset, covering the full tree that fed the build — not just the
  (zero) runtime dependencies that ship in the tarball — for scanning
  with your own vulnerability-management tooling.
- From 0.6.1, every release also carries the published tarball and its
  Sigstore bundle (`*.tgz.sigstore.json`) from a GitHub artifact
  attestation, verifiable offline:

  ```sh
  gh attestation verify react-inp-chunker-X.Y.Z.tgz \
    --bundle react-inp-chunker-X.Y.Z.tgz.sigstore.json \
    -R suprabhat02/react-inp-chunker
  ```
