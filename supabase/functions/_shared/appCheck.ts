/**
 * Firebase App Check (Play Integrity) Server-Side Verifier
 *
 * Verifies the `X-Firebase-AppCheck` JWT against Google's official JWKS endpoint
 * (`https://firebaseappcheck.googleapis.com/v1/jwks`).
 *
 * Enforcement is controlled by `FIREBASE_APP_CHECK_ENFORCE=true` and
 * `FIREBASE_PROJECT_NUMBER=<number>` so open-source / BYOK local builds continue
 * working smoothly until Play Store / Play Integrity enforcement is turned on.
 */

const APP_CHECK_JWKS_URL = "https://firebaseappcheck.googleapis.com/v1/jwks";
let jwksCache: { keys: any[]; fetchedAt: number } | null = null;
const JWKS_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

function base64UrlToUint8Array(input: string): Uint8Array {
    const pad = "=".repeat((4 - (input.length % 4)) % 4);
    const b64 = (input + pad).replace(/-/g, "+").replace(/_/g, "/");
    const raw = atob(b64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
}

async function fetchJwks(): Promise<any[]> {
    if (jwksCache && Date.now() - jwksCache.fetchedAt < JWKS_TTL_MS) {
        return jwksCache.keys;
    }
    const res = await fetch(APP_CHECK_JWKS_URL);
    if (!res.ok) throw new Error(`Failed to fetch Firebase App Check JWKS (${res.status})`);
    const data = await res.json();
    const keys = Array.isArray(data?.keys) ? data.keys : [];
    jwksCache = { keys, fetchedAt: Date.now() };
    return keys;
}

export interface AppCheckResult {
    valid: boolean;
    enforced: boolean;
    skipped?: boolean;
    appId?: string;
    error?: string;
}

export async function verifyAppCheck(req: Request): Promise<AppCheckResult> {
    const enforce = (Deno.env.get("FIREBASE_APP_CHECK_ENFORCE") || "").toLowerCase() === "true";
    const projectNumber = (Deno.env.get("FIREBASE_PROJECT_NUMBER") || "").trim();
    const token = (req.headers.get("X-Firebase-AppCheck") || "").trim();

    if (!token) {
        if (!enforce) return { valid: true, enforced: false, skipped: true };
        return { valid: false, enforced: true, error: "Missing X-Firebase-AppCheck attestation token." };
    }

    if (!projectNumber) {
        if (!enforce) return { valid: true, enforced: false, skipped: true };
        return { valid: false, enforced: true, error: "FIREBASE_PROJECT_NUMBER not configured." };
    }

    try {
        const parts = token.split(".");
        if (parts.length !== 3) {
            return { valid: false, enforced: enforce, error: "Malformed App Check JWT." };
        }

        const header = JSON.parse(new TextDecoder().decode(base64UrlToUint8Array(parts[0])));
        const payload = JSON.parse(new TextDecoder().decode(base64UrlToUint8Array(parts[1])));
        const signature = base64UrlToUint8Array(parts[2]);

        if (header.alg !== "RS256" || !header.kid) {
            return { valid: false, enforced: enforce, error: "Unsupported App Check algorithm." };
        }

        const nowSec = Math.floor(Date.now() / 1000);
        if (typeof payload.exp !== "number" || payload.exp < nowSec) {
            return { valid: false, enforced: enforce, error: "App Check token expired." };
        }

        const expectedIssuer = `https://firebaseappcheck.googleapis.com/${projectNumber}`;
        const expectedAud = `projects/${projectNumber}`;
        const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
        if (payload.iss !== expectedIssuer || !audList.includes(expectedAud)) {
            return { valid: false, enforced: enforce, error: "App Check issuer/audience mismatch." };
        }

        const keys = await fetchJwks();
        const jwk = keys.find((k) => k.kid === header.kid);
        if (!jwk) {
            return { valid: false, enforced: enforce, error: "App Check signing key not found." };
        }

        const cryptoKey = await crypto.subtle.importKey(
            "jwk",
            jwk,
            { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
            false,
            ["verify"]
        );

        const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
        const sigOk = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, signature, signedData);
        if (!sigOk) {
            return { valid: false, enforced: enforce, error: "Invalid App Check signature." };
        }

        return { valid: true, enforced: enforce, appId: payload.sub };
    } catch (e: any) {
        if (!enforce) return { valid: true, enforced: false, skipped: true };
        return { valid: false, enforced: true, error: e?.message || "App Check verification error." };
    }
}
