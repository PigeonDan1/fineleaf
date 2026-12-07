import roleNames from './roles.json' with { type: 'json' };

export const roles = Object.freeze(roleNames);
export const shareRoles = roles.filter(role => role !== 'owner');
export const isRole = role => roles.includes(role);
const shareCodePrefix = '#code=';
export const formatShareFragment = code => shareCodePrefix + encodeURIComponent(code);

export function parseShareFragment(fragment) {
  if (!fragment.startsWith(shareCodePrefix)) return null;
  try {
    return decodeURIComponent(fragment.slice(shareCodePrefix.length));
  } catch (error) {
    if (error instanceof URIError) return '';
    throw error;
  }
}
export const canManageWorkspace = role => role === 'owner';
export const canResolveThreads = role => canManageWorkspace(role) || role === 'author';

export function canEditEntry(actorId, entry) {
  return entry.author?.type !== 'ai' && Boolean(actorId && entry.author?.id === actorId);
}

export function canDeleteEntry(role, actorId, entry) {
  return entry.author?.type !== 'ai' &&
    (canManageWorkspace(role) || Boolean(actorId && entry.author?.id === actorId));
}

export function identity({ username, role, actorId }) {
  return { currentUser: username, currentRole: role, currentActorId: actorId };
}
