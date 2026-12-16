# Release privacy checks

Install Gitleaks 8.30 or newer and Node.js 24. From the checkout run
`node scripts/check-privacy.mjs HEAD` to check a Git tree, and
`node scripts/check-privacy.mjs --archives path/to/*.tgz` for built packages.
The check uses local tools and reports file locations without printing matched values.

For automatic checks on branch and tag pushes, install `scripts/pre-push` as
`.git/hooks/pre-push` with executable permissions. If you already have a hook, integrate
the command with its input instead of replacing it. The check examines the trees being
published. It does not rewrite or audit prior commits.

Keep private deployment addresses, account IDs and other site-specific identifiers in
`privacy-deny.txt` under `git rev-parse --git-common-dir`, one literal per line. Linked worktrees
can add local rules in the file named by `git rev-parse --git-path privacy-deny.txt`.
The shared rules also flag local filesystem paths and Cloudflare account references.
The fixture file lists SHA-256 hashes of the rule name, newline and exact matched
test value or checksum, scoped to known files. Review each new finding before adding an exception.
