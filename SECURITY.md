# Security Policy

## Reporting a Vulnerability

Please do not open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities through one of these private channels:

- **GitHub Security Advisories:** open a private advisory in this repository's **Security** tab.
- **Email:** [hello@symbiotic.build](mailto:hello@symbiotic.build).

Include the affected package (`md-render` or `md-collab`), reproduction steps, and impact. We will acknowledge the report and coordinate a fix before public disclosure.

## Scope

`md-render` generates offline static HTML with sanitized Markdown output and zero remote network requests. `md-collab` serves a localhost-only (`127.0.0.1`) review server enforcing `Host` and `Origin` checks and refuses annotation stores inside the documents' working tree. Reports covering HTML/script injection, path traversal, Host/Origin bypass, or unexpected network requests are in scope.
