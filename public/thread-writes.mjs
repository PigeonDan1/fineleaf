// Each in-flight write owns its thread until confirmation or rollback. A reset
// invalidates old callbacks even if another session is saving the same ID.
export function threadWrites(onViewError) {
  const owners = new Map();
  let epoch = 0;
  return {
    get epoch() { return epoch; },
    get busy() { return owners.size > 0; },
    has: id => owners.has(id),
    invalidate() { epoch++; },
    reset() { owners.clear(); epoch++; },
    async run(id, {start, request, commit, rollback}) {
      if (owners.has(id)) return;
      const token = Symbol();
      owners.set(id, token);
      epoch++;
      try {
        try {
          start();
        } catch (error) {
          // A failed optimistic render can close the editor before sending the draft.
          if (owners.get(id) === token) {
            owners.delete(id);
            rollback(error);
          }
          throw error;
        }
        let response;
        try {
          response = await request();
        } catch (error) {
          if (owners.get(id) === token) {
            owners.delete(id);
            rollback(error);
          }
          return;
        }
        if (owners.get(id) === token) {
          owners.delete(id);
          commit(response);
        }
      } catch (error) {
        // The request may already have committed. Rebuild from the authoritative
        // state in this case instead of treating a rendering exception as a rejection.
        if (!onViewError) throw error;
        onViewError(error);
      } finally {
        if (owners.get(id) === token) owners.delete(id);
        epoch++;
      }
    },
  };
}
