import type { Env } from '../db/middleware';

export const WINDOWS_RECOVERY_TTL_MS = 24 * 60 * 60 * 1000;
export const WINDOWS_RECOVERY_PREFIX = 'windows-recovery-v1:';

type WindowsRecovery = {
  targetLocked: boolean;
  targetStamp: string | null;
  note: string | null;
};

export async function hmacHex(secret: string, value: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(value));
  return Array.from(new Uint8Array(sig), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function recoveryTargetStamp(env: Env, deviceId: string, deviceToken: string): Promise<string> {
  return hmacHex(env.DEVICE_TOKEN_SECRET || env.JWT_SECRET, `device-recovery-target:${JSON.stringify([deviceId, deviceToken])}`);
}

export function readWindowsRecoveryTarget(env: Env, deviceId: string, profileId: string, identityHash: string) {
  return env.DB.prepare(
    `SELECT device_token FROM devices
     WHERE id = ? AND profile_id = ? AND chrome_identity_hash = ? AND platform = 'windows'
       AND COALESCE(status, 'bound') = 'bound'`
  ).bind(deviceId, profileId, identityHash).first<{ device_token: string }>();
}

export async function signWindowsRecovery(env: Env, requestId: string, value: WindowsRecovery): Promise<string> {
  const payload = JSON.stringify(value);
  const signature = await hmacHex(env.DEVICE_TOKEN_SECRET || env.JWT_SECRET, `${WINDOWS_RECOVERY_PREFIX}${requestId}:${payload}`);
  return `${WINDOWS_RECOVERY_PREFIX}${signature}:${payload}`;
}

export async function readWindowsRecovery(env: Env, requestId: string, message?: string | null): Promise<WindowsRecovery | null> {
  if (!message?.startsWith(WINDOWS_RECOVERY_PREFIX)) return null;
  const signatureStart = WINDOWS_RECOVERY_PREFIX.length;
  const signatureEnd = signatureStart + 64;
  if (message[signatureEnd] !== ':') return null;
  const payload = message.slice(signatureEnd + 1);
  const signature = await hmacHex(env.DEVICE_TOKEN_SECRET || env.JWT_SECRET, `${WINDOWS_RECOVERY_PREFIX}${requestId}:${payload}`);
  if (signature !== message.slice(signatureStart, signatureEnd)) return null;
  return JSON.parse(payload) as WindowsRecovery;
}

export function isOpenWindowsRecovery(status: string): boolean {
  return status === 'pending' || status === 'approved' || status === 'approved_new';
}
