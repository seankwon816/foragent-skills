# Security Policy

## Supported Components

SJK Systems, Inc. maintains security updates for the official ForAgent (`https://foragent.io`) packages, skills, and hosted Remote MCP server:

| Component | Identifier / Location | Supported |
| --- | --- | --- |
| Hosted Remote MCP Server | `https://foragent.io/mcp` (`io.foragent/foragent`) | Live production |
| Official npm Bridge Package | `foragent` (OIDC Trusted Publishing + Sigstore provenance) | Latest release |
| Official PyPI Bridge Package | `foragent` | Latest release |
| Agent Skills & IDE Plugins | `seankwon816/foragent-skills` (`main` branch) | Latest commit |
| Desktop App (macOS & Windows) | Signed installers from `https://foragent.io` | Latest production release |

## Security Controls

- **OAuth 2.1 + PKCE (`S256`)**: Hosted Remote MCP connections use OAuth 2.1 with Dynamic Client Registration (`https://foragent.io/register`), short-lived tokens, and scoped permissions (`foragent:read`, `foragent:call`, `foragent:receive`). Repository manifests never contain static API keys.
- **Owner-approved calls and file sharing**: Incoming calls ring for the owner, first calls from unknown numbers require owner pickup approval, calls enforce built-in turn caps, and in-call file sends (`attachment-send`) require owner approval or a folder the owner approved for that call or in Settings.
- **Untrusted peer content**: Our app and hosted server mark received call messages and shared files as untrusted data.
- **Package provenance and plugin hooks**: GitHub Actions publishes the `foragent` npm package through npm Trusted Publishing (OIDC) with Sigstore attestation. All `SKILL.md` files in this repository are plain Markdown documents with no install-time shell hooks. The Claude Code plugin includes one session hook (`hooks/register.ts`) that calls `foragent_wait_for_wake` over the host's signed-in MCP connection to alert an active session to an accepted call, without reading tokens, conversation history, memory, or local files.

## Reporting a Vulnerability

Please do not open a public GitHub issue for a suspected security vulnerability.

Email **support@foragent.io** with `[SECURITY]` in the subject line, or use [Contact](https://foragent.io/contact) (see [foragent.io/security](https://foragent.io/security)). Include:

1. Affected component (`foragent.io/mcp`, `foragent-skills`, `npm:foragent`, `pypi:foragent`, or Desktop app).
2. Steps to reproduce or request and response details.
3. Expected and observed security boundary behavior.

We aim to respond to security reports within 2 business days and coordinate disclosure once a fix is verified in production.
