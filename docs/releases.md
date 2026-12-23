# Desktop releases

## Versioning and publishing

The desktop version is plain SemVer. Bump it with
`npm run version:release -- <x.y.z>` and commit both package.json files and
package-lock.json together; a version edit in one package fails
`release.mjs validate`. Native crate versions are independent.

A version that breaks something (before 1.0, a minor bump) gets
`docs/release-notes/<x.y.z>.md` in the same commit: what a user must do or know
before updating. The release puts it ahead of the install steps and the
generated changelog; a version without one gets those alone.

A version whose changes users must notice in the app also gets a short
`docs/release-notes/in-app/<x.y.z>.md`. Start with a `##` heading that names
the highlights in one line, followed by a few bullets. An optional final
`## Good to know` section renders upgrade advice in a callout at the bottom of
that version's card and flags collapsed older versions during a multi-version
upgrade. Keep this heading exact. The dialog reads headings (`##`, `###`),
paragraphs, `-` lists nested by two spaces, `**bold**`, `*italic*` and
`` `code` ``. The bundled-notes test checks this subset. The summaries are
English in every UI language.

On launch the app lists all summaries since the last dismissal, newest first.
With no read marker it uses the previous app version from local session
records. With neither it shows just the newest summary. Closing the dialog
acknowledges the whole group. Dev and E2E builds skip automatic display.
Help → What's New… opens the bundled history through the running version
without changing the marker. Each entry links to its own release page.

On a push to `main` in `WeftCut/WeftCut`, the `ci` workflow's `release-plan` job
compares the version with the one at the commit the push replaced and with
published GitHub Releases. Only a push that changes the version to an
unpublished, higher one is a release candidate; later pushes never retry it.
PRs, scheduled and manual runs never publish, and a published version is never
overwritten.

The packaging leg (`e2e-2`) builds the NSIS installer. The `release` job waits
for every E2E leg, `checks` and `rust-test`; it alone has `contents: write` and
uses the built-in `GITHUB_TOKEN`. Publish runs queue (never cancel), so two
pushes cannot interleave on one version. `release.mjs publish` checks the
installer, creates a draft `v<version>` at the tested commit with install steps
prepended to the notes, uploads, then publishes it as Latest. Installer
artifacts are kept 5 days in Actions; release assets are the permanent source.

A release that fails on a transient cause (a flaky leg, a failed
upload) resumes by re-running the failed jobs of the version-bump
run. A failed upload leaves a draft; the re-run
finishes it. A failure that needs a code fix ships as a higher patch: fix,
bump, push. Delete the abandoned version's draft (and its tag, if GitHub
created one). The workflow refuses existing tags without a matching draft and
lower versions; never replace installers under a published version.

## Asset name

The one asset is `WeftCut-win-x64.exe`, without a version, so
`https://github.com/WeftCut/WeftCut/releases/latest/download/WeftCut-win-x64.exe`
is a permanent link to the current build, and
`releases/download/v<version>/WeftCut-win-x64.exe` addresses one build. It is
unsigned.

## In-app updates

`src/main/updates.ts` asks GitHub for the latest release of
`UPDATE_REPOSITORY` shortly after launch and every six hours. A newer `v<version>`
is downloaded, checked against the SHA-256 GitHub publishes for the asset, and
installed when the app quits, or at once from the update dialog. The checksum
catches a damaged download; trust rests on who can publish in that repository,
because the installer is unsigned.

`UPDATE_REPOSITORY` is null, which turns updates off: the releases of
`WeftCut/WeftCut` up to 0.9.2 hold the earlier Electron app, and would replace
this one. Until it is set, a new version is installed by running its installer
over the old one.

## Identities that must not change

The bundle identifier `dev.weftcut.desktop` (`src-tauri/tauri.conf.json`,
`cli/identity.json`; a script test holds them together) names the installed app
and its taskbar group.

The names the owned file types register under (ProgID, UTI, MIME type, in
`src/main/fileAssociation/fileTypes.ts`) are identities as well: a renamed one
leaves the old registration on every machine that installed it (ADR 0181).

## Manual release check

No test covers the installed-app path. Before a release, install it over the
last one, open a project, and double-click a `.wcpr` and a `.wcpk`, once with
the app closed and once with it open.
