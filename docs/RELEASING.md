# Releasing pi-remote

[Release](../.github/workflows/release.yml) builds one npm tarball. [Verify](../.github/workflows/verify.yml) runs `make verify` on Linux and macOS against that exact file. A manual run creates a candidate only. **Only pushing a new annotated stable tag can publish.** Neither a push to `main` nor a pull request publishes anything.

## Prepare the release commit

1. Choose a stable `X.Y.Z` version. Run `npm ci` and `npm version X.Y.Z --no-git-tag-version --ignore-scripts` with the actual number. Keep the package and lockfile changes together.
2. In [CHANGELOG.md](../CHANGELOG.md), leave `## [Unreleased]` empty and move its notes under `## [X.Y.Z] - YYYY-MM-DD` immediately below it. Use absolute links so they also work in GitHub Releases. Pi treats prereleases as the corresponding stable version; don't add a second heading for the candidate.
3. Check the [user guide](../README.md) and [upgrade instructions](UPGRADING.md). Run `node scripts/release-notes.mjs vX.Y.Z` to preview the exact notes, then `make verify`. Review and commit the release changes on `main`.

For the **first npm release**, push `main` without a tag and complete the setup below. For subsequent releases, skip to [Publish](#publish).

## One-time npm setup

1. In GitHub **Actions → Release → Run workflow**, select `main`. The version must not already have a Git tag. The runner appends `-rc.<run-number>` in its own checkout. It does not commit, tag or publish.
2. Wait for **both** verification jobs to pass. Download the `release-<attempt>` artifact from that successful run, unzip it and inspect `notes.md` and the `.tgz`. The artifact is uploaded *before* tests so that both runners can install it. To retest locally, run `PIR_TARBALL=/absolute/path/to/file.tgz make verify` from the checkout.
3. npm [requires an existing package](https://docs.npmjs.com/cli/v11/commands/npm-trust/) before it can trust a workflow. In a trusted terminal, in the unzipped directory, publish **only the candidate tarball**. Substitute the actual filename. This makes the candidate public under `next`, not `latest`.

   ```sh
   npm login
   npm whoami  # must print georgiou
   npm publish ./georgiou-pi-remote-X.Y.Z-rc.N.tgz --access public --tag next --ignore-scripts
   ```

4. Under GitHub **Settings → Environments**, create `npm`. Restrict deployments to **tags** matching `v*`. Use a repository ruleset to restrict who can create, update or delete release tags.
5. When ready to tag, open the `@georgiou/pi-remote` package settings on npm. Add a [Trusted Publisher](https://docs.npmjs.com/trusted-publishers/) for **GitHub Actions**:

   | Field | Value |
   |---|---|
   | Organization or user | `georgiou` |
   | Repository | `pi-remote` |
   | Workflow filename | `release.yml` |
   | Environment name | `npm` |
   | Allowed actions | Enable **Allow npm publish**. Separate dist-tag management is not needed. |

   The first successful trusted publish must happen **within two days** of configuration. If it expires, recreate the trust entry. Do not put an npm token in GitHub. The publish job uses short-lived OIDC authentication and includes provenance.

## Publish

From the reviewed release commit, substitute the actual version:

```sh
git tag -a vX.Y.Z -m "pi-remote vX.Y.Z"
git push --atomic upstream main vX.Y.Z
```

The tag must point to a commit reachable from `main` and match the package, lockfile and newest dated changelog entry. After verification, the npm job publishes the tarball. Only then does a separate job create a GitHub Release on that existing tag with the same tarball and notes.

If a job fails, check which steps completed before retrying. If npm succeeded and GitHub Release creation failed, **re-run only failed jobs**. Never move a published tag or try to overwrite an npm version. If the contents must change, prepare a new version.
