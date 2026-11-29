import { createRemoteJWKSet, customFetch, errors, jwtVerify } from 'jose';

const scopeToken = /^[\x21\x23-\x5B\x5D-\x7E]+$/;
const identity = /^[^\x00-\x1F\x7F]{1,255}$/u;

function checkHttps(value, name) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new TypeError(`${name} must be an HTTPS URL without credentials or a fragment`);
  }
  return url;
}

export function readBearer(request) {
  const header = request.headers.get('authorization');
  return header?.match(/^Bearer ([A-Za-z0-9._~+\/-]+=*)$/i)?.[1];
}

/** Verifies JWT access tokens issued by the configured authorization server. */
export function createOAuthAuthenticator({
  issuer,
  jwksUri,
  resource,
  tenantClaim = 'tenant_id',
  entitlementsClaim = 'entitlements',
  requiredType = 'at+jwt',
  algorithms = ['RS256', 'ES256'],
  fetcher = fetch,
}) {
  checkHttps(issuer, 'issuer');
  checkHttps(resource, 'resource');
  const keysUrl = checkHttps(jwksUri, 'jwksUri');
  const allowedAlgorithms = new Set(['RS256', 'PS256', 'ES256', 'EdDSA']);
  if (!algorithms.length || algorithms.some((algorithm) => !allowedAlgorithms.has(algorithm))) {
    throw new TypeError('Use an allowed asymmetric JWT signing algorithm');
  }
  const keys = createRemoteJWKSet(keysUrl, {
    timeoutDuration: 3500,
    [customFetch]: (url, options) => fetcher(url, { ...options, redirect: 'error' }),
  });

  return async (request) => {
    const token = readBearer(request);
    if (!token || token.length > 8192) return null;
    let payload;
    try {
      ({ payload } = await jwtVerify(token, keys, {
        issuer,
        audience: resource,
        algorithms,
        typ: requiredType,
        requiredClaims: ['sub', 'exp', 'iat', tenantClaim],
        clockTolerance: 5,
      }));
    } catch (error) {
      if (error instanceof errors.JOSEError && [
        'ERR_JWT_EXPIRED', 'ERR_JWT_CLAIM_VALIDATION_FAILED', 'ERR_JWT_INVALID', 'ERR_JWS_INVALID',
        'ERR_JOSE_ALG_NOT_ALLOWED', 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED', 'ERR_JWKS_NO_MATCHING_KEY',
      ].includes(error.code)) return null;
      throw error;
    }
    const tenant = payload[tenantClaim];
    if (typeof tenant !== 'string' || !identity.test(tenant)
      || typeof payload.sub !== 'string' || !identity.test(payload.sub)
      || !Number.isFinite(payload.iat) || payload.iat > Date.now() / 1000 + 5) return null;
    const scopes = typeof payload.scope === 'string' ? payload.scope.split(' ').filter(Boolean) : [];
    const entitlements = payload[entitlementsClaim] ?? [];
    if (scopes.length > 128 || scopes.some((scope) => scope.length > 128 || !scopeToken.test(scope))
      || !Array.isArray(entitlements) || entitlements.length > 128
      || entitlements.some((item) => typeof item !== 'string' || item.length > 128 || !scopeToken.test(item))) return null;
    return { issuer, tenant, subject: payload.sub, scopes: [...new Set(scopes)], entitlements: [...new Set(entitlements)] };
  };
}

export function resourceMetadataUrl(resource) {
  const { origin, pathname } = new URL(resource);
  return `${origin}/.well-known/oauth-protected-resource${pathname === '/' ? '' : pathname}`;
}

export function protectedResourceMetadata({ resource, issuer, scopes = [] }) {
  checkHttps(resource, 'resource');
  checkHttps(issuer, 'issuer');
  return {
    resource,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    ...(scopes.length && { scopes_supported: scopes }),
  };
}

export function bearerChallenge({ resource, issuer, scope, error }) {
  const quote = (value) => `"${value.replace(/["\\]/g, '\\$&')}"`;
  const params = [];
  if (resource && issuer) params.push(`resource_metadata=${quote(resourceMetadataUrl(resource))}`);
  if (scope) {
    if (!scope.split(' ').every((value) => scopeToken.test(value))) throw new TypeError('Invalid scope');
    params.push(`scope=${quote(scope)}`);
  }
  if (error) params.push(`error=${quote(error)}`);
  return params.length ? `Bearer ${params.join(', ')}` : 'Bearer';
}
