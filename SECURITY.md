# Security policy

## Report a vulnerability privately

Open the [repository’s Security tab](https://github.com/odysseia06/human-at-the-top/security). If **Report a vulnerability** is available, use that form.

If the button is absent, [request a private contact](https://github.com/odysseia06/human-at-the-top/issues/new?title=Private%20security%20contact%20requested&body=Please%20provide%20a%20private%20channel%20for%20a%20security%20report.). The issue will be **public** when you submit it. Include only the request for a contact. Wait for a private channel before sharing the affected feature, reproduction steps, logs or screenshots.

Keep vulnerability details out of public issues, pull requests and discussions. If credentials were exposed, revoke or rotate them with the provider.

## What to include in private

- The affected HATT commit or build, OS, agent connection type and execution environment.
- What the user authorized and what happened beyond that authorization.
- A minimal reproduction with a disposable repository and synthetic data.
- The impact, any relevant configuration and a redacted excerpt if needed.

Never send working credentials, private source code, account directories or the HATT database.

## What to report

Examples include an agent reading files outside its approved scope, a tool executing without required permission, private review notes reaching an unintended recipient or a merge accepting approval for a different commit.

HATT is a single-user desktop application. It assumes a trusted computer, repositories, provider tools and configured check commands. A provider can receive code and notes included in a request. See [data and trust](docs/guide.md#data-and-trust) and [run controls](docs/guide.md#run-controls) for the intended boundaries.

## Versions

HATT is in development. Identify the affected revision even if you cannot reproduce the issue on a newer build. There is no published maintenance schedule for older revisions.
