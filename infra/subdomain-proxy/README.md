# subdomain-proxy (Cloudflare Worker)

Serves custom-subdomain invitations (`<label>.satuundangan.id`, Eksklusif package) by proxying
any host that is not a known service host to the frontend at `https://satuundangan.id`.

- Route: `*.satuundangan.id/*` on zone `satuundangan.id` (account `Undangdongofficial`).
- A route on the Worker **beats DNS and R2 custom domains**, so every non-invitation subdomain
  must be listed in `PASSTHROUGH_HOSTS` in [worker.js](worker.js).

## Rule: adding a subdomain

Whenever you add a subdomain that is not an invitation (a new CDN host, a Pages project, an admin
or API host, ...), add it to `PASSTHROUGH_HOSTS` and deploy, **before or together with** the DNS
change. Symptom of forgetting: the host answers `200 text/html` with the main frontend page.

Incident, 2026-12-09: `cdn.satuundangan.id` was missing, so every uploaded photo and song
returned the frontend `index.html` and all invitations lost their images and music. `stiker.` and
`api-dev.` were affected too. Fixed by adding `api-dev`, `cdn` and `stiker`.

Quick check after a deploy (should print `image/webp`, not `text/html`):

```bash
curl -sI "https://cdn.satuundangan.id/1793182965160-bride.webp?cb=$RANDOM" | grep -i content-type
```

## Deploying

```bash
cd infra/subdomain-proxy
npx wrangler deploy
```

This repo copy is the source of truth. The Cloudflare dashboard editor also works, but then
copy the result back here in the same change, otherwise the next `wrangler deploy` will silently
revert it.

Rollback: Cloudflare dashboard -> Workers & Pages -> `subdomain-proxy` -> Deployments, redeploy
the previous version. Version history: `b46e2c8e` (before the 2026-12-09 fix, hosts: apex, `www`,
`api`, `dev` only) -> `d779994b` (current, adds `api-dev`, `cdn`, `stiker`).

## Provenance

`worker.js` was read back from the live Worker (version `d779994b`) on 2026-12-12; the character
count (1186) and line count (42) match the dashboard editor. `wrangler.toml` mirrors the
dashboard Settings page. `npx wrangler deploy --dry-run` passes (bundle 1.20 KiB, no bindings);
a real deploy from this folder has not been run yet.
