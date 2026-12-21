import { config } from '../../config';
import { haversineKm } from '../../common/geo';
import { Point } from '../../common/validate';

export interface EtaInput {
  status: string;
  pickup: Point;
  dropoff: Point;
  rider?: Point | null;
  riderAssigned: boolean;
  acceptedAt?: Date | null;
  createdAt?: Date | null;
  now?: Date;
}

export interface Eta {
  eta_seconds: number | null;
  eta_at: string | null;
  basis: string;
  distance_to_next_stop_km: number | null;
}

export function travelSeconds(a: Point, b: Point): number {
  const km = haversineKm(a, b) * config.eta.roadFactor;
  return (km / config.eta.speedKmh) * 3600;
}

/**
 * ETA from real coordinates (rider -> restaurant -> customer) plus remaining kitchen prep time.
 * Pure function: no I/O, so it is cheap to recompute on every rider ping.
 */
export function computeEta(i: EtaInput): Eta {
  const now = i.now ?? new Date();
  const done = (secs: number | null, basis: string, dist: number | null): Eta => ({
    eta_seconds: secs === null ? null : Math.max(0, Math.round(secs)),
    eta_at: secs === null ? null : new Date(now.getTime() + Math.max(0, secs) * 1000).toISOString(),
    basis,
    distance_to_next_stop_km: dist === null ? null : Math.round(dist * 1000) / 1000,
  });

  if (i.status === 'CANCELLED') return done(null, 'cancelled', null);
  if (i.status === 'DELIVERED') return done(0, 'delivered', 0);

  if (i.status === 'PICKED_UP') {
    const from = i.rider ?? i.pickup;
    return done(travelSeconds(from, i.dropoff), i.rider ? 'rider_to_customer' : 'restaurant_to_customer', haversineKm(from, i.dropoff));
  }

  // PLACED / ACCEPTED / READY: kitchen prep + rider pickup leg + delivery leg
  const prepTotal = config.eta.prepMinutes * 60;
  let prepRemaining = 0;
  if (i.status === 'READY') prepRemaining = 0;
  else {
    const start = (i.status === 'PLACED' ? null : i.acceptedAt) ?? null;
    prepRemaining = start ? Math.max(0, prepTotal - (now.getTime() - start.getTime()) / 1000) : prepTotal;
  }
  const delivery = travelSeconds(i.pickup, i.dropoff);
  if (i.riderAssigned && i.rider) {
    const toPickup = travelSeconds(i.rider, i.pickup);
    return done(Math.max(prepRemaining, toPickup) + delivery, 'rider_to_restaurant_to_customer', haversineKm(i.rider, i.pickup));
  }
  return done(prepRemaining + delivery, i.riderAssigned ? 'rider_location_unknown' : 'no_rider_assigned', haversineKm(i.pickup, i.dropoff));
}
