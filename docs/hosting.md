# Hosting the simulator for colleagues

The viewer is a static website: the live feeds are fetched by the pipeline when the routes are built, not while
someone is using it. The one exception is **Live trains** on the map (below), which asks a train-running feed every
minute while the map is open. So hosting it "with live feeds" means two pieces:

- **GitHub Actions** (`.github/workflows/publish.yml`) rebuilds every route (18 GB, 44 US, 68 German) from the live feeds on the 17th of each
  month, or whenever you run it by hand, builds each route's Word + Excel evidence pack for the viewer's **Report**
  button, then publishes the result. Your API keys live only there, as GitHub secrets.
  GitHub's machines have open internet, so OpenStreetMap works and every route gets its exact track line.
- **Cloudflare** serves the site (a Workers static-assets site, configured in `wrangler.jsonc`; Cloudflare Pages now
  lives inside Workers, plus a small script, `worker/index.ts`, that answers `/api/live` for the live trains), and
  **Cloudflare Access** decides who can open it. Colleagues open the link,
  enter their work email and type the one-time code Cloudflare emails them. No company sign-in integration is needed.

Everything below is free: Cloudflare Access for up to 50 users, and a monthly rebuild (about 5 hours) fits
within GitHub's free Actions minutes for a private repository. Setup takes about 20 minutes. Cloudflare changes its
dashboard wording from time to time, so a label may differ slightly from what is written here.

> Do the steps in this order. The site must be locked (step 3) before the first real publish (step 5).

## 1. Create a Cloudflare account and note two values

1. Sign up at <https://dash.cloudflare.com/sign-up> (free plan). Open **Zero Trust** once, pick a team name and
   the **Free** plan (it may ask for a card; you are not charged for up to 50 users).
2. **Account ID:** in the dashboard, open **Workers & Pages**; the Account ID is in the right-hand column. Keep it
   for step 4.
3. **API token:** **Manage Account** → **Account API Tokens** → **Create Token** → **Custom token**.
   - Token name: `Train Link Simulator publish`
   - Permissions: **Account** → **Workers Scripts** → **Edit** (all the monthly publish needs), and **Account** →
     **Workers KV Storage** → **Edit** for the store phones send field tests to ("Field tests from a phone" below; a
     token without it still publishes, without the store)
   - Copy the token when it is shown; it is shown only once. Keep it for step 4 and do not paste it anywhere else.

## 2. Create the site with a placeholder to get its address

The address is `https://train-link-simulator.<your-workers-subdomain>.workers.dev`. The name comes from
`wrangler.jsonc`; your workers subdomain is shown under **Workers & Pages** (you choose it the first time).

1. **Workers & Pages** → **Create** → **Upload static files** (or **Start with Hello World** and replace it), and
   name it exactly `train-link-simulator`. A single `index.html` saying `Coming soon` is enough.
   Do **not** choose **Import a repository** / connect GitHub here: Cloudflare would then publish its own copy on
   every push, straight from the repository, which has no route data (that is built by the workflow) and sits
   outside the Access rule.
2. Note the address Cloudflare shows for it.

## 3. Lock the site to your colleagues (Cloudflare Access)

1. In the dashboard sidebar open **Zero Trust**. The first time, pick a team name (anything, e.g. `yourname-tools`)
   and the **Free** plan. It may ask for a card even on the free plan; you are not charged for up to 50 users.
2. **Access** → **Applications** → **Add an application** → **Self-hosted**.
3. Application name: `Train Link Simulator`. Session duration: `1 month` is friendly (colleagues re-enter a code
   once a month), or keep the default 24 hours.
4. Application domain: the site address from step 2 without `https://`, e.g.
   `train-link-simulator.yourname.workers.dev`. (`wrangler.jsonc` switches off Cloudflare's per-version preview
   addresses, so this one address is the only way in.)
5. Add a policy:
   - Name: `Colleagues`, Action: **Allow**
   - Include → **Emails ending in** → `@yourcompany.com` (everyone at work), or **Emails** → list specific people
6. Login methods: keep **One-time PIN** switched on. Save.
7. Check it: open the site address in a private browser window. You should get a Cloudflare page asking for your
   email, not the "Coming soon" page.

## 4. Add the four secrets to GitHub

In the GitHub repository: **Settings** → **Secrets and variables** → **Actions** → **New repository secret**, four times:

| Name | Value |
|---|---|
| `OFCOM_API_KEY` | from your `.env` |
| `OPENCELLID_TOKEN` | from your `.env` |
| `CLOUDFLARE_API_TOKEN` | the token from step 1 (Workers Scripts → Edit) |
| `CLOUDFLARE_ACCOUNT_ID` | the Account ID from step 1 |
| `NETWORK_RAIL_USERNAME`, `NETWORK_RAIL_PASSWORD` | optional: your Network Rail Open Data login (publicdatafeeds.networkrail.co.uk). GB routes then follow a real weekday train from the SCHEDULE feed |
| `RTT_TOKEN` | optional: a Realtime Trains API token, for live GB trains on the map (see **Live trains** below) |

Secrets are write-only: nobody, including you, can read them back from GitHub, and they never reach the site.

## 5. Publish

1. Make sure the change adding `.github/workflows/publish.yml` is merged into `main`.
2. **Actions** tab → **publish** → **Run workflow** → branch `main` → **Run workflow**.
3. Wait for it to finish (about 5 hours; mostly Ofcom API calls). Open the run: its summary lists the feeds
   each route used. A route with a stand-in track line, terrain or cell sites is still published and retried next
   run; one whose coverage is not live stops the publish (see the quota note below).
4. Open the site address, sign in with your email and code, and share the address with your colleagues.

## Live trains on the map

The **Live trains** panel (the train icon on the left) shows the trains running on the route now, each with the
connection the simulation predicts where it is; picking one moves the simulation to it and keeps it there.

| Country | Feed | Key |
|---|---|---|
| United States | Amtraker (`api-v3.amtraker.com`), an unofficial feed of Amtrak, VIA Rail and Brightline train data: a GPS fix every few minutes | none: the browser asks it directly |
| Great Britain | Realtime Trains (`data.rtt.io`), from Network Rail data: times at each station, so a train's position is worked out between its last station and its next | `RTT_TOKEN` |
| Germany | not connected yet (Deutsche Bahn's Timetables API needs DB API Marketplace keys) | |

For GB:

1. Sign up at **api-portal.rtt.io** (it needs a Realtime Trains account) and create a token. The free token covers
   the station boards this uses. Realtime Trains' terms say the token must never be put in a page; it lives only in
   the site's Worker, which asks Realtime Trains on the page's behalf. Read their terms on commercial use.
2. Add it to GitHub as the repository secret `RTT_TOKEN` (step 4). Each publish hands it to the site's Worker as a
   Cloudflare secret. To use it before the next publish, add it in Cloudflare instead: **Workers & Pages** →
   `train-link-simulator` → **Settings** → **Variables and Secrets** → **Add** → type **Secret**, name `RTT_TOKEN`.

The Worker asks up to 12 stations along the route (one call each), caches the answer for a minute, and runs only for
`/api/*`, so the rest of the site is served as plain files. While someone follows a GB train it also asks for that one
service once a minute (`/api/live?country=GB&service=…`, Realtime Trains' `/gb-nr/service`), so the train's full list of
stops feeds its "next 20 minutes" forecast and its next stops. It sits behind the same Access rule as the site. Locally,
`npm run dev` answers `/api/live` too; set `RTT_TOKEN` in your shell for GB trains.

## Field tests from a phone

`/field.html` measures the connection on a train from a phone (docs/validation.md, "Field tests from a phone"). Its two
files, `field/blob.bin` (16 MB, made at build time) and `field/ping.txt`, are plain static files, so tests cost the
Worker nothing; Cloudflare serves them from its nearest location. They sit behind the same Access rule: if a phone's
sign-in runs out mid-run, the page says so and records those tests as no result, not as outages. The packaged zip
(`tcs package`) leaves the 16 MB file out.

The Worker answers four more routes for it (`web/src/field/server.ts`):

- `GET /api/field/info`: which network the request came through (the AS number and name Cloudflare sees; never the
  address), so the page can say "Connected through EE" and flag tests that went through another network or the
  train's Wi-Fi.
- `POST /api/field/runs` and `POST /api/field/files`: a finished run, and a CSV log from an Android app, sent to the
  simulator. They go into a Workers KV namespace, `train-link-simulator-field`, bound to the Worker as `FIELD`. The
  publish workflow makes it and binds it (`tcs/field_store.py`) when the API token has **Workers KV Storage → Edit**
  (step 1); without that it warns, publishes without it, and the page says sending isn't set up. The free plan's
  KV allowance (1 GB, 1,000 writes a day) is far more than runs need: one write a run or log.
- `GET /api/field/points?country=GB`: the tests sent for one country, back to the viewer, as compact rows (time,
  position to 5 decimals, position accuracy, network, what measured, Mbps, latency, the route the phone named) for the
  Statistics view's Field tests section and the map's Field tests layer (`web/src/field/points.ts`). It reads the
  newest 400 runs (one KV read each; the free plan allows 100,000 a day) and leaves out the AS number, the phone's
  note and the run's id. Without the store it answers 503 and the section says field tests aren't set up.

**Training on what is sent** (`.github/workflows/train-field.yml`, Mondays 04:41 UTC, or by hand from the Actions
tab): collects everything in the store, leaves out tests that can't train the model (no position or a rough one,
the phone on Wi-Fi, a connection through another network or the train's Wi-Fi, runs with under 10 usable tests),
runs `tcs train` for each country, and opens a pull request, `field-training`, with the calibration it adopted.
Merge it, then publish, to rebuild the routes with it. It needs:

- the same `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets, with the KV permission;
- each route's model data, which the publish workflow keeps as artifacts: `route-data` (GB, 35 days) and
  `route-data-<route>` (US and German routes, 90 days from their last build). A route with none is skipped;
- **Settings → Actions → General → Allow GitHub Actions to create and approve pull requests** to open the pull request
  itself. Without it the workflow pushes the `field-training` branch and its summary links to open one by hand.
  Pull requests opened by the workflow don't start the `checks` workflow (GitHub doesn't, for its own token): run it
  from the Actions tab on `field-training` before merging.

The repository is public, so the runs and logs never come to it: they stay in the store and on the training run's
disk. The pull request and the run's summary give counts and fitted numbers only. The calibration file it changes
names the routes and the period the tests span, as every calibration file does.

## Running it from then on

- It rebuilds and republishes automatically on the 17th of each month, just after the Ofcom call quota resets. To
  refresh sooner, run the workflow by hand, but see the quota note below.
- **Report downloads:** each publish builds the evidence pack (Word report + Excel appendix) for every route in the
  baseline and EDGE Rail + Fleet Connect scenarios; colleagues download them from the viewer's **Report** button.
  They add about 66 MB to the site and a few minutes to the run. A pack that fails to build does not stop the
  publish: the run shows a warning and that route's Report menu says it has no pack.
- **Rebuilding only some routes:** in **Run workflow**, enter their ids in **routes** (comma-separated, e.g.
  `tpe_man_ncl`). That run does not publish, because it holds only those routes and publishing would drop the others.
  It uploads their bundles and evidence packs as the run's `route-bundles` artifact. Unzip it into
  `web/public/data/` next to the other routes, then build and deploy from there (`npm run build`, `npx wrangler deploy`).
- **Adding or removing people:** edit the `Colleagues` policy in Zero Trust → Access → Applications. No rebuild needed.
- **If a run fails:** nothing is published and the previous version stays live. Open the failed run and use
  **Re-run failed jobs**. Downloads and Ofcom answers from the past week are reused, so a re-run is cheaper.
- **A "Workers Builds" check on pull requests** means the repository has been connected to Cloudflare's own Git
  builds. Delete that extra Worker in **Workers & Pages** (the publish workflow is the only thing that should deploy),
  and optionally uninstall the Cloudflare app under GitHub **Settings** → **Applications**.
- **Ofcom quota:** a full rebuild makes about 18,000 Ofcom API calls (one per postcode near the track), and the
  API key has a call quota per period; the Ofcom API answers "Out of call volume quota" once it is used up. So rebuild
  at most once per quota period. The workflow checks the quota with one call before starting, and it will not publish
  if less than 90 % of any route's coverage is live Ofcom data (the quota can run out part-way through a route), so an
  exhausted quota never replaces good data on the site. What a failed run downloaded is kept for a re-run.
- **Company policy:** this puts work material on outside services, behind a login. If that is not allowed where you
  work, use the offline zip instead (`tcs package`, see the README).
