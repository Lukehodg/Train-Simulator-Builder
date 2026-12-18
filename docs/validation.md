# Validation

```
tcs calibrate data/raw/measurements/drive.csv --preset ofcom_drive      # fits bias, score→RSRP, residuals
tcs run                                                                  # applies calibration.json
tcs validate data/raw/measurements/drive.csv --preset ofcom_drive --section-km 10
```

Both commands take `--route <route_id>` (default: `config/route.yaml`). `calibrate` always fits against the
uncalibrated model, so re-running it on the same measurements reproduces the same `calibration.json`.

Metrics reported per operator and 10 km section (`data/processed/<route>/validation_by_section.csv`):

| metric | definition |
|---|---|
| `rsrp_mae`, `rsrp_rmse` | predicted vs observed RSRP (dBm) |
| `class_acc` | agreement of 4-class (strong/usable/poor/outage) labels |
| `outage_precision`, `outage_recall` | predicted outage samples vs observed RSRP < −110 dBm |
| `avail_err_pp` | predicted availability minus observed (percentage points) |
| handover position error | `validate.metrics.handover_position_error` — metres from each observed serving-cell change to the nearest predicted handover |

Inputs accepted through `sources/measurements.py` presets: Ofcom drive tests, Ofcom train-study segment annexes
(segment pass rates), Network Survey exports, modem/router logs, throughput/latency tests. Column names are guessed
by preset and can be overridden with an explicit mapping.

Report validation by section, never as one global score.

## Training on your own measurements (`tcs train`)

```
tcs train drive_log.csv --country DE --device handset            # every built route in Germany
tcs train a.csv b.parquet --routes tpe_lds_man --device rooftop --dry-run
```

Trains the simulator on any measurement file that has a position and, per network, signal (RSRP), throughput (Mbps)
or both, from any country. Columns are found by name, in English or German (`lat` / `Breitengrad`, `operator` /
`Netzbetreiber`, `download` / `Datenrate`), with separate date and time columns joined and kbit/s or Gbit/s taken
from the column's name. A network is matched by name, or by MCC/MNC where no name matches. Yellow Train and
Global View logs are recognised from their headers. Where a guess is wrong, `--columns my_columns.yaml` names the
columns:

```yaml
timestamp: Zeitstempel
latitude: GPS_Lat
longitude: GPS_Lon
provider: SIM
rsrp_dbm: LTE_RSRP
throughput_mbps: DL_Rate
throughput_unit: kbps
```

`--device` says what took the measurements, because a phone inside the carriage sees about 18 dB less than a roof
antenna. It takes `handset`, `rooftop`, `edge_rail` or any vehicle profile. Training uses the measurements within
50 m of the track on built routes with OSM or file geometry:

1. **Hold some data back.** If the file's dates span two or more days, the later days (about the last 40 % of the
   measurements) are kept for the test; `--split <date>` sets the day. Otherwise every third 5 km of track is kept
   back (`--split blocks`). The steps below do not see this part until the test.
2. **Signal, from RSRP.** Fit each network's offset. With 2,000+ points, also fit the rail terms (cuttings, tunnel
   portals) as `calibrate-national` does. A signal calibration the country already has is kept unless you pass
   `--replace-signal`.
3. **Throughput, from Mbps.** Fit the throughput curve's exponent (how fast speed falls with signal) and each
   network's capacity at full signal. Capacity is fitted per radio where there are 30+ points, otherwise as one
   factor per network (20+ points). The fit uses median ratios, so a few dead spots or speed-test peaks don't pull it.
4. **Test.** Score both fits on the held-out part against the model as it stands. Each is adopted only if it
   predicts the held-out measurements better.

The result goes into the country's calibration file:

- `config/countries/<CC>/calibration.yaml`
- for GB, `config/calibration.yaml`, merged with what `calibrate-national` put there

It holds the parameters, the provenance and the accuracy figures, never the measurements. Every route in the country
uses it from its next build (`tcs run --route <id>`), and reports and the viewer show it.

A test log for Frankfurt–Köln was made from the model with three known faults:

| Fault built in | Recovered |
|---|---|
| O2 signal 4 dB weak | Offset within 0.1 dB |
| Vodafone at 0.6× capacity | Capacities within 2 % |
| Steeper throughput curve | Exact |

`tests/test_train.py` runs the same check on the offline route.

### Field tests from a phone (`field.html`)

The hosted site has a page for measuring on a real train with nothing but a phone: open `/field.html` (or the link at
the foot of the viewer's Live trains panel), say what is being measured, and press Start. Every 15, 30 or 60 seconds it:

- times the round trip to the site (the median of three small requests),
- downloads part of a 16 MB file from the site, for at most 6 seconds or the chosen cap (2, 8 or 16 MB), whichever
  comes first, and takes the speed over the time spent reading, so a link that stalls part-way counts as slow,
- notes the phone's position, its accuracy and the train's speed,
- asks the site which network the connection went through (the AS number Cloudflare sees: EE is AS12576, Vodafone
  AS25135, and so on; `web/src/field/isp.ts`), so a test that went through another network, or through the train's
  Wi-Fi (Icomera, Nomad Digital) or Starlink, is flagged on the page and left out of training.

**Which train.** The page places the phone on the simulator's lines (`field/lines-<country>.json`, each built route's
track cut down to within 150 m at build time) and asks the live train feed the map uses for the trains near it:
Realtime Trains times for the stations either side (GB) or Amtraker's GPS positions (US). The train nearest the phone
going the same way is offered ("Looks like 1P23 Manchester Airport → Newcastle"); the person says yes or "not this
one". It runs by itself during a run, and from "Find my train" before one. With no live feed (Germany, or a site
without the Realtime Trains token) only the line is found. The run records the route id, and the train's headcode
and feed id when someone said yes to it (`web/src/field/detect.ts`).

A test that gets nothing back is an outage (0 Mbps, as `tcs train` reads anything under 0.5). One that reaches the
site but gets something other than the file (signed out of Cloudflare Access, the file missing) has no speed at all and
is not counted. Runs are kept in the phone's browser until deleted, and each exports, or shares from a phone, as
`field-test-<date>-<network>-<device>.csv`:

```
timestamp,latitude,longitude,gps_accuracy_m,gps_age_s,speed_kmh,network,measured_with,download_mbps,latency_ms,test_bytes,test_seconds,connection_type,error,service,isp_asn,isp_name,headcode,service_id,route_id
```

The last five are notes (the network the connection went through, and the train); their names keep clear of the
words `tcs train`'s reader looks for, so none is mistaken for the network or the device.

`tcs train` reads it with no `--columns` file: the time, position, network (spelt as the networks files spell it) and
download speed are what it uses. A browser can't see signal strength or the radio, so these files train the
throughput stage only (each network's capacity and the throughput curve), not the signal offset. That stage needs 60
tests on built routes to fit, plus some held back to test (about an hour of tests at one every 30 seconds), and 20 of a
network's own before its capacity moves. Pass the device the file names:

```
tcs train field-test-2026-12-17-1405-EE-handset.csv --device handset     # a phone on its own SIM, inside the carriage
tcs train field-test-2026-12-17-1405-EE-rooftop.csv --device rooftop     # a test router on one network, roof antenna
```

A run on the train's Wi-Fi (`...-train-wifi-train-wifi.csv`, network "Train Wi-Fi") measures what one passenger gets
from the whole onboard system, not one network, so `tcs train` leaves those rows out; they are for checking the
passenger Wi-Fi estimate. Many trains limit Wi-Fi data per passenger, so the page suggests 2 MB a test there.

**Sending to the simulator.** Where the site has its store (docs/hosting.md, "Field tests from a phone"), each run
sends itself when it stops (or with its Send button), and a CSV log from an Android app can be sent from the page's
"Add an Android app log" card. The weekly training workflow trains on everything sent, with these checks first
(`tcs/field_store.py`): a position no worse than ±100 m and no older than 30 s, a result that says something about
the link, the phone not on Wi-Fi, the connection through the network picked (by its AS number), and at least 10 such
tests in the run. A log sent twice counts once. It adopts a change only where `tcs train` finds it predicts
held-out tests better.

**In the viewer.** What was sent shows on the Statistics view, in its **Field tests** section, for the route open:

- every test within 300 m of the line (plus its position's accuracy, at most 600 m), whichever route the phone named,
  since shared track has the same coverage. Only tests with a position good enough to train on (the checks above) are
  compared; the rest are counted and drawn faint. Train Wi-Fi tests are drawn, not compared: the simulated Wi-Fi is
  not that train's.
- per network: the tests, the median measured and the median the model predicts for the same network, antenna (phone
  or roof antenna, as the run says) and place, the typical gap between them, and how often both agree on whether the
  link is usable (20 Mbps). A phone test downloads a few megabytes at most, so a fast link reads low: the gap means
  most on slow stretches.
- a chart along the route: each test as a dot, the model as a line per network.
- **Where to test next**: per network and per stretch of about a sixtieth of the route, how much a test would help,
  1 − the model's confidence there, less for each test already sent and nothing from three. The stretches that most
  want testing are listed with the nearest station, and drawn on the map by the **Field tests** layer with the tests.

Training fits network-wide parameters, so it doesn't change one stretch on its own; the Accuracy section shows what
a calibration changed overall.

**Signal strength needs an app.** A web page, installed or not, can't read the phone's signal (RSRP), cell, radio
or Wi-Fi scans: browsers expose none of them. Android apps can, for example Network Survey (open source) or
G-NetTrack: record the journey in one, export the log as CSV, and send it from the page (or train on it directly
with `tcs train <log>.csv --device handset`). These logs train the signal stage, which speed tests can't. iPhones
don't let any app read signal strength.

What the page can't do: run with the screen locked or the page in the background (phones pause it; it asks for the
screen to stay on where the browser allows, and says how long it missed), or see the radio or the cell (above).
The raw files stay out of the repository, as for every other measurement set: only what `tcs train` fits is kept.
`tests/test_field_csv.py` reads a file in this layout through the same reader, `tests/test_field_store.py` checks the
training workflow's filters, `web/tests/field-detect.test.mjs` the network table, the store and the train matching,
and `web/tests/field.spec.ts` runs the page on an emulated phone.

## National calibration (`tcs calibrate-national`)

```
tcs calibrate-national lte-jun18tojun19-yt.csv --preset yellow_train --split 2019-01-01
```

Fits the cellular model to a measurement set that covers many routes, such as Network Rail's Yellow Train LTE logs
(Rail Data Marketplace), and tests it on later measurements the fit never saw. For every built route
(`data/interim/<route>/`; the publish workflow keeps them as its `route-data` artifact):

1. Read the file in chunks, keeping rows near the track (≤ 50 m; legs drawn straight because OSM had no rail path
   are left out). Scanner logs keep the strongest carrier per second, train and network, as a modem would.
2. Reduce to one median RSRP per route point, network and period (before / from `--split`).
3. Choose the rail-environment terms on the fit period, by least absolute error: cutting penalty and full depth, then
   how far signal carries into a tunnel from its portals (`portal_decay_m`) and the deep-tunnel floor, on tunnels
   without in-tunnel coverage. Tunnels measured at −90 dBm or better more than 250 m from either portal can only be
   lit from inside: they are listed under `in_tunnel_coverage` for the route's `das_tunnels`.
4. Fit each network's score bias on open-air points pooled over all routes (no per-section terms). The model's dB
   scale is kept: a least-squares slope shrinks when the predicted score is noisy, squeezing predicted signal into a
   narrow band with the right average but the wrong share of the route in each signal band.
5. Test on the later period, per route, network and setting (open / cutting / tunnel), against the uncalibrated model,
   and again with each route held out of the fit.

It writes `config/calibration.yaml`: the parameters, the provenance (source, periods, routes) and the accuracy figures,
never the measurements. Every route without its own `calibration.json` then uses it
(`cellular.national_calibration` in `config/simulation.yaml`; `null` turns it off). The environment terms it chose go
into `config/simulation.yaml` by hand; a test checks the two files agree. Reports (section 8) and the viewer's Sources
tab show the source, periods and the route's accuracy before and after calibration.

### With LiDAR cutting depths (model 0.3.0)

In GB, cutting depth now comes from open 2 m LiDAR within 60 m of the track (docs/data-sources.md, 2a) rather than
the 30 m terrain model. LiDAR covers 99–100 % of every route except the Highland Main Line (63 %: no Scottish survey
over parts of the Highlands). LiDAR finds three times as many measured route points in a cutting (56k against 18k),
and deeper ones, so the fit moved from 0.2 of score at 4 m to **0.28 at 8 m** (about 13 dB), and the tunnel terms to
150 m and a floor of 0.08. Against the 2019 test period (Yellow Train, 303k points):

| | before LiDAR | with LiDAR |
|---|---|---|
| mean absolute error | 11.24 dB | 11.14 dB |
| within ±6 dB | 33.5 % | 34.1 % |
| correlation | 0.40 | 0.42 |
| routes held out of the fit, median error | 11.04 dB | 10.89 dB |
| 2026 Global View 4G check (182k points, after the level offset) | 10.29 dB | 10.18 dB |

A small gain: cuttings are one of many things that set mobile signal. The larger effect of LiDAR is on satellite sky
visibility (trees, buildings and bridges beside the line), which no measurement set here can test.

Looked at and left out: lineside clutter. Where trees or buildings stand above the roof antenna within 30 m of the
track (LiDAR surface model), measured signal is 3–4 dB lower relative to the model than on open track, in both the fit
and the test period. A term for it would cut the mean error by only about 0.05 dB, so the model does not carry one.
Embankments are about 1.5 dB better than modelled above 3 m; also too small to add.

### Distance to the serving mast, fitted (October 2026)

The penalty for distance to the serving mast (`cellular.cell_distance`) had been hand-set at 0.06 of score per km beyond
3 km. OpenCellID's mast positions were too rough to fit it on (for a typical mast the train's strongest reading is
about 1 km from where OpenCellID puts it), so the masts were first placed from the Global View logs themselves
(`tcs locate-masts`, docs/data-sources.md 4a). On later trips (masts placed from 16 March – 6 April, 250k readings from
7 April at 2,609 masts both place), predicting each reading from distance to its mast:

| mast positions | distance only | + terrain between mast and train | + each mast's own level |
|---|---|---|---|
| OpenCellID | 10.5 dB | 10.5 dB | 8.6 dB |
| placed from the logs | 8.8 dB | 8.8 dB | 7.2 dB |

(a network-and-band average alone: 11.4 dB). Terrain between mast and train (knife-edge diffraction over a 90 m
elevation model) added nothing, with either set of positions and even where 42 % of the paths cross a ridge.

`tcs calibrate-national` now searches the distance terms with the others. With OpenCellID's positions, with masts placed
before the check's split only, and with masts placed from all the logs, it chose almost no penalty (0.01 per km), and
the three gave the same accuracy to within 0.02 dB: the hand-set penalty had been making stretches far from a mast too
weak. Production uses the masts from all the logs (penalty 0.01 per km from the mast):

| | before (0.06 per km beyond 3 km) | fitted |
|---|---|---|
| 2019 test, mean absolute error | 11.14 dB | 10.66 dB |
| within ±6 dB | 34.1 % | 35.2 % |
| correlation | 0.42 | 0.47 |
| routes held out of the fit, median error | 10.89 dB | 10.62 dB |
| 2026 Global View 4G check (182k points, after the level offset) | 10.18 dB | 9.67 dB |
| 2026 check, correlation | 0.33 | 0.39 |

The placed masts' value is mainly realism: the masts the model hands over between are the ones trains use.

## Checks against later measurements (`tcs check-national`)

```
tcs check-national --four-g Global_View_4G.csv --five-g Global_View_5G.csv --split 2026-04-07
```

Network Rail's Global View trains log 4G and 5G signal on today's networks (Rail Data Marketplace, from 2026; presets
`global_view_4g` / `global_view_5g`). Their scanner logs signal before correcting for its antenna and cable: at the
same route points it reads about 10 dB below the antenna-corrected Yellow Train data, much the same on every network
and train, which coverage changes would not do. So the 2026 data check the calibration rather than replace it:

- **current_check**: one level offset between the set and the calibrated model is fitted on the measurements before
  `--split`; accuracy on those from it is then reported per route, network and setting (open / cutting / tunnel).
- **five_g**: per route and network, the share of the route points passed by a train carrying the 5G scanner (known
  from its 4G log) where that network's 5G reached −110 dBm SS-RSRP, and which NR bands were measured. The scanner
  does not measure 3.4–3.8 GHz, where Three and Vodafone carry most of their 5G, so their shares understate it; the
  model's coverage input (Ofcom) blends 4G and 5G, so these are evidence alongside the predictions, not an input.

Both go into `config/calibration.yaml` (a re-run of `tcs calibrate-national` keeps them) and appear in the reports
(sections 8.2 and 8.3, and the sources table) and in the viewer's Sources tab.


### Far from every mast (model 0.4.2)

More than 12 km (`candidate_radius_m`) from every cell of a network, the train kept its serving cell but its distance
was left blank, and the model read a blank as no distance penalty: the signal there scored better than at 11 km. It
hit 35 % of the Great Eastern's (route point, network) rows, 31 % of the Highland's, 17 % of the Cornish main line's
and 10 % of the East Coast's, where OpenCellID has no cells for long stretches. The distance now keeps counting. Refitted
on the 8 October routes, the measurements then choose no distance penalty (0 per km); the same refit without the fix
keeps 0.01 per km. The cutting depth (10 m) and tunnel floor (0.06) moved with the newer route data, with or without the fix.

| | model 0.4.1 | model 0.4.2 |
|---|---|---|
| 2019 Yellow Train test, mean absolute error | 10.73 dB | 10.72 dB |
| 2026 Global View check, model as calibrated | 9.73 dB | 9.74 dB |
| 2026 Global View check, with measured corrections | 8.19 dB | 8.20 dB |

(0.4.1 here is the published calibration on the 8 October routes.) Per route the 2026 error moves by at most 0.2 dB
(HS1 8.20 to 8.00) and the share of the route with good or excellent Wi-Fi by at most 0.7 points.

### Measured corrections (`tcs correct-routes`)

Signal at a given spot repeats from trip to trip far more closely than any coverage prediction places it (a mast's own
power and aim, a bend behind a hill, a cutting). Where trains have measured a route, the calibrated model's error there,
smoothed along the track, corrects it (tcs/corrections.py; docs/model.md). `tcs check-national` tests this every run:
corrections built from the Global View measurements before the split, plus the Yellow Train logs at a tenth of the
weight, applied through the model, against the Global View measurements from the split (182k route points):

| | model as calibrated | with measured corrections |
|---|---|---|
| mean absolute error | 9.74 dB | 8.20 dB |
| within ±6 dB | 39.9 % | 49.3 % |
| correlation | 0.38 | 0.56 |
| usable / not usable (−110 dBm) agreement | 92.6 % | 92.9 % |

(On the routes as published on 3 October 2026, with the masts placed from the logs; the routes the first version of
this test ran on gave 9.67 and 8.30 dB.) Better on every one of the 15 routes the 2026 logs cover, by 0.8–4.0 dB. Global View's
earlier trips alone give 8.60 dB; the 2018–19 Yellow Train logs still help because hills and cuttings have not moved.
Tested offline before building it in: a Gaussian scale of 100 m and a shrink of 0.5 did best (75–150 m and 0.25–1
within 0.03 dB), Yellow Train at 0.1 better than 0.25 or 0.5. The production corrections
(`config/route_corrections.parquet`, 371k route points on all 18 routes, typically 3–5 dB) use every measurement, so on
the routes the logs cover the published model sits nearer the measurements than this test shows; a route no train has
measured gets none, and the model alone (9.74 dB).

**One level per measurement set, and tunnels (model 0.4.1).** The first version took each set's own level per route and
network, so an error the model makes along a whole route went with the scanner's level; it also left tunnels to the
portal model. The level is now one per set and network over every route the set covers, and in-tunnel errors correct
the portal or DAS model where trains measured inside (smoothed apart from open-air ones). Same routes, same test:

| corrections | mean error | within ±6 dB | correlation | in tunnels (1.2k points) |
|---|---|---|---|---|
| level per route, tunnels left out (0.4.0) | 8.35 dB | 48.0 % | 0.547 | 11.43 dB |
| one level per set and network | 8.21 dB | 49.2 % | 0.558 | 11.41 dB |
| tunnels corrected | 8.33 dB | 48.1 % | 0.549 | 9.24 dB |
| both (0.4.1) | 8.20 dB | 49.3 % | 0.561 | 9.19 dB |

Brighton gains most (8.22 to 6.79 dB; its bias from +4.6 to +1.0 dB), then HS1 (8.56 to 8.00), South Western (9.32 to
8.83), Midland Main Line (6.93 to 6.57) and TransPennine (9.09 to 8.86); Vodafone 9.38 to 9.13 dB. Chiltern (9.01 to
9.08) and the North Wales Coast (36 test points) are within 0.1 dB of where they were.

Looked at and left out:

- **Snapping placed masts to OpenStreetMap's mapped masts** (11,937 telecom masts and towers in GB, export of
  3 October 2026). Only 17 % of the masts placed from the logs have a mapped mast within 500 m. On the later-trips test
  (masts placed before 7 April, 418k readings from it) moving each to the nearest mapped mast made the error worse
  (8.98 dB as placed; 9.04 dB snapping within 500 m, 9.34 dB within 1 km), and moving it to the mapped mast the earlier
  readings fit best changed nothing (8.97 dB). The positions stay as the logs place them.
- **OpenCellID cells with a single report** (the build keeps cells with 2+; GB file of 27 October 2026). Matched to the
  masts placed from the logs by eNodeB, a single-report cell sits a median 1.9 km from its mast, 29 % of them over 5 km
  and 10 % over 55 km, against 1.2 km and 13 % over 5 km with 2+ reports. All of them carry OpenCellID's default 1 km
  range, so nothing tells the good ones apart. They would add 802 of the 10,952 placed masts (7 %); 4,472 (41 %) are
  not in OpenCellID at all. On TransPennine they would close EE's apparent gaps at Stalybridge and Mirfield–Dewsbury,
  each on one phone's report. With positions this far out they were not taken on to the later-trips test.
- **Ofcom Connected Nations 2025 downloads** (coverage as of July 2025): shares of premises, land and roads covered by
  0–4 networks per local authority and constituency, per network only for the UK and nations. Nothing is located along
  the track, so they cannot sharpen a prediction at a point; the Ofcom API the model queries already returns the
  operators' predictions location by location.

### Learned adjustment (`tcs learn-adjustment`, model 0.4.3)

Measured corrections fix the model only where trains have run. On the 2026 check, the test points with earlier Global
View trips nearby (58 %) were already at about 7.1 dB, close to the trip-to-trip noise (a perfect model scores about
6.6 dB against single trips: per-trip spread about 10 dB at a 50 m spot); the 42 % with none were 10.2 dB out and held
nearly all the remaining error. Gradient-boosted trees learn the calibrated model's error from what is known at every
route point (32 features: Ofcom level and spread, LiDAR cutting, skyline and walls, distance to the serving mast and
masts within 2 and 5 km, urban density, line speed, height above the surrounding land, network; tcs/model/adjustment.py)
and apply it everywhere; measured corrections are then fitted on top. `tcs check-national` fits its own trees from the
Global View measurements before the split (plus Yellow Train at 0.1) and tests on those from it (173k route points on
the 14 routes the later logs cover; CrossCountry left out while its track is approximate):

| | model as calibrated | with learned adjustment | with adjustment and measured corrections |
|---|---|---|---|
| mean absolute error | 9.77 dB | 8.73 dB | 8.07 dB |
| within ±6 dB | 39.7 % | 45.6 % | 50.4 % |
| correlation | 0.37 | 0.51 | 0.57 |
| usable / not usable (−110 dBm) agreement | 92.7 % | 92.8 % | 92.9 % |

Measured corrections alone on the same routes and test give 8.19 dB (49.6 %, correlation 0.56), so the adjustment
adds 0.12 dB where trains have run and 1.0 dB on the model alone, which is what a route no train has measured gets. It
helps every route: Brighton 10.55 to 8.12 dB alone (6.43 with corrections), Midland Main Line 9.12 to 7.42 (6.36),
Transport for Wales 8.99 to 7.48 (6.69), East Coast 9.84 to 9.17 (8.84). In tunnels 12.12 to 9.68 dB alone (9.08 with
corrections); Vodafone, the hardest network, 10.97 to 9.85 (8.94).

With CrossCountry rebuilt on its real track (18 October 2026) the same check covers 15 routes and 182k route points:
9.70 dB as calibrated, 8.72 with the learned adjustment, 8.05 with adjustment and measured corrections (50.5 % within
±6 dB, correlation 0.57, usable agreement 93.0 %). CrossCountry itself goes from 10.01 to 8.93 dB, and 8.00 with corrections.

Tried offline and left out: a mast model instead (a link budget from the masts placed from the logs, and each cell's
antenna direction: 8.48 to 8.42 dB at most, as the masts exist only where trains measured), and corrections shared
between networks on the same masts (EE with Three, Vodafone with O2: worse, 8.66 dB). The production trees (`config/learned_adjustment.parquet`) use every measurement; the
US model leaves them out, as they are learned from GB scanner trains along GB routes.
