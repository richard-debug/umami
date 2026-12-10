import { timingSafeEqual } from 'node:crypto';
import { isbot } from 'isbot';
import { after } from 'next/server';
import { checkAuth } from '@/lib/auth';
import { getBlocklist } from '@/lib/blocklist';
import clickhouse from '@/lib/clickhouse';
import { type CollectionCache, resolveIdentifiedSession } from '@/lib/collection-session';
import { CACHE_TOKEN_TYPE, COLLECTION_TYPE, EVENT_TYPE, FIELD_LENGTH } from '@/lib/constants';
import { hash, secret } from '@/lib/crypto';
import { getClientInfo, hasBlockedIp } from '@/lib/detect';
import { truncateString } from '@/lib/format';
import { getIpAddress } from '@/lib/ip';
import { createToken, parseToken } from '@/lib/jwt';
import { fetchWebsite } from '@/lib/load';
import { parseRequest } from '@/lib/request';
import { badRequest, forbidden, json, serverError } from '@/lib/response';
import { safeDecodeURI, safeDecodeURIComponent } from '@/lib/url';
import {
  createSession,
  saveEvent,
  saveIpReputationHits,
  saveSessionData,
  saveSessionLink,
  tryClaimAnonymousSession,
  updateSession,
} from '@/queries/sql';
import { collectionSchema } from './request-schema';

interface Cache extends CollectionCache {
  ipHash?: string;
  reputationAt?: number;
}

const REPUTATION_RECHECK_INTERVAL = 24 * 60 * 60;

/**
 * Whether this request demonstrably arrived through the deployment's own proxy.
 *
 * Forwarding headers are self-asserted. `cf-connecting-ip` is authoritative only on a
 * request that actually transited Cloudflare — anyone who finds the origin address can
 * connect to it directly and send whatever they like. Pinning `CLIENT_IP_HEADER` narrows
 * which header is read; it does not establish that the proxy set it.
 *
 * `TRUSTED_PROXY_SECRET` closes that: `Header-Name: value`, where the proxy injects the
 * header (a Cloudflare Transform Rule, for instance) and requests arriving without it are
 * not believed. Without the secret the only remaining guarantee is network-level — the
 * origin being unreachable except through the proxy — so we at least refuse to persist an
 * address sourced from whichever of a dozen forgeable headers happened to be present.
 */
function isProxiedRequest(request: Request) {
  const secret = process.env.TRUSTED_PROXY_SECRET;

  if (!secret) {
    // No proof available. Require the operator to have named their proxy's header rather
    // than letting getIpAddress() walk the full candidate list for data we store.
    return !!process.env.CLIENT_IP_HEADER;
  }

  const separator = secret.indexOf(':');

  if (separator < 1) {
    return false;
  }

  const expected = secret.slice(separator + 1).trim();
  const actual = request.headers.get(secret.slice(0, separator).trim()) ?? '';

  if (!expected || actual.length !== expected.length) {
    return false;
  }

  return timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

/**
 * The IP to persist on the session row.
 *
 * /api/send is unauthenticated, so a payload-supplied `ip` is caller-controlled and must
 * not be stored on the strength of the request alone — only an authenticated server-side
 * caller may assert a client IP on someone else's behalf. A header-derived address is only
 * stored when the request came through the proxy that is supposed to set it.
 *
 * This is deliberately narrower than the `ip` returned by getClientInfo(), which upstream
 * also feeds into the session hash and the geolocation lookup.
 */
async function getSessionIp(request: Request, payloadIp?: string) {
  if (process.env.DISABLE_CLIENT_IP) {
    return undefined;
  }

  if (payloadIp) {
    return (await checkAuth(request)) ? payloadIp : undefined;
  }

  return isProxiedRequest(request) ? getIpAddress(request.headers) : undefined;
}

export async function POST(request: Request) {
  try {
    const { body, error } = await parseRequest(request, collectionSchema, { skipAuth: true });

    if (error) {
      return error();
    }

    const { type, payload } = body;

    if (type === 'error') {
      const { collectError } = await import('@/lib/errors/collect');
      return collectError(request, payload);
    }

    const {
      website: websiteId,
      pixel: pixelId,
      link: linkId,
      hostname,
      screen,
      language,
      url,
      referrer,
      name,
      data,
      title,
      tag,
      timestamp,
      id,
      salt,
      lcp,
      inp,
      cls,
      fcp,
      ttfb,
    } = payload;

    const sourceId = websiteId || pixelId || linkId;

    // Cache check
    let cache: Cache | null = null;

    if (websiteId) {
      const cacheHeader = request.headers.get('x-umami-cache');

      if (cacheHeader) {
        const result = await parseToken(cacheHeader, secret());

        if (result?.type === CACHE_TOKEN_TYPE && result.websiteId === websiteId) {
          cache = result;
        }
      }

      // Find website. Account collection blocks are enforced by the cloud gateway.
      if (!cache?.websiteId) {
        const website = await fetchWebsite(websiteId);

        if (!website) {
          return badRequest({ message: 'Website not found.' });
        }
      }
    }

    // Carried forward in the cache token so repeat identify calls skip identity writes
    let sessionLinkId = cache?.sessionLinkId;

    // Client info
    const { ip, userAgent, device, browser, os, country, region, city } = await getClientInfo(
      request,
      payload,
    );

    // Bot check
    if (!process.env.DISABLE_BOT_CHECK && isbot(userAgent)) {
      return json({ beep: 'boop' });
    }

    // IP block
    if (await hasBlockedIp(ip)) {
      return forbidden();
    }

    const sessionIp = await getSessionIp(request, payload.ip);
    const now = Math.floor(Date.now() / 1000);
    const createdAt = timestamp !== undefined ? new Date(timestamp * 1000) : new Date();
    const distinctId = truncateString(id, FIELD_LENGTH.distinctId);

    const { sessionId, visitId, iat, sessionDrift } = await resolveIdentifiedSession({
      websiteId,
      sourceId,
      ip,
      userAgent,
      distinctId,
      salt,
      createdAt,
      cache,
      historical: timestamp !== undefined,
      claimSession: tryClaimAnonymousSession,
    });

    const shouldEnsureSession = !clickhouse.enabled && sessionDrift;

    // The cache token is a plain signed JWT, so it carries a hash rather than the address.
    const ipHash = sessionIp ? hash(sessionIp) : undefined;
    const willWriteSession =
      !clickhouse.enabled && (!cache?.sessionId || shouldEnsureSession || cache.ipHash !== ipHash);

    if (process.env.DEBUG_SESSION_IP === '1') {
      const configuredIpHeader = process.env.CLIENT_IP_HEADER;

      // Do not log the address, hashes, or shared secret. This trace only records the
      // decisions needed to diagnose why a session IP was not persisted.
      console.info(
        '[DEBUG-session-ip-a83f]',
        JSON.stringify({
          clientIpDisabled: Boolean(process.env.DISABLE_CLIENT_IP),
          configuredIpHeader: configuredIpHeader || null,
          configuredIpHeaderPresent: Boolean(
            configuredIpHeader && request.headers.has(configuredIpHeader),
          ),
          trustedProxySecretConfigured: Boolean(process.env.TRUSTED_PROXY_SECRET),
          proxyAccepted: payload.ip ? null : isProxiedRequest(request),
          payloadIpPresent: Boolean(payload.ip),
          sessionIpResolved: Boolean(sessionIp),
          clickhouseEnabled: clickhouse.enabled,
          cachedSessionPresent: Boolean(cache?.sessionId),
          cachedIpHashPresent: Boolean(cache?.ipHash),
          willWriteSession,
        }),
      );
    }

    // Create a session if not found. Also re-run when upstream detects cache/session drift
    // or the client IP no longer matches the signed token. This preserves upstream's fresh
    // visit behavior while allowing the upsert to refresh session.ip.
    if (willWriteSession) {
      await createSession({
        id: sessionId,
        websiteId: sourceId,
        browser,
        os,
        device,
        screen,
        language,
        country,
        region,
        city,
        ip: sessionIp,
        distinctId,
        createdAt,
      });
    }

    if (type === COLLECTION_TYPE.event) {
      const base = hostname ? `https://${hostname}` : 'https://localhost';
      const currentUrl = new URL(url, base);

      let urlPath =
        currentUrl.pathname === '/undefined' ? '' : currentUrl.pathname + currentUrl.hash;
      const urlQuery = currentUrl.search.substring(1);
      const urlDomain = currentUrl.hostname.replace(/^www\./, '');

      let referrerPath: string;
      let referrerQuery: string;
      let referrerDomain: string;

      // UTM Params
      const utmSource = currentUrl.searchParams.get('utm_source');
      const utmMedium = currentUrl.searchParams.get('utm_medium');
      const utmCampaign = currentUrl.searchParams.get('utm_campaign');
      const utmContent = currentUrl.searchParams.get('utm_content');
      const utmTerm = currentUrl.searchParams.get('utm_term');

      // Click IDs
      const gclid = currentUrl.searchParams.get('gclid');
      const fbclid = currentUrl.searchParams.get('fbclid');
      const msclkid = currentUrl.searchParams.get('msclkid');
      const ttclid = currentUrl.searchParams.get('ttclid');
      const lifatid = currentUrl.searchParams.get('li_fat_id');
      const twclid = currentUrl.searchParams.get('twclid');

      if (process.env.REMOVE_TRAILING_SLASH) {
        // Never strip the root slash, otherwise the home page is saved with an empty path
        urlPath = urlPath.replace(/(?!^)\/(?=(#.*)?$)/, '');
      }

      if (referrer) {
        // Canonicalize the event domain (lowercase, punycode, no port) so it
        // compares correctly against the parsed referrer hostname
        let eventDomain = urlDomain;
        if (hostname) {
          try {
            eventDomain = new URL(`https://${hostname}`).hostname.replace(/^www\./, '');
          } catch {
            eventDomain = hostname.replace(/^www\./, '');
          }
        }
        // Resolve path-only referrers against the event's domain, not the localhost fallback
        const referrerUrl = new URL(referrer, eventDomain ? `https://${eventDomain}` : base);

        referrerPath = referrerUrl.pathname;
        referrerQuery = referrerUrl.search.substring(1);
        referrerDomain = referrerUrl.hostname.replace(/^www\./, '');

        // Never save the referrer domain for self-referrals
        if (referrerDomain === eventDomain) {
          referrerDomain = undefined;
        }
      }

      const eventType = linkId
        ? EVENT_TYPE.linkEvent
        : pixelId
          ? EVENT_TYPE.pixelEvent
          : name
            ? EVENT_TYPE.customEvent
            : EVENT_TYPE.pageView;

      await saveEvent({
        websiteId: sourceId,
        sessionId,
        visitId,
        eventType,
        createdAt,

        // Page
        pageTitle: safeDecodeURIComponent(title),
        hostname: hostname || urlDomain,
        urlPath: safeDecodeURI(urlPath),
        urlQuery,
        referrerPath: safeDecodeURI(referrerPath),
        referrerQuery,
        referrerDomain,

        // Session
        distinctId,
        browser,
        os,
        device,
        screen,
        language,
        country,
        region,
        city,

        // Events
        eventName: name,
        eventData: data,
        tag,

        // UTM
        utmSource,
        utmMedium,
        utmCampaign,
        utmContent,
        utmTerm,

        // Click IDs
        gclid,
        fbclid,
        msclkid,
        ttclid,
        lifatid,
        twclid,
      });
    } else if (type === COLLECTION_TYPE.identify) {
      if (websiteId && distinctId) {
        const newLinkId = hash(sessionId, distinctId);

        if (sessionLinkId !== newLinkId) {
          // Best-effort: identity link failures must not block the session data write below.
          try {
            await Promise.all([
              saveSessionLink({
                websiteId,
                sessionId,
                distinctId,
                createdAt,
              }),
              updateSession({
                websiteId,
                sessionId,
                distinctId,
              }),
            ]);
            sessionLinkId = newLinkId;
          } catch (e) {
            // eslint-disable-next-line no-console
            console.error('Failed to save session link:', e);
          }
        }
      }

      if (data) {
        await saveSessionData({
          websiteId,
          sessionId,
          sessionData: data,
          distinctId,
          createdAt,
        });
      }
    } else if (type === COLLECTION_TYPE.performance) {
      const base = hostname ? `https://${hostname}` : 'https://localhost';
      const currentUrl = new URL(url, base);
      const urlPath = currentUrl.pathname === '/undefined' ? '' : currentUrl.pathname;

      await saveEvent({
        websiteId: sourceId,
        sessionId,
        visitId,
        urlPath,
        pageTitle: safeDecodeURIComponent(title),
        eventType: EVENT_TYPE.performance,
        browser,
        os,
        device,
        screen,
        language,
        country,
        region,
        city,
        lcp,
        inp,
        cls,
        fcp,
        ttfb,
        createdAt,
      });
    }

    const shouldCheckReputation = Boolean(
      websiteId &&
        sessionIp &&
        !process.env.DISABLE_IP_BLOCKLIST &&
        (!cache?.reputationAt ||
          cache.ipHash !== ipHash ||
          now - cache.reputationAt >= REPUTATION_RECHECK_INTERVAL),
    );
    const reputationAt = shouldCheckReputation ? now : cache?.reputationAt;
    const token = createToken(
      {
        websiteId,
        sessionId,
        visitId,
        iat,
        sessionLinkId,
        ipHash,
        reputationAt,
        type: CACHE_TOKEN_TYPE,
      },
      secret(),
    );

    // Feed refreshes and history writes must never add latency to analytics ingestion.
    // Capture server receipt time instead of the caller-controlled event timestamp so a
    // forged payload cannot move observations into an arbitrary reporting period.
    if (websiteId && sessionIp && shouldCheckReputation) {
      const observedAt = new Date();

      after(async () => {
        try {
          const reputation = (await getBlocklist()).evaluate(sessionIp);

          if (reputation.status === 'listed') {
            await saveIpReputationHits({
              websiteId,
              ip: sessionIp,
              sources: reputation.sources,
              observedAt,
            });
          }
        } catch {
          // Reputation history is enrichment. A feed or database failure must not turn a
          // successful analytics request into an error, and logs must not reveal the IP.
          console.error('[ip-reputation] Failed to record a reputation observation.');
        }
      });
    }

    return json({ cache: token, sessionId, visitId });
  } catch (e) {
    return serverError(e);
  }
}
