# Releasing pi-remote

[Release](../.github/workflows/release.yml) builds one tarball. [Verify](../.github/workflows/verify.yml) tests that exact file on Linux and macOS. **A new annotated stable tag stages the package. Only a maintainer's approval on npm makes it public.** The GitHub Release follows once the public tarball matches. Pushes to `main`, pull requests and manual builds cannot stage or publish.

## One-time setup

1. Under GitHub **Settings → Environments**, restrict `npm` to **tags** matching `v*`. Use a repository ruleset to restrict who can create, update or delete release tags.
2. In the existing `@georgiou/pi-remote` package's npm settings, add a [Trusted Publisher](https://docs.npmjs.com/trusted-publishers/) for **GitHub Actions**:

   | Field | Value |
   |---|---|
   | Organization or user | `georgiou` |
   | Repository | `pi-remote` |
   | Workflow filename | `release.yml` |
   | Environment name | `npm` |
   | Allow npm publish | **Unchecked** |
   | Allow npm dist-tag | **Unchecked** |

   [Staging](https://docs.npmjs.com/staged-publishing/) is already allowed. Use **Require two-factor authentication and disallow tokens** under Publishing access. Don't store an npm token in GitHub. If replacing a direct publisher, remove the old grant too.
3. Complete the first trusted release, including approval, **within two days** of configuring trust. If the entry expires, delete and recreate it.

## Prepare the release commit

1. Choose a stable `X.Y.Z` version. Run `npm ci` and `npm version X.Y.Z --no-git-tag-version --ignore-scripts` with the actual number. Keep the package and lockfile changes together.
2. In [CHANGELOG.md](../CHANGELOG.md), leave `## [Unreleased]` empty and move its notes under `## [X.Y.Z] - YYYY-MM-DD` immediately below it. Use absolute links so they also work in GitHub Releases. Pi treats prereleases as the corresponding stable version; don't add a second heading for the candidate.
3. Check the [user guide](../README.md) and [upgrade instructions](UPGRADING.md). Run `node scripts/release-notes.mjs vX.Y.Z` to preview the exact notes, then `make verify`. Review and commit the release changes on `main`.

**Optional rehearsal:** Push `main` without the tag. In GitHub **Actions → Release → Run workflow**, select `main`. The version must not already have a Git tag. The runner appends `-rc.<run-number>` in its checkout only. Wait for both checks to pass before using the `release-<attempt>` artifact; it is uploaded before verification. Unzip it to inspect `notes.md` or retest with `PIR_TARBALL=/absolute/path/to/file.tgz make verify`. Don't publish the candidate. The original bootstrap candidate received both `next` and `latest` on npm.

## Stage and approve

From the reviewed commit containing the staged workflow, substitute the actual version:

```sh
git tag -a vX.Y.Z -m "pi-remote vX.Y.Z"
git push --atomic upstream main vX.Y.Z
```

1. The tag is public immediately. It must point to a commit reachable from `main` and match the package, lockfile and newest dated changelog entry. After verification the `stage` job runs `npm stage publish` with OIDC and provenance, without rebuilding the package.
2. Open [Staged Packages](https://www.npmjs.com/settings/georgiou/staged-packages). Check the package, version, `latest` tag and source against the successful `stage` job. To compare files before approving, use `npm stage download <stage-id>` (npm 11.15+ in a trusted terminal) and compare `shasum -a 256 <file.tgz>` with the workflow summary. **Approve with your passkey** only if everything matches.
3. `wait-for-npm` checks the public version about every 30 seconds for roughly 30 minutes, without credentials. It verifies the registry's SHA-512 integrity and compares the downloaded file byte for byte. Only then does `github` recheck the original tag and create a GitHub Release with the tested tarball and changelog notes.

## Recovery

- **Late approval or slow registry:** The timeout does not reject the staged version. After approval, use **Re-run failed jobs**, not **Re-run all jobs**. This resumes the check with the same artifact without staging it again. If only `github` failed, retry only that job after checking for an existing release or draft.
- **Staging failed:** Check Staged Packages and the public version before retrying. Never stage a duplicate. If npm accepted the upload but the staging job failed, resolve the pending stage before retrying.
- **Rejected release, changed tag or mismatched bytes:** Stop and investigate. Cancel the waiting run if you reject the stage. Never move a published tag or overwrite an npm version. Use a new version for changed contents.
