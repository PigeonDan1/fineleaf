import { overlayScrollbar } from './scrollbars.mjs';
import { reviewLayout } from './layout.mjs';
import { pdfViewer } from './pdf-view.mjs';
import { domProjection, domRange, locate, selectionAnchor, selectionAnchorSpan } from './anchors.mjs';
import { hasBlockLatex, renderLatexPreview } from './latex-preview.mjs';
import { paperNavigation } from './paper-links.mjs';
import { applyHumanAvatar, buildAuthorMarkup } from './avatars.mjs';
import { createMenu } from './menu.mjs';
import { canDeleteEntry, canEditEntry, canManageWorkspace, canResolveThreads, parseShareFragment } from './core/roles.mjs';
import { applyTranslations, bindTranslation, currentLanguage, errorMessage, initializeLanguage, t, toggleLanguage } from './i18n.mjs';
import { initializeTheme } from './theme.mjs';
(() => {
  'use strict';

  const STORAGE_KEY = 'fineleaf_auth';
  function takeShareCode() {
    const code = parseShareFragment(location.hash);
    if (code !== null) history.replaceState(null, '', location.pathname + location.search);
    return code;
  }
  let shareCode = takeShareCode();
  const demo = window.FINELEAF_DEMO === true;
  const demoAdapter = demo ? import('./demo-adapter.mjs') : null;
  let auth = demo ? null : loadAuth();
  let authSessionId = auth ? 1 : 0;
  let config;
  let authTab = 'login';
  let authErrorCode = '';

  let paperData = null;
  let paperHash;
  let comments = [];
  let onlineUsers = [];
  let activeCommentId = null;
  let replyingCommentId = null;
  let filterStatus = 'all';
  const resolvedOffsets = new WeakMap();
  const resolvedAnchors = new WeakMap();
  let pendingSelection = null;
  let editorCtx = null;
  let pollTimer;
  let stateVersion;
  let syncGeneration = 0;
  let mutationEpoch = 0;
  const pendingThreads = new Set();

  // Performance caches: pre-rendered KaTeX HTML per paragraph & unsaved reply drafts
  const baseBlockHtml = new Map();
  const blockOrderIndex = new Map();
  const footnotePositions = new Map();
  const replyDrafts = new Map();

  const $ = (id) => document.getElementById(id);
  const authGate = $('auth-gate');
  const appEl = $('app');
  const authForm = $('auth-form');
  const authError = $('auth-error');
  const paperHeader = $('paper-header');
  const paperBody = $('paper-body');
  const paperFootnotes = $('paper-footnotes');
  const paperReferences = $('paper-references');
  const tocNav = $('toc-nav');
  const paperStage = $('paper-stage');
  const viewer = pdfViewer({
    fetchPdfMap,
    fetchPdfBytes,
    isReady: () => Boolean(auth && paperData),
    getPaperHash: () => paperHash,
    ...(demo ? {defaultZoom:135, defaultLocked:true} : {}),
  });
  const scrollbars = [
    overlayScrollbar($('pdf-pane'), $('pdf-pages'), 'pdf', viewer.lead),
    overlayScrollbar(paperStage, $('paper-sheet'), 'text', viewer.lead),
    overlayScrollbar($('toc-sidebar'), tocNav, 'toc'),
    overlayScrollbar($('margin-canvas'), null, 'notes'),
  ];
  const flushDialog = $('flush-dialog');
  const flushButton = $('btn-flush');
  const layout = reviewLayout(p => {
    viewer.layout(p);
    navigation.schedulePosition();
    scrollbars.forEach(schedule => schedule());
    if (!p.notes) closeFlushPopover({ restoreFocus: false });
    else if (flushDialog.open) positionFlushPopover();
  }, demo ? {toc:true, pdf:true, text:true, notes:true} : undefined);
  const marginCanvas = $('margin-canvas');
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => {
      if (flushDialog.open) positionFlushPopover();
    }).observe($('margin-pane'));
  }
  const firstPendingButton = $('btn-first-pending');
  const nextPendingButton = $('btn-next-pending');
  const selectionBtn = $('selection-btn');
  const editorOverlay = $('editor-overlay');
  const editorWindow = $('editor-window');
  const historyDrawer = $('history-drawer');
  const lightbox = $('lightbox');

  const navigation = paperNavigation({body: paperBody, footnotes: paperFootnotes, references: paperReferences,
    onJump: viewer.leadText, popover: $('paper-popover'), highlight: target => highlightJump(null, target),
    openComment: id => focusComment(id, false)});

  function isMobile() { return window.innerWidth <= 900; }

  function loadAuth() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (obj?.token && obj.currentActorId) return obj;
    } catch {}
    return null;
  }

  function saveAuth(obj) {
    if (!obj) authSessionId++;
    auth = obj;
    if (demo) return;
    try {
      if (obj) localStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
      else localStorage.removeItem(STORAGE_KEY);
    } catch {}
  }

  function syncIdentity({ currentUser, currentRole, currentActorId }) {
    if (currentUser === auth.currentUser && currentRole === auth.currentRole && currentActorId === auth.currentActorId) return false;
    saveAuth({ ...auth, currentUser, currentRole, currentActorId });
    return true;
  }

  function toast(key) {
    const element = $('toast');
    bindTranslation(element, '', key);
    element.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { element.hidden = true; }, 2200);
  }

  async function request(url, options = {}, retry = true) {
    const session = auth;
    const sessionId = authSessionId;
    const headers = new Headers(options.headers);
    if (options.body) headers.set('Content-Type', 'application/json');
    if (session?.token) headers.set('Authorization', `Bearer ${session.token}`);
    let response;
    try {
      const transport = demo ? (await demoAdapter).demoFetch : fetch;
      response = await transport(url, {...options, headers, cache:'no-store'});
    } catch (cause) {
      throw Object.assign(new Error('Request failed', {cause}), {code:'ERR_NETWORK'});
    }
    if (response.ok) return response;
    const {code, commentId} = await response.json().catch(() => ({}));
    if (code === 'ERR_UNAUTHORIZED' && retry) {
      if (config?.authMode === 'none' && auth && authSessionId === sessionId) {
        if (session === auth) {
          guestRefresh ??= signIn('guest', {username:session?.currentUser}, {keepSession:true}).finally(() => { guestRefresh = null; });
          await guestRefresh;
        } else if (guestRefresh) {
          await guestRefresh;
        }
        if (auth && authSessionId === sessionId) return request(url, options, false);
      } else if (session === auth) {
        saveAuth(null);
        showAuthGate(code);
      }
    }
    throw Object.assign(new Error(code || 'ERR_INTERNAL'), {code, commentId});
  }

  let guestRefresh;
  async function api(url, options) {
    const response = await request(url, options);
    const data = await response.json();
    return url === './api/paper'
      ? {document:data, hash:response.headers.get('X-Paper-Hash')} : data;
  }

  async function fetchPdfMap() {
    return demo ? (await demoAdapter).fetchPdfMap() : api('./api/pdf/map');
  }

  async function fetchPdfBytes(hash) {
    if (demo) return (await demoAdapter).fetchPdfBytes(hash);
    const version = hash ? '?v=' + encodeURIComponent(hash) : '';
    return (await request('./api/pdf' + version)).arrayBuffer();
  }

  async function signIn(action, body, { keepSession = false } = {}) {
    const response = await request('./api/auth/' + action, {method:'POST', body:JSON.stringify(body)}, false);
    if (!keepSession) authSessionId++;
    saveAuth(await response.json());
  }

  function showAuthError(code = '') {
    authErrorCode = code;
    authError.hidden = !code;
    authError.textContent = code ? errorMessage({code}) : '';
  }

  function showAuthGate(code = '') {
    viewer.clear();
    navigation.close();
    closeEditor();
    historyDrawer.hidden = true;
    lightbox.hidden = true;
    userMenu.close({ restoreFocus: false });
    selectionBtn.hidden = true;
    syncGeneration++;
    clearTimeout(pollTimer);
    appEl.hidden = true;
    resetShareDialog();
    resetNameDialog();
    resetUsersDialog();
    resetFlushDialog();
    flushRequest = null;
    activeFlush = lastFlush = null;
    onlineUsers = [];
    hideAvatarTooltip();
    $('collaborators').replaceChildren();
    $('collaborators').hidden = true;
    authGate.hidden = false;
    showAuthError(code);
  }

  const authFields = ['identifier','email','username','passcode','password','invite-code'];
  function configureAuth() {
    const accounts = config.authMode === 'accounts';
    const registering = accounts && authTab === 'register';
    const fields = config.authMode === 'passcode' ? ['username','passcode'] :
      registering ? ['email','username','password', ...(config.inviteRequired ? ['invite-code'] : [])] :
      ['identifier','password'];
    $('auth-tabs').hidden = !accounts || !config.allowSignup;
    for (const button of $('auth-tabs').querySelectorAll('[data-auth-tab]')) {
      const active = button.dataset.authTab === authTab;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    for (const key of authFields) {
      const visible = fields.includes(key);
      $('field-' + key).hidden = !visible;
      $('auth-' + key).disabled = !visible;
      $('auth-' + key).required = visible;
    }
    $('auth-password').autocomplete = registering ? 'new-password' : 'current-password';
    $('auth-password').minLength = registering ? 8 : 0;
    bindTranslation($('auth-submit'), '', accounts ? authTab : 'enter');
  }

  function prefillShareCode() {
    if (!shareCode) return;
    const notice = $('auth-share-notice');
    if (config.authMode === 'passcode') {
      $('auth-passcode').value = shareCode;
      bindTranslation(notice, '', 'sharePasscodePrefilled');
      notice.hidden = false;
    } else if (config.inviteRequired) {
      authTab = 'register';
      $('auth-invite-code').value = shareCode;
      bindTranslation(notice, '', 'shareInvitePrefilled');
      notice.hidden = false;
    }
    shareCode = null;
  }

  window.addEventListener('hashchange', () => {
    const code = takeShareCode();
    if (code === null && !appEl.hidden) jumpToHashTarget();
    if (!code || auth) return;
    shareCode = code;
    if (!config) return;
    prefillShareCode();
    configureAuth();
    showAuthError();
  });

  $('auth-tabs').addEventListener('click', event => {
    const tab = event.target.closest('[data-auth-tab]');
    if (!tab) return;
    authTab = tab.dataset.authTab;
    $('auth-share-notice').hidden = authTab !== 'register' || !$('auth-invite-code').value;
    configureAuth();
    showAuthError();
  });

  authForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (!config || $('auth-submit').disabled) return;
    const body = {};
    for (const key of authFields) {
      const field = $('auth-' + key);
      if (!field.disabled) body[key === 'invite-code' ? 'inviteCode' : key] = field.value;
    }
    showAuthError();
    $('auth-submit').disabled = true;
    try {
      await signIn(authTab, body);
      authForm.reset();
      $('auth-share-notice').hidden = true;
      await enterWorkspace();
    } catch (error) {
      showAuthGate(error.code || 'ERR_INTERNAL');
    } finally {
      $('auth-submit').disabled = false;
    }
  });

  const userMenu = createMenu({
    wrap: $('user-menu-wrap'),
    button: $('user-menu-btn'),
    menu: $('user-menu'),
  });

  function restoreFocusToMenuButton() {
    if (auth && !appEl.hidden) {
      $('user-menu-btn')?.focus({ preventScroll: true });
    }
  }

  function showMenuDialog(dialog) {
    restoreFocusToMenuButton();
    dialog.showModal();
  }

  function signOut(toastKey = '') {
    shareCode = null;
    saveAuth(null);
    authForm.reset();
    $('auth-share-notice').hidden = true;
    authTab = 'login';
    configureAuth();
    showAuthGate();
    if (toastKey) toast(toastKey);
  }

  $('btn-logout').addEventListener('click', () => signOut());

  function renderIdentity() {
    const name = auth.currentUser;
    $('user-name-label').textContent = name;
    $('user-menu-name').textContent = name;
    applyHumanAvatar($('user-avatar'), name);
    applyHumanAvatar($('user-menu-avatar'), name);
    const roleBadge = $('user-role-badge');
    roleBadge.dataset.role = auth.currentRole;
    bindTranslation(roleBadge, '', auth.currentRole);
    const modeKey = { none: 'modeNone', passcode: 'modePasscode', accounts: 'modeAccounts' }[config.authMode] || 'modeNone';
    bindTranslation($('user-mode-badge'), '', modeKey);

    const isOwner = canManageWorkspace(auth.currentRole);
    const showEditName = Boolean(auth);
    const showManageUsers = config.authMode === 'accounts' && isOwner;
    const showShareLinks = config.authMode !== 'none' && isOwner;
    const showLogout = config.authMode !== 'none';

    $('btn-edit-name').hidden = !showEditName;
    $('btn-manage-users').hidden = !showManageUsers;
    $('btn-share-links').hidden = !showShareLinks;
    $('btn-logout').hidden = !showLogout;
    $('user-menu-signout-sep').hidden = !showLogout || !(showEditName || showManageUsers || showShareLinks);

    if (!showManageUsers && usersDialog.open) resetUsersDialog();
    if (!showShareLinks && shareDialog.open) resetShareDialog();
    if (!showEditName && nameDialog.open) resetNameDialog();
    userMenu.reposition();
    renderFlush();
  }

  const shareDialog = $('share-links-dialog');
  const shareHint = $('share-links-hint');
  const shareList = $('share-links-list');
  let shareGeneration = 0;

  function clearShareDialog() {
    shareList.replaceChildren();
    shareHint.hidden = true;
    delete shareHint.dataset.i18n;
    shareHint.textContent = '';
  }

  function resetShareDialog() {
    shareGeneration++;
    shareDialog.close();
    clearShareDialog();
  }

  shareDialog.addEventListener('close', () => {
    shareGeneration++;
    clearShareDialog();
    restoreFocusToMenuButton();
  });
  $('share-links-close').addEventListener('click', () => shareDialog.close());

  $('btn-share-links').addEventListener('click', async event => {
    const button = event.currentTarget;
    const session = auth;
    const generation = ++shareGeneration;
    button.disabled = true;
    try {
      const { links } = await api('./api/admin/share-links');
      if (auth !== session || generation !== shareGeneration) return;
      clearShareDialog();
      bindTranslation(shareHint, '', config.authMode === 'accounts' ? 'shareInviteHint' : 'sharePasscodeHint');
      shareHint.hidden = false;
      if (!links.length) {
        const message = document.createElement('p');
        const key = config.authMode === 'accounts' ? 'shareNoInvites' : 'shareNoPasscodes';
        bindTranslation(message, '', key);
        shareList.append(message);
      }
      for (const { role, fragment } of links) {
        const row = document.createElement('div');
        const label = document.createElement('span');
        const copy = document.createElement('button');
        bindTranslation(label, '', role);
        copy.type = 'button';
        copy.className = 'btn-ghost btn-sm';
        bindTranslation(copy, '', 'copyLink');
        bindTranslation(copy, 'aria-label', 'copyRoleLink', { role: { key: role } });
        copy.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(location.origin + location.pathname + fragment);
            toast('shareLinkCopied');
          } catch {
            toast('clipboardFailed');
          }
        });
        row.append(label, copy);
        shareList.append(row);
      }
      showMenuDialog(shareDialog);
    } catch (error) {
      if (auth === session && generation === shareGeneration) toast(error.code || 'ERR_INTERNAL');
    } finally {
      button.disabled = false;
    }
  });

  let activeFlush = null, lastFlush = null, flushRequest = null, flushEpoch = 0;
  let flushCounts = { accepted: 0, open: 0 };

  function showFlushError(code = '') {
    const error = $('flush-error');
    error.hidden = !code;
    if (code) bindTranslation(error, '', code);
    else {
      delete error.dataset.i18n;
      error.textContent = '';
    }
  }

  function positionFlushPopover() {
    if (!flushDialog.open) return;
    const btnRect = flushButton.getBoundingClientRect();
    if (flushButton.hidden || btnRect.width === 0 || btnRect.height === 0) {
      closeFlushPopover({ restoreFocus: false });
      return;
    }
    const margin = 8;
    const gap = 6;
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    flushDialog.style.maxHeight = '';
    const popRect = flushDialog.getBoundingClientRect();
    const left = Math.max(margin, Math.min(btnRect.right - popRect.width, vw - margin - popRect.width));
    const spaceBelow = Math.max(0, vh - margin - (btnRect.bottom + gap));
    const spaceAbove = Math.max(0, btnRect.top - gap - margin);
    let top;
    if (popRect.height <= spaceBelow || spaceBelow >= spaceAbove) {
      const maxH = Math.max(120, Math.floor(spaceBelow));
      flushDialog.style.maxHeight = `${maxH}px`;
      const actualH = Math.min(popRect.height, maxH);
      top = Math.max(margin, Math.min(btnRect.bottom + gap, vh - margin - actualH));
    } else {
      const maxH = Math.max(120, Math.floor(spaceAbove));
      flushDialog.style.maxHeight = `${maxH}px`;
      const clampedH = Math.min(flushDialog.getBoundingClientRect().height, maxH);
      top = Math.max(margin, btnRect.top - gap - clampedH);
    }
    flushDialog.style.left = `${Math.round(left)}px`;
    flushDialog.style.top = `${Math.round(top)}px`;
  }

  function closeFlushPopover({ restoreFocus = false } = {}) {
    flushButton.setAttribute('aria-expanded', 'false');
    if (flushDialog.open) flushDialog.close();
    if (restoreFocus && !flushButton.hidden && !flushButton.disabled && flushButton.offsetParent !== null) {
      flushButton.focus({ preventScroll: true });
    }
  }

  function openFlushPopover() {
    if (!canManageWorkspace(auth?.currentRole)) return;
    userMenu.close({ restoreFocus: false });
    $('flush-note').value = '';
    showFlushError();
    flushDialog.show();
    flushButton.setAttribute('aria-expanded', 'true');
    renderFlush();
    if (!$('flush-note-field').hidden && !$('flush-note').disabled) {
      $('flush-note').focus({ preventScroll: true });
    } else if (!$('flush-cancel').hidden && !$('flush-cancel').disabled) {
      $('flush-cancel').focus({ preventScroll: true });
    } else {
      $('flush-close').focus({ preventScroll: true });
    }
  }

  function resetFlushDialog() {
    closeFlushPopover({ restoreFocus: false });
    $('flush-note').value = '';
    $('flush-result').textContent = '';
    showFlushError();
  }

  function renderFlush() {
    const owner = canManageWorkspace(auth?.currentRole);
    const status = activeFlush?.status;
    const statusKey = status === 'queued' ? 'flushQueued' : 'flushRunning';
    flushButton.hidden = !owner;
    flushButton.dataset.status = status || '';
    bindTranslation($('flush-label'), '', status ? statusKey : 'flush');
    const badge = $('flush-badge');
    badge.hidden = !!status;
    badge.textContent = String(flushCounts.accepted + flushCounts.open);

    const pill = $('flush-status');
    pill.hidden = owner || !status;
    pill.dataset.status = status || '';
    if (status) bindTranslation(pill, '', statusKey);
    if (!owner) resetFlushDialog();
    if (!flushDialog.open) return;

    const snapshot = activeFlush?.payload;
    const counts = snapshot ? { accepted: snapshot.acceptedThreadIds.length, open: snapshot.openThreadIds.length } : flushCounts;
    bindTranslation($('flush-counts'), '', 'flushCounts', counts);
    const dialogStatus = $('flush-dialog-status');
    dialogStatus.hidden = !status && !lastFlush;
    dialogStatus.dataset.status = status || '';
    if (status || lastFlush) {
      bindTranslation(dialogStatus, '', status ? statusKey : lastFlush.status === 'failed' ? 'flushFailed' : 'flushCompleted');
    }
    $('flush-result').textContent = status ? activeFlush.note : lastFlush?.summary || '';
    $('flush-result').hidden = !$('flush-result').textContent;
    $('flush-note-field').hidden = !!status;
    $('flush-submit').hidden = !!status;
    $('flush-cancel').hidden = status !== 'queued';
    $('flush-actions').hidden = status === 'running';
    for (const id of ['flush-submit', 'flush-cancel', 'flush-note']) $(id).disabled = !!flushRequest;
    positionFlushPopover();
  }

  function syncFlushState(state) {
    activeFlush = state.activeFlush;
    lastFlush = state.lastFlush;
    renderFlush();
  }

  flushDialog.addEventListener('close', () => flushButton.setAttribute('aria-expanded', 'false'));
  flushButton.addEventListener('click', () => {
    if (flushDialog.open) closeFlushPopover({ restoreFocus: false });
    else openFlushPopover();
  });
  $('flush-close').addEventListener('click', () => closeFlushPopover({ restoreFocus: true }));
  $('flush-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!activeFlush) changeFlush();
  });
  $('flush-cancel').addEventListener('click', () => {
    if (activeFlush?.status === 'queued') changeFlush(activeFlush.id);
  });
  $('user-menu-btn').addEventListener('keydown', (event) => {
    if (flushDialog.open && ['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
      closeFlushPopover({ restoreFocus: false });
    }
  });
  document.addEventListener('pointerdown', (event) => {
    if (flushDialog.open && !flushDialog.contains(event.target) && !flushButton.contains(event.target)) {
      closeFlushPopover({ restoreFocus: false });
    }
  }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && flushDialog.open) {
      event.preventDefault();
      event.stopPropagation();
      closeFlushPopover({ restoreFocus: true });
    }
  }, true);
  window.addEventListener('resize', () => {
    if (flushDialog.open) positionFlushPopover();
  });
  window.addEventListener('scroll', (event) => {
    if (flushDialog.open && !flushDialog.contains(event.target)) positionFlushPopover();
  }, true);

  async function changeFlush(id) {
    if (flushRequest || !canManageWorkspace(auth?.currentRole)) return;
    const session = auth;
    flushRequest = session;
    showFlushError();
    const note = $('flush-note').value.replace(/\n/g, ' ');
    renderFlush();
    try {
      const result = id ? await api('./api/flushes/' + encodeURIComponent(id), {method:'DELETE'}) :
        await api('./api/flushes', {method:'POST', body:JSON.stringify({note})});
      if (auth !== session) return;
      flushEpoch++;
      activeFlush = id ? null : result.flush;
      closeFlushPopover({ restoreFocus: true });
    } catch (error) {
      if (auth !== session) return;
      const code = error.code || 'ERR_INTERNAL';
      if (flushDialog.open) showFlushError(code);
      else toast(code);
    } finally {
      if (flushRequest === session) {
        flushRequest = null;
        renderFlush();
      }
    }
  }

  const nameDialog = $('name-dialog');
  const nameError = $('name-error');
  const nameSave = $('name-save');
  let nameGeneration = 0;
  let nameRequestSeq = 0;
  let nameErrorCode = '';

  function showNameError(code = '') {
    nameErrorCode = code;
    nameError.hidden = !code;
    nameError.textContent = code ? errorMessage({ code }) : '';
  }

  function clearNameDialogState() {
    nameGeneration++;
    $('name-input').value = '';
    nameSave.disabled = false;
    showNameError('');
  }

  function resetNameDialog() {
    clearNameDialogState();
    if (nameDialog.open) nameDialog.close();
  }

  nameDialog.addEventListener('close', () => {
    clearNameDialogState();
    restoreFocusToMenuButton();
  });
  $('btn-edit-name').addEventListener('click', () => {
    const input = $('name-input');
    showNameError('');
    nameSave.disabled = false;
    input.minLength = config?.authMode === 'accounts' ? 2 : 1;
    input.value = auth.currentUser;
    showMenuDialog(nameDialog);
    input.select();
  });
  $('name-cancel').addEventListener('click', () => nameDialog.close());
  $('name-close').addEventListener('click', () => nameDialog.close());
  $('name-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (nameSave.disabled || !auth) return;
    const gen = nameGeneration;
    const seq = ++nameRequestSeq;
    const sessionId = authSessionId;
    nameSave.disabled = true;
    showNameError('');
    try {
      const res = await api('./api/auth/me', {
        method: 'PATCH',
        body: JSON.stringify({ username: $('name-input').value }),
      });
      if (!auth || authSessionId !== sessionId || seq !== nameRequestSeq) return;
      mutationEpoch++;
      saveAuth(res);
      renderIdentity();
      updatePendingButtons();
      if (gen === nameGeneration && nameDialog.open) nameDialog.close();
      const state = await api('./api/state').catch(() => null);
      if (state && auth && authSessionId === sessionId && seq === nameRequestSeq) renderPresence(state.onlineUsers);
    } catch (error) {
      if (auth && authSessionId === sessionId && seq === nameRequestSeq && gen === nameGeneration && nameDialog.open) {
        showNameError(error.code || 'ERR_INTERNAL');
      }
    } finally {
      if (gen === nameGeneration) nameSave.disabled = false;
    }
  });

  const usersDialog = $('users-dialog');
  const usersError = $('users-error');
  const usersSummary = $('users-summary');
  const usersList = $('users-list');
  const usersAddForm = $('users-add-form');
  let usersGeneration = 0;
  let usersData = [];
  let usersRowPanel = null;
  let usersErrorCode = '';

  function showUsersError(code = '') {
    usersErrorCode = code;
    usersError.hidden = !code;
    usersError.textContent = code ? errorMessage({ code }) : '';
  }

  function clearUsersDialogState() {
    usersData = [];
    usersRowPanel = null;
    usersAddForm.reset();
    $('users-new-role').value = 'reviewer';
    $('users-add-submit').disabled = false;
    for (const input of usersDialog.querySelectorAll('input[type="password"]')) input.value = '';
    usersList.replaceChildren();
    showUsersError();
  }

  function resetUsersDialog() {
    usersGeneration++;
    usersDialog.close();
    clearUsersDialogState();
  }

  function renderUsersSummary() {
    const key = !config.allowSignup ? 'usersSignupDisabled'
      : config.inviteRequired ? 'usersSignupInvite' : 'usersSignupOpen';
    bindTranslation(usersSummary, '', key);
  }

  function toggleRowPanel(id, mode) {
    usersRowPanel = usersRowPanel?.id === id && usersRowPanel.mode === mode ? null : { id, mode };
    showUsersError();
    renderUsersList();
    if (usersRowPanel?.mode === 'password') {
      usersList.querySelector(`.user-row[data-user-id="${CSS.escape(id)}"] input[type="password"]`)?.focus();
    }
  }

  async function patchUser(user, payload, toastKey, control) {
    const session = auth;
    const generation = usersGeneration;
    showUsersError();
    if (control) control.disabled = true;
    try {
      const result = await api(`./api/admin/users/${encodeURIComponent(user.id)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      if (auth !== session) return;
      if (payload.password !== undefined && user.id === session.currentActorId) {
        signOut('passwordUpdatedSignIn');
        return;
      }
      if (generation !== usersGeneration || !usersDialog.open) return;
      if (result.user) {
        usersData = usersData.map(item => (item.id === result.user.id ? result.user : item));
      }
      usersRowPanel = null;
      renderUsersList();
      toast(toastKey);
    } catch (error) {
      if (auth === session && generation === usersGeneration && usersDialog.open) {
        showUsersError(error.code || 'ERR_INTERNAL');
        renderUsersList();
      }
    } finally {
      if (control && auth === session && generation === usersGeneration) control.disabled = false;
    }
  }

  async function transferOwnership(user, control) {
    const session = auth;
    const generation = usersGeneration;
    showUsersError();
    if (control) control.disabled = true;
    try {
      await api(`./api/admin/users/${encodeURIComponent(user.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ transferOwner: true }),
      });
      if (auth !== session) return;
      signOut('ownerTransferredSignIn');
    } catch (error) {
      if (auth === session && generation === usersGeneration && usersDialog.open) {
        showUsersError(error.code || 'ERR_INTERNAL');
      }
    } finally {
      if (control && auth === session && generation === usersGeneration) control.disabled = false;
    }
  }

  async function deleteUser(user, control) {
    const session = auth;
    const generation = usersGeneration;
    showUsersError();
    if (control) control.disabled = true;
    try {
      await api(`./api/admin/users/${encodeURIComponent(user.id)}`, { method: 'DELETE' });
      if (auth !== session || generation !== usersGeneration || !usersDialog.open) return;
      usersData = usersData.filter(item => item.id !== user.id);
      usersRowPanel = null;
      renderUsersList();
      toast('accountDeleted');
    } catch (error) {
      if (auth === session && generation === usersGeneration && usersDialog.open) {
        showUsersError(error.code || 'ERR_INTERNAL');
      }
    } finally {
      if (control && auth === session && generation === usersGeneration) control.disabled = false;
    }
  }

  function buildUserRow(user) {
    const row = document.createElement('div');
    row.className = 'user-row';
    row.dataset.userId = user.id;

    const main = document.createElement('div');
    main.className = 'user-row-main';

    const info = document.createElement('div');
    info.className = 'user-row-info';
    const avatar = document.createElement('span');
    avatar.className = 'avatar user-row-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    applyHumanAvatar(avatar, user.username);

    const meta = document.createElement('div');
    meta.className = 'user-row-meta';
    const nameLine = document.createElement('div');
    nameLine.className = 'user-row-name-line';
    const nameEl = document.createElement('span');
    nameEl.className = 'user-row-name';
    nameEl.textContent = user.username;
    nameLine.append(nameEl);

    if (user.id === auth?.currentActorId) {
      const youTag = document.createElement('span');
      youTag.className = 'user-you-tag';
      bindTranslation(youTag, '', 'youTag');
      nameLine.append(youTag);
    }
    meta.append(nameLine);

    if (user.email) {
      const sub = document.createElement('div');
      sub.className = 'user-row-sub';
      sub.textContent = user.email;
      meta.append(sub);
    }
    info.append(avatar, meta);

    const controls = document.createElement('div');
    controls.className = 'user-row-controls';

    const mkBtn = (labelKey, className, onClick) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = className;
      bindTranslation(btn, '', labelKey);
      btn.addEventListener('click', () => onClick(btn));
      return btn;
    };

    if (user.role === 'owner') {
      const badge = document.createElement('span');
      badge.className = 'user-role-badge';
      badge.dataset.role = 'owner';
      bindTranslation(badge, '', 'owner');
      controls.append(badge, mkBtn('resetPassword', 'btn-ghost btn-xs', () => toggleRowPanel(user.id, 'password')));
    } else {
      const roleSelect = document.createElement('select');
      roleSelect.className = 'user-role-select';
      bindTranslation(roleSelect, 'aria-label', 'roleForUser', { name: user.username });
      for (const roleOption of ['reviewer', 'author']) {
        const option = document.createElement('option');
        option.value = roleOption;
        bindTranslation(option, '', roleOption);
        roleSelect.append(option);
      }
      roleSelect.value = user.role;
      roleSelect.addEventListener('change', () => {
        if (roleSelect.value !== user.role) patchUser(user, { role: roleSelect.value }, 'accountRoleUpdated', roleSelect);
      });
      controls.append(
        roleSelect,
        mkBtn('resetPassword', 'btn-ghost btn-xs', () => toggleRowPanel(user.id, 'password')),
        mkBtn('revokeSessions', 'btn-ghost btn-xs', btn => patchUser(user, { revoke: true }, 'sessionsRevoked', btn)),
        mkBtn('makeOwner', 'btn-ghost btn-xs', () => toggleRowPanel(user.id, 'transfer')),
        mkBtn('delete', 'btn-ghost btn-xs btn-danger-ghost', () => toggleRowPanel(user.id, 'delete')),
      );
    }

    main.append(info, controls);
    row.append(main);

    if (usersRowPanel?.id === user.id) {
      if (usersRowPanel.mode === 'password') {
        const form = document.createElement('form');
        form.className = 'user-inline-panel user-password-form';
        const input = document.createElement('input');
        input.type = 'password';
        input.minLength = 8;
        input.maxLength = 1024;
        input.required = true;
        input.autocomplete = 'new-password';
        bindTranslation(input, 'placeholder', 'newPasswordPlaceholder');
        bindTranslation(input, 'aria-label', 'resetPassword');
        const submit = document.createElement('button');
        submit.type = 'submit';
        submit.className = 'btn-primary btn-xs';
        bindTranslation(submit, '', 'save');
        const cancel = mkBtn('cancel', 'btn-ghost btn-xs', () => toggleRowPanel(user.id, 'password'));
        form.addEventListener('submit', event => {
          event.preventDefault();
          patchUser(user, { password: input.value }, 'passwordReset', submit);
        });
        form.append(input, submit, cancel);
        row.append(form);
      } else {
        const isDelete = usersRowPanel.mode === 'delete';
        const panel = document.createElement('div');
        panel.className = `user-inline-panel user-confirm-panel${isDelete ? ' user-confirm-danger' : ''}`;
        const text = document.createElement('p');
        text.className = 'user-confirm-text';
        bindTranslation(text, '', isDelete ? 'confirmDeleteAccount' : 'confirmTransfer', { name: user.username });
        const actions = document.createElement('div');
        actions.className = 'user-confirm-actions';
        const cancel = mkBtn('cancel', 'btn-ghost btn-xs', () => toggleRowPanel(user.id, usersRowPanel.mode));
        const confirm = mkBtn(
          isDelete ? 'confirmDeleteBtn' : 'confirmTransferBtn',
          isDelete ? 'btn-danger btn-xs' : 'btn-primary btn-xs',
          btn => (isDelete ? deleteUser(user, btn) : transferOwnership(user, btn)),
        );
        actions.append(cancel, confirm);
        panel.append(text, actions);
        row.append(panel);
      }
    }

    return row;
  }

  function renderUsersList() {
    if (!usersData.length) {
      const empty = document.createElement('p');
      empty.className = 'empty-notes';
      bindTranslation(empty, '', 'noAccounts');
      usersList.replaceChildren(empty);
      return;
    }
    usersList.replaceChildren(...usersData.map(buildUserRow));
  }

  usersDialog.addEventListener('close', () => {
    usersGeneration++;
    clearUsersDialogState();
    restoreFocusToMenuButton();
  });
  $('users-close').addEventListener('click', () => usersDialog.close());

  $('btn-manage-users').addEventListener('click', async () => {
    if (config?.authMode !== 'accounts' || !canManageWorkspace(auth?.currentRole)) return;
    const session = auth;
    const generation = ++usersGeneration;
    clearUsersDialogState();
    renderUsersSummary();
    const loading = document.createElement('p');
    loading.className = 'empty-notes';
    bindTranslation(loading, '', 'loading');
    usersList.replaceChildren(loading);
    showMenuDialog(usersDialog);
    try {
      const data = await api('./api/admin/users');
      if (auth !== session || generation !== usersGeneration || !usersDialog.open) return;
      const fetched = data.users || [];
      const fetchedIds = new Set(fetched.map(item => item.id));
      usersData = [...fetched, ...usersData.filter(item => !fetchedIds.has(item.id))];
      renderUsersList();
    } catch (error) {
      if (auth === session && generation === usersGeneration && usersDialog.open) {
        if (usersData.length) renderUsersList();
        else usersList.replaceChildren();
        showUsersError(error.code || 'ERR_INTERNAL');
      }
    }
  });

  usersAddForm.addEventListener('submit', async event => {
    event.preventDefault();
    const submit = $('users-add-submit');
    if (submit.disabled || config?.authMode !== 'accounts' || !canManageWorkspace(auth?.currentRole)) return;
    const session = auth;
    const generation = usersGeneration;
    const username = $('users-new-username').value.trim();
    const email = $('users-new-email').value.trim();
    const password = $('users-new-password').value;
    const role = $('users-new-role').value;
    showUsersError();
    submit.disabled = true;
    try {
      const result = await api('./api/admin/users', {
        method: 'POST',
        body: JSON.stringify({ username, ...(email ? { email } : {}), password, role }),
      });
      if (auth !== session || generation !== usersGeneration || !usersDialog.open) return;
      if (result.user) {
        usersData = [...usersData.filter(item => item.id !== result.user.id), result.user];
      }
      usersAddForm.reset();
      $('users-new-role').value = 'reviewer';
      usersRowPanel = null;
      renderUsersList();
      toast('accountCreated');
    } catch (error) {
      if (auth === session && generation === usersGeneration && usersDialog.open) {
        showUsersError(error.code || 'ERR_INTERNAL');
      }
    } finally {
      if (auth === session && generation === usersGeneration) submit.disabled = false;
    }
  });

  function normalizeComment(c) {
    const status = c.status || 'open';
    return {
      ...c,
      status,
      acceptedSource: c.acceptedSource || (status === 'accepted' ? 'root' : null),
      replies: (c.replies || []).map((r) => ({ ...r, suggestion: r.suggestion || '' })),
    };
  }

  function normalizeComments(list) {
    return (list || []).map(normalizeComment);
  }

  function updatePaperMetadata() {
    const title = paperData?.title || config?.paperTitle || '';
    document.title = title ? title + ' · Fineleaf' : 'Fineleaf';
    $('auth-paper-sub').textContent = title;
    $('auth-paper-sub').title = title;
  }

  function jumpToHashTarget() {
    const raw = location.hash.slice(1);
    if (!raw) return;
    let id = raw;
    try { id = decodeURIComponent(raw); } catch {}
    const target = $(id);
    if (target?.closest('#paper-sheet')) {
      if (paperStage.hidden) layout.set('text', true);
      navigation.jump(target);
      return;
    }
    const threadId = id.startsWith('thread-') ? id.slice('thread-'.length) : id;
    const thread = comments.find(comment => comment.id === id || comment.id === threadId);
    if (!thread) return;
    if (!cardFor(thread.id)) setStatusFilter('all');
    focusComment(thread.id, true);
  }

  async function enterWorkspace() {
    const [paper, state] = await Promise.all([api('./api/paper'), api('./api/state')]);
    syncIdentity(state);
    paperData = paper.document;
    paperHash = paper.hash;
    stateVersion = state.version;
    comments = normalizeComments(state.comments);
    syncFlushState(state);
    activeCommentId = null;
    replyingCommentId = null;
    replyDrafts.clear();
    authGate.hidden = true;
    appEl.hidden = false;
    renderIdentity();
    renderPresence(state.onlineUsers);
    $('sync-error').hidden = true;
    renderPaper();
    initializeAnnotations();
    layout.apply();
    jumpToHashTarget();
    startPolling();
  }

  function initializeAnnotations() {

    renderMathOnce(paperBody);
    renderMathOnce(paperFootnotes);
    // Cache KaTeX-rendered HTML for every paragraph ONCE — never re-run KaTeX on clicks!
    baseBlockHtml.clear();
    $('paper-sheet').querySelectorAll('[data-block-id]').forEach((p) => {
      const id = p.dataset.blockId;
      baseBlockHtml.set(id, { id, element: p, html: p.innerHTML,
        text: p === paperReferences ? 'References' : domProjection(p).text });
    });
    footnotePositions.clear();
    let section = '';
    for (const block of paperBody.children) {
      if (block === paperReferences) continue;
      if (block.matches('.paper-abstract')) section = block.dataset.blockId;
      if (block.matches('h2,h3,h4')) section = block.querySelector('.sec-num')?.textContent.replace(/\.$/, '') || '';
      for (const call of block.querySelectorAll('.fn-ref a[data-paper-preview]')) {
        const id = call.dataset.paperPreview;
        const range = document.createRange();
        range.selectNodeContents(call);
        const offset = selectionAnchor(block, range)?.anchorOffset;
        if (offset === undefined) continue;
        blockOrderIndex.set(id, blockOrderIndex.get(block.dataset.blockId));
        footnotePositions.set(id, {offset, section, callId: call.id});
        $(id).querySelector('.entry-text').dataset.sub = section;
      }
    }
    reanchorAllAnnotatedBlocks();
    renderCommentsList();
    updateCountersAndTOC();
  }

  function startPolling() {
    clearTimeout(pollTimer);
    const generation = ++syncGeneration;
    pollTimer = setTimeout(() => pollState(generation), 5000);
  }

  async function pollState(generation) {
    if (generation !== syncGeneration || !auth) return;
    try {
      if (document.visibilityState !== 'visible' || pendingThreads.size) return;
      viewer.refresh();
      const epoch = mutationEpoch;
      const flushRevision = flushEpoch;
      const state = await api('./api/state');
      if (generation !== syncGeneration || epoch !== mutationEpoch) return;
      if (syncIdentity(state)) {
        renderIdentity();
        renderCommentsList();
        updatePendingButtons();
      }
      renderPresence(state.onlineUsers);
      if (!flushRequest && flushRevision === flushEpoch) syncFlushState(state);
      if ((state.paperHash || 'seed') !== paperHash) {
        const paper = await api('./api/paper');
        if (generation !== syncGeneration || epoch !== mutationEpoch) return;
        paperData = paper.document;
        paperHash = paper.hash;
        comments = normalizeComments(state.comments);
        stateVersion = state.version;
        renderPaper();
        initializeAnnotations();
      } else if (state.version > stateVersion || (demo && state.version !== stateVersion)) {
        reconcileComments(state.comments);
        stateVersion = state.version;
      }
      $('sync-error').hidden = true;
    } catch {
      if (generation !== syncGeneration) return;
      $('sync-error').hidden = false;
      renderPresence([]);
    } finally {
      if (generation === syncGeneration) pollTimer = setTimeout(() => pollState(generation), 5000);
    }
  }

  function applyLocalUpdate(updatedComment, newVersion, deletedId = null) {
    mutationEpoch++;
    if (newVersion < stateVersion) return;
    if (newVersion === stateVersion + 1) stateVersion = newVersion;
    refreshThread(updatedComment && normalizeComment(updatedComment), deletedId);
  }

  function reconcileComments(list) {
    const incoming = new Map(normalizeComments(list).map(c => [c.id, c]));
    for (const previous of [...comments]) {
      const next = incoming.get(previous.id);
      if (!next || JSON.stringify(next) !== JSON.stringify(previous)) refreshThread(next, previous.id);
      incoming.delete(previous.id);
    }
    for (const next of incoming.values()) refreshThread(next);
  }

  function cardFor(id) {
    return marginCanvas.querySelector(`.comment-card[data-comment-id="${CSS.escape(id)}"]`);
  }

  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const motionTiming = {duration: 180, easing: 'cubic-bezier(.22, 1, .36, 1)'};

  // Read both layouts in batches. State changes and scroll targets use the final layout.
  function animateCardResize(cards, update) {
    if (reducedMotion.matches) return update();
    const rail = marginCanvas.getBoundingClientRect();
    const before = cards.flatMap(card => {
      const rect = card.getBoundingClientRect();
      return rect.bottom > rail.top && rect.top < rail.bottom ? [[card.dataset.commentId, rect.height]] : [];
    });
    for (const card of cards) {
      card.getAnimations().find(animation => animation.id === 'card-height')?.cancel();
    }
    update();
    const sizes = before.map(([id, from]) => {
      const card = cardFor(id);
      return {card, from, to: card?.offsetHeight};
    });
    for (const {card, from, to} of sizes) {
      if (!card || !from || !to || from === to) continue;
      card.animate([{height: from + 'px', overflow: 'clip'}, {height: to + 'px', overflow: 'clip'}],
        {...motionTiming, id: 'card-height'});
    }
  }

  let jumpObserver;
  function highlightJump(card, anchor) {
    jumpObserver?.disconnect();
    if (reducedMotion.matches) return;
    jumpObserver = new IntersectionObserver((entries, observer) => {
      for (const {target, isIntersecting} of entries) {
        if (!isIntersecting) continue;
        target.animate([{outline: '2px solid rgba(37, 99, 235, .32)', outlineOffset: '1px'},
          {outline: '2px solid transparent', outlineOffset: '2px'}], {...motionTiming, duration: 240});
        observer.unobserve(target);
      }
    });
    if (card) jumpObserver.observe(card);
    if (anchor) jumpObserver.observe(anchor);
  }

  const anchorFields = ['blockId', 'endBlockId', 'anchorStatus', 'anchorExact', 'anchorOffset', 'prefix',
    'suffix', 'anchorStart', 'anchorEnd', 'quote'];

  function refreshThread(next, deletedId) {
    const id = next?.id ?? deletedId;
    const index = comments.findIndex(c => c.id === id);
    const previous = comments[index];
    if (!next && !previous) return;
    const moved = !previous || !next || anchorFields.some(key => previous[key] !== next[key]);
    if (!next) comments.splice(index, 1);
    else if (previous) comments[index] = next;
    else comments.push(next);
    if (moved || previous.status !== next.status ||
        getActiveAcceptedInfo(previous)?.text !== getActiveAcceptedInfo(next)?.text) {
      reanchorBlocks([...commentBlockIds(previous), ...commentBlockIds(next)]);
    } else if (resolvedOffsets.has(previous)) {
      resolvedOffsets.set(next, resolvedOffsets.get(previous));
    }

    if (replyingCommentId === id) saveReplyDraft();
    const oldCard = cardFor(id);
    if (!next || !matchesStatusFilter(next)) oldCard?.remove();
    else if (oldCard && !moved) oldCard.replaceWith(buildCommentCard(next));
    else {
      oldCard?.remove();
      marginCanvas.querySelector('.empty-notes')?.remove();
      const position = commentsInPaperOrder(matchesStatusFilter).indexOf(next);
      marginCanvas.insertBefore(buildCommentCard(next), marginCanvas.children[position] || null);
    }
    if (!next) {
      replyDrafts.delete(id);
      if (replyingCommentId === id) replyingCommentId = null;
      if (activeCommentId === id) setActiveComment(null);
    }
    if (!previous || !next || previous.status !== next.status ||
        previous.subsection !== next.subsection || previous.blockId !== next.blockId) {
      $('margin-count').textContent = marginCanvas.querySelectorAll('.comment-card').length;
      updateCountersAndTOC();
    }
    if (!marginCanvas.querySelector('.comment-card')) renderCommentsList();
    updatePendingButtons();
    if (!historyDrawer.hidden) renderDrawerAccepted();
  }

  async function saveOptimistically(previous, next, path, method, body, message, onFailure) {
    if (pendingThreads.has(previous.id)) return;
    const generation = syncGeneration;
    pendingThreads.add(previous.id);
    mutationEpoch++;
    setActiveComment(previous.id);
    refreshThread(next);
    let response, failure;
    try {
      response = await api(path, {method, body: JSON.stringify(body)});
    } catch (err) {
      failure = err;
    } finally {
      pendingThreads.delete(previous.id);
      mutationEpoch++;
    }
    if (generation !== syncGeneration) return;
    if (failure) {
      onFailure?.();
      refreshThread(previous);
      toast(failure.code || 'ERR_INTERNAL');
      return;
    }
    if (response.version === stateVersion + 1) stateVersion = response.version;
    refreshThread(normalizeComment(response.comment));
    toast(message);
  }

  function publishReply(c, text, suggestion) {
    if (pendingThreads.has(c.id)) return;
    const now = new Date().toISOString();
    const reply = {id: 'pending-' + crypto.randomUUID(), author: {type: 'user', id: auth.currentActorId, name: auth.currentUser},
      text, suggestion, createdAt: now, updatedAt: now};
    replyDrafts.delete(c.id);
    if (replyingCommentId === c.id) replyingCommentId = null;
    return saveOptimistically(c, {...c, replies: [...c.replies, reply], updatedAt: now},
      `./api/comments/${encodeURIComponent(c.id)}/replies`, 'POST', {text, suggestion}, 'replyPosted', () => {
        replyDrafts.set(c.id, {text, suggestion});
        if (!replyingCommentId && !editorCtx) replyingCommentId = c.id;
      });
  }

  function normalizePresenceEntry(entry) {
    if (typeof entry === 'string') return { name: entry, role: '' };
    if (entry && typeof entry.name === 'string') {
      return { name: entry.name, role: typeof entry.role === 'string' ? entry.role : '' };
    }
    return null;
  }

  const avatarTooltip = $('avatar-tooltip');
  const collaboratorsGroup = $('collaborators');
  let avatarTooltipTarget = null;

  function hideAvatarTooltip() {
    if (avatarTooltipTarget) {
      avatarTooltipTarget.removeAttribute('aria-describedby');
      avatarTooltipTarget = null;
    }
    avatarTooltip.hidden = true;
    avatarTooltip.textContent = '';
  }

  function positionAvatarTooltip(target) {
    const label = target?.dataset.tooltip || '';
    if (!label || !target.isConnected) return hideAvatarTooltip();
    avatarTooltip.textContent = label;
    avatarTooltip.hidden = false;
    const rect = target.getBoundingClientRect();
    const tip = avatarTooltip.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left + rect.width / 2 - tip.width / 2, window.innerWidth - tip.width - 8));
    let top = rect.bottom + 6;
    if (top + tip.height > window.innerHeight - 8) top = Math.max(8, rect.top - tip.height - 6);
    avatarTooltip.style.left = Math.round(left) + 'px';
    avatarTooltip.style.top = Math.round(top) + 'px';
  }

  function showAvatarTooltip(target) {
    if (!target?.dataset.tooltip) return;
    if (avatarTooltipTarget && avatarTooltipTarget !== target) {
      avatarTooltipTarget.removeAttribute('aria-describedby');
    }
    avatarTooltipTarget = target;
    target.setAttribute('aria-describedby', 'avatar-tooltip');
    positionAvatarTooltip(target);
  }

  collaboratorsGroup.addEventListener('pointerover', event => {
    const chip = event.target.closest('.collaborator');
    if (chip) showAvatarTooltip(chip);
  });
  collaboratorsGroup.addEventListener('pointerout', event => {
    const chip = event.target.closest('.collaborator');
    if (chip && chip === avatarTooltipTarget && !chip.contains(event.relatedTarget)) hideAvatarTooltip();
  });
  collaboratorsGroup.addEventListener('focusin', event => {
    const chip = event.target.closest('.collaborator');
    if (chip) showAvatarTooltip(chip);
  });
  collaboratorsGroup.addEventListener('focusout', event => {
    const chip = event.target.closest('.collaborator');
    if (chip && chip === avatarTooltipTarget && !chip.contains(event.relatedTarget)) hideAvatarTooltip();
  });
  collaboratorsGroup.addEventListener('scroll', hideAvatarTooltip);
  window.addEventListener('resize', () => {
    if (avatarTooltipTarget?.isConnected && !avatarTooltip.hidden) positionAvatarTooltip(avatarTooltipTarget);
  });
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !avatarTooltip.hidden) hideAvatarTooltip();
  });

  function renderPresence(users = []) {
    const others = users
      .map(normalizePresenceEntry)
      .filter(entry => entry && entry.name && entry.name !== auth?.currentUser);
    if (others.length === onlineUsers.length &&
        others.every((entry, i) => entry.name === onlineUsers[i].name && entry.role === onlineUsers[i].role)) return;
    onlineUsers = others;
    collaboratorsGroup.replaceChildren(...others.map(({ name, role }) => {
      const chip = document.createElement('span');
      chip.className = 'avatar collaborator';
      chip.tabIndex = 0;
      chip.dataset.collaboratorName = name;
      if (role) {
        chip.dataset.role = role;
        bindTranslation(chip, 'data-tooltip', 'collaboratorWithRole', { name, role: { key: role } });
        bindTranslation(chip, 'aria-label', 'collaboratorWithRole', { name, role: { key: role } });
      } else {
        chip.dataset.tooltip = name;
        chip.setAttribute('aria-label', name);
      }
      applyHumanAvatar(chip, name);
      return chip;
    }));
    if (avatarTooltipTarget && !avatarTooltipTarget.isConnected) hideAvatarTooltip();
    collaboratorsGroup.hidden = !others.length;
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  const commentMath = new Map();
  function renderCommentMath(latex, displayMode, fallback) {
    if (!window.katex) return escapeHtml(fallback);
    const key = (displayMode ? 'display:' : 'inline:') + latex;
    try {
      if (commentMath.has(key)) return commentMath.get(key);
      const html = window.katex.renderToString(latex, {throwOnError: false, displayMode, trust: false});
      if (commentMath.size >= 512) commentMath.clear();
      commentMath.set(key, html);
      return html;
    } catch {
      return escapeHtml(fallback);
    }
  }

  function renderPreview(text, block = true) {
    return renderLatexPreview(text, {
      block,
      renderMath: renderCommentMath,
      resolveCitation: key => paperData?.references?.find(ref => ref.key === key)?.num,
    });
  }

  const renderLatexInlineText = text => renderPreview(text, false);

  function renderMathOnce(root) {
    if (!window.katex) return;
    root.querySelectorAll('.math-inline').forEach((el) => {
      const tex = el.getAttribute('data-latex');
      if (!tex || el.dataset.rendered) return;
      try {
        el.innerHTML = window.katex.renderToString(tex, { throwOnError: false, displayMode: false });
        el.dataset.rendered = '1';
      } catch {}
    });
    root.querySelectorAll('.paper-eq-body').forEach((el) => {
      const tex = el.getAttribute('data-latex');
      if (!tex || el.dataset.rendered) return;
      try {
        el.innerHTML = window.katex.renderToString(tex, { throwOnError: false, displayMode: true });
        el.dataset.rendered = '1';
      } catch {}
    });
  }

  function renderPaper() {
    updatePaperMetadata();
    paperHeader.innerHTML = `
      <h1 class="paper-title">${escapeHtml(paperData.title)}</h1>
      <div class="paper-authors">${escapeHtml(paperData.authors)}</div>
      <div class="paper-affil">${escapeHtml(paperData.affiliation)}</div>
    `;

    blockOrderIndex.clear();
    const bodyParts = [];
    let currentSub = '';
    paperData.blocks.forEach((b, idx) => {
      blockOrderIndex.set(b.id, idx);
      if (b.type === 'abstract') {
        bodyParts.push(`
          <div class="paper-abstract" id="${b.id}" data-block-id="${b.id}" data-sub="Abstract">
            <div class="paper-abstract-label" data-source-text="Abstract" data-i18n="abstract"></div><div class="block-content">${b.html}</div>
          </div>`);
      } else if (b.type === 'keywords') {
        bodyParts.push(`<div class="paper-keywords" data-block-id="${b.id}"><strong data-i18n="keywords" data-source-text="Index Terms—"></strong>${b.html}</div>`);
      } else if (b.type === 'references') {
        bodyParts.push('<div data-references-slot></div>');
      } else if (['section', 'subsection', 'subsubsection'].includes(b.type)) {
        currentSub = b.number;
        const level = {section:2, subsection:3, subsubsection:4}[b.type];
        const number = b.number ? `<span class="sec-num">${b.number}.</span>` : '';
        bodyParts.push(`<h${level} class="paper-h${level}" id="${b.anchor}" data-block-id="${b.id}">${number}${b.title}</h${level}>`);
      } else if (b.type === 'paragraph') {
        const anchor = b.anchor ? ` id="${b.anchor}"` : '';
        bodyParts.push(`<p class="paper-p"${anchor} data-block-id="${b.id}" data-sub="${currentSub}">${b.html}</p>`);
      } else if (b.type === 'itemize') {
        const lis = b.items.map((it) => `<li>${it}</li>`).join('');
        const tag = b.ordered === true ? 'ol' : 'ul';
        const anchor = b.anchor ? ` id="${b.anchor}"` : '';
        bodyParts.push(`<${tag} class="paper-list"${anchor} data-block-id="${b.id}" data-sub="${currentSub}">${lis}</${tag}>`);
      } else if (b.type === 'equation') {
        const idAttr = b.anchor ? `id="${b.anchor}"` : '';
        const numHtml = b.number ? `<span class="paper-eq-num">(${b.number})</span>` : '';
        bodyParts.push(`
          <div class="paper-eq" ${idAttr} data-block-id="${b.id}">
            <div class="paper-eq-body" data-latex="${escapeHtml(b.latex)}">$$${escapeHtml(b.latex)}$$</div>
            ${numHtml}
          </div>`);
      } else if (b.type === 'figure') {
        const renderImage = image => {
          const width = image.width ? ` width="${image.width}"` : '';
          const height = image.height ? ` height="${image.height}"` : '';
          return `<img src="./${escapeHtml(image.src)}" alt="${escapeHtml(t('figureAlt', {number:b.number}))}"${width}${height} loading="lazy" />`;
        };
        const images = b.images?.length ? b.images : [b];
        const sideBySide = images.every(image => image.width && image.width <= image.height) ||
          (images.length === 2 && /\bleft\b/i.test(b.caption));
        const media = images.length > 1
          ? `<div class="paper-figure-media ${sideBySide ? 'side-by-side' : 'stacked'}">${images.map(renderImage).join('')}</div>`
          : renderImage(images[0]);
        bodyParts.push(`
          <figure class="paper-figure" id="${b.anchor}" data-block-id="${b.id}" data-figure-number="${b.number}">
            ${media}
            <figcaption><strong>Fig. ${b.number}.</strong> ${b.caption}</figcaption>
          </figure>`);
      } else if (b.type === 'table') {
        bodyParts.push(`
          <div class="paper-table-wrap" id="${b.anchor}" data-block-id="${b.id}">
            <div class="paper-table-cap" id="cap-${b.id}"><strong>TABLE ${b.number}.</strong> ${b.caption}</div>
            <div class="paper-table-scroll" tabindex="0" role="region" aria-labelledby="cap-${b.id}">${b.html}</div>
            ${b.note ? `<div class="paper-table-note">${b.note}</div>` : ''}
          </div>`);
      }
    });
    paperBody.innerHTML = bodyParts.join('\n');
    applyTranslations(paperBody);
    paperBody.querySelectorAll('.paper-table-scroll table').forEach(table => {
      table.setAttribute('aria-labelledby', table.parentElement.getAttribute('aria-labelledby'));
    });

    paperFootnotes.hidden = !paperData.footnotes?.length;
    paperFootnotes.replaceChildren();
    if (!paperFootnotes.hidden) {
      paperFootnotes.innerHTML = `<h3 data-i18n="footnotes"></h3>` + paperData.footnotes
        .map((fn) => `<div id="fn-${fn.num}" style="margin-bottom:5px;"><sup>${fn.num}</sup> <div class="entry-text" data-block-id="fn-${fn.num}">${fn.html}</div></div>`)
        .join('');
    }

    paperReferences.hidden = !paperData.references?.length;
    paperReferences.dataset.blockId = 'references';
    paperReferences.innerHTML = `<h2 data-i18n="references"></h2>` + (paperData.references || [])
      .map((r) => `<div class="ref-item" id="ref-${escapeHtml(r.key)}"><span class="ref-num">[${r.num}]</span><span><span class="entry-text">${escapeHtml(r.text)}</span></span></div>`)
      .join('');
    const referencesSlot = paperBody.querySelector('[data-references-slot]');
    if (referencesSlot) referencesSlot.replaceWith(paperReferences);
    else paperFootnotes.after(paperReferences);
    tocNav.replaceChildren();
    navigation.prepare();
    applyTranslations(paperFootnotes);
    applyTranslations(paperReferences);
    viewer.schedule();
  }

  // Event delegation on paperBody for clicking any highlight/accepted/deleted span!
  paperBody.addEventListener('click', (e) => {
    if (e.defaultPrevented || !getSelection().isCollapsed) return;
    const hit = e.target.closest('[data-comment-id]');
    if (hit) {
      e.stopPropagation();
      focusComment(hit.dataset.commentId, false);
      return;
    }
    if (e.target.matches('.paper-figure img')) {
      $('lightbox-img').src = e.target.src;
      $('lightbox-cap').textContent = e.target.closest('figure').querySelector('figcaption')?.textContent || '';
      lightbox.hidden = false;
      return;
    }
  });

  function getActiveAcceptedInfo(c) {
    if (c.status !== 'accepted') return null;
    if (c.acceptedSource && c.acceptedSource !== 'root') {
      const rep = (c.replies || []).find((r) => r.id === c.acceptedSource);
      if (rep && rep.suggestion) {
        return { text: rep.suggestion, sourceName: rep.author?.name || t('reply'), isDelete: false };
      }
    }
    const text = (c.suggestion || '').trim();
    return {
      text,
      sourceName: c.author?.name || t('originalSuggestion'),
      isDelete: text === '' && c.author?.type === 'ai',
    };
  }

  // Use the same source range for highlights and replacements.
  function highlightRangeExact(blockEl, range, commentId, isActive, hidden = false) {
    const textNodes = [];
    const alreadyMarked = node => {
      const mark = node.closest('[data-comment-id]');
      return mark && mark !== blockEl;
    };
    const walker = document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
        if (node.parentElement && (node.parentElement.closest('.katex') || alreadyMarked(node.parentElement))) {
          return NodeFilter.FILTER_REJECT;
        }
        try {
          return range.intersectsNode(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        } catch {
          return NodeFilter.FILTER_REJECT;
        }
      },
    });
    let tn;
    while ((tn = walker.nextNode())) textNodes.push(tn);

    // Also mark atomic inline math/cite spans strictly inside the range so underline is 100% continuous!
    blockEl.querySelectorAll('.math-inline, .paper-eq-body').forEach((el) => {
      if (alreadyMarked(el)) return;
      try {
        if (range.intersectsNode(el)) {
          el.classList.add(hidden ? 'ann-removed-source' : 'ann-inline-marked');
          if (isActive) el.classList.add('is-active');
          el.dataset.commentId = commentId;
        }
      } catch {}
    });

    // Wrap each intersecting text node slice cleanly
    const slices = textNodes.map(node => [node,
      node === range.startContainer ? range.startOffset : 0,
      node === range.endContainer ? range.endOffset : node.length]);
    for (const [node, sOff, eOff] of slices) {
      if (eOff <= sOff) continue;
      const subRange = document.createRange();
      subRange.setStart(node, sOff);
      subRange.setEnd(node, eOff);
      const mark = document.createElement('mark');
      mark.className = hidden ? 'ann-removed-source' : `ann-mark ${isActive ? 'is-active' : ''}`;
      mark.dataset.commentId = commentId;
      try {
        subRange.surroundContents(mark);
      } catch {}
    }
  }

  function commentBlockIds(comment) {
    if (!comment?.blockId) return [];
    const {blockId, endBlockId} = comment;
    if (!endBlockId || blockId === endBlockId) return [blockId];
    const first = blockOrderIndex.get(blockId), last = blockOrderIndex.get(endBlockId);
    if (first === undefined || last === undefined || first >= last) return [];
    const blocks = paperData.blocks.slice(first, last + 1);
    return blocks[0]?.id === blockId && blocks.at(-1)?.id === endBlockId &&
      blocks.every(block => block.type !== 'references') ? blocks.map(block => block.id) : [];
  }

  function commentAnchor(comment) {
    if (!resolvedAnchors.has(comment)) {
      const blocks = commentBlockIds(comment).map(id => baseBlockHtml.get(id)).filter(Boolean);
      const match = locate(blocks, comment, true);
      if (match) resolvedOffsets.set(comment, match.start);
      resolvedAnchors.set(comment, match);
    }
    return resolvedAnchors.get(comment);
  }

  function markBlock(block, className, comment, active) {
    block.classList.add(className);
    block.classList.toggle('is-active', active);
    block.dataset.commentId = comment.id;
  }

  function hideReplacedBlock(block, comment) {
    block.classList.add('ann-replaced-hidden');
    block.dataset.replacedBy = comment.id;
  }

  function replaceRange(block, range, replacement, source, keepFootnotes = true) {
    replacement.dataset.sourceText = source;
    const calls = keepFootnotes ? [...block.querySelectorAll('.fn-ref')].filter(call => range.intersectsNode(call)) : [];
    range.deleteContents();
    range.insertNode(replacement);
    for (const call of calls) {
      if (!block.contains(call)) replacement.append(call);
    }
  }

  function applyAnchorToBlock(block, comment, projection, segment, multi, previews) {
    const active = comment.id === activeCommentId;
    const accepted = getActiveAcceptedInfo(comment);
    const structured = block.matches('.paper-table-wrap, .paper-eq, .paper-figure');
    const full = segment.start === 0 && segment.end === segment.text.length;
    const projectedRange = domRange(projection, segment.start, segment.end);
    const range = projectedRange && block.contains(projectedRange.commonAncestorContainer) ? projectedRange : null;
    const source = segment.text.slice(segment.start, segment.end);

    if (accepted?.isDelete) {
      if (multi) {
        markBlock(block, 'ann-deleted', comment, active);
      } else if (range) {
        const del = document.createElement('del');
        markBlock(del, 'ann-deleted', comment, active);
        del.append(range.extractContents());
        range.insertNode(del);
      }
      return;
    }

    if (accepted?.text && (multi || hasBlockLatex(accepted.text))) {
      const startsHere = segment.id === comment.blockId;
      const preview = startsHere ? document.createElement('div') : null;
      if (preview) {
        markBlock(preview, 'ann-accepted', comment, active);
        preview.classList.add('ann-accepted-block');
        preview.innerHTML = renderPreview(accepted.text);
        preview.dataset.sourceText = '';
      }
      if (full && (!startsHere || structured)) {
        hideReplacedBlock(block, comment);
        if (preview) previews.push({preview});
      } else if (structured && multi) {
        if (range) highlightRangeExact(block, range, comment.id, active, true);
        if (preview) previews.push({preview});
      } else if (range) {
        const marker = document.createElement('span');
        replaceRange(block, range, marker, source, startsHere);
        if (preview) {
          preview.dataset.sourceText = source;
          preview.append(...marker.childNodes);
          previews.unshift({preview, marker});
        } else {
          marker.className = 'ann-removed-source';
          marker.dataset.commentId = comment.id;
        }
      }
      return;
    }

    if (!range) return;
    if (accepted?.text) {
      const equation = block.matches('.paper-eq') && block.querySelector(':scope > .paper-eq-body');
      if (equation) {
        const latex = accepted.text.trim()
          .replace(/^\$\$([\s\S]*)\$\$$|^\$([\s\S]*)\$$/, '$1$2').trim();
        const body = document.createElement('div');
        body.className = 'paper-eq-body';
        markBlock(body, 'ann-accepted', comment, active);
        body.dataset.sourceText = domProjection(equation).text;
        body.dataset.latex = latex;
        body.innerHTML = renderCommentMath(latex, true, latex);
        equation.replaceWith(body);
        return;
      }
      const span = document.createElement('span');
      markBlock(span, 'ann-accepted', comment, active);
      span.innerHTML = renderLatexInlineText(accepted.text.replace(/\n+/g, ' '));
      replaceRange(block, range, span, source);
    } else if (multi && structured) {
      if (!full) highlightRangeExact(block, range, comment.id, active);
      markBlock(block, 'ann-block-marked', comment, active);
    } else {
      highlightRangeExact(block, range, comment.id, active);
    }
  }

  // Split the source at each replacement so preview tables and headings sit between source fragments.
  function placeBlockPreviews(base, previews, isFootnote) {
    const {element: block} = base;
    if (!isFootnote) {
      const group = document.createElement('div');
      group.className = 'ann-block-group';
      group.dataset.blockGroup = base.id;
      block.before(group);
      group.append(block);
      base.group = group;
    }
    let fragment = block;
    for (const {preview, marker} of previews) {
      if (!marker) {
        fragment.after(preview);
        continue;
      }
      const range = document.createRange();
      range.setStartAfter(marker);
      range.setEnd(fragment, fragment.childNodes.length);
      const remainder = range.extractContents();
      marker.remove();
      if (isFootnote) {
        block.append(preview, remainder);
      } else {
        const suffix = fragment.cloneNode(false);
        suffix.removeAttribute('id');
        suffix.removeAttribute('data-block-id');
        suffix.append(remainder);
        suffix.querySelectorAll('[id]').forEach(node => {
          if (document.getElementById(node.id)) node.removeAttribute('id');
        });
        fragment.after(preview, suffix);
        fragment = suffix;
      }
    }
  }

  function reanchorBlock(blockId) {
    const base = baseBlockHtml.get(blockId);
    if (!base) return;
    const block = base.element;
    const footnote = paperFootnotes.contains(block);
    if (base.group) {
      base.group.replaceWith(block);
      delete base.group;
    }
    block.classList.remove('ann-block-marked', 'ann-deleted', 'ann-replaced-hidden', 'is-active');
    delete block.dataset.commentId;
    delete block.dataset.replacedBy;
    block.innerHTML = base.html;
    const p = domProjection(block);
    const previews = [];
    const spans = comments.flatMap(comment => {
      if (comment.anchorStatus === 'orphaned' || comment.status === 'dismissed' ||
          (footnote && !matchesStatusFilter(comment)) || !commentBlockIds(comment).includes(blockId)) return [];
      const match = commentAnchor(comment);
      const segment = match?.segments ? match.segments.find(s => s.id === blockId) : match;
      return segment ? [{comment, segment, multi: Boolean(match.segments)}] : [];
    }).sort((a, b) => b.segment.start - a.segment.start);
    // Right-to-left edits preserve offsets in each earlier text node.
    for (const {comment, segment, multi} of spans) applyAnchorToBlock(block, comment, p, segment, multi, previews);
    if (previews.length) placeBlockPreviews(base, previews, footnote);
    if (footnote) navigation.refreshFootnote(blockId);
  }

  function reanchorBlocks(ids) {
    for (const id of new Set(ids)) reanchorBlock(id);
    updateFootnoteIndicators();
  }

  function updateFootnoteIndicators() {
    for (const [id, {callId}] of footnotePositions) {
      const call = $(callId);
      if (!call) continue;
      const visible = comments.filter(c => c.blockId === id && c.status !== 'dismissed' &&
        c.anchorStatus !== 'orphaned' && matchesStatusFilter(c));
      if (!visible.length) delete call.dataset.annotationState;
      else call.dataset.annotationState = visible.some(c => c.id === activeCommentId) ? 'active'
        : visible.some(c => c.status === 'open') ? 'open' : 'accepted';
    }
  }

  function reanchorAllAnnotatedBlocks() {
    reanchorBlocks(comments.flatMap(commentBlockIds));
  }

  function updateCountersAndTOC() {
    const openCnt = comments.filter((c) => c.status === 'open').length;
    const accCnt = comments.filter((c) => c.status === 'accepted').length;
    const disCnt = comments.filter((c) => c.status === 'dismissed').length;
    $('cnt-all').textContent = comments.length;
    $('cnt-open').textContent = openCnt;
    $('cnt-accepted').textContent = accCnt;
    $('cnt-dismissed').textContent = disCnt;
    $('mobile-fab-count').textContent = comments.length;
    flushCounts = { accepted: accCnt, open: openCnt };
    renderFlush();

    if (!tocNav.childElementCount) buildTOC();
    const abstract = paperData.blocks.find(b => b.type === 'abstract');
    const counts = new Map();
    for (const c of comments) {
      if (!matchesStatusFilter(c)) continue;
      const key = footnotePositions.get(c.blockId)?.section ?? (abstract && c.blockId === abstract.id ? abstract.id : c.subsection);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    for (const badge of tocNav.querySelectorAll('[data-section]')) {
      const key = badge.dataset.section;
      const count = counts.get(key) || 0;
      const label = count ? String(count) : '';
      if (badge.textContent !== label) badge.textContent = label;
    }
  }

  function buildTOC() {
    const headings = paperData.blocks.filter(b => ['abstract', 'section', 'subsection', 'subsubsection'].includes(b.type)
      || (b.type === 'references' && paperData.references?.length));

    tocNav.innerHTML = headings.map(b => {
      if (b.type === 'references') {
        return '<a class="toc-item" href="#paper-references"><span data-i18n="references">' +
          escapeHtml(t('references')) + '</span></a>';
      }
      const isAbstract = b.type === 'abstract';
      const label = isAbstract ? t('abstract') : [b.number && b.number + '.', b.plain_title].filter(Boolean).join(' ');
      const depth = {subsection: 'toc-sub', subsubsection: 'toc-subsub'}[b.type] || '';
      return `
        <a class="toc-item ${depth}" href="#${isAbstract ? b.id : b.anchor}">
          <span ${isAbstract ? 'data-i18n="abstract"' : ''}>${escapeHtml(label)}</span>
          <span class="toc-badge" data-section="${escapeHtml(isAbstract ? b.id : b.number)}"></span>
        </a>`;
    }).join('');
    tocNav.querySelectorAll('a').forEach((a) => {
      a.addEventListener('click', e => {
        const target = $(a.hash.slice(1));
        if (paperStage.hidden && target) {
          if (viewer.jump(target.dataset.blockId)) e.preventDefault();
          else layout.set('text', true);
        }
        if (isMobile()) layout.set('toc', false);
      });
    });
  }

  function matchesStatusFilter(comment) {
    return filterStatus === 'all' || comment.status === filterStatus;
  }

  function commentsInPaperOrder(include = () => true) {
    const offset = c => resolvedOffsets.get(c) ?? c.anchorOffset ?? Infinity;
    const position = c => footnotePositions.get(c.blockId)?.offset ?? offset(c);
    return comments.filter(include).sort((a, b) =>
      (blockOrderIndex.get(a.blockId) ?? Infinity) - (blockOrderIndex.get(b.blockId) ?? Infinity)
      || position(a) - position(b) || offset(a) - offset(b));
  }

  function saveReplyDraft() {
    if (replyingCommentId) {
      const form = marginCanvas.querySelector(`form[data-reply-form="${CSS.escape(replyingCommentId)}"]`);
      if (form) {
        replyDrafts.set(replyingCommentId, {
          text: form.querySelector('textarea[name="text"]')?.value || '',
          suggestion: form.querySelector('textarea[name="suggestion"]')?.value || '',
        });
      }
    }
  }

  function renderCommentsList() {
    saveReplyDraft();
    const visible = commentsInPaperOrder(matchesStatusFilter);
    $('margin-count').textContent = `${visible.length}`;
    const prevScroll = marginCanvas.scrollTop;
    const frag = document.createDocumentFragment();
    for (const c of visible) {
      frag.appendChild(buildCommentCard(c));
    }
    marginCanvas.innerHTML = '';
    marginCanvas.appendChild(frag);
    if (!visible.length) {
      const empty = document.createElement('p');
      empty.className = 'empty-notes';
      bindTranslation(empty, '', 'noNotes');
      marginCanvas.appendChild(empty);
    }
    marginCanvas.scrollTop = prevScroll;
    updatePendingButtons();
  }

  const timeFormatters = new Map();

  function formatTime(iso) {
    if (!iso) return '';
    try {
      const language = currentLanguage();
      if (!timeFormatters.has(language)) timeFormatters.set(language, new Intl.DateTimeFormat(language, {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'}));
      return timeFormatters.get(language).format(new Date(iso));
    } catch {
      return '';
    }
  }

  function buildAuthorHtml(author) {
    return buildAuthorMarkup(author, { fallbackHuman: t('anonymous'), fallbackAi: t('aiReviewer') });
  }

  function statusBadge(status) {
    return status === 'accepted' || status === 'dismissed'
      ? `<span class="pill pill-${status}">${t(status)}</span>`
      : '';
  }

  function isPendingForUser(comment) {
    const latestPost = comment.replies.at(-1) ?? comment;
    return comment.status === 'open' &&
      (latestPost.author?.type !== 'user' || latestPost.author.id !== auth.currentActorId);
  }

  function updatePendingButtons() {
    const disabled = !auth || !comments.some(isPendingForUser);
    for (const button of [firstPendingButton, nextPendingButton]) {
      button.disabled = disabled;
      bindTranslation(button, 'title', disabled ? 'noPending' : '');
    }
  }

  function jumpToPending(afterCommentId) {
    const ordered = commentsInPaperOrder();
    const index = ordered.findIndex(comment => comment.id === afterCommentId);
    const target = ordered.slice(index + 1).find(isPendingForUser) ?? ordered.find(isPendingForUser);
    if (!target) return;
    if (!matchesStatusFilter(target)) setStatusFilter('open');
    focusComment(target.id, true);
  }

  firstPendingButton.addEventListener('click', () => jumpToPending(null));
  nextPendingButton.addEventListener('click', () => jumpToPending(activeCommentId));

  function closeOnBackdrop(backdrop, close, outside = e => e.target === backdrop) {
    let downOutside = false, upOutside = false;
    backdrop.addEventListener('mousedown', e => {
      downOutside = e.button === 0 && outside(e);
      upOutside = false;
    }, true);
    backdrop.addEventListener('mouseup', e => { upOutside = e.button === 0 && outside(e); }, true);
    backdrop.addEventListener('click', e => {
      if (downOutside && upOutside && outside(e)) close();
      downOutside = upOutside = false;
    });
  }

  function closeDialogOnBackdrop(dialog) {
    const outside = e => {
      if (e.target !== dialog || !dialog.open) return false;
      const rect = dialog.getBoundingClientRect();
      return e.clientX < rect.left || e.clientX > rect.right ||
        e.clientY < rect.top || e.clientY > rect.bottom;
    };
    closeOnBackdrop(dialog, () => dialog.close(), outside);
  }

  function buildCommentCard(c) {
    const isAi = c.author && c.author.type === 'ai';
    const isRootAccepted = c.status === 'accepted' && c.acceptedSource === 'root';
    const hasRootSuggestion = Boolean((c.suggestion || '').trim());
    const isAiDelete = isRootAccepted && isAi && !hasRootSuggestion;
    const isExpanded = c.id === activeCommentId || replyingCommentId === c.id;
    const canResolve = canResolveThreads(auth.currentRole);
    const canEdit = entry => canEditEntry(auth.currentActorId, entry);
    const canDelete = entry => canDeleteEntry(auth.currentRole, auth.currentActorId, entry);
    const acceptButton = (source, accepted, style = '') => canResolve ?
      `<button type="button" class="mini-btn ${style} ${accepted ? 'is-on' : ''}" data-accept-source="${escapeHtml(source)}">
        ${accepted ? t('undo') : t('acceptPreview')}
      </button>` : '';

    const card = document.createElement('div');
    card.className = `comment-card ${c.status === 'accepted' ? 'is-accepted' : ''} ${c.status === 'dismissed' ? 'is-dismissed' : ''} ${c.id === activeCommentId ? 'is-active' : ''} ${isExpanded ? '' : 'is-compact'}`;
    card.dataset.commentId = c.id;

    let sugBlock = '';
    if (hasRootSuggestion) {
      sugBlock = `
        <div class="cc-suggestion ${isRootAccepted ? 'is-active-source' : ''}">
          <div class="cc-sug-head">
            <span>${t('suggestion')}</span>
            <div class="cc-sug-btns">
              <button type="button" class="mini-btn" data-copy-text="${escapeHtml(c.suggestion)}">${t('copy')}</button>
              ${acceptButton('root', isRootAccepted)}
            </div>
          </div>
          <div class="cc-sug-text">${renderPreview(c.suggestion)}</div>
        </div>`;
    } else if (isAiDelete) {
      sugBlock = `
        <div class="cc-suggestion is-delete ${isRootAccepted ? 'is-active-source' : ''}">
          <div class="cc-sug-head">
            <span>${t('proposedDeletion')}</span>
            ${acceptButton('root', isRootAccepted, 'del-accept')}
          </div>
        </div>`;
    }

    const repliesHtml = (c.replies || []).map((r) => {
      const isRepAccepted = c.status === 'accepted' && c.acceptedSource === r.id;
      const repSugHtml = r.suggestion
        ? `<div class="cc-suggestion ${isRepAccepted ? 'is-active-source' : ''}" style="margin:6px 0 0;">
             <div class="cc-sug-head">
               <span>${t('suggestion')}</span>
               <div class="cc-sug-btns">
                 <button type="button" class="mini-btn" data-copy-text="${escapeHtml(r.suggestion)}">${t('copy')}</button>
                 ${acceptButton(r.id, isRepAccepted)}
               </div>
             </div>
             <div class="cc-sug-text">${renderPreview(r.suggestion)}</div>
           </div>`
        : '';
      return `
        <div class="reply-item">
          <div class="reply-head">
            ${buildAuthorHtml(r.author)}
            <span>
              <span style="color:var(--text-light);font-size:10.5px;">${formatTime(r.updatedAt)}</span>
              ${canEdit(r) ? `<button type="button" class="cc-act-btn" data-reply-edit="${escapeHtml(r.id)}">${t('edit')}</button>` : ''}
              ${canDelete(r) ? `<button type="button" class="cc-act-btn danger" data-reply-del="${escapeHtml(r.id)}">${t('delete')}</button>` : ''}
            </span>
          </div>
          ${r.text ? `<div class="reply-text">${renderLatexInlineText(r.text)}</div>` : ''}
          ${repSugHtml}
        </div>`;
    }).join('');

    const isReplying = replyingCommentId === c.id;
    const draft = replyDrafts.get(c.id) || { text: '', suggestion: '' };
    const replyBox = isReplying
      ? `<form class="inline-composer" data-reply-form="${c.id}">
           <div class="inline-composer-head">
             <span>${t('reply')}</span>
             <button type="button" class="cc-act-btn" data-expand-reply="${c.id}">${t('expandReply')}</button>
           </div>
           <textarea name="text" rows="2" placeholder="${escapeHtml(t('instructionPlaceholder'))}">${escapeHtml(draft.text)}</textarea>
           <textarea name="suggestion" class="ed-mono" rows="2" placeholder="${escapeHtml(t('inlineSuggestionPlaceholder'))}">${escapeHtml(draft.suggestion)}</textarea>
           <div class="inline-composer-foot">
             <button type="button" class="btn-ghost btn-sm" data-cancel-reply>${t('cancel')}</button>
             <button type="submit" class="btn-primary btn-sm">${t('send')}</button>
           </div>
         </form>`
      : '';

    const replyCount = (c.replies || []).length;

    card.innerHTML = `
      <div class="cc-head">
        ${buildAuthorHtml(c.author)}
        <div class="cc-tags">
          ${statusBadge(c.status)}
          ${c.category ? `<span class="pill pill-cat">${escapeHtml(c.category === 'Comment' ? t('commentCategory') : c.category)}</span>` : ''}
          ${c.anchorStatus === 'orphaned' ? `<span class="pill pill-dismissed">${t('orphaned')}</span>` : ''}
        </div>
      </div>
      ${c.title ? `<div class="cc-title">${escapeHtml(c.title)}</div>` : ''}
      ${c.quote ? `<div class="cc-quote">“${renderLatexInlineText(c.quote)}”</div>` : ''}
      ${c.comment ? `<div class="cc-body">${renderLatexInlineText(c.comment)}</div>` : ''}
      ${sugBlock}
      <div class="cc-meta">
        ${c.subsection ? `${escapeHtml(c.subsection)} · ` : ''}${formatTime(c.updatedAt)}
        ${replyCount > 0 ? ` · ${t('replyCount', {count:replyCount})}` : ''}
        ${c.acceptedBy ? ` · ${escapeHtml(t('acceptedBy', {name:c.acceptedBy}))}` : ''}
      </div>
      <div class="cc-actions">
        <button type="button" class="cc-act-btn" data-act-reply>${t('replyButton', {count:replyCount})}</button>
        ${canEdit(c) ? `<button type="button" class="cc-act-btn" data-act-edit>${t('edit')}</button>` : ''}
        ${canResolve ? `<button type="button" class="cc-act-btn" data-act-dismiss>${c.status === 'dismissed' ? t('restore') : t('dismiss')}</button>` : ''}
        ${canDelete(c) ? `<button type="button" class="cc-act-btn danger" data-act-delete>${t('delete')}</button>` : ''}
      </div>
      ${(repliesHtml || replyBox) ? `<div class="cc-replies">
        ${repliesHtml}
        ${replyBox || `<div><button type="button" class="cc-act-btn" data-act-reply>${t('reply')}</button></div>`}
      </div>` : ''}
    `;

    if (pendingThreads.has(c.id)) {
      card.setAttribute('aria-busy', 'true');
      card.querySelectorAll('button:not([data-copy-text]), textarea').forEach(el => { el.disabled = true; });
    }
    let press, selectedByDrag = false;
    card.addEventListener('mousedown', e => {
      const sel = window.getSelection();
      press = {x: e.clientX, y: e.clientY, anchor: sel.anchorNode, start: sel.anchorOffset,
        focus: sel.focusNode, end: sel.focusOffset};
      selectedByDrag = false;
    });
    card.addEventListener('mouseup', e => {
      if (!press || Math.hypot(e.clientX - press.x, e.clientY - press.y) <= 4) return;
      const sel = window.getSelection();
      selectedByDrag = Boolean(sel.toString().trim()) && (sel.anchorNode !== press.anchor ||
        sel.anchorOffset !== press.start || sel.focusNode !== press.focus || sel.focusOffset !== press.end);
    });
    card.addEventListener('click', (e) => {
      if (selectedByDrag && e.detail) { selectedByDrag = false; return; }
      if (e.target.closest('button, input, textarea, form')) return;
      focusComment(c.id, true);
    });

    card.querySelectorAll('[data-copy-text]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        navigator.clipboard.writeText(btn.dataset.copyText || '').then(() => toast('copied'), () => toast('clipboardFailed'));
      });
    });

    card.querySelectorAll('[data-accept-source]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const src = btn.dataset.acceptSource;
        const already = c.status === 'accepted' && c.acceptedSource === src;
        const body = already ? {status: 'open'} : {status: 'accepted', acceptedSource: src};
        const now = new Date().toISOString();
        await saveOptimistically(c, {...c, ...body, acceptedSource: already ? null : src,
          acceptedBy: already ? null : auth.currentUser, acceptedAt: already ? null : now, updatedAt: now},
          `./api/comments/${encodeURIComponent(c.id)}`, 'PATCH', body, already ? 'previewUndone' : 'previewAccepted');
      });
    });

    card.querySelector('[data-act-dismiss]')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      setActiveComment(c.id);
      const next = c.status === 'dismissed' ? 'open' : 'dismissed';
      try {
        const res = await api(`./api/comments/${encodeURIComponent(c.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: next }),
        });
        applyLocalUpdate(res.comment, res.version);
        toast(next === 'dismissed' ? 'noteDismissed' : 'noteRestored');
      } catch (err) {
        toast(err.code || 'ERR_INTERNAL');
      }
    });

    card.querySelector('[data-act-edit]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      openEditor({
        mode: 'edit_comment',
        commentId: c.id,
        quote: c.quote,
        title: c.title,
        instruction: c.comment,
        suggestion: c.suggestion,
      });
    });

    card.querySelector('[data-act-delete]')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm(t('deleteConfirm'))) return;
      try {
        const res = await api(`./api/comments/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
        applyLocalUpdate(null, res.version, c.id);
        toast('deleted');
      } catch (err) {
        toast(err.code || 'ERR_INTERNAL');
      }
    });

    card.querySelectorAll('[data-act-reply]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        saveReplyDraft();
        const affected = [...new Set([card, cardFor(replyingCommentId), cardFor(activeCommentId)])].filter(Boolean);
        animateCardResize(affected, () => {
          setActiveComment(c.id);
          replyingCommentId = replyingCommentId === c.id ? null : c.id;
          for (const el of affected) {
            const item = comments.find(item => item.id === el.dataset.commentId);
            el.replaceWith(buildCommentCard(item));
          }
        });
        cardFor(c.id)?.querySelector('form textarea')?.focus({preventScroll: true});
      });
    });
    card.querySelector('[data-cancel-reply]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      replyDrafts.delete(c.id);
      replyingCommentId = null;
      animateCardResize([card], () => card.replaceWith(buildCommentCard(c)));
    });
    card.querySelector('[data-expand-reply]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const form = card.querySelector(`form[data-reply-form="${CSS.escape(c.id)}"]`);
      const textVal = form?.querySelector('textarea[name="text"]')?.value || '';
      const sugVal = form?.querySelector('textarea[name="suggestion"]')?.value || '';
      replyingCommentId = null;
      card.replaceWith(buildCommentCard(c));
      openEditor({
        mode: 'new_reply',
        commentId: c.id,
        quote: c.quote,
        instruction: textVal,
        suggestion: sugVal,
      });
    });
    card.querySelector('form[data-reply-form]')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const text = String(fd.get('text') || '').trim();
      const suggestion = String(fd.get('suggestion') || '').trim();
      if (!text && !suggestion) return toast('ERR_EMPTY_COMMENT');
      await publishReply(c, text, suggestion);
    });

    card.querySelectorAll('[data-reply-edit]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const rid = btn.dataset.replyEdit;
        const rep = (c.replies || []).find((r) => r.id === rid);
        if (!rep) return;
        openEditor({
          mode: 'edit_reply',
          commentId: c.id,
          replyId: rid,
          quote: c.quote,
          instruction: rep.text,
          suggestion: rep.suggestion || '',
        });
      });
    });
    card.querySelectorAll('[data-reply-del]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const rid = btn.dataset.replyDel;
        try {
          const res = await api(`./api/comments/${encodeURIComponent(c.id)}/replies/${encodeURIComponent(rid)}`, { method: 'DELETE' });
          setActiveComment(c.id);
          applyLocalUpdate(res.comment, res.version);
          toast('deleted');
        } catch (err) {
          toast(err.code || 'ERR_INTERNAL');
        }
      });
    });

    return card;
  }

  function setActiveComment(commentId) {
    if (activeCommentId === commentId) return;
    const previous = activeCommentId;
    activeCommentId = commentId;
    for (const id of [previous, commentId]) {
      if (!id) continue;
      const active = id === commentId;
      const card = cardFor(id);
      card?.classList.toggle('is-active', active);
      card?.classList.toggle('is-compact', !active && replyingCommentId !== id);
      const comment = comments.find(c => c.id === id);
      const roots = commentBlockIds(comment).map(blockId => {
        const base = baseBlockHtml.get(blockId);
        return base?.group || base?.element;
      });
      const selector = `[data-comment-id="${CSS.escape(id)}"]`;
      for (const root of [...roots, $('paper-popover')]) {
        if (!root) continue;
        if (root.matches(selector)) root.classList.toggle('is-active', active);
        root.querySelectorAll(selector).forEach(mark => mark.classList.toggle('is-active', active));
      }
    }
    updateFootnoteIndicators();
  }

  function focusComment(commentId, scrollPaperToText) {
    if (paperStage.hidden && scrollPaperToText) layout.set('text',true);
    if ($('margin-pane').hidden) layout.set('notes',true);
    const card = cardFor(commentId);
    const previous = cardFor(activeCommentId);
    const affected = [...new Set([card, previous])].filter(Boolean);
    animateCardResize(affected, () => {
      setActiveComment(commentId);
      scrollToComment(commentId, card, scrollPaperToText);
    });
  }

  function scrollToComment(commentId, card, scrollPaperToText) {
    const behavior = reducedMotion.matches ? 'instant' : 'smooth';
    const comment = comments.find(c => c.id === commentId);
    const note = comment?.anchorStatus !== 'orphaned' && footnotePositions.get(comment?.blockId);
    const call = note && $(note.callId);
    const marks = paperBody.querySelectorAll(`[data-comment-id="${CSS.escape(commentId)}"]`);
    const anchor = call || [...marks].find(mark => mark.getClientRects().length) ||
      (comment && comment.anchorStatus !== 'orphaned' && paperBody.querySelector(`[data-block-id="${CSS.escape(comment.blockId)}"]`));

    if (call && scrollPaperToText) navigation.showPinned(call);

    highlightJump(card, anchor);
    if (isMobile()) {
      // Scroll paper so the tapped underline sits cleanly in the upper half (above the bottom sheet)
      if (anchor) {
        const desiredTop = () => window.innerHeight * 0.2;
        if (call) navigation.alignAfterScroll(call, desiredTop);
        const targetY = Math.max(0, paperStage.scrollTop + anchor.getBoundingClientRect().top - desiredTop());
        paperStage.scrollTo({ top: targetY, behavior });
      }
      if (card) {
        requestAnimationFrame(() => {
          const top = marginCanvas.scrollTop + card.getBoundingClientRect().top - marginCanvas.getBoundingClientRect().top;
          marginCanvas.scrollTo({ top: Math.max(0, top - 8), behavior });
        });
      }
      return;
    }

    let anchorY = anchor?.getBoundingClientRect().top;
    if (scrollPaperToText && anchor) {
      viewer.leadText();
      if (call) navigation.alignAfterScroll(call, () => (window.innerHeight - call.getBoundingClientRect().height) / 2);
      const maxScroll = paperStage.scrollHeight - paperStage.clientHeight;
      const target = Math.max(0, Math.min(maxScroll, paperStage.scrollTop + anchorY
        + anchor.getBoundingClientRect().height / 2 - window.innerHeight / 2));
      anchorY += paperStage.scrollTop - target;
      paperStage.scrollTo({top: target, behavior});
    }
    if (card) {
      const canvasRect = marginCanvas.getBoundingClientRect();
      const desiredOffset = anchor
        ? Math.max(12, Math.min(canvasRect.height - 180, anchorY - canvasRect.top - 12))
        : 24;
      const cardTop = marginCanvas.scrollTop + card.getBoundingClientRect().top - canvasRect.top;
      marginCanvas.scrollTo({top: Math.max(0, cardTop - desiredOffset), behavior});
    }
  }

  // === Draggable Expandable Editor Overlay ===
  function openEditor(ctx) {
    editorCtx = ctx;
    const isReply = ctx.mode === 'new_reply' || ctx.mode === 'edit_reply';
    bindTranslation($('editor-win-title'), '', ctx.mode);
    bindTranslation($('editor-submit'), '', ctx.mode.startsWith('edit_') ? 'save' : 'publish');

    if (ctx.quote) {
      $('ed-sec-quote').hidden = false;
      $('ed-sec-quote').open = true;
      $('ed-quote-text').innerHTML = `“${renderLatexInlineText(ctx.quote)}”`;
    } else {
      $('ed-sec-quote').hidden = true;
    }

    $('ed-sec-meta').hidden = isReply;
    if (!isReply) {
      $('ed-sec-meta').open = true;
      $('ed-title').value = ctx.title || '';
    }

    $('ed-sec-instruction').open = true;
    $('ed-instruction').value = ctx.instruction || '';
    $('ed-sec-suggestion').open = true;
    $('ed-suggestion').value = ctx.suggestion || '';
    $('ed-toggle-preview').checked = true;
    updateEditorPreview();

    editorWindow.style.left = '';
    editorWindow.style.top = '';
    editorWindow.style.margin = '';
    editorOverlay.hidden = false;
    $('ed-instruction').focus({preventScroll: true});
  }

  function closeEditor() {
    editorOverlay.hidden = true;
    editorCtx = null;
  }

  function updateEditorPreview() {
    const show = $('ed-toggle-preview').checked;
    const box = $('ed-preview-box');
    const val = $('ed-suggestion').value.trim();
    if (!show || !val) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.innerHTML = renderPreview(val);
  }

  $('ed-toggle-preview').addEventListener('change', updateEditorPreview);
  $('ed-suggestion').addEventListener('input', updateEditorPreview);
  $('editor-close').addEventListener('click', closeEditor);
  $('editor-cancel').addEventListener('click', closeEditor);
  closeOnBackdrop(editorOverlay, closeEditor);

  $('editor-toggle-all').addEventListener('click', () => {
    const secs = [...editorWindow.querySelectorAll('details.ed-section:not([hidden])')];
    const anyOpen = secs.some((d) => d.open);
    secs.forEach((d) => { d.open = !anyOpen; });
  });

  (() => {
    const handle = $('editor-drag-handle');
    let dragging = false, startX = 0, startY = 0, origLeft = 0, origTop = 0;
    handle.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      dragging = true;
      origLeft = editorWindow.offsetLeft;
      origTop = editorWindow.offsetTop;
      startX = e.clientX;
      startY = e.clientY;
      editorWindow.style.left = `${origLeft}px`;
      editorWindow.style.top = `${origTop}px`;
      editorWindow.style.margin = '0';
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const nx = Math.max(8, Math.min(window.innerWidth - 120, origLeft + (e.clientX - startX)));
      const ny = Math.max(8, Math.min(window.innerHeight - 60, origTop + (e.clientY - startY)));
      editorWindow.style.left = `${nx}px`;
      editorWindow.style.top = `${ny}px`;
    });
    document.addEventListener('mouseup', () => { dragging = false; });
  })();

  $('editor-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const context = editorCtx;
    const submit = $('editor-submit');
    if (!context || submit.disabled) return;
    const instruction = $('ed-instruction').value.trim();
    const suggestion = $('ed-suggestion').value.trim();
    if (!instruction && !suggestion) return toast('ERR_EMPTY_COMMENT');

    submit.disabled = true;
    try {
      let res;
      if (context.mode === 'new_comment') {
        const sel = context.selection;
        res = await api('./api/comments', {
          method: 'POST',
          body: JSON.stringify({
            blockId: sel.blockId,
            endBlockId: sel.endBlockId,
            subsection: sel.subsection,
            quote: sel.quote,
            anchorStart: sel.anchorStart,
            anchorEnd: sel.anchorEnd,
            anchorExact: sel.anchorExact, anchorOffset: sel.anchorOffset, prefix: sel.prefix, suffix: sel.suffix,
            title: $('ed-title').value.trim(),
            category: 'Comment',
            comment: instruction,
            suggestion,
          }),
        });
        setActiveComment(res.comment.id);
        window.getSelection()?.removeAllRanges();
        toast('posted');
      } else if (context.mode === 'edit_comment') {
        res = await api(`./api/comments/${encodeURIComponent(context.commentId)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            title: $('ed-title').value.trim(),
            comment: instruction,
            suggestion,
          }),
        });
        setActiveComment(context.commentId);
        toast('saved');
      } else if (context.mode === 'new_reply') {
        const c = comments.find(item => item.id === context.commentId);
        if (!c) return toast('ERR_COMMENT_NOT_FOUND');
        closeEditor();
        return publishReply(c, instruction, suggestion);
      } else if (context.mode === 'edit_reply') {
        res = await api(`./api/comments/${encodeURIComponent(context.commentId)}/replies/${encodeURIComponent(context.replyId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ text: instruction, suggestion }),
        });
        setActiveComment(context.commentId);
        toast('saved');
      }
      if (editorCtx === context) closeEditor();
      if (res) applyLocalUpdate(res.comment, res.version);
    } catch (err) {
      if (err.commentId) {
        if (editorCtx === context) closeEditor();
        const latest = await api('./api/state').catch(() => null);
        if (latest) {
          reconcileComments(latest.comments);
          stateVersion = latest.version;
        }
        focusComment(err.commentId, false);
      }
      toast(err.code || 'ERR_INTERNAL');
    } finally {
      submit.disabled = false;
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!editorOverlay.hidden) closeEditor();
      if (!historyDrawer.hidden) historyDrawer.hidden = true;
      if (!lightbox.hidden) lightbox.hidden = true;
      if (isMobile()) {
        layout.set('toc',false);
        layout.set('notes',false);
      }
    }
  });

  const selectionBlockSelector = '[data-block-id], [data-block-group]';
  const selectionBlockId = block => block.dataset.blockId ?? block.dataset.blockGroup;

  function selectionBlock(node, offset, start) {
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    if (element === paperBody) {
      let boundary = node === paperBody ? node.childNodes[start ? offset : offset - 1] : node;
      while (boundary && !boundary.matches?.(selectionBlockSelector)) {
        boundary = start ? boundary.nextSibling : boundary.previousSibling;
      }
      return boundary;
    }
    return element?.closest('[data-block-group]') || element?.closest('[data-block-id]');
  }

  function overlappingSelection(blocks, range, anchor) {
    let selected;
    for (const block of blocks) {
      const id = selectionBlockId(block);
      const replaced = block.dataset.replacedBy || block.querySelector('[data-replaced-by]')?.dataset.replacedBy;
      if (replaced) return replaced;
      const marks = [...block.querySelectorAll('[data-comment-id]')];
      if (block.matches('[data-comment-id]')) marks.unshift(block);
      for (const mark of marks) {
        if (!range.intersectsNode(mark)) continue;
        const commentId = mark.dataset.commentId;
        if (!mark.matches('.ann-block-marked')) return commentId;
        // A structured block is tinted in full, even when the anchor ends inside it.
        if (!anchor) return commentId;
        selected ??= locate(blocks.map(root => baseBlockHtml.get(selectionBlockId(root))),
          { blockId: selectionBlockId(blocks[0]), ...anchor }, true);
        const other = comments.find(comment => comment.id === commentId);
        const match = other && commentAnchor(other);
        const segmentAt = match => (match?.segments || [match]).find(segment => segment?.id === id);
        const a = segmentAt(selected), b = segmentAt(match);
        if (a && b && a.start < b.end && b.start < a.end) return commentId;
      }
    }
    return null;
  }

  let selectionTimer;
  function scheduleSelection() {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(() => {
      if (!editorOverlay.hidden || appEl.hidden) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        selectionBtn.hidden = true;
        return;
      }
      const range = sel.getRangeAt(0);
      const first = selectionBlock(range.startContainer, range.startOffset, true);
      const last = selectionBlock(range.endContainer, range.endOffset, false);
      if (!first || !last || first === paperReferences || last === paperReferences || !paperStage.contains(first)) {
        selectionBtn.hidden = true;
        return;
      }
      let blocks = [first];
      if (first !== last) {
        if (first.parentElement !== paperBody || last.parentElement !== paperBody) {
          selectionBtn.hidden = true;
          return;
        }
        const order = [...paperBody.children].filter(block => block.matches(selectionBlockSelector));
        blocks = order.slice(order.indexOf(first), order.indexOf(last) + 1);
        if (blocks.includes(paperReferences)) {
          selectionBtn.hidden = true;
          return;
        }
      }
      const anchor = blocks.length > 1 ? selectionAnchorSpan(blocks, range) : selectionAnchor(first, range);
      const overlapId = overlappingSelection(blocks, range, anchor);
      if (!anchor && !overlapId) { selectionBtn.hidden = true; return; }
      if ($('paper-popover').contains(first)) navigation.pinFootnote();
      const rect = range.getBoundingClientRect();
      const blockId = selectionBlockId(first);
      pendingSelection = {
        blockId,
        subsection: baseBlockHtml.get(blockId)?.element.dataset.sub || '',
        ...anchor,
        overlapId,
      };
      selectionBtn.style.left = `${Math.max(50, Math.min(window.innerWidth - 50, rect.left + rect.width / 2))}px`;
      selectionBtn.style.top = `${Math.max(60, rect.top - 8)}px`;
      selectionBtn.hidden = false;
    }, 10);
  }
  document.addEventListener('mouseup', scheduleSelection);
  document.addEventListener('selectionchange', scheduleSelection);
  selectionBtn.addEventListener('mousedown', e => e.preventDefault());

  selectionBtn.addEventListener('click', () => {
    if (!pendingSelection) return;
    selectionBtn.hidden = true;
    if (pendingSelection.overlapId) {
      window.getSelection()?.removeAllRanges();
      toast('selectionOverlap');
      focusComment(pendingSelection.overlapId, false);
      return;
    }
    openEditor({
      mode: 'new_comment',
      selection: pendingSelection,
      quote: pendingSelection.quote,
    });
  });

  // Filters
  function setStatusFilter(status) {
    filterStatus = status;
    reanchorBlocks(footnotePositions.keys());
    $('status-filter').querySelectorAll('button').forEach(button => {
      button.classList.toggle('active', button.dataset.status === status);
    });
    renderCommentsList();
    updateCountersAndTOC();
  }

  $('status-filter').addEventListener('click', (e) => {
    const button = e.target.closest('button[data-status]');
    if (button) setStatusFilter(button.dataset.status);
  });
  function buildAcceptedMarkdown() {
    const accepted = commentsInPaperOrder(c => c.status === 'accepted');
    const lines = ['# ' + t('exportHeading', {title:paperData.title || 'Fineleaf'}), ''];
    if (!accepted.length) return lines.concat(t('noAccepted')).join('\n');
    for (const c of accepted) {
      const info = getActiveAcceptedInfo(c);
      const section = c.subsection || c.section;
      lines.push(`## ${section ? `[${section}] ` : ''}${c.title || t('revision')}`);
      if (c.quote) lines.push(`- **${t('exportOriginal')}**: ${c.quote}`);
      if (info?.isDelete) {
        lines.push(`- **${t('exportAction')}**: ${t('deleteSentence')} (${t('exportSource', {name:info.sourceName})})`);
      } else if (info?.text) {
        lines.push(`- **${t('exportRewrite')}** (${t('exportSource', {name:info.sourceName})}):\n\`\`\`latex\n${info.text}\n\`\`\``);
      }
      const notes = c.replies.filter(reply => reply.text).map(reply => `${reply.author?.name || t('anonymous')}: ${reply.text}`);
      if (notes.length) lines.push(`- **${t('exportNotes')}**: ${notes.join(' | ')}`);
      lines.push('');
    }
    return lines.join('\n');
  }

  function renderDrawerAccepted() {
    const accepted = commentsInPaperOrder(c => c.status === 'accepted');
    $('tab-cnt-accepted').textContent = accepted.length;
    const list = $('accepted-list');
    if (!accepted.length) {
      list.innerHTML = `<div style="color:var(--text-light);font-size:12.5px;padding:12px 0;">${t('noAccepted')}</div>`;
      return;
    }
    list.innerHTML = accepted.map((c) => {
      const info = getActiveAcceptedInfo(c);
      return `
        <div class="history-item" data-jump="${escapeHtml(c.id)}">
          <div class="history-item-top">
            <span>${escapeHtml(c.subsection || '')} ${escapeHtml(c.title || t('revision'))}</span>
            <span class="history-time">${escapeHtml(info?.sourceName || '')}</span>
          </div>
          ${c.quote ? `<div class="diff-old">${renderLatexInlineText(c.quote)}</div>` : ''}
          ${info?.isDelete
            ? `<div class="diff-deleted">${t('deleteSentence')}</div>`
            : `<div class="diff-new">${renderPreview(info?.text)}</div>`}
        </div>`;
    }).join('');
    list.querySelectorAll('[data-jump]').forEach((el) => {
      el.addEventListener('click', () => {
        historyDrawer.hidden = true;
        focusComment(el.dataset.jump, true);
      });
    });
  }

  async function renderDrawerActivity() {
    const list = $('history-list');
    list.innerHTML = `<div style="color:var(--text-light)">${t('loading')}</div>`;
    try {
      const data = await api('./api/history');
      const items = (data.entries || []).filter((e) => e.action !== 'login' && e.action !== 'seed_review');
      if (!items.length) {
        list.innerHTML = `<div style="color:var(--text-light);font-size:12.5px;padding:12px 0;">${t('noActivity')}</div>`;
        return;
      }
      list.innerHTML = items.map((e) => `
        <div class="history-item" ${e.commentId ? `data-jump="${escapeHtml(e.commentId)}"` : ''}>
          <div class="history-item-top">
            <span>${escapeHtml(e.actor?.name || '')} · ${t(e.action) === e.action ? t('unknownActivity') : t(e.action)}</span>
            <span class="history-time">${formatTime(e.ts)}</span>
          </div>
          ${e.title ? `<div class="history-entry-title">${escapeHtml(e.subsection ? `[${e.subsection}] ` : '')}${escapeHtml(e.title)}</div>` : ''}
          ${e.text ? `<div style="color:var(--text-muted);margin-top:2px;">${escapeHtml(e.text)}</div>` : ''}
        </div>`).join('');
      list.querySelectorAll('[data-jump]').forEach((el) => {
        el.addEventListener('click', () => {
          historyDrawer.hidden = true;
          focusComment(el.dataset.jump, true);
        });
      });
    } catch (err) {
      list.innerHTML = `<div style="color:var(--major)">${escapeHtml(errorMessage(err))}</div>`;
    }
  }

  $('drawer-tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('[data-tab]');
    if (!tab) return;
    const name = tab.dataset.tab;
    $('drawer-tabs').querySelectorAll('.drawer-tab').forEach((b) => b.classList.toggle('active', b === tab));
    $('drawer-accepted-pane').hidden = name !== 'accepted';
    $('drawer-activity-pane').hidden = name !== 'activity';
    if (name === 'activity') renderDrawerActivity();
    else renderDrawerAccepted();
  });

  $('btn-history').addEventListener('click', () => {
    historyDrawer.hidden = false;
    renderDrawerAccepted();
    if (!$('drawer-activity-pane').hidden) renderDrawerActivity();
  });
  $('btn-copy-accepted').addEventListener('click', () => {
    navigator.clipboard.writeText(buildAcceptedMarkdown()).then(() => toast('acceptedCopied'), () => toast('clipboardFailed'));
  });
  $('history-close').addEventListener('click', () => { historyDrawer.hidden = true; });
  closeOnBackdrop(historyDrawer, () => { historyDrawer.hidden = true; });
  closeOnBackdrop(lightbox, () => { lightbox.hidden = true; });
  closeOnBackdrop(lightbox.firstElementChild, () => { lightbox.hidden = true; }, () => true);
  closeDialogOnBackdrop(shareDialog);
  closeDialogOnBackdrop(nameDialog);
  closeDialogOnBackdrop(usersDialog);

  $('btn-download-pdf').addEventListener('click', async () => {
    const button = $('btn-download-pdf');
    button.disabled = true;
    try {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([await fetchPdfBytes()], {type:'application/pdf'}));
      const slug = paperData.slug || paperData.title?.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
      link.download = (slug || 'paper') + '.pdf';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (error) {
      toast(error.code || 'ERR_INTERNAL');
    } finally {
      button.disabled = false;
    }
  });

  function switchLanguage() {
    toggleLanguage();
    showAuthError(authErrorCode);
    showNameError(nameErrorCode);
    showUsersError(usersErrorCode);
    if (avatarTooltipTarget?.isConnected && !avatarTooltip.hidden) positionAvatarTooltip(avatarTooltipTarget);
    if (usersDialog.open) {
      renderUsersSummary();
      renderUsersList();
    }
    userMenu.reposition();
    if (!paperData) return;
    const form = document.activeElement?.closest('[data-reply-form]');
    const focusName = form && document.activeElement.name;
    const selection = focusName && [document.activeElement.selectionStart, document.activeElement.selectionEnd];
    renderCommentsList();
    const replacement = focusName && cardFor(form.dataset.replyForm)?.querySelector(`[name="${focusName}"]`);
    if (replacement) {
      replacement.focus({preventScroll:true});
      replacement.setSelectionRange(...selection);
    }
    for (const image of paperBody.querySelectorAll('figure img')) {
      image.alt = t('figureAlt', {number:image.closest('figure').dataset.figureNumber});
    }
    // Restoring an annotated block uses cached markup, including citation labels.
    for (const base of baseBlockHtml.values()) {
      const content = document.createElement('template');
      content.innerHTML = base.html;
      applyTranslations(content.content);
      base.html = content.innerHTML;
    }
    navigation.schedulePosition();
    renderDrawerAccepted();
    if (!historyDrawer.hidden && !$('drawer-activity-pane').hidden) renderDrawerActivity();
  }

  $('btn-lang').addEventListener('click', switchLanguage);
  $('auth-lang-btn').addEventListener('click', switchLanguage);
  initializeTheme();
  $('demo-reset-btn').addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      clearTimeout(pollTimer);
      syncGeneration++;
      await (await demoAdapter).resetDemo();
      await signIn('guest', {});
      filterStatus = 'all';
      viewer.resetView();
      paperStage.scrollTop = 0;
      marginCanvas.scrollTop = 0;
      await enterWorkspace();
      setStatusFilter('all');
      if (!historyDrawer.hidden && !$('drawer-activity-pane').hidden) renderDrawerActivity();
      viewer.leadText();
      viewer.schedule();
      toast('demoReset');
    } catch (error) {
      startPolling();
      toast(error.code || 'ERR_INTERNAL');
    } finally {
      button.disabled = false;
    }
  });

  async function loadDemoGithubStars() {
    const wrap = $('demo-github-stars');
    const num = wrap?.querySelector('.gh-star-num');
    if (!wrap || !num) return;
    const show = count => {
      if (!Number.isInteger(count) || count < 0) return;
      num.textContent = count >= 1000 ? `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(count);
      wrap.hidden = false;
    };
    const cacheKey = 'fineleaf_gh_stars_v1';
    try {
      const cached = JSON.parse(sessionStorage.getItem(cacheKey) || 'null');
      if (cached && Number.isFinite(cached.at) && Date.now() - cached.at < 600000) {
        show(cached.count);
        return;
      }
    } catch {}
    if (location.protocol !== 'https:') return;
    try {
      const res = await fetch('https://api.github.com/repos/whk-sjtu/fineleaf', {
        headers: { Accept: 'application/vnd.github+json' },
      });
      if (!res.ok) return;
      const data = await res.json();
      if (Number.isInteger(data?.stargazers_count)) {
        show(data.stargazers_count);
        try { sessionStorage.setItem(cacheKey, JSON.stringify({ count: data.stargazers_count, at: Date.now() })); } catch {}
      }
    } catch {}
  }

  async function boot() {
    try {
      config = await api('./api/config');
      await initializeLanguage(config, demo);
      updatePaperMetadata();
      $('demo-ribbon').hidden = !demo;
      if (demo) loadDemoGithubStars();
      if (auth?.authMode !== config.authMode) saveAuth(null);
      if ((config.authMode === 'none' || (demo && !shareCode)) && !auth) await signIn('guest', {});
      if (auth) {
        await enterWorkspace();
        shareCode = null;
      } else {
        prefillShareCode();
        configureAuth();
        showAuthGate();
      }
    } catch (error) {
      if (!config) await initializeLanguage({}, demo).catch(() => {});
      if (config) {
        if (!auth) prefillShareCode();
        configureAuth();
      }
      authForm.hidden = !config || config.authMode === 'none';
      showAuthGate(error.code || 'ERR_INTERNAL');
    }
  }
  boot();
})();
