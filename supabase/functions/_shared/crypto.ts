/**
 * Application-Level Encryption at Rest (AES-256-GCM)
 *
 * Encrypts sensitive OAuth tokens (`user_tokens.access_token`, `user_tokens.refresh_token`)
 * before persisting to Postgres, using a server-only `TOKEN_ENCRYPTION_KEY` secret.
 *
 * Format: `enc:v1:<base64(12-byte IV)>:<base64(ciphertext + 16-byte GCM tag)>`
 * 100% backward-compatible: `decryptSecret()` transparently returns legacy plaintext
 * values that do not start with `enc:v1:`.
 */

const PREFIX = "enc:v1:";
let cachedKey: CryptoKey | null = null;
let cachedRawSecret: string | null = null;

function toBase64(bytes: Uint8Array): string {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) {
        bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
        out[i] = bin.charCodeAt(i);
    }
    return out;
}

async function getAesKey(): Promise<CryptoKey | null> {
    const raw = (Deno.env.get("TOKEN_ENCRYPTION_KEY") || "").trim();
    if (!raw) return null;
    if (cachedKey && cachedRawSecret === raw) return cachedKey;

    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
    cachedKey = await crypto.subtle.importKey(
        "raw",
        digest,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"]
    );
    cachedRawSecret = raw;
    return cachedKey;
}

export function isEncryptedSecret(value: string | null | undefined): boolean {
    return typeof value === "string" && value.startsWith(PREFIX);
}

export async function encryptSecret(plaintext: string | null | undefined): Promise<string> {
    if (!plaintext) return "";
    if (isEncryptedSecret(plaintext)) return plaintext;

    const key = await getAesKey();
    if (!key) {
        // Fallback for BYOK self-hosters who have not configured TOKEN_ENCRYPTION_KEY yet
        return plaintext;
    }

    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(plaintext);
    const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);
    return `${PREFIX}${toBase64(iv)}:${toBase64(new Uint8Array(cipherBuf))}`;
}

export async function decryptSecret(value: string | null | undefined): Promise<string> {
    if (!value) return "";
    if (!isEncryptedSecret(value)) return value;

    const key = await getAesKey();
    if (!key) {
        throw new Error("Encrypted token encountered, but TOKEN_ENCRYPTION_KEY is not configured.");
    }

    const body = value.slice(PREFIX.length);
    const sepIdx = body.indexOf(":");
    if (sepIdx <= 0) {
        throw new Error("Malformed encrypted token payload.");
    }

    const iv = fromBase64(body.slice(0, sepIdx));
    const ciphertext = fromBase64(body.slice(sepIdx + 1));
    const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
    return new TextDecoder().decode(plainBuf);
}
