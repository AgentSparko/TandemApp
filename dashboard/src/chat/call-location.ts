export type LocationMode = 'off' | 'ask' | 'call';
export interface DeviceFix {
  lat: number;
  lon: number;
  accuracy_m?: number;
  approximate?: boolean;
  timezone?: string;
}
export type LocationResult =
  | { status: 'granted'; location: DeviceFix }
  | { status: 'denied' | 'unavailable' | 'timeout' };

export const locationConsent = 'Share location with this model? OpenStreetMap receives a rounded position to find your neighbourhood.';

/** No watcher or browser storage. Some WebViews never invoke either callback. */
export function locate(approximate = false): Promise<LocationResult> {
  return new Promise(resolve => {
    const timer = setTimeout(() => finish({ status: 'timeout' }), 10_000);
    function finish(answer: LocationResult) {
      clearTimeout(timer);
      resolve(answer);
    }
    try {
      if (!navigator.geolocation) return finish({ status: 'unavailable' });
      navigator.geolocation.getCurrentPosition(({ coords }) => {
        const round = (n: number) => Number(n.toFixed(approximate ? 2 : 3));
        finish({ status: 'granted', location: {
          lat: round(coords.latitude), lon: round(coords.longitude), approximate,
          accuracy_m: Math.round(coords.accuracy), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        } });
      }, e => finish({ status: e.code === 1 ? 'denied' : e.code === 3 ? 'timeout' : 'unavailable' }),
      { timeout: 10_000, maximumAge: 0, enableHighAccuracy: false });
    } catch {
      finish({ status: 'unavailable' });
    }
  });
}
