# Security policy

## Reporting a vulnerability

If you find a security problem in this server or in the hosted service at `https://mcp.crowl.ai`, please tell us privately through our support page: <https://www.nfw.run/account/support>.

Please do not open a public GitHub issue for it, and give us a reasonable time to fix it before you disclose it.

It helps to include:

- what you found, and what an attacker could do with it;
- the steps to reproduce it (a request, a tool call, a client and its version);
- the version of the server (`GET /healthz` answers it).

Never include a real API key or access token in a report. If one was exposed, revoke it at <https://www.nfw.run/account#keys>.

## Supported versions

Only the version running at `https://mcp.crowl.ai`, the latest on the `main` branch, gets security fixes.

## Scope

In scope: this repository's code, the hosted endpoint, its OAuth discovery documents and its server card. Do not test in ways that degrade the service for others (load or denial of service tests), and do not read or change data that is not yours.
