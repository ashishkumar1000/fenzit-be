import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  PlacesProvider,
  PlaceSuggestion,
  ResolvedPlace,
  ForwardGeocodedPlace,
  ReverseGeocodedAddress,
} from './places-provider';
import { PlacesRateLimitStore } from './places-rate-limit.store';
import { ErrorCode } from '../common/enums/error-code.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';

// Default autosuggest budget — override per environment via the
// PLACES_AUTOSUGGEST_RATE_LIMIT_* env vars (declared in app.module.ts), so it
// can be retuned without a redeploy. Autosuggest is typed-ahead (fires per
// keystroke), so the budget is far higher than resolve's. Exported so tests
// (e2e rate-limit case) don't hardcode a duplicate magic number.
export const RATE_LIMIT_WINDOW_SECONDS = 60;
export const RATE_LIMIT_MAX = 30;

// Default resolve budget — override per environment via the
// PLACES_RESOLVE_RATE_LIMIT_* env vars. Resolve fires once per selection
// (not per keystroke), so its budget is independent from — and much lower
// than — autosuggest's. Exported so tests (e2e rate-limit case) don't
// hardcode a duplicate magic number.
export const RESOLVE_RATE_LIMIT_WINDOW_SECONDS = 60;
export const RESOLVE_RATE_LIMIT_MAX = 10;

// Default reverse-geocode budget — override per environment via the
// PLACES_REVERSE_RATE_LIMIT_* env vars. Reverse fires once per settled map
// pan (never per frame), so its budget matches resolve's.
export const REVERSE_RATE_LIMIT_WINDOW_SECONDS = 60;
export const REVERSE_RATE_LIMIT_MAX = 10;

// Bulk-import forward geocode budget (CAP-3). Per user, not per tenant: Fenzit
// staff work across many companies, an owner looks up their own sheet, and the
// limit protects the Google key from a runaway script. Override via
// PLACES_GEOCODE_RATE_LIMIT_*.
/** Joins the filled parts with commas. Blank parts are left out. */
function joinParts(parts: string[]): string {
  return parts.filter((part) => part !== '').join(', ');
}

/** The not-found shape, used before any lookup has run. */
const NO_PLACE: ForwardGeocodedPlace = {
  formattedAddress: null,
  latitude: null,
  longitude: null,
  approximate: false,
  city: null,
  state: null,
  pincode: null,
};

export interface GeocodeAddressParts {
  name?: string;
  address: string;
  city?: string;
  state?: string;
  pincode?: string;
}

const GEOCODE_RATE_LIMIT_WINDOW_SECONDS = 60;
export const GEOCODE_RATE_LIMIT_MAX = 60;

export interface AutosuggestResult {
  suggestions: PlaceSuggestion[];
}

@Injectable()
export class PlacesService {
  private readonly logger = new Logger(PlacesService.name);

  constructor(
    private readonly placesProvider: PlacesProvider,
    private readonly rateLimitStore: PlacesRateLimitStore,
    private readonly configService: ConfigService,
  ) {}

  async autosuggest(
    user: RequestUser,
    query: string,
    sessionToken: string,
  ): Promise<AutosuggestResult> {
    const tenantKey = user.tenantId ?? user.userId;
    const budget = this.rateLimitBudget(
      'PLACES_AUTOSUGGEST_RATE_LIMIT_WINDOW_SECONDS',
      'PLACES_AUTOSUGGEST_RATE_LIMIT_MAX',
      RATE_LIMIT_WINDOW_SECONDS,
      RATE_LIMIT_MAX,
    );

    await this.enforceRateLimit(
      `${tenantKey}:autosuggest`,
      budget.windowSeconds,
      budget.max,
      'autosuggest',
      'Unable to fetch address suggestions right now',
    );

    try {
      const suggestions = await this.placesProvider.autosuggest(
        query,
        sessionToken,
        'IN',
      );
      return { suggestions };
    } catch (error) {
      this.throwUpstreamError(
        'Places provider failed to return suggestions:',
        error,
        'Unable to fetch address suggestions right now',
      );
    }
  }

  async resolve(
    user: RequestUser,
    placeId: string,
    sessionToken: string,
  ): Promise<ResolvedPlace> {
    const tenantKey = user.tenantId ?? user.userId;
    const upstreamMessage = 'Unable to resolve the selected address right now';
    const budget = this.rateLimitBudget(
      'PLACES_RESOLVE_RATE_LIMIT_WINDOW_SECONDS',
      'PLACES_RESOLVE_RATE_LIMIT_MAX',
      RESOLVE_RATE_LIMIT_WINDOW_SECONDS,
      RESOLVE_RATE_LIMIT_MAX,
    );

    await this.enforceRateLimit(
      `${tenantKey}:resolve`,
      budget.windowSeconds,
      budget.max,
      'resolve',
      upstreamMessage,
    );

    let resolved: ResolvedPlace;
    try {
      resolved = await this.placesProvider.resolve(placeId, sessionToken, 'IN');
    } catch (error) {
      this.throwUpstreamError(
        'Places provider failed to resolve place:',
        error,
        upstreamMessage,
      );
    }

    // Runtime guard on the ResolvedPlace contract ("always real numbers,
    // never null/placeholder"): `number` in the type is doc-level only — a
    // provider parsing external JSON (e.g. GooglePlacesProvider) could return
    // NaN/Infinity, which `typeof === 'number'` checks do not catch, or a
    // finite-but-geographically-invalid value (lat outside [-90,90], lng
    // outside [-180,180]) that would pass through to clients otherwise.
    if (
      !Number.isFinite(resolved.latitude) ||
      !Number.isFinite(resolved.longitude) ||
      resolved.latitude < -90 ||
      resolved.latitude > 90 ||
      resolved.longitude < -180 ||
      resolved.longitude > 180
    ) {
      this.throwUpstreamError(
        `Places provider returned invalid coordinates for placeId ${placeId}:`,
        new Error(
          `latitude=${resolved.latitude} longitude=${resolved.longitude}`,
        ),
        upstreamMessage,
      );
    }

    return resolved;
  }

  /**
   * Reverse geocodes raw coordinates into an address (Story 15.4's
   * map-picker pin row). No session token (Geocoding API has none) — the
   * per-endpoint rate limit bounds abuse instead. A point with no address
   * is a 200 with the null-address shape, per the provider contract.
   */
  async reverse(
    user: RequestUser,
    latitude: number,
    longitude: number,
  ): Promise<ReverseGeocodedAddress> {
    const tenantKey = user.tenantId ?? user.userId;
    const upstreamMessage = 'Unable to read the pinned address right now';
    const budget = this.rateLimitBudget(
      'PLACES_REVERSE_RATE_LIMIT_WINDOW_SECONDS',
      'PLACES_REVERSE_RATE_LIMIT_MAX',
      REVERSE_RATE_LIMIT_WINDOW_SECONDS,
      REVERSE_RATE_LIMIT_MAX,
    );

    await this.enforceRateLimit(
      `${tenantKey}:reverse`,
      budget.windowSeconds,
      budget.max,
      'reverse',
      upstreamMessage,
    );

    try {
      return await this.placesProvider.reverseGeocode(latitude, longitude);
    } catch (error) {
      this.throwUpstreamError(
        'Places provider failed to reverse geocode:',
        error,
        upstreamMessage,
      );
    }
  }

  /**
   * Forward geocodes a typed address for the bulk-import screen (CAP-3).
   * Guarded by `places.search` at the controller, so a company owner and a
   * staff member both reach it. Not-found is a 200 with null coordinates.
   * Budget is per user, not per tenant.
   */
  async geocodeAddress(
    user: RequestUser,
    parts: GeocodeAddressParts,
  ): Promise<ForwardGeocodedPlace> {
    // The lookup runs for a company's customers, so the request must name one:
    // a member's own company, or staff's X-Company-Id (honoured for platform
    // admins by the guard).
    if (!user.tenantId) {
      throw new BadRequestException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message: 'Company setup required before managing customers',
      });
    }
    // Only parts with text count as filled. The street is what the lookup is
    // built around: a blank street with a city or PIN must not match a place.
    const filled = (part: string | undefined): string => (part ?? '').trim();
    const street = filled(parts.address);
    // Every filled part goes into one query, so the match uses all the data.
    const state = filled(parts.state);
    // First try: every filled part, the customer's name included, so the
    // match uses all the data. If Google finds nothing, retry with just the
    // street and state, which often matches a locality the name confuses.
    const fullQuery = joinParts([
      filled(parts.name),
      street,
      filled(parts.city),
      state,
      filled(parts.pincode),
    ]);
    const fallbackQuery = joinParts([street, state]);
    const queries =
      fallbackQuery === fullQuery ? [fullQuery] : [fullQuery, fallbackQuery];
    const upstreamMessage =
      'Unable to find coordinates for this address right now';
    const budget = this.rateLimitBudget(
      'PLACES_GEOCODE_RATE_LIMIT_WINDOW_SECONDS',
      'PLACES_GEOCODE_RATE_LIMIT_MAX',
      GEOCODE_RATE_LIMIT_WINDOW_SECONDS,
      GEOCODE_RATE_LIMIT_MAX,
    );

    await this.enforceRateLimit(
      `${user.userId}:geocode`,
      budget.windowSeconds,
      budget.max,
      'geocode',
      upstreamMessage,
    );

    // Nothing to look up without a street: not found, and no provider call.
    if (street === '')
      return {
        formattedAddress: null,
        latitude: null,
        longitude: null,
        approximate: false,
        city: null,
        state: null,
        pincode: null,
      };

    // One budget unit per request, however many lookups it takes.
    let result: ForwardGeocodedPlace = NO_PLACE;
    for (const query of queries) {
      try {
        result = await this.placesProvider.forwardGeocode(query);
      } catch (error) {
        this.throwUpstreamError(
          'Places provider failed to forward geocode:',
          error,
          upstreamMessage,
        );
      }
      if (result.latitude !== null) break;
    }
    // Contract guard (same idea as resolve()): never pass a half or out-of-range
    // coordinate pair to the client, whatever the provider returned.
    const { latitude, longitude } = result;
    const bothNull = latitude === null && longitude === null;
    const bothValid =
      typeof latitude === 'number' &&
      typeof longitude === 'number' &&
      Number.isFinite(latitude) &&
      Number.isFinite(longitude) &&
      latitude >= -90 &&
      latitude <= 90 &&
      longitude >= -180 &&
      longitude <= 180;
    if (!bothNull && !bothValid) {
      this.throwUpstreamError(
        'Places provider returned invalid forward-geocode coordinates',
        new Error('invalid forward-geocode coordinates'),
        upstreamMessage,
      );
    }
    return result;
  }

  /**
   * Resolves a rate-limit budget from config/env, falling back to the
   * hardcoded defaults above when the optional env var is unset — so the
   * budgets can be retuned without a redeploy (see app.module.ts for the
   * declared env contract).
   */
  private rateLimitBudget(
    windowKey: string,
    maxKey: string,
    defaultWindowSeconds: number,
    defaultMax: number,
  ): { windowSeconds: number; max: number } {
    return {
      windowSeconds:
        this.configService.get<number>(windowKey) ?? defaultWindowSeconds,
      max: this.configService.get<number>(maxKey) ?? defaultMax,
    };
  }

  /**
   * Increments the rate-limit counter for `key` and throws the documented 429
   * envelope if the request would exceed `max` within `windowSeconds`. A
   * cache-backend hiccup on increment is mapped to the same documented
   * upstream-error 502 the provider-failure branches use, rather than
   * surfacing as an undocumented generic 500. `label` distinguishes the
   * failing endpoint in the log line (autosuggest vs resolve) and feeds the
   * caller-facing 429 message; it has no effect on the store key itself
   * (that's passed in via `key`).
   */
  private async enforceRateLimit(
    key: string,
    windowSeconds: number,
    max: number,
    label: string,
    upstreamMessage: string,
  ): Promise<void> {
    let requestCount: number;
    let windowRemainingSeconds: number;
    try {
      const result = await this.rateLimitStore.increment(key, windowSeconds);
      requestCount = result.count;
      windowRemainingSeconds = result.windowRemainingSeconds;
    } catch (error) {
      this.throwUpstreamError(
        `Places rate-limit store failed to increment (${label}):`,
        error,
        upstreamMessage,
      );
    }

    if (requestCount > max) {
      throw new HttpException(
        {
          error_code: ErrorCode.RATE_LIMITED,
          message: `Too many ${label} requests. Maximum ${max} requests allowed per ${windowSeconds} seconds.`,
          // Not sent as a body field: the global exception filter lifts this
          // key out of the envelope into a Retry-After response header, so
          // typeahead clients know how long to back off before retrying. The
          // value is the time REMAINING in the window (not its full length) —
          // the client can retry the moment the window actually resets.
          retryAfterSeconds: windowRemainingSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * Logs a proper stack trace and throws the documented 502 envelope.
   *
   * Node's `fetch` (undici) wraps the real network failure — DNS, TLS,
   * connection-refused, timeout — in `error.cause`, which `error.stack`
   * alone never includes. Without logging it separately, every network-level
   * failure looks identical in the logs ("TypeError: fetch failed"),
   * hiding the one detail needed to diagnose it.
   */
  private throwUpstreamError(
    logMessage: string,
    error: unknown,
    userMessage: string,
  ): never {
    this.logger.error(
      logMessage,
      error instanceof Error ? error.stack : String(error),
    );
    const cause = error instanceof Error ? error.cause : undefined;
    if (cause) {
      this.logger.error(
        'Caused by:',
        cause instanceof Error ? cause.stack : String(cause),
      );
    }
    throw new HttpException(
      {
        error_code: ErrorCode.PLACES_UPSTREAM_ERROR,
        message: userMessage,
      },
      HttpStatus.BAD_GATEWAY,
    );
  }
}
