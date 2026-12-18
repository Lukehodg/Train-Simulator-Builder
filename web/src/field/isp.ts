/** Which network a phone's connection leaves through, from the network (AS) that Cloudflare sees the request come
 *  from (/api/field/info). A web page can't see the radio, but this says which operator carried the test: the SIM's
 *  network on mobile data, or the train's Wi-Fi provider (or its satellite link) on the train's Wi-Fi. Mobile data
 *  normally leaves through the SIM's home network, even when roaming. Kept apart from the page so Node can test it. */
import type { Country } from './measure'

/** what /api/field/info answers: never the address itself */
export interface Isp { asn: number | null; org: string | null; country: string | null }

export type Seen =
  | { kind: 'network'; country: Country; network: string }   // a mobile network the simulator models
  | { kind: 'train-wifi'; name: string }                       // a train Wi-Fi system's own network
  | { kind: 'satellite'; name: string }
  | { kind: 'other'; name: string }                            // anything else: home broadband, a VPN, an unknown operator

// RIPE / ARIN registrations, checked on RIPEstat (Dec 2026). Fixed broadband from the same companies shares some of
// these (Vodafone, Telekom), which is fine on a train: there is none.
const BY_ASN: Record<number, [Country, string]> = {
  12576: ['GB', 'EE'], 25135: ['GB', 'Vodafone'], 35228: ['GB', 'O2'], 206067: ['GB', 'Three'], 60339: ['GB', 'Three'],
  20057: ['US', 'AT&T'], 22394: ['US', 'Verizon'], 6167: ['US', 'Verizon'], 21928: ['US', 'T-Mobile'],
  3320: ['DE', 'Telekom'], 3209: ['DE', 'Vodafone'], 6805: ['DE', 'O2'],
}
// the same by name, for an operator that announces from another AS number
const BY_ORG: [RegExp, Country, string][] = [
  [/^EE\b|\bEE (limited|ltd)\b|everything everywhere/i, 'GB', 'EE'],
  [/hutchison 3g|\bthree uk\b/i, 'GB', 'Three'],
  [/telef[oó]nica uk|\bo2 uk\b/i, 'GB', 'O2'],
  [/vodafone (limited|ltd|uk)\b/i, 'GB', 'Vodafone'],
  [/at&t mobility/i, 'US', 'AT&T'],
  [/cellco|verizon wireless/i, 'US', 'Verizon'],
  [/t-mobile usa/i, 'US', 'T-Mobile'],
  [/deutsche telekom/i, 'DE', 'Telekom'],
  [/vodafone (gmbh|deutschland|germany)/i, 'DE', 'Vodafone'],
  [/telef[oó]nica (germany|deutschland)/i, 'DE', 'O2'],
]
const TRAIN_WIFI: [RegExp, string][] = [[/icomera/i, 'Icomera'], [/nomad digital/i, 'Nomad Digital'], [/\b21net\b/i, '21Net']]
const TRAIN_WIFI_ASN: Record<number, string> = { 398830: 'Icomera' }
const SATELLITE: [RegExp, string][] = [[/spacex|starlink/i, 'Starlink'], [/oneweb/i, 'OneWeb'], [/viasat/i, 'Viasat']]
const SATELLITE_ASN: Record<number, string> = { 14593: 'Starlink' }

/** the AS number and organisation as Cloudflare reports them, made safe to show */
export function cleanIsp(asn: unknown, org: unknown, country: unknown): Isp {
  const a = typeof asn === 'number' ? asn : typeof asn === 'string' && /^\d{1,10}$/.test(asn) ? Number(asn) : NaN
  const o = typeof org === 'string' ? org.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) : ''
  const c = typeof country === 'string' && /^[A-Z]{2}$/.test(country) ? country : null
  return { asn: Number.isInteger(a) && a > 0 ? a : null, org: o || null, country: c }
}

export function seen(isp: Isp | null | undefined): Seen | null {
  if (!isp || (isp.asn == null && !isp.org)) return null
  const org = isp.org ?? ''
  if (isp.asn != null && TRAIN_WIFI_ASN[isp.asn]) return { kind: 'train-wifi', name: TRAIN_WIFI_ASN[isp.asn] }
  for (const [re, name] of TRAIN_WIFI) if (re.test(org)) return { kind: 'train-wifi', name }
  if (isp.asn != null && SATELLITE_ASN[isp.asn]) return { kind: 'satellite', name: SATELLITE_ASN[isp.asn] }
  for (const [re, name] of SATELLITE) if (re.test(org)) return { kind: 'satellite', name }
  const hit = isp.asn != null ? BY_ASN[isp.asn] : undefined
  if (hit) return { kind: 'network', country: hit[0], network: hit[1] }
  for (const [re, c, network] of BY_ORG) if (re.test(org)) return { kind: 'network', country: c, network }
  return { kind: 'other', name: org || `AS${isp.asn}` }
}

/** a short phrase for the page: 'EE', 'Icomera (train Wi-Fi)', 'Starlink (satellite)', 'Example Broadband' */
export function seenLabel(s: Seen | null): string {
  if (!s) return ''
  if (s.kind === 'network') return s.network
  if (s.kind === 'train-wifi') return `${s.name} (train Wi-Fi)`
  if (s.kind === 'satellite') return `${s.name} (satellite)`
  return s.name
}

/** Does a test on this connection count for the network picked? Unknown counts (nothing says it doesn't). */
export function agrees(s: Seen | null, country: Country, network: string): boolean {
  if (!s || s.kind === 'other') return true
  return s.kind === 'network' && s.country === country && s.network === network
}
