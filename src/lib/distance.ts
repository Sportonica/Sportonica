// Android's approximate location is blurred by up to about 2 km and reports
// an accuracy of 2000 m. Anything this vague can't name a neighbourhood or
// support an exact distance.
const COARSE_ACCURACY_M = 1000;
const COARSE_SLACK_KM = 2;

export function isCoarseFix(accuracyM: number): boolean {
  return accuracyM > COARSE_ACCURACY_M;
}

/** "350 m", "1.4 km", or for a coarse fix "Nearby" / "About 4 km". */
export function distanceLabel(km: number, coarse = false): string {
  if (coarse) return km < COARSE_SLACK_KM ? "Nearby" : `About ${Math.round(km)} km`;
  return km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`;
}

/** Distance filter; a coarse fix gets slack so close places aren't hidden. */
export function isWithinKm(km: number, maxKm: number, coarse = false): boolean {
  return km <= maxKm + (coarse ? COARSE_SLACK_KM : 0);
}
