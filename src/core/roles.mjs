import roleNames from './roles.json' with { type: 'json' };

export const roles = Object.freeze(roleNames);
export const shareRoles = roles.filter(role => role !== 'owner');
export const isRole = role => roles.includes(role);
export const shareCodePrefix = '#code=';
export const canManageWorkspace = role => role === 'owner';
export const canResolveThreads = role => canManageWorkspace(role) || role === 'author';

export function canEditEntry(role, actorId, entry) {
  return entry.author?.type !== 'ai' &&
    (canManageWorkspace(role) || Boolean(actorId && entry.author?.id === actorId));
}

export function identity({ username, role, actorId }) {
  return { currentUser: username, currentRole: role, currentActorId: actorId };
}
