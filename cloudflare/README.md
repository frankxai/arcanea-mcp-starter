# Cloudflare remote MCP starter

A small Streamable HTTP starter with an OAuth resource endpoint and a permission-scoped `kit_status` tool. Node 22+ and a Cloudflare account are required.

```sh
npm install --legacy-peer-deps
npm run dev
npm run check
npx cf auth login
npm run deploy
```

For local operation, configure `PUBLIC_ORIGIN`, `OAUTH_ISSUER`, and `OAUTH_JWKS_URI` through the local Cloudflare environment. For deployment, bind the same variables to the Worker. The authorization server issues short-lived signed access JWTs with the exact `PUBLIC_ORIGIN/mcp` audience, `tenant_id`, and `kit:read` scope. Inspect `/.well-known/oauth-protected-resource/mcp` and add the HTTPS `/mcp` URL to a compatible client. Verify that a missing token yields a Bearer challenge and that a scoped token returns the tool. The kit defaults to a closed protected endpoint until configured.

Keep tenant identity and role grants at the issuer and validate the OAuth client flow before you publish. The runtime exports typed tool contracts and supports both current stateless and earlier session-based clients. Replace the example with your own authorized business contract and run its discovery, scope and isolation tests. All source in this directory is MIT-licensed.
