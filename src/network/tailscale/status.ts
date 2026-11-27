// 1. Relative path: src/network/tailscale/status.ts
// 2. Description: Strict parser for `tailscale status --json` output — self IP, backend state, online peers.
// 3. Expects: Parsed JSON from the tailscale CLI (or a test fixture).
// 4. Provides: parseTailscaleStatus — typed tailnet view used by daemon management and discovery (D-104).

export interface TailscalePeerView {
  readonly ip: string;
  readonly dnsName: string;
}

export interface TailscaleStatusView {
  readonly backendState: string;
  readonly selfIp: string | null;
  readonly onlinePeers: readonly TailscalePeerView[];
}

interface RawPeer {
  TailscaleIPs?: unknown;
  DNSName?: unknown;
  Online?: unknown;
}

function asStringArray(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

export function parseTailscaleStatus(data: unknown): TailscaleStatusView {
  const raw = data as { BackendState?: unknown; Self?: RawPeer; Peer?: unknown };
  if (typeof raw.BackendState !== 'string' || typeof raw.Peer !== 'object' || raw.Peer === null) {
    throw new Error('Unrecognized tailscale status JSON');
  }
  const peers = Object.values(raw.Peer as Record<string, RawPeer>).map<RawPeer>((p) => p ?? {});
  return {
    backendState: raw.BackendState,
    selfIp: asStringArray(raw.Self?.TailscaleIPs)[0] ?? null,
    onlinePeers: peers
      .filter((p) => p.Online === true && asStringArray(p.TailscaleIPs).length > 0)
      .map((p) => ({ ip: asStringArray(p.TailscaleIPs)[0], dnsName: typeof p.DNSName === 'string' ? p.DNSName : '' })),
  };
}
