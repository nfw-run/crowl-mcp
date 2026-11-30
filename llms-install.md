# Installing Crowl for an AI agent (Cline and others)

Crowl, by NFW Web Studio, is a **hosted remote MCP server**. There is nothing to clone, build or install, and no file on this computer needs to be read or changed beyond the client's own MCP settings. Do not search the local disk.

## The only step: add the remote server

- **Address:** `https://mcp.crowl.ai`
- **Transport:** Streamable HTTP
- **Sign in:** OAuth. When the client first connects, it opens the Crowl sign in page in the browser; the person signs in with a free account (email code, email link, Google or GitHub) and approves the connection.

For Cline, the entry in `cline_mcp_settings.json` is:

```json
{
  "mcpServers": {
    "crowl": {
      "type": "streamableHttp",
      "url": "https://mcp.crowl.ai"
    }
  }
}
```

If the client cannot sign in with OAuth, use a free API key instead: the person makes one at https://www.nfw.run/account#keys and the entry gets a header:

```json
{
  "mcpServers": {
    "crowl": {
      "type": "streamableHttp",
      "url": "https://mcp.crowl.ai",
      "headers": { "X-API-Key": "<the person's key>" }
    }
  }
}
```

Never invent a key and never write a real key anywhere but the client's own settings.

## Check that it works

Call `get_methodology` or `search_divisions` with `{ "query": "Verona" }`: both answer quickly. Then try `start_audit` with `{ "url": "https://www.nfw.run" }` and read the result with `get_audit`.

## If it fails

- **401 with `resource_metadata`:** the server is fine; the client has not signed in yet. Start the OAuth sign in, or add the `X-API-Key` header.
- **403 on an audit:** the site cannot be audited (its owner opted out, or it is an excluded kind of site). Do not retry.
- **429 or 503:** wait for `retryAfterSeconds`, then try again.

Help: https://www.nfw.run/account/support
