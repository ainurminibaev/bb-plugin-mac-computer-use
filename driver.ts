/**
 * The Cua Driver release this plugin version was checked with.
 *
 * The plugin installs and offers only this release. A newer upstream release is
 * shown as «есть новее, не проверено», without an install button: raising the
 * driver means checking it, changing `DRIVER` and releasing a new plugin version
 * (CHANGELOG says so), so a plugin update is also what tells the user to update
 * the driver. Nothing updates the driver by itself.
 *
 * sha256 is the release's own SHA256SUMS entry, pinned here too: a re-tagged or
 * replaced archive is refused even if the release's SHA256SUMS changed with it.
 */
export const DRIVER: { readonly version: string; readonly sha256: Readonly<Record<string, string>> } = {
  version: '0.54.0',
  sha256: {
    'darwin-arm64': 'ab5f13f5f65c17e77ea234bbb0775ce4e08d47fcd59165bd193d2f36b200ad16',
    'darwin-x86_64': '103c4fe742dcd94c65e778e3d21a56a3015b1c7c50141d0efe35aa3cf66a5c98',
  },
};

/** -1, 0, 1 for X.Y.Z versions; anything unparsable sorts lowest. */
export function compareVersions(a: string | null, b: string | null): number {
  const p = (v: string | null) => (v && /^\d+\.\d+\.\d+$/.test(v) ? v.split('.').map(Number) : null);
  const x = p(a), y = p(b);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return 0;
}

export type DriverState =
  | { kind: 'missing' }
  | { kind: 'pinned' }
  /** Installed differs from the checked release (older, or newer installed by hand). */
  | { kind: 'mismatch'; installed: string };

export function driverState(installed: string | null, pinned: string = DRIVER.version): DriverState {
  if (!installed) return { kind: 'missing' };
  return compareVersions(installed, pinned) === 0 ? { kind: 'pinned' } : { kind: 'mismatch', installed };
}

/** The upstream release worth a look: newer than the checked one, or null. */
export function newerUpstream(latest: string | null, pinned: string = DRIVER.version): string | null {
  return latest && compareVersions(latest, pinned) > 0 ? latest : null;
}

/** One line for the agent / CLI when the Mac's driver is not the checked one. */
export function driverNotice(installed: string | null, pinned: string = DRIVER.version): string | null {
  const s = driverState(installed, pinned);
  if (s.kind !== 'mismatch') return null;
  return compareVersions(s.installed, pinned) < 0
    ? `Cua Driver на Mac ${s.installed}, плагин проверен с ${pinned}: предложи пользователю обновить драйвер в настройках плагина Mac Computer Use («Обновить до ${pinned}»). Сам не обновляй.`
    : `Cua Driver на Mac ${s.installed} новее проверенного ${pinned}: работать можно, но с плагином эта версия не проверена. Если что-то ведёт себя странно, скажи пользователю.`;
}
