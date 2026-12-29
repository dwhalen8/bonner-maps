# Bonner Bounds

Phone map of **Bonner County, Idaho** property lines. Looks like a one-county onX: red private parcels, tinted public land, GPS, search, and an offline pack.

Parcel geometry and owner names come from the [Bonner County GIS public cadastral service](https://cloudgis.bonnercountyid.gov/server/rest/services/Map_Services/Cadastral_Public/MapServer). That is the same assessor source onX uses. It is **not a survey** and **not a filing**. The app does not submit a Building Location Permit.

## Use it on your phone

```bash
cd bonner-map
npm install
npm run data      # downloads 45k+ parcels from the county GIS service
npm run dev       # serves on your LAN (proxies /api to :3000)
```

The public map does not need the API. To run it locally too:

```bash
cd api
npm install
npm run dev       # Hono on :3000, SQLite at ./data/bonner.sqlite
```

Or `DATABASE_PATH=/tmp/bonner.sqlite node dist/index.js` after `npm run build`. Vite’s `/api` proxy targets `http://127.0.0.1:3000`.

On the same Wi‑Fi, open the printed URL (something like `http://192.168.x.x:5173`). On iPhone, Share → **Add to Home Screen**. Open Layers and tap **Save county for offline** before you leave cell coverage, then switch the basemap to **Streets / topo**.

For a home-screen icon that still works after a restart with no cell, use `npm run build && npm run preview` so the service worker can cache the app shell.

iOS only allows GPS in a home-screen web app or over HTTPS. If the blue dot is blocked, use Safari’s Add to Home Screen, or put the `dist/` folder on any HTTPS host.

## What it shows

- Parcel outlines from the county assessor
- Street address from the county 911 structure layer, plus owner, PIN, acres, class, assessed value, deed
- Public-land tint from the owner name (`U S Forest Service`, `United States Government`, `State Of Idaho Department Of Lands`, county, city)
- Satellite (Esri), USGS topo, or a dark offline-friendly canvas
- Search by street address, owner, or PIN
- Follow-me GPS and “who owns the dirt under me”
- Offline pack: parcels, addresses, and USGS topo tiles for the whole county (satellite still needs cell)
- **BLP site map:** select a parcel → **Make BLP site map** → place the proposed structure, well, and septic → print or save PDF

### Drop a floor plan and measure

In the site map, **Drop a floor plan on the lot** opens a PDF or image of the drawing:

1. **Scale** — either let the drawing's own printed dimensions set it (below), or tap both ends of one dimensioned wall and type its length (`40`, `40.5`, `40' 6"`).
2. **Outline** — tap the outside corners in order. *Square corners* keeps walls at right angles. Every traced wall is labelled with its length so it can be checked against the drawing.

**Reading printed dimensions.** The app looks for dimension text such as `48'-0"` on the sheet. A PDF made from CAD or a drafting program carries that text, which is read exactly (about a second). A photo, a scan, or a PDF that is only a picture goes through OCR in the browser (`tesseract.js`, self-hosted under `public/ocr`, nothing uploaded; about 12 MB fetched the first time, then cached). Found dimensions are outlined on the drawing. Once the outline is closed, the largest printed dimensions that sit outside it and give the same scale on both axes are taken as the building's overall width and length, and the outline is sized to exactly those numbers. It refuses rather than guesses when it cannot do that:

- room labels and window sizes inside the building are ignored (they fail the "outside the outline" and "both axes agree" tests);
- if the two axes disagree by more than 3%, nothing is applied;
- OCR text never sets the scale from a single dimension, since one misread digit would go unnoticed; a text-layer PDF may, and says so.

The printed packet records how each plan's scale was set. `npm test` covers the dimension parser and matcher.

The outline lands on the lot as a structure with the drawing under it. Drag it to move, drag the round handle to turn (it clicks in parallel to lot lines), or use **Square to lot line** and the nudge arrows. The eave field pushes the outline out with square corners to get the greatest projection.

Distances are computed exactly in a local WGS84 plane (`src/plane.ts`): closest approach of the projection to each property line, shown to a tenth of a foot and drawn as dimension lines on the map and the print. `npm test` checks that math.

**Property line accuracy.** A distance is only as good as the lot line it is measured to. County lines are assessor data. Each distance carries a ± band: an assumed figure (default 10 ft, editable) until the lines are tied to the ground. **I found a corner pin** ties a lot corner to a survey monument, by GPS while standing on it or by tapping it on the imagery. One pin shifts the lot; two or more also rotate it (never stretch). The band then comes from the pins' own accuracy and how well they agree with the county shape. Phone GPS is roughly ± 10–16 ft; a survey-grade receiver feeding the phone is what makes the band small. The print states which basis was used.

The drawing image stays on the device (IndexedDB); the outline syncs with the plan.

Bonner County Building Location Permits (BCRC 11-105) need a site plan showing the structure and distances from its greatest projections to every property line, plus environmental features. This draft map is a starting point for that drawing — **not a survey and not a filing**. Official application: [bonnercountyid.gov/building-location-permit](https://www.bonnercountyid.gov/building-location-permit).

Constraint overlays (flood, wetlands, roads, ROW, NHD) are geometrically clipped to the parcel plus 300 ft. NWI is inventory, not a delineation. FEMA NFHL is not a floodplain development permit. The **wetland 40 ft** dashed overlay is advisory — **verify current BCRC 12-733 / Title 12 with Planning** at implement time (historical table used 40 ft). **Fire-district sign-off** is a county checklist item; do not treat in-app copy as a pause/resume status — **verify the current process on the county [Fire District Sign Off](https://www.bonnercountyid.gov/building-location-permit) page**.

## Deploy on Dokploy (Hostinger VPS)

This is a Compose app: nginx serves the static PWA on **port 80**, a Node API holds SQLite on a named volume, and a sidecar writes backups. Dokploy’s HTTPS proxy still terminates TLS in front of the web container.

**Cutover:** stop using **Build Type: Dockerfile** for this app. Create or convert to a **Compose** application pointing at `docker-compose.yml`. The public map does not wait on API health.

### 1. Put the code on Git

Dokploy pulls from Git. The data files are gitignored (~36 MB), so the **web** image runs `npm run data` during the build and talks to Bonner County GIS. The VPS needs outbound HTTPS.

If this folder lives inside a larger repo, set **Root Directory** to `bonner-map`.

### 2. Create the application (Compose, not Dockerfile)

In Dokploy:

1. **Create project** → **Create application** → Git provider (or raw Git URL).
2. **Build Type:** Compose — **not** Dockerfile.
3. **Compose file:** `docker-compose.yml` (relative to the root directory above).
4. **Port:** `80` (the `web` service). Do **not** publish a host port. Dokploy’s Traefik/Caddy reaches the web container on 80.
5. Add a domain → enable HTTPS / Let’s Encrypt.
6. Env on the Compose **api** service (Dokploy UI, not git):
   - `APP_ORIGIN=https://your-domain` (full origin; production requires `https:`)
   - Sign-in (the **API** container needs one of these when `NODE_ENV=production`):
     - **Password, single owner (no mail server):** `OWNER_EMAIL`, `OWNER_PASSWORD` (12+ characters).
       The sign-in box then asks for email + password. Wrong attempts are limited to 10 per hour per IP.
     - **Email codes:** `SMTP_HOST`, `SMTP_PORT` (default 587), `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`.
7. Deploy. The **web** image still serves `/` if neither is set; only the API process refuses to boot.

Named volumes:

- **`plan-data`** — live SQLite (`/data/bonner.sqlite`) and uploads. This is the app volume.
- **`plan-backups`** — nightly `sqlite3 .backup` plus a tar of uploads. A different volume so a `plan-data` recreate does not wipe every copy.

Same-volume `.backup` on `plan-data` (`/data/backups/`) is only a **SQLite corruption hedge**. It dies if `plan-data` is dropped. Two Docker volumes on one VPS also die together on a disk wipe. **Off-box copy is required** for VPS-rebuild recovery: weekly `docker cp` of `plan-backups`, or a Hostinger/Dokploy snapshot. **Dokploy named-volume retention and Hostinger snapshot behavior are unverified.** Same-volume `.backup` ≠ VPS-rebuild recovery.

If the API container is down, nginx still serves `/` and `/data/`. `/api/` is 502. The public county map keeps working.

### Operator: delete a user

No self-serve account deletion. Capture the user id **before** the `DELETE FROM users` row.

```sql
-- :email is the account to erase. One transaction; save :uid from SELECT before COMMIT.
BEGIN;
SELECT id FROM users WHERE email = :email COLLATE NOCASE;
DELETE FROM attachments WHERE plan_id IN (
  SELECT id FROM plans WHERE user_id = :uid);
DELETE FROM plans WHERE user_id = :uid;
DELETE FROM sessions WHERE user_id = :uid;
DELETE FROM webauthn_credentials WHERE user_id = :uid;
DELETE FROM otp_codes WHERE email = :email COLLATE NOCASE;
DELETE FROM auth_events WHERE key = 'email:' || lower(:email);
DELETE FROM users WHERE id = :uid;
COMMIT;
```

Live `auth_events` keys are exactly `email:${normalized}` (and unrelated `ip:…` counters). Do **not** `LIKE 'email:' || :email || '%'` — `a@b.c` would match `email:a@b.com`.

Then `rm -rf /data/uploads/{uid}` using the **selected** id. This branch has no upload writer. Design layout for PR 10 is `/data/uploads/{userId}/{id}`; **confirm `attachments.disk_path` is under that prefix** before running `rm` once uploads exist. Treat `plan-data` as sensitive (email, session hashes, uploaded deeds).

### 3. After it is live

Open `https://your-domain` on the phone. iOS GPS and “Add to Home Screen” need that HTTPS. Tap **Save county for offline**, then switch the basemap to **Streets / topo**.

Rebuild the app in Dokploy whenever you want a fresh parcel snapshot (county updates daily). Claimed plans live on `plan-data` and are not replaced by a web image rebuild.

### Local image check

Web-only (no API):

```bash
npm run docker:build
npm run docker:run    # http://localhost:8080
```

Full stack (Dokploy-shaped; still no host port 80 — use `docker compose run` / exec, or add a temporary port mapping yourself):

```bash
docker compose up --build
```

## Refresh the data

County parcels update daily. Re-run `npm run data` whenever you want a new snapshot, or redeploy the Docker image so the build fetches a new one.

## Legal

Assessor map, **not a survey**. Lines can be off by many feet. Do not use this to set a fence or decide a property dispute. Distances are approximate. NWI wetlands are inventory, not a delineation. FEMA NFHL is not a floodplain development permit. This app **does not file** a Building Location Permit.

Wetland **40 ft** overlay: advisory — **verify** current [BCRC 12-733](https://codelibrary.amlegal.com/codes/bonnercountyid/latest/bonnercounty_id/0-0-0-4080) / Title 12 with Planning (historical table used 40 ft; do not treat 40 ft as confirmed ordinance text without checking).

Fire-district sign-off: **verify on the county site** at implement time. A Fire District Sign Off packet is linked from the [BLP page](https://www.bonnercountyid.gov/building-location-permit); do not bake “districts paused” (or any pause/resume status) into the app as fact.

Bonner County: maps are for reference only and are not a substitute for a legal survey or official records. Do not set a fence from this app. Do not sell the county’s Field Maps package.

Personal / non-commercial use of the public parcel download is the intended path.
