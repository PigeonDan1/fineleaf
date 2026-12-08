import { fail } from './http.mjs';
import { canDeleteEntry, canEditEntry, canManageWorkspace, canResolveThreads } from './roles.mjs';

const statuses = ['open', 'accepted', 'dismissed'];
const severities = ['major', 'medium', 'minor', 'note'];
const string = (value, limit = 20_000) => typeof value === 'string' ? value.slice(0, limit) : '';
const titleOf = comment => comment.title || comment.quote?.slice(0, 40) || 'Comment';

export function aiAuthor(author, actorId) {
  return { type: 'ai', id: actorId, name: string(author?.name, 40).trim() || 'AI Reviewer', model: string(author?.model, 40) };
}

function requireEdit(user, entry) {
  if (canEditEntry(user.actorId, entry)) return;
  if (canManageWorkspace(user.role) && entry.author?.type === 'ai') {
    fail('ERR_AI_COMMENT', 'AI messages can be revised by posting a reply', 403);
  }
  fail('ERR_FORBIDDEN', 'You can only edit your own messages', 403);
}

function requireDelete(user, entry) {
  if (canDeleteEntry(user.role, user.actorId, entry)) return;
  if (canManageWorkspace(user.role) && entry.author?.type === 'ai') {
    fail('ERR_AI_COMMENT', 'AI messages can be revised by posting a reply', 403);
  }
  fail('ERR_FORBIDDEN', 'You can only delete your own messages', 403);
}

function requireResolution(user) {
  if (!canResolveThreads(user.role)) fail('ERR_FORBIDDEN', 'Author or owner access is required to change thread status', 403);
}

function clearAcceptance(comment, status) {
  Object.assign(comment, { status, acceptedSource: null, acceptedBy: null, acceptedAt: null });
}

export function invalidateAcceptance(comment, source, previous, current) {
  if (comment.acceptedSource !== source) return;
  const suggestion = current?.trim();
  if (!suggestion || previous?.trim() !== suggestion) clearAcceptance(comment, 'open');
}

function content(text, suggestion) {
  if (!text && !suggestion) fail('ERR_EMPTY_COMMENT', 'Enter a comment or a suggestion');
}

export function mutate({ method, pathname, body, user, state }) {
  const actor = { type: 'user', id: user.actorId, name: user.username };
  const ts = new Date().toISOString();
  function result(action, target, data, details = {}, status = 200) {
    return { status, data, entries: [{ ts, actor, action, commentId: target.id,
      title: titleOf(target), subsection: target.subsection || '', ...details }], statements: [] };
  }

  if (pathname === '/api/comments' && method === 'POST') {
    const comment = string(body.comment).trim(), suggestion = string(body.suggestion).trim();
    content(comment, suggestion);
    const item = {
      id: 'u-' + crypto.randomUUID(), blockId: string(body.blockId, 160),
      section: string(body.section, 160), subsection: string(body.subsection, 160),
      category: string(body.category, 32) || 'Comment',
      severity: severities.includes(body.severity) ? body.severity : 'note',
      anchorStart: string(body.anchorStart || body.quote, 200), anchorEnd: string(body.anchorEnd, 200),
      quote: string(body.quote), anchorExact: string(body.anchorExact),
      anchorOffset: Number.isSafeInteger(body.anchorOffset) ? body.anchorOffset : null,
      prefix: string(body.prefix).slice(-48), suffix: string(body.suffix, 48),
      title: string(body.title, 80).trim(), comment, suggestion, author: actor,
      createdAt: ts, updatedAt: ts, replies: [],
    };
    const endBlockId = string(body.endBlockId, 160);
    if (endBlockId && endBlockId !== item.blockId) item.endBlockId = endBlockId;
    clearAcceptance(item, 'open');
    state.comments.push(item);
    return result('create_comment', item, { comment: item }, { text: comment.slice(0, 140) }, 201);
  }

  const route = pathname.match(/^\/api\/comments\/([^/]+)(\/replies(?:\/([^/]+))?)?$/);
  if (!route) fail('ERR_ROUTE', 'Unknown API endpoint', 404);
  const [, encodedId, replyPath, encodedReply] = route;
  const idx = state.comments.findIndex(c => c.id === decodeURIComponent(encodedId));
  if (idx === -1) fail('ERR_COMMENT_NOT_FOUND', 'Comment not found', 404);
  const target = state.comments[idx];
  if (!replyPath) {
    if (method === 'GET') return { data: { comment: target }, entries: [], statements: [] };
    if (method === 'DELETE') {
      requireDelete(user, target);
      state.comments.splice(idx, 1);
      return result('delete_comment', target, {});
    }
    if (method === 'PATCH') {
      if (body.status !== undefined) requireResolution(user);
      const previousStatus = target.status || 'open', prevSource = target.acceptedSource || null;
      const previousSuggestion = target.suggestion;
      const fields = { title: 80, category: 32, severity: 10, comment: 20_000, suggestion: 20_000 };
      const edits = Object.keys(fields).filter(key => typeof body[key] === 'string');
      if (edits.length) {
        requireEdit(user, target);
        if (edits.includes('severity') && !severities.includes(body.severity)) fail('ERR_SEVERITY', 'Invalid comment severity');
        for (const key of edits) target[key] = string(body[key], fields[key]).trim();
        content(target.comment, target.suggestion);
        target.editedBy = user.username;
      }
      let action = 'edit_comment', sourceLabel = null;
      if (body.status !== undefined) {
        if (!statuses.includes(body.status)) fail('ERR_STATUS', 'Invalid comment status');
        if (body.status === 'accepted') {
          const source = body.acceptedSource ?? 'root';
          const proposal = source === 'root' ? target : target.replies.find(r => r.id === source);
          if (!proposal?.suggestion?.trim()) fail('ERR_NO_SUGGESTION', 'The selected message has no suggestion');
          Object.assign(target, { status: 'accepted', acceptedSource: source, acceptedBy: user.username, acceptedAt: ts });
          action = 'accept_suggestion';
          sourceLabel = proposal.author?.name;
        } else {
          clearAcceptance(target, body.status);
          action = body.status === 'dismissed' ? 'dismiss_comment' :
            previousStatus === 'accepted' ? 'unaccept_suggestion' : 'restore_comment';
        }
      } else if (!edits.length) {
        fail('ERR_NO_CHANGES', 'No comment changes were supplied');
      } else {
        invalidateAcceptance(target, 'root', previousSuggestion, target.suggestion);
      }
      target.updatedAt = ts;
      return result(action, target, { comment: target }, { sourceLabel, acceptedSource: target.acceptedSource, prevSource });
    }
  } else if (!encodedReply && method === 'GET') {
    return { data: { replies: target.replies }, entries: [], statements: [] };
  } else if (!encodedReply && method === 'POST') {
    const isAi = body.author?.type === 'ai';
    if (isAi && !canManageWorkspace(user.role)) fail('ERR_FORBIDDEN', 'Workspace owner access is required for AI replies', 403);
    const text = string(body.text).trim(), suggestion = string(body.suggestion).trim();
    content(text, suggestion);
    const author = isAi ? aiAuthor(body.author, user.actorId) : actor;
    const reply = { id: 'r-' + crypto.randomUUID(), text, suggestion, author, createdAt: ts, updatedAt: ts };
    target.replies.push(reply);
    target.updatedAt = ts;
    return result('add_reply', target, { reply, comment: target },
      { replyId: reply.id, text: (text || suggestion).slice(0, 140), hasSuggestion: Boolean(suggestion) }, 201);
  } else if (encodedReply) {
    const replyId = decodeURIComponent(encodedReply);
    const index = target.replies.findIndex(r => r.id === replyId);
    if (index < 0) fail('ERR_REPLY_NOT_FOUND', 'Reply not found', 404);
    const reply = target.replies[index];
    if (method === 'GET') return { data: { reply }, entries: [], statements: [] };
    if (method === 'PATCH') {
      requireEdit(user, reply);
      const text = string(body.text ?? reply.text).trim(), suggestion = string(body.suggestion ?? reply.suggestion).trim();
      content(text, suggestion);
      invalidateAcceptance(target, replyId, reply.suggestion, suggestion);
      Object.assign(reply, { text, suggestion, updatedAt: ts, editedBy: user.username });
      target.updatedAt = ts;
      return result('edit_reply', target, { reply, comment: target }, { replyId, text: (text || suggestion).slice(0, 140) });
    }
    if (method === 'DELETE') {
      requireDelete(user, reply);
      target.replies.splice(index, 1);
      invalidateAcceptance(target, replyId, reply.suggestion);
      target.updatedAt = ts;
      return result('delete_reply', target, { comment: target }, { replyId });
    }
  }
  fail('ERR_ROUTE', 'Unknown API endpoint', 404);
}
