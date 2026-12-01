# Security policy

## Reporting a vulnerability

Report vulnerabilities privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Please do not open a public issue or pull request for a suspected vulnerability.

Include the roamr version, your operating system, and the steps to reproduce. We aim to acknowledge a report promptly and to ship a fix in a patch release.

## Supported versions

The latest 0.1.x release.

## Scope

In scope:

- Local files roamr writes: the profiles list, shell blocks, completions, launchers, backups and the run journal.
- Launchers and the environment they set.
- Session copying (`roamr carry`) and the default-login change and resume of `roamr switch`.
- Credential-variable checks.

roamr never reads, stores or sends credentials. It checks only whether credential environment variables are set, and refuses to run when one is. To confirm the right account, it asks Claude Code (email, plan and organization) and Codex (email) which account is signed in and shows that to you. It stores nothing from that except the account-name-to-email map you confirm for `roamr switch`. Reports that assume otherwise are out of scope.

Out of scope: vulnerabilities in Claude Code, Codex or the operating system, and issues that need local code execution as the same user.
