/**
 * Access tokens (stage 8): HS256 JWT with sub (user id), iat, exp, iss and aud, signed with JWT_SECRET.
 * Verification pins the algorithm and checks signature, expiry (server time), issuer, audience and the
 * presence and format of every required claim. No refresh tokens and no server-side revocation list:
 * a stolen token stays valid until it expires (documented MVP limitation).
 */
import jwt from "jsonwebtoken";

export const JWT_ALGORITHM = "HS256";
export const JWT_ISSUER = "slotin-backend";
export const JWT_AUDIENCE = "slotin-api";

export interface TokenSettings {
  secret: string;
  expiresInSeconds: number;
}

export interface IssuedToken {
  token: string;
  expiresAt: number;
}

/** Issues a token for `userId` at server time `nowSeconds`. */
export function issueToken(userId: number, settings: TokenSettings, nowSeconds: number): IssuedToken {
  const exp = nowSeconds + settings.expiresInSeconds;
  const token = jwt.sign({ iat: nowSeconds, exp }, settings.secret, {
    algorithm: JWT_ALGORITHM,
    subject: String(userId),
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
  });
  return { token, expiresAt: exp };
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

/** User id of a valid token, or null for any invalid, expired or malformed token. */
export function verifyToken(token: string, secret: string, nowSeconds: number): number | null {
  let payload: unknown;
  try {
    payload = jwt.verify(token, secret, {
      algorithms: [JWT_ALGORITHM],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      clockTimestamp: nowSeconds,
      clockTolerance: 0,
    });
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null) return null;
  const { sub, iat, exp, iss, aud } = payload as Record<string, unknown>;
  if (typeof sub !== "string" || !/^[1-9][0-9]{0,15}$/.test(sub)) return null;
  if (!isInt(iat) || !isInt(exp) || exp <= iat || iat > nowSeconds) return null;
  if (iss !== JWT_ISSUER || aud !== JWT_AUDIENCE) return null;
  const id = Number(sub);
  return Number.isSafeInteger(id) ? id : null;
}
