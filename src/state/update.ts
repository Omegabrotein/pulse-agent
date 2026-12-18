// Fork: the in-app updater is off. Upstream's Pulse asks GitHub for its latest release once a day and hands that APK to
// Android's installer (docs/releases.md). This fork has its own applicationId and is installed by hand from a local APK,
// so an upstream release is never the right build to install here; offering it would only put a second Pulse on the
// phone. The module keeps its shape (types, hooks, entry points), so Home, More and Settings › App still compile and
// simply show nothing.
import { useSyncExternalStore } from "react";
import type { Release } from "@/lib/release";

export type UpdateState = {
  /** Always false: the fork does not check for updates. */
  enabled: boolean;
  /** Always null: no release is ever offered, so UpdateCard renders nothing. */
  available: (Release & { apk: string }) | null;
  /** Always null: nothing is ever downloaded. */
  progress: number | null;
};

const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** The one state the fork reports: no check, no release, no download. */
export const FIXED_STATE: UpdateState = { enabled: false, available: null, progress: null };

export const useUpdate = () => useSyncExternalStore(subscribe, () => FIXED_STATE);
export const getUpdate = () => FIXED_STATE;

/** Kept for callers (Settings, app start): does nothing in the fork. */
export async function checkForUpdate(): Promise<void> {}
/** Kept for callers: nothing to switch off. */
export async function setUpdateCheck(): Promise<void> {}
/** Kept for callers: nothing was shown, so nothing to put off. */
export function putOffUpdate(): void {}
/** Kept for callers: there is never an APK to install. */
export async function installUpdate(): Promise<void> {}