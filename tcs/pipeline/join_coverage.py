"""Coverage prior per (sample, operator), with provenance.

GB: Ofcom API -> Connected Nations -> synthetic. Countries whose profile sets `coverage_prior: opencellid_sites` (the
US, DE): the operators' FCC National Broadband Map filings (US, sources/fcc_bdc.py, with FCC_BDC_USERNAME /
FCC_BDC_TOKEN), or the Bundesnetzagentur's Mobilfunk-Monitoring bounding the site estimate (DE, sources/bnetza_coverage.py)
-> distance to each network's OpenCellID sites (sources/cell_prior.py) -> synthetic. Abroad, the networks roam on the
local masts (tcs/roaming.py); in France, ARCEP's maps of the French networks bound that (sources/arcep_coverage.py)."""
from __future__ import annotations

import numpy as np
import pandas as pd

from .. import roaming
from ..config import Settings
from ..sources import arcep_coverage, bnetza_coverage, cell_prior, fcc_bdc, synthetic
from ..sources.base import SourceUnavailable, console
from ..sources.ofcom_coverage import corridor_postcodes, fetch_connected_nations, fetch_ofcom_api
from .sample_route import RouteBundle, urban_from_point_density


def coverage_prior(settings: Settings, bundle: RouteBundle, *, limit: int | None = None, cells: pd.DataFrame | None = None) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Returns (prior table, samples with urban_density possibly refined). cells: the corridor cell table, needed when
    the country's prior is read from cell sites (needs_cells)."""
    if settings.country_profile.get("coverage_prior") == cell_prior.SOURCE:
        return _site_prior(settings, bundle, cells)
    samples = bundle.samples
    raw = settings.paths()["raw"]
    postcodes = None
    if not settings.offline:
        try:
            postcodes = corridor_postcodes(samples, bundle.proj, raw, offline=settings.offline)
            console.log(f"corridor postcodes: {postcodes['postcode'].nunique()} unique within 400 m of the line")
        except SourceUnavailable as exc:
            console.log(f"[yellow]postcodes unavailable ({exc})")
    if postcodes is not None:
        # Postcode density is a good urban proxy (dense postcodes = dense premises).
        try:
            from ..sources.ofcom_coverage import CODEPOINT_URL  # noqa: F401  (documented dependency)
            samples = samples.copy()
            pcs_xy = postcodes.drop_duplicates("postcode")
            near = samples.set_index("sample_id").loc[pcs_xy["sample_id"]]
            samples["urban_density"] = np.maximum(samples["urban_density"].values,
                                                  urban_from_point_density(samples, near["x"].values, near["y"].values))
        except Exception as exc:  # pragma: no cover
            console.log(f"[yellow]urban density refinement skipped: {exc}")

    prior = None
    if postcodes is not None:
        for fn, label in ((lambda: fetch_ofcom_api(postcodes, settings, raw, limit=limit), "ofcom_api"),
                          (lambda: fetch_connected_nations(postcodes, settings, raw), "connected_nations")):
            try:
                by_pc = fn()
                prior = postcodes.merge(by_pc, on="postcode", how="left")
                prior = prior[prior["provider_id"].notna()]
                console.log(f"coverage prior from {label}: {prior['prior_score'].notna().mean():.0%} of sample-operator pairs covered")
                break
            except SourceUnavailable as exc:
                console.log(f"[yellow]{label}: {exc}")
    if prior is None or prior.empty:
        console.log("[yellow]coverage prior: synthetic stand-in (flagged, confidence capped)")
        prior = synthetic.synthetic_prior(samples, settings.operators)
    # Fill operators/samples missing from the live source with NaN rows so the model sees every pair.
    full = pd.MultiIndex.from_product([samples["sample_id"], [op["id"] for op in settings.operators]], names=["sample_id", "provider_id"]).to_frame(index=False)
    prior = full.merge(prior, on=["sample_id", "provider_id"], how="left")
    prior["source"] = prior["source"].fillna("no_coverage_record")
    return prior, samples


def needs_cells(settings: Settings) -> bool:
    """True when the coverage prior is read from the corridor cells, so they must be fetched first."""
    return settings.country_profile.get("coverage_prior") == cell_prior.SOURCE


def _site_prior(settings: Settings, bundle: RouteBundle, cells: pd.DataFrame | None) -> tuple[pd.DataFrame, pd.DataFrame]:
    samples = bundle.samples
    live = cells[cells["source"] != "synthetic_cells"] if cells is not None and len(cells) else None
    prior = None
    if live is not None and len(live):
        # Site density stands in for Code-Point's postcode density as the urban proxy.
        samples = samples.copy()
        samples["urban_density"] = np.maximum(samples["urban_density"].values,
                                              urban_from_point_density(samples, live["x"].to_numpy(float), live["y"].to_numpy(float), saturate=40))
        away = roaming.abroad_of(samples)
        home_cells = live[~live["roaming"].fillna(False).astype(bool)] if "roaming" in live else live
        parts = []
        if (~away).any():
            parts.append(cell_prior.site_prior(samples[~away], home_cells, settings.operators, settings.networks.get("site_prior")))
        if away.any():
            # Abroad the home networks roam on the local masts (and still reach their own near the border): an estimate,
            # tagged so its confidence is lower and the viewer can say so.
            ab = cell_prior.site_prior(samples[away], live, settings.operators, settings.networks.get("site_prior"))
            parts.append(ab.assign(source=roaming.ROAMING_SOURCE))
            console.log(f"abroad: {away.mean():.0%} of the route is outside {settings.country_profile.get('label', 'the country')}; "
                        "its networks are shown roaming on the local masts there (estimate, lower confidence)")
        prior = pd.concat(parts, ignore_index=True)
        if len(prior):
            console.log(f"coverage prior from OpenCellID site distance: {prior['provider_id'].nunique()} of {len(settings.operators)} networks "
                        "(uncalibrated estimate)")
    if settings.country_profile.get("fcc_prior") and not settings.offline:
        # The operators' own FCC filings, where they exist, replace the site-distance estimate network by network.
        try:
            fcc = fcc_bdc.fcc_prior(settings, samples, settings.paths()["raw"])
            keep = prior[~prior["provider_id"].isin(set(fcc["provider_id"]))] if prior is not None and len(prior) else None
            prior = pd.concat([fcc] + ([keep] if keep is not None and len(keep) else []), ignore_index=True)
            console.log(f"coverage prior from the FCC National Broadband Map: {fcc['provider_id'].nunique()} of {len(settings.operators)} networks")
        except SourceUnavailable as exc:
            console.log(f"[yellow]FCC BDC: {exc}")
    if settings.country_profile.get("bnetza_prior") and not settings.offline:
        # Germany: which technology each network covers, from the regulator's monitoring, bounds the site-distance estimate.
        try:
            home = samples[~roaming.abroad_of(samples)]       # the regulator's map stops at the border; abroad keeps the roaming estimate
            if not len(home):
                raise SourceUnavailable("the whole route is abroad")
            bn = bnetza_coverage.bnetza_prior(settings, home, settings.paths()["raw"], site=prior)
            keep = (prior[~prior["provider_id"].isin(set(bn["provider_id"])) | (prior["source"] == roaming.ROAMING_SOURCE)]
                    if prior is not None and len(prior) else None)
            prior = pd.concat([bn] + ([keep] if keep is not None and len(keep) else []), ignore_index=True)
            console.log(f"coverage prior from the Bundesnetzagentur's Mobilfunk-Monitoring: {bn['provider_id'].nunique()} of "
                        f"{len(settings.operators)} networks")
        except SourceUnavailable as exc:
            console.log(f"[yellow]BNetzA Mobilfunk-Monitoring: {exc}")
    away = roaming.abroad_of(samples)
    if settings.networks.get("arcep") and away.any() and prior is not None and len(prior):
        # In France: the French networks' own 4G maps (ARCEP) set the band of the roaming estimate there, sample by sample.
        try:
            fr = arcep_coverage.arcep_prior(settings, samples[away], settings.paths()["raw"],
                                            site=prior[prior["source"] == roaming.ROAMING_SOURCE])
            done = set(fr["sample_id"])
            keep = prior[~(prior["sample_id"].isin(done) & (prior["source"] == roaming.ROAMING_SOURCE))]
            prior = pd.concat([fr, keep], ignore_index=True)
        except SourceUnavailable as exc:
            console.log(f"[yellow]ARCEP (France): {exc}")
    if prior is None or prior.empty:
        console.log("[yellow]coverage prior: synthetic stand-in (flagged, confidence capped)")
        prior = synthetic.synthetic_prior(samples, settings.operators)
    full = pd.MultiIndex.from_product([samples["sample_id"], [op["id"] for op in settings.operators]], names=["sample_id", "provider_id"]).to_frame(index=False)
    prior = full.merge(prior, on=["sample_id", "provider_id"], how="left")
    prior["source"] = prior["source"].fillna("no_coverage_record")
    return prior, samples
