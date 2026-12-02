---
"@acodera/shopify-admin-mcp": minor
---

Approving the app in the browser now gets an expiring offline access token, which Shopify requires for apps created on or after December 1, 2026. Setup saves the token and its refresh token in `.shopify-admin-mcp/token.json` (readable only by you and added to `.gitignore`), and `.mcp.json` points at it with `SHOPIFY_TOKEN_FILE` (`--token-file`) next to the client ID and secret. The server renews the hourly access token and saves each new pair, taking turns with other servers using the same file. Running setup again offers to keep the saved approval. Setup's approval step also says to add this computer to the app's IP allowlist, which Shopify requires on apps installed outside their organization, and a 403 from Shopify now says to check the allowlist or, for a retired non-expiring token, to approve the app again.

Setup fixes:
- "Full theme design with Horizon" copies stock Horizon into `./theme` before saving `.mcp.json`, so a failed download leaves `.mcp.json` and the project docs as they were. The steps now say what they do: "Saving horizon-x.zip … for you to upload" and "Copying stock Horizon x from GitHub into ./theme, Claude's local copy (the store isn't changed)".
- While waiting for the Horizon switch, a check that can't read the live theme asks again instead of stopping setup.
- A `CLAUDE.md` setup didn't write, such as one from `/init`, is replaced only if you agree, and kept as `CLAUDE.md.bak`. Before, it was kept without the project's rules and without a word.
- Replacing `./theme` moves the old folder aside until the new one is in place, so a failed swap (a locked folder on Windows) puts it back. Folders left by an interrupted download are cleared, and `./theme` is no longer created readable only by you.
- A storefront password filled in earlier is removed from `CLAUDE.md` once the storefront has none.
- A file missing from the template is named in the error.
