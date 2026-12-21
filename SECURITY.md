# Security policy

## Reporting a vulnerability

Please report security problems privately, by email to
**[security@your-domain.example]** — not in a public issue.

Include what you found, how to reproduce it, and what an attacker could do
with it. You will get an acknowledgement within three working days and an
update at least weekly until it is fixed. Please give us a reasonable time to
fix it before saying anything publicly.

In scope: this repository's code (the portal, its API, the scripts and the
Asterisk configuration it generates). Out of scope: the carrier's own
services, and attacks that need physical access to the server.

## Supported versions

Only the newest code on `main` is supported; the production server is
updated from it.

## How patches are applied

See [docs/security-process.md](docs/security-process.md).
