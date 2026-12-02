import type { CheckIdentity } from './types.js';

// GitHub treats commit status contexts as case-insensitive, so normalize them here and
// wherever a recovery key read from an existing alert needs to match a freshly computed one.
export const normalizeRecoveryCheckKey = (key: string): string => {
  const [source, name, id] = decodeRecoveryCheckKey(key);
  if (source !== 'status' || typeof name !== 'string') return key;
  return Buffer.from(JSON.stringify([source, name.toLowerCase(), id])).toString('base64url');
};

export const recoveryCheckKey = ({ name, source, workflowId, publisherId }: CheckIdentity): string | undefined => {
  const id = source === 'check' ? workflowId : publisherId;
  if (id === undefined || !Number.isSafeInteger(id) || id <= 0) return undefined;
  return normalizeRecoveryCheckKey(Buffer.from(JSON.stringify([source, name, id])).toString('base64url'));
};

export const recordedActionsJobNames = (keys: string[]): string[] =>
  keys.flatMap((key) => {
    const [source, name] = decodeRecoveryCheckKey(key);
    return source === 'check' && typeof name === 'string' ? [name] : [];
  });

const decodeRecoveryCheckKey = (key: string): unknown[] => {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(key, 'base64url').toString());
    return Array.isArray(parsed) && parsed.length === 3 ? parsed : [];
  } catch {
    return [];
  }
};
