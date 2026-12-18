# Real data feeds — how each one is integrated and what it buys

The pipeline is a chain of adapters. Every adapter writes a canonical table, records provenance, and has a
fallback, so the app always runs; accuracy is a function of how many adapters are live. The provenance badge in
the app bar and the **Sources** tab show exactly which inputs produced the bundle you are looking at.

| Layer | Source (keyless?) | Adapter | Fallback | Confidence band |
|---|---|---|---|---|
| Route centreline, stations, tunnels/cuttings/bridges, line speed | OpenStreetMap via Overpass (yes) | `tcs/sources/osm_route.py` | synthetic spline | — |
| Terrain + sky visibility | Copernicus DEM GLO-30 COGs on AWS (yes); OS Terrain 50 (OS Data Hub, free) | `tcs/sources/terrain.py` | procedural terrain | — |
| Cuttings, trees, bridges near the track (GB) | Open 1–2 m LiDAR: Environment Agency (England), Welsh Government (Wales), Scottish Remote Sensing Portal (Scotland) (all yes, OGL) | `tcs/sources/lidar.py` | the 30 m terrain model | — |
| Corridor postcodes / urban density | OS Code-Point Open (yes) | `ofcom_coverage.corridor_postcodes` | station proximity | — |
| Cellular coverage prior | Ofcom Mobile Checker UPRN Coverage API (key, postcode → UPRN rows); Connected Nations open data (yes) | `tcs/sources/ofcom_coverage.py` | synthetic prior | 0.55 / 0.65 with cells |
| Cell sites / handovers | OpenCellID bulk MCC download (token); 4G mast positions fitted to Network Rail Global View logs (`config/masts.csv`) | `tcs/sources/opencellid.py`, `tcs/masts.py` | synthetic sites | + cells → 0.65 |
| Measured RF (calibration + validation) | Network Rail Yellow Train LTE logs and Global View 4G/5G logs (Rail Data Marketplace), Ofcom drive-test CSVs, Ofcom Connectivity on Trains study annexes, Network Survey, modem logs | `tcs/sources/measurements.py`, `tcs/model/calibration.py`, `tcs/validate/metrics.py` | none | 0.70–0.92 |
| Satcom | Stage 1: geometry only. Stage 2: Starlink terminal telemetry (`starlink-grpc-tools` export) + train GPS | `tcs/sources/starlink.py` | predictive only | 0.35 → 0.85 |
| Timetable | Network Rail Open Data SCHEDULE (daily full extract, JSON) with CORPUS (free account, GB); GTFS (US); YAML calling pattern | `tcs/sources/nr_schedule.py`, `tcs/sources/gtfs_feed.py` | YAML | — |

## 1. Route geometry — OpenStreetMap

`fetch_route()` asks Overpass for every `railway=rail` way inside an 8 km corridor around the ordered station
chain (stations are resolved by `ref:crs`), builds a graph in the local metric CRS, and routes the shortest path
station-to-station. Parallel tracks and yards are penalised so the main running line wins. Each graph edge keeps
its tags, so every 50 m sample carries `in_tunnel`, `osm_cutting`, `osm_embankment`, `on_bridge` and
`line_maxspeed_kph`. On the ECML this produced 636 km with station distances within ~1 % of the published mileages
and picked up every tunnel (Gasworks/Copenhagen, Hadley Wood, Potters Bar, Welwyn, Stoke, Peascliffe, Calton).

Overpass needs a real `User-Agent` (anonymous clients get HTTP 406). Set `OVERPASS_URL` to a mirror if the public
instance is busy. Responses are cached under `data/raw/<route>/osm_*`.

For infrastructure-manager geometry (Network Rail ELR/track centreline, GTFS shapes, GPX from a cab ride), set
`route.geometry.source: file` and point `file:` at any GeoJSON/GPX/GeoPackage/GeoParquet; the rest is unchanged.

## 2. Terrain and sky visibility — Copernicus DEM (or OS Terrain 50)

`CopernicusDEM.prepare()` reads only the DEM windows the corridor needs (HTTP range requests against the public
COGs; ~40 MB for the ECML, cached as `.npz`). `sky_visibility()` casts 16 rays to 3 km per sample, takes the
terrain horizon per azimuth, and converts it to the **solid-angle fraction of the usable dome** above the
terminal's minimum elevation (20° for the Starlink Performance terminal). Tunnels force 0; station canopies and
cutting depth (DEM minus the smoothed railhead profile, boosted where OSM tags a cutting) subtract from it.

Alternative for GB: OS Terrain 50 (`terrain.source: os_terrain50`, drop the tiles in
`data/raw/<route>/os_terrain50/`). In GB the near field comes from LiDAR instead (next section); the terrain model
then supplies only the horizon beyond 60 m.

### 2a. Cuttings, trees and bridges — open LiDAR (GB)

A 30 m terrain model cannot resolve a cutting wall 10 m from the track, and it has no trees or buildings in it.
The open LiDAR surveys can: `tcs/sources/lidar.py` reads a bare-earth model (DTM) and a first-return surface model
(DSM, which includes trees, buildings and bridges) at 2 m in a 60 m corridor either side of every sample, and
`pipeline/obstruction.py` uses them wherever they cover the track:

| Survey | Access | Coverage on our routes |
|---|---|---|
| Environment Agency National LiDAR Programme composite, DTM and first-return DSM, 1 m (England) | WCS 2.0.1, read at 2 m (`SCALEFACTOR=0.5`); the service answers zeros outside England, which are treated as no data | essentially all of England |
| Welsh Government LiDAR 2020–23, DTM and DSM, 1 m (Wales) | WFS tile catalogue (`geonode:welsh_government_lidar_tile_catalogue_2020_2023`) → 1 km GeoTIFF tiles | all of Wales |
| Scottish Public Sector LiDAR phases 1–6 and the national programme, 0.5–1 m (Scotland) | public S3 bucket `srsp-open-data` (`lidar/<phase>/<dtm\|dsm>/27700/gridded/`), Cloud-Optimised GeoTIFFs read by window | the central belt and the cities; gaps in the Highlands (e.g. Drumochter) |

All three are Open Government Licence v3 and in British National Grid, so they line up with GB route samples
without reprojection. Sources are tried newest first and only fill cells still missing, so a sample at a border is a
mosaic of both sides. Per sample the features are:

- **rail level**: the median bare-earth height on the centreline (the deck height from the surface model where OSM
  tags a bridge, or where the whole ±24 m centreline stands more than 5.5 m above the ground, an untagged viaduct);
- **cutting walls and embankment falls**, left and right: how far the ground 4–40 m to each side rises above or
  falls below the rail; the cutting depth is the mean of the two walls (one side when the other has no data);
- **bridges over the line**: the share of the ±24 m centreline where the surface is more than 5.5 m above the rail,
  which roofs that share of the sky;
- **near skyline**: 16 rays from the antenna (4 m above the rail) out to 60 m over the median-filtered surface
  model, so trees, buildings and cutting walls set the horizon; the terrain model takes over beyond 60 m.

A sample whose rail level jumps more than 3 m from its neighbours (a misplaced centreline, a gap in the survey) and
is not on a bridge falls back to the terrain model. Features are cached per route geometry under
`data/raw/<route>/lidar/`, and tile listings under `data/raw/shared/lidar_index/`; a route takes one to five minutes
the first time. `terrain.lidar.enabled: false` in `config/route.yaml` turns it off; routes outside GB never use it.
A stretch the services refuse uses the terrain model in that build and is not cached, so the next build asks again.
Busy services get one slower second pass. When nearly a whole route was refused, there is no second pass, and after
40 refusals in a row the England service is left alone for 15 minutes. One build shares that pause across all its
routes, so an outage costs a publish minutes, not hours.

## 3. Cellular coverage prior — Ofcom

Ofcom's checker is built from operator predictions on a 50 m grid; the API exposes it per **postcode → UPRN**
(*Ofcom Mobile Checker UPRN Coverage API*, `GET …/mobilechecker/UPRN/{PostCode}`, June 2025 methodology). The
adapter therefore:

1. takes one nearest Code-Point Open postcode per 50 m sample (within 400 m; ~2,000 unique on the ECML),
2. queries the API once per postcode (responses cached 90 days; the Basic product allows 100 calls/min and
   50,000/month, so a full ECML run is a couple of minutes and well inside the quota),
3. reads `Mc_EE / Mc_TH / Mc_O2 / Mc_VO` from every UPRN row — one **blended 4G+5G** level per operator on the new
   scale (0 poor/none · 1 variable outdoor · 2 good outdoor · 3 variable in-home, good outdoor · 4 good in-home and
   outdoor) — aggregates the UPRNs of the postcode (median by default, `ofcom_uprn_aggregate`) and keeps the spread
   as an uncertainty signal, then maps the level to a score with `ofcom_level_to_score` (a rooftop antenna is an
   outdoor user, so level 2 already scores "good"),
4. never converts a level into a fake RSRP: the score is a prior; RSRP is flagged `synthetic_rsrp` until calibrated.
   Because the level blends 4G and 5G, the throughput prior uses each operator's `capacity_prior_mbps.blend`.

Getting the key: Ofcom API portal → **Products** → *Mobile Coverage UPRN (Basic)* → Subscribe → once approved,
**Profile → Subscriptions → Show primary key** → `.env` as `OFCOM_API_KEY`. `tcs probe-ofcom N1C4TB` prints one raw
payload. The 2G product is not used. Without a key the adapter tries the Connected Nations postcode open data
(`connected_nations.url` — update it to the current year's download; the file is the “mobile postcode” CSV with
`4G_prem_out_<op>` / `5G_…` columns) and finally falls back to the synthetic prior, clearly flagged.

## 4. Cell sites and handovers — OpenCellID

With `OPENCELLID_TOKEN` the adapter downloads the bulk CSV for each MCC in `networks.yaml` (234/235 for the UK),
filters it in DuckDB to the corridor bounding box, then to ±3 km of the line, and maps MNC → operator. Per sample
and operator the five nearest cells within 12 km become **candidates**; the serving cell is chosen sequentially
with hysteresis (switch when a candidate is < 78 % of the serving distance, or the serving cell is > 9 km away), and
each switch emits a handover window (6 samples ≈ 300 m) with a latency spike, packet loss and a capacity factor.

Caveats the app repeats in the UI: cells are logical (several per physical mast), community-contributed, and a
missing cell never means no service. `getInArea` is wrapped for small refreshes only.

The national bulk file is downloaded once into `data/raw/shared/opencellid_bulk/` and shared by every route
(OpenCellID allows two downloads of each file per day; a rate-limit response is detected and the route falls back to
synthetic sites rather than failing). Code-Point Open and OS Terrain 50 are shared the same way.

### 4a. Mast positions fitted to scanner logs (`tcs locate-masts`)

OpenCellID's positions are averages of where phones heard each cell, so they lean towards roads and railways: for a
typical mast the train's strongest reading is about 1 km from where OpenCellID puts it, and some masts it places
15–30 km away read as strongly as ones 2 km away. Distance to the serving mast was therefore too rough to fit on.

Network Rail's Global View 4G logs name the cell behind every reading (its E-UTRAN cell identity; the mast, or
eNodeB, is that number without its last 8 bits), and each mast is seen on many trips. `tcs locate-masts <Global View
4G file>` places every mast seen at 20 or more 50 m squares on 2 or more trips: the position, path-loss exponent and
one level per cell that best explain how its signal rises and falls along the track (`tcs/masts.py`). Readings along
one line cannot tell left of the track from right; a mast seen from two lines, or where the line curves, is placed
on both axes (`side_clear`, 7 % of masts). The 2026 logs (16 March – 2 May) place 10,952 masts (EE 2,687, O2 3,019,
Three 2,780, Vodafone 2,466); the median mast stands about 320 m from the track.

`config/masts.csv` holds the positions and fit figures only, no readings (the Rail Data Marketplace licence allows
derived results). Building a route, each placed mast in the corridor stands in for OpenCellID's cells of the same mast
(network and eNodeB) at its fitted position; masts the logs never placed keep OpenCellID's cells. The route's
`meta.json` records how many placed masts it has and the share of the route they serve (`fitted_masts`), shown in the
Sources tab, the evidence pack and the publish summary. Set `fitted_masts.file: null` in `config/networks.yaml` to use
OpenCellID's positions only. Placing masts needs scipy (`pip install -e ".[fit]"`); building routes only reads the file.

How well the fitted positions predict later trips, and what they changed in the calibration: docs/validation.md.
Terrain between mast and train (diffraction over a 90 m elevation model) was tested too and added nothing measurable,
with either set of positions; the terrain that matters is next to the track (cuttings, from LiDAR).

## 5. Measured data — calibration and validation

**Measured corrections** (`tcs correct-routes --four-g <Global View 4G> --older <Yellow Train>`): the calibrated model's
errors at every measured route point, smoothed along the track, are written to `config/route_corrections.parquet`
(route, network, position and dB only; the Rail Data Marketplace licence allows derived results). The next build of each
route matches them to its samples (within 60 m, on OSM or file geometry only) and adds them to the prediction; the
Sources tab, the evidence pack and each sample's inspector show where and by how much. They are fitted against the
calibration of the time: re-run `tcs correct-routes` after `tcs calibrate-national` and `tcs learn-adjustment`.
`cellular.measured_corrections: null` in `config/simulation.yaml` turns them off.

**Learned adjustment** (`tcs learn-adjustment --four-g <Global View 4G> --older <Yellow Train>`, needs
`pip install -e ".[fit]"`): trees fitted to the same errors, from what is known at every route point, written to
`config/learned_adjustment.parquet` (split features, thresholds and leaf values; no measurements). Every GB build applies
them, measured or not (docs/model.md). The order is `tcs calibrate-national`, `tcs learn-adjustment`, `tcs correct-routes`,
then `tcs check-national`. `cellular.learned_adjustment: null` turns it off.

`tcs calibrate <csv> --preset network_survey|ofcom_drive|modem_log` attaches each measurement to its nearest
sample (≤ 250 m) and fits, per operator:

- an additive **bias** in score space against the model's nominal score→RSRP map,
- a score→RSRP linear map (so exported RSRP stops being synthetic),
- residual spread (drives confidence bands) and per-10 km section biases.

`tcs run` then applies `data/interim/<route>/calibration.json`, raises confidence to the calibrated band, and
`tcs validate <csv>` reports MAE/RMSE, class accuracy, outage precision/recall and availability error **by route
section**. The Ofcom Connectivity on Trains study annexes load through the `ofcom_train_segments` preset as
segment-level pass rates for the same comparison at the segment scale.

`tcs calibrate-national <file> --preset yellow_train` fits each network's bias (keeping the model's dB scale, and
without per-section terms) to a measurement set covering every route, plus the cutting and tunnel terms, and writes `config/calibration.yaml`, which
routes without their own calibration use (docs/validation.md). The Yellow Train file is Network Rail's measurement
trains' LTE scanner logs: every carrier of every network each second, 2018–19; `cal_rsrp` (corrected for the
measurement antenna) is used and the strongest carrier per network per second kept. The measurements stay outside
the repository; only fitted parameters and accuracy figures are committed.

Highest-value source: logs from the actual rolling stock (Network Survey on a handset, or the onboard router's
per-SIM RSRP/RSRQ/SINR + throughput + GPS). They include the antenna installation and the real RF environment, so
they calibrate the rooftop-vs-handset vehicle profiles directly.

## 6. Satcom — Starlink

There is no public route-level Starlink RF telemetry, so Stage 1 is geometry: sky visibility × terminal type ×
speed × weather scenario → availability, capacity and latency priors, with reason codes
(`TUNNEL`, `STATION_CANOPY`, `DEEP_CUTTING`, `URBAN_OBSTRUCTION`, `TEMPORARY_HANDOVER`, `WEATHER_PENALTY`).
Confidence is capped at 0.35, except tunnels (deterministic, 0.90).

Stage 2 ingests the terminal's own history (`starlink-grpc-tools` `dish_history` CSV: obstruction fraction,
downlink throughput, PoP ping latency and drop rate), joins it to the train GPS log by time, and blends the
empirical per-sample distributions into the priors (`starlink.load_telemetry / join_gps / blend_with_priors`).
An optional orbital layer from CelesTrak TLEs is visualisation only and never claims which satellite serves.

## 7. Timetable

`route.yaml` carries the calling pattern; the movement model stretches physics-based run times to match it.

GB routes set `timetable.source: network_rail` and follow a real train from Network Rail Open Data
(`tcs/sources/nr_schedule.py`; free account, `NETWORK_RAIL_USERNAME` / `NETWORK_RAIL_PASSWORD`). The daily SCHEDULE full
extract (CIF_ALL_FULL_DAILY, JSON, ~135 MB gzipped) is downloaded once a day and shared by every route; TIPLOCs map to
station codes from its own TIPLOC records and CORPUS. The train is the first passenger service of the route's operator
(`timetable.network_rail.toc`, ATOC code or a list) to leave the origin at or after `departure` and call later at the
destination, as timetabled for the coming Wednesday, with short-term cancellations and overlays applied; `train` (a
headcode or UID) pins one. Its public calls replace `calls`, route stations it doesn't call at become passing points,
and meta.json records it (`timetable`). Without the account, or offline, the route file's `calls` are used. US routes
use the operator's GTFS feed (section 8).

## 8. United States (`config/countries/US`)

Routes with `country: US` swap four feeds; everything else (OpenCellID, Copernicus, Starlink, the models) is shared.

- **Stations: NTAD Amtrak Stations** (US DOT Bureau of Transportation Statistics, public domain), queried by Amtrak code
  through its ArcGIS service (`tcs/sources/ntad_amtrak.py`, cached 90 days). The track is still routed through OSM.
- **Track fallback: NTAD Amtrak Routes**, one generalised polyline per named service. Used only when Overpass fails; it
  has no tunnel, cutting or speed tags, so the route file's `tunnels` (portal positions) mark the tunnels, and the
  viewer shows the geometry as partly live.
- **Coverage prior: FCC National Broadband Map** (`tcs/sources/fcc_bdc.py`), the US counterpart of Ofcom: each
  operator's filed 4G LTE and 5G-NR coverage per state, outdoor stationary and in-vehicle. Needs a free
  broadbandmap.fcc.gov account: `FCC_BDC_USERNAME` (login email) and `FCC_BDC_TOKEN` (Manage API Access). Each file is
  clipped to the corridor once and only the clip kept; the route file's `fcc_states` names the states to fetch.
  In-vehicle coverage scores highest, stationary-only lower (`fcc_bdc.scores` in `networks.yaml`). `tcs probe-fcc`
  shows what the API lists. Confidence 0.55, as Ofcom's.
- **Fallback prior: OpenCellID site distance** (`tcs/sources/cell_prior.py`), for networks without FCC filings or
  when the FCC account is not set. Each network's prior is read from the
  distance to its nearest OpenCellID site (knots in `networks.yaml` `site_prior`), with small lifts for nearby 5G
  sites and dense sites. Confidence is held at 0.40. A network with no site in the corridor gets no record, never a
  guess. Without `OPENCELLID_TOKEN` the prior and the sites both fall back to the synthetic stand-ins.
- **Networks:** AT&T, Verizon and T-Mobile (UScellular's network included under T-Mobile), each with the PLMNs it uses
  across MCCs 310-316. The OpenCellID bulk files for those MCCs are downloaded once and shared by every US route.

## 9. Germany (`config/countries/DE`)

Routes with `country: DE` run on Telekom, Vodafone and O2 (OpenCellID by their German network codes, MCC 262).

- **Coverage prior: Bundesnetzagentur Mobilfunk-Monitoring** (`tcs/sources/bnetza_coverage.py`): each network's own
  2G, 4G and 5G coverage per 100 m cell, read from the public map's tiles, sets the band the OpenCellID site-distance
  estimate may move in. Confidence 0.55 (0.40 for the site estimate alone).
- **Timetable: gtfs.de's long-distance feed** (DELFI e.V.'s national timetable, CC BY 4.0), read by
  `scripts/db_routes.py`, which writes one route file per DB Fernverkehr line from one real weekday train. On a
  long non-stop leg where the line runs far off the straight line between its stations, the stations the fastest
  train stopping on that leg calls at are added as passed (`stop: false`), so the OpenStreetMap track search follows
  the real line instead of drawing that leg straight.
- **Track: OpenStreetMap via Overpass** (`tcs/sources/osm_route.py`): the railway within 8 km of the station chain,
  routed station to station. Answers for a whole long route often come back with stretches missing (on 16 Dec 2026
  the network round Kassel, Ingolstadt and Bremen came back in pieces), and some lines run further off the straight
  line than any band round the whole route (Hamburg – Neumünster via Elmshorn, 23 km; Lorraine TGV – Paris, 31 km).
  So each leg left without a rail path is asked for again on its own, in an ellipse between its stations as wide each
  side as half the leg (20–45 km; then once more at 0.8 of it, up to 60 km), crossovers, spurs and sidings included at
  a penalty, from another server than the one that answered first; a server that sends a broken answer is passed over
  like a busy one. A station whose nearby track is a short piece joined to nothing else is also joined to the nearest
  running line within 1 km. The build log names, for a leg still drawn straight, how far each station is from track
  and how much track that is joined to.
- **Trains abroad:** the German feed stops many international trains at the first station abroad. The neighbours'
  open timetables carry them on where they list the same train at the same two stations at the same times: the
  Netherlands (OVapi's GTFS from NDOV, CC0: NS International's trains), Switzerland (opentransportdata.swiss GTFS,
  under its open data terms) and France (SNCF Voyageurs' GTFS, ODbL). No current open timetable of that kind was
  found for Austria (ÖBB's GTFS stops at the 2026 timetable year), Denmark, Poland or the Czech Republic, so trains
  end where the German feed ends them there.
- **Germany's outline: BKG VG250** (© BKG (2026), dl-de/by-2-0), `config/countries/DE/boundary.geojson`: samples
  outside it are abroad. There the networks are shown roaming on the local masts (the neighbours' OpenCellID files,
  under `roaming` in `networks.yaml`), confidence 0.30.
- **France: ARCEP, "Mon réseau mobile"** (Mon réseau mobile © Arcep, Licence Ouverte / Etalab 2.0): the four French
  networks' theoretical 4G data coverage maps (Orange, SFR, Bouygues Telecom, Free Mobile), by level (très bonne
  couverture, bonne couverture, couverture limitée), from https://data.arcep.fr/mobile/couvertures_theoriques/. The
  newest edition with all four maps is rasterised onto one 50 m grid in Lambert-93 (`tcs/sources/arcep_coverage.py`;
  `data/raw/shared/arcep/fr_4g_<edition>.tif`, four bands, 0 none to 3 very good). Along a route, samples on French
  coverage (and gaps of up to 15 km between them) are in France; each German network there takes the best level
  among its French partners (`partners` under `arcep` in `networks.yaml`; all four while no roaming agreements are
  listed), and the local-mast estimate is kept within that level's band (`bands`), confidence 0.45. The bands are
  not yet calibrated. ARCEP publishes no 5G coverage maps, so the 5G level is left unknown there. ARCEP also
  publishes its own drive and rail measurements (`mesures_qualite_arcep`), not used yet: a candidate for checking
  the French part against measurement.
- **Tunnels: BKG DLM250** (dl-de/by-2-0) for Frankfurt–Köln's tunnel portals.

## Licences and attribution

OSM (ODbL), Copernicus DEM (free, attribution), OS OpenData (OGL), Environment Agency, Welsh Government and Scottish public sector LiDAR (OGL), Ofcom data (OGL/terms of the API portal),
OpenCellID (CC BY-SA 4.0 — ShareAlike applies to redistributed derivatives), CARTO basemaps and AWS Terrain
Tiles (attribution); for Germany, the Bundesnetzagentur's Mobilfunk-Monitoring, BKG VG250 and DLM250 (dl-de/by-2-0),
DELFI's timetable via gtfs.de (CC BY 4.0), and for trains abroad OVapi (CC0), opentransportdata.swiss (its terms) and
SNCF Voyageurs (ODbL), and in France ARCEP's coverage maps (Mon réseau mobile © Arcep, Licence Ouverte / Etalab 2.0). All are recorded in `data/raw/<route>/*/provenance.json` and surfaced in the app.

Live trains on the map (the viewer, not the pipeline) come from Amtraker (unofficial, from Amtrak, VIA Rail and
Brightline data; no key) and Realtime Trains (from Network Rail data; its API terms, token kept on the server). The
panel names its source under the list.
