(() => {
  'use strict';

  // ================== CONFIG (FAST TESTING) ==================
  const CONFIG = {
    messageTemplates: [
      'check it out: resources.theuntab.com',
      'take a look: resources.theuntab.com',
      'get it here: resources.theuntab.com',
      'access it now: resources.theuntab.com',
      'find it here: resources.theuntab.com',
      'go view it: resources.theuntab.com',
      'see it now: resources.theuntab.com',
    ],
    keywords: ['systems', 'system'],
    maxRepliesPerRun: 2000, // fast test cap
    skipIfAlreadyReplied: true,
    skipIfLiked: true,
    likeAfterReply: true,
    requireLikeAsProcessed: false,

    // FAST delays (bump these up for production)
    delays: {
      betweenActionsMs: [300, 800], // 0.3–0.8s for clicks/focus
      betweenRepliesMs: [4000, 6500], // 4–6.5s pause between replies
      afterLoadMoreMs: [500, 900], // pause after clicking "load more"
      typingPerCharMs: [20, 45], // ~25–50ms/char (feels human but fast)
    },
    scroll: {
      viewportJumps: 2,
      pauseMs: [600, 1000],
      maxScrollChunks: 300,
    },

    // editor/submit robustness
    editorSettleMs: [255, 478], // short settle after typing
    submitGuardTimeoutMs: 2500, // max time to wait for editor/submit readiness
    closeEditorsOnStart: true,
    closeEditorBeforeEachReply: true,
    dryRun: false,
  };

  // ================== STATE ==================
  let running = false;
  let paused = false;
  let shouldStop = false;
  let repliedThisRun = 0;

  // ================== UTILS ==================
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rand = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;
  const pick = (arr) => arr[rand(0, arr.length - 1)];
  const delay = ([a, b]) => sleep(rand(a, b));
  const log = (m, t = 'info') => {
    const p = t === 'error' ? '❌' : t === 'success' ? '✅' : 'ℹ️';
    console.log(`${p} Systems-Auto: ${m}`);
  };

  async function waitWhilePausedOrStopped() {
    while (paused && !shouldStop) {
      await sleep(150);
    }
    return !shouldStop;
  }

  async function waitFor(pred, timeoutMs) {
    const start = Date.now();
    let ok = pred();
    while (!ok) {
      if (shouldStop) return false;
      if (Date.now() - start > timeoutMs) return false;
      await sleep(60);
      ok = pred();
    }
    return true;
  }

  const containsKeyword = (s = '') => {
    const txt = (s || '').toLowerCase();
    return CONFIG.keywords.some((k) => txt.includes(String(k).toLowerCase()));
  };

  // ================== PROGRESS (PERSISTED) ==================
  const STORAGE_PREFIX = 'li-auto-reply.progress:';
  function getPostKey() {
    const urnEl = document.querySelector('[data-urn*="activity"]');
    const urn = urnEl?.getAttribute('data-urn') || '';
    return STORAGE_PREFIX + (urn || location.pathname);
  }
  function normalizeStoredKey(k = '') {
    const s = String(k);
    const m = s.match(/urn:li:comment:\([^)]*\)/);
    if (m) return m[0];
    return s.replace(/\s+/g, ' ').trim();
  }
  function loadProgress() {
    try {
      const raw = localStorage.getItem(getPostKey());
      const obj = raw ? JSON.parse(raw) : { processed: [] };
      const migrated = (obj.processed || []).map(normalizeStoredKey);
      return { processed: Array.from(new Set(migrated)) };
    } catch {
      return { processed: [] };
    }
  }
  function saveProgress(p) {
    try {
      localStorage.setItem(getPostKey(), JSON.stringify(p));
    } catch {}
  }
  const progress = loadProgress();
  const processedSet = new Set(progress.processed || []);
  function persistKey(key) {
    processedSet.add(key);
    progress.processed = Array.from(processedSet);
    saveProgress(progress);
  }

  // ================== DISCOVERY / SELECTORS ==================
  async function clickAllLoadMore(rounds = 1) {
    const sels = [
      'button[aria-label*="more comments" i]',
      'button[aria-label*="see more comments" i]',
      'button[aria-label*="more replies" i]',
      'button[aria-label*="view more replies" i]',
      'button[aria-label*="load more comments" i]',
    ];
    for (let r = 0; r < rounds; r++) {
      let clicks = 0;
      for (const sel of sels) {
        document.querySelectorAll(sel).forEach((b) => {
          if (!b.disabled && b.offsetParent !== null) {
            b.click();
            clicks++;
          }
        });
      }
      if (!clicks) break;
      await delay(CONFIG.delays.afterLoadMoreMs);
      if (!(await waitWhilePausedOrStopped())) return;
    }
  }

  async function autoScrollChunks(chunks) {
    for (let i = 0; i < chunks; i++) {
      if (!(await waitWhilePausedOrStopped())) return;
      window.scrollBy(0, window.innerHeight * 0.9);
      await delay(CONFIG.scroll.pauseMs);
    }
  }

  function findComments() {
    const cands = [
      '[data-urn*="comment"]',
      '[data-comment-id]',
      '[data-id*="comment"]',
      'div[role="comment"]',
      '.comments-comment-item',
      '.feed-shared-comment',
    ];
    for (const sel of cands) {
      const list = Array.from(document.querySelectorAll(sel)).filter(
        (n) => n.offsetParent !== null,
      );
      if (list.length) return list;
    }
    return [];
  }

  function extractUrnFrom(el) {
    if (!el) return '';
    const own = el.getAttribute('data-urn') || '';
    if (own && /urn:li:comment:\(/.test(own)) return normalizeStoredKey(own);
    const cand = el.querySelector('[data-urn*="comment"]');
    if (cand) {
      const u = cand.getAttribute('data-urn') || '';
      if (u) return normalizeStoredKey(u);
    }
    return '';
  }
  function stableCommentKey(el) {
    // Prefer stable comment URNs anywhere inside the element
    const urn = extractUrnFrom(el);
    if (urn) return urn;
    const cid =
      el.getAttribute('data-comment-id') ||
      el.getAttribute('data-id') ||
      el.id ||
      '';
    return cid.trim();
  }

  function getCommentText(el) {
    const sels = [
      '[data-test-id="comment-body"]',
      '[data-test-reusable-comment__text] .update-components-text',
      '.comments-comment-item-content-body',
      '.update-components-comment__comment',
      '[data-test-id*="text"]',
    ];
    for (const s of sels) {
      const n = el.querySelector(s);
      if (n && n.textContent?.trim()) return n.textContent.trim();
    }
    return el.textContent?.trim() || '';
  }

  // ---------- Reply + Submit ----------
  function findReplyButton(el) {
    const sels = [
      'button[aria-label*="reply" i]',
      'button[role="button"][data-control-name*="reply" i]',
      'button[aria-haspopup][aria-label*="reply" i]',
      'button[role="button"]',
    ];
    for (const s of sels) {
      const btns = el.querySelectorAll(s);
      for (const b of btns) {
        const txt = (b.innerText || b.textContent || '').trim().toLowerCase();
        const aria = (b.getAttribute('aria-label') || '').toLowerCase();
        if (
          b.offsetParent !== null &&
          (aria.includes('reply') || txt === 'reply' || txt.includes('reply'))
        )
          return b;
      }
    }
    return null;
  }
  function activeEditor() {
    const list = Array.from(
      document.querySelectorAll('div[role="textbox"][contenteditable="true"]'),
    ).filter((n) => n.offsetParent !== null);
    return list[list.length - 1] || null;
  }

  function focusedEditor() {
    const ae = document.activeElement;
    if (!ae) return null;
    if (ae.getAttribute && ae.getAttribute('contenteditable') === 'true') return ae;
    const near = ae.closest && ae.closest('div[role="textbox"][contenteditable="true"]');
    if (near && near.offsetParent !== null) return near;
    return null;
  }

  // Prefer editor closest to the clicked comment to avoid typing in a stale editor
  function findEditorNearComment(commentEl) {
    const selectors = 'div[role="textbox"][contenteditable="true"]';
    const scopes = [
      commentEl,
      commentEl.closest(
        '.comments-comment-item, .feed-shared-comment, [role="comment"], [data-urn*="comment"]',
      ),
      commentEl.parentElement,
    ].filter(Boolean);

    for (const sc of scopes) {
      const editors = Array.from(sc.querySelectorAll(selectors)).filter(
        (n) => n.offsetParent !== null,
      );
      if (editors.length) return editors[editors.length - 1];
    }

    // Fallback: choose the visible editor with the smallest vertical distance
    const all = Array.from(document.querySelectorAll(selectors)).filter(
      (n) => n.offsetParent !== null,
    );
    if (!all.length) return null;
    const crect = commentEl.getBoundingClientRect();
    const cMid = crect.top + window.scrollY + crect.height / 2;
    let best = null;
    let bestDist = Infinity;
    for (const ed of all) {
      const r = ed.getBoundingClientRect();
      const mid = r.top + window.scrollY + r.height / 2;
      const d = Math.abs(mid - cMid);
      if (d < bestDist) {
        bestDist = d;
        best = ed;
      }
    }
    return best;
  }

  // Try to find the reply editor that clearly looks like a "reply" box for this comment
  function findReplyEditorForComment(commentEl) {
    const replyLikeEditorSel = [
      'div[role="textbox"][contenteditable="true"][aria-label*="reply" i]',
      'div[role="textbox"][contenteditable="true"][data-placeholder*="reply" i]',
      'div[contenteditable="true"][aria-label*="reply" i]',
      'div[contenteditable="true"][data-placeholder*="reply" i]',
    ].join(', ');

    // 1) Within the comment itself
    let ed = commentEl.querySelector(replyLikeEditorSel);
    if (ed && ed.offsetParent !== null) return ed;

    // 2) In an immediately following sibling (some UIs insert reply box as adjacent sibling)
    if (commentEl.nextElementSibling) {
      ed = commentEl.nextElementSibling.querySelector(replyLikeEditorSel);
      if (ed && ed.offsetParent !== null) return ed;
    }

    // 3) Within the nearest comment container's subtree
    const scope = commentEl.closest(
      '.comments-comment-item, .feed-shared-comment, [role="comment"], [data-urn*="comment"]',
    );
    if (scope) {
      ed = scope.querySelector(replyLikeEditorSel);
      if (ed && ed.offsetParent !== null) return ed;
    }

    // 4) Fallback: any visible reply-looking editor nearest to the comment
    const candidates = Array.from(
      document.querySelectorAll(replyLikeEditorSel),
    ).filter((n) => n.offsetParent !== null);
    if (!candidates.length) return null;
    const crect = commentEl.getBoundingClientRect();
    const cMid = crect.top + window.scrollY + crect.height / 2;
    candidates.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      const da = Math.abs(ra.top + window.scrollY + ra.height / 2 - cMid);
      const db = Math.abs(rb.top + window.scrollY + rb.height / 2 - cMid);
      return da - db;
    });
    return candidates[0] || null;
  }

  async function clickReplyAndGetEditor(commentEl, timeoutMs) {
    const replyBtn = findReplyButton(commentEl);
    if (!replyBtn) return null;

    // Optionally close any open editors first to force rebinding
    if (CONFIG.closeEditorBeforeEachReply) {
      await collapseAllEditors();
    }

    // Click and wait for a reply-looking editor that is associated/nearby
    replyBtn.click();
    const start = Date.now();
    let editor = null;
    while (!editor) {
      if (Date.now() - start > timeoutMs) break;
      editor = focusedEditor() || findReplyEditorForComment(commentEl) || findEditorNearComment(commentEl);
      if (editor) break;
      await sleep(60);
    }
    return editor;
  }

  async function waitForEditorNearComment(commentEl, timeoutMs) {
    const start = Date.now();
    let ed = focusedEditor() || findEditorNearComment(commentEl);
    while (!ed) {
      if (shouldStop) return null;
      if (Date.now() - start > timeoutMs) return null;
      await sleep(60);
      ed = focusedEditor() || findEditorNearComment(commentEl);
    }
    return ed;
  }
  function findSubmitNear(editorEl) {
    const container =
      editorEl.closest(
        '.comments-comment-box, .comments-comment-card, form, .comments-comment-item',
      ) || document;
    const sels = [
      'button[class*="comments-comment-box__submit-button"]',
      'button[aria-label*="reply" i]',
      'button[aria-label*="post reply" i]',
      'button[data-control-name*="post_comment" i]',
      'button[type="submit"][aria-label*="post" i]',
      'button[aria-label="Post"]',
      'button',
    ];
    for (const s of sels) {
      const btns = container.querySelectorAll(s);
      for (const b of btns) {
        const txt = (b.innerText || b.textContent || '').trim().toLowerCase();
        const aria = (b.getAttribute('aria-label') || '').toLowerCase();
        const enabled =
          !b.disabled && b.getAttribute('aria-disabled') !== 'true';
        const visible = b.offsetParent !== null;
        const looksRight =
          aria.includes('reply') ||
          aria.includes('post') ||
          txt === 'reply' ||
          txt.includes('reply') ||
          txt === 'post' ||
          txt.includes('post');
        if (visible && enabled && looksRight) return b;
      }
    }
    return null;
  }

  // ---------- Like ----------
  function findLikeButton(el) {
    const candidates = el.querySelectorAll(
      'button[aria-label*="Like" i], button[aria-label*="React Like" i], button[aria-pressed]',
    );
    for (const b of candidates) {
      if (b.offsetParent === null) continue;
      return b;
    }
    return null;
  }
  function isLiked(btn) {
    if (!btn) return false;
    const pressed = btn.getAttribute('aria-pressed');
    if (pressed === 'true') return true;
    const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
    return aria.includes('unreact like');
  }

  async function appendIntoEditor(editorEl, text) {
    editorEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    await delay(CONFIG.delays.betweenActionsMs);
    if (!(await waitWhilePausedOrStopped())) return false;

    editorEl.focus();
    const range = document.createRange();
    range.selectNodeContents(editorEl);
    range.collapse(false);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);

    const lastChar = (editorEl.textContent || '').slice(-1);
    const toInsert = (lastChar && !/\s/.test(lastChar) ? ' ' : ' ') + text;

    if (!CONFIG.dryRun) {
      for (const ch of toInsert.split('')) {
        if (!(await waitWhilePausedOrStopped())) return false;
        document.execCommand('insertText', false, ch);
        await sleep(rand(...CONFIG.delays.typingPerCharMs));
      }
    } else {
      editorEl.style.outline = '2px solid dodgerblue';
    }

    editorEl.dispatchEvent(new Event('input', { bubbles: true }));
    editorEl.dispatchEvent(
      new KeyboardEvent('keyup', { bubbles: true, key: ' ' }),
    );

    // small settle so LinkedIn binds state
    await delay(CONFIG.editorSettleMs);
    return true;
  }

  // Attempt to close an open editor to avoid targeting it accidentally
  async function closeEditor(editorEl) {
    try {
      const container =
        editorEl.closest('.comments-comment-box, .comments-comment-card, form, .comments-comment-item') ||
        document;
      const cancel = Array.from(
        container.querySelectorAll('button, [role="button"]')
      ).find((b) => {
        if (b.offsetParent === null) return false;
        const t = (b.innerText || b.textContent || '').trim().toLowerCase();
        const a = (b.getAttribute('aria-label') || '').toLowerCase();
        return t === 'cancel' || t.includes('cancel') || a.includes('cancel');
      });
      if (cancel) {
        cancel.click();
        await delay(CONFIG.delays.betweenActionsMs);
        return;
      }
      // Fallback: send Escape
      editorEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      editorEl.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', code: 'Escape', bubbles: true }));
      await delay(CONFIG.delays.betweenActionsMs);
    } catch {}
  }

  async function collapseAllEditors() {
    const editors = Array.from(
      document.querySelectorAll('div[role="textbox"][contenteditable="true"]'),
    ).filter((n) => n.offsetParent !== null);
    for (const ed of editors) {
      await closeEditor(ed);
    }
  }

  // ========= FILTERS =========
  function replyBlocksUnder(el) {
    // Capture likely reply containers under a comment
    return el.querySelectorAll(
      '[data-urn*="comment"], .comments-comment-item--reply, [id*="reply-"], li, article',
    );
  }

  function replyLooksLikeTemplate(block) {
    const txt = (block.textContent || '').toLowerCase();
    return (CONFIG.messageTemplates || []).some((t) =>
      txt.includes(String(t || '').toLowerCase()),
    );
  }

  function hasOwnReply(el) {
    const blocks = replyBlocksUnder(el);
    for (const b of blocks) {
      // author markers
      if (
        b.querySelector('[aria-label^="You"], .comments-comment-item__main-content--own')
      )
        return true;
      const meta = b.querySelector(
        '[data-test-reusable-actor__meta], [data-test-reusable-actor__name]'
      );
      if (meta && /(^|\s)you(\s|$)/i.test(meta.textContent || '')) return true;
      // template text fallback
      if (replyLooksLikeTemplate(b)) return true;
    }
    return false;
  }

  // ================== MAIN ACTION ==================
  async function replyAndMaybeLike(commentEl, key, attempt = 0) {
    try {
      commentEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      await delay(CONFIG.delays.betweenActionsMs);
      if (!(await waitWhilePausedOrStopped())) return false;

      // Reply button
      const replyBtn = findReplyButton(commentEl);
      if (!replyBtn) {
        log('Reply button not found', 'error');
        return false;
      }
      if (CONFIG.dryRun) {
        replyBtn.style.outline = '2px solid orange';
        log('DRY-RUN: would click Reply');
      } else {
        replyBtn.click();
      }

      await delay(CONFIG.delays.betweenActionsMs);
      if (!(await waitWhilePausedOrStopped())) return false;

      // Editor + type: click reply and capture the reply-looking editor for this comment
      let editor = await clickReplyAndGetEditor(commentEl, CONFIG.submitGuardTimeoutMs);
      if (!editor) {
        log('Reply editor not found after clicking; marking as processed to avoid loop', 'error');
        persistKey(stableCommentKey(commentEl));
        return false;
      }
      // If we can detect a mismatch, try once more to rebind by closing and re-clicking
      const targetKey = stableCommentKey(commentEl);
      const ownerComment = editor.closest(
        '[data-urn*="comment"], [data-comment-id], [data-id*="comment"], div[role="comment"], .comments-comment-item, .feed-shared-comment',
      );
      let ownerKey = ownerComment ? stableCommentKey(ownerComment) : '';
      if (ownerKey && processedSet.has(ownerKey) && ownerKey !== targetKey) {
        if (attempt < 1) {
          log('Editor bound to already-processed comment; retrying rebind…');
          await closeEditor(editor);
          await delay(CONFIG.delays.betweenActionsMs);
          const rb = findReplyButton(commentEl);
          if (rb) rb.click();
          await delay(CONFIG.delays.betweenActionsMs);
          editor = await waitForEditorNearComment(commentEl, CONFIG.submitGuardTimeoutMs);
        } else {
          log('Editor bound to already-processed comment; skipping to avoid duplicate');
          persistKey(targetKey);
          return false;
        }
      }
      // Recompute owner after possible rebind
      {
        const oc = editor?.closest(
          '[data-urn*="comment"], [data-comment-id], [data-id*="comment"], div[role="comment"], .comments-comment-item, .feed-shared-comment',
        );
        const ok2 = oc ? stableCommentKey(oc) : ownerKey;
        if (ok2 && processedSet.has(ok2) && ok2 !== targetKey && attempt < 1) {
          log('Editor still bound to processed comment after rebind; skipping');
          persistKey(targetKey);
          return false;
        }
        // update ownerKey for subsequent logic
        if (ok2) ownerKey = ok2;
      }
      if (ownerKey && targetKey && ownerKey !== targetKey && attempt < 1) {
        log('Editor appears bound elsewhere; retrying rebind…');
        await closeEditor(editor);
        await delay(CONFIG.delays.betweenActionsMs);
        // Re-click reply to force focus
        const rb = findReplyButton(commentEl);
        if (rb) rb.click();
        await delay(CONFIG.delays.betweenActionsMs);
        editor = await waitForEditorNearComment(commentEl, CONFIG.submitGuardTimeoutMs);
      }
      // Final mismatch guard before typing
      {
        const oc = editor?.closest(
          '[data-urn*="comment"], [data-comment-id], [data-id*="comment"], div[role="comment"], .comments-comment-item, .feed-shared-comment',
        );
        const ok3 = oc ? stableCommentKey(oc) : ownerKey;
        if (ok3 && ok3 !== targetKey && processedSet.has(ok3)) {
          log('Final check: editor bound to processed comment; skipping to avoid duplicate');
          persistKey(targetKey);
          return false;
        }
        if (ok3) ownerKey = ok3;
      }

      const message = pick(CONFIG.messageTemplates);
      log(`Appending reply: "${message}"`);
      const typed = await appendIntoEditor(editor, message);
      if (!typed) return false;

      // Guard: wait until editor actually contains message AND submit is enabled
      const submitReady = await waitFor(() => {
        const hasMsg = (editor.textContent || '').includes(message);
        const btn = findSubmitNear(editor);
        const btnReady = !!(
          btn &&
          !btn.disabled &&
          btn.offsetParent !== null &&
          btn.getAttribute('aria-disabled') !== 'true'
        );
        return hasMsg && btnReady;
      }, CONFIG.submitGuardTimeoutMs);

      if (!submitReady) {
        log('Editor/Submit not ready; trying Enter key to submit…');
        // Fallback: send Enter to editor
        editor.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            bubbles: true,
          }),
        );
        editor.dispatchEvent(
          new KeyboardEvent('keyup', {
            key: 'Enter',
            code: 'Enter',
            bubbles: true,
          }),
        );
        await delay(CONFIG.delays.betweenActionsMs);
      } else {
        const submit = findSubmitNear(editor);
        if (!submit) {
          log('Submit/Reply button not found near editor', 'error');
          return false;
        }
        if (CONFIG.dryRun) {
          submit.style.outline = '2px solid lime';
          log('DRY-RUN: would click Submit');
        } else {
          submit.click();
        }
        await delay(CONFIG.delays.betweenActionsMs);
      }

      // Like after reply
      if (CONFIG.likeAfterReply) {
        const likeBtn = findLikeButton(commentEl);
        if (likeBtn && !isLiked(likeBtn)) {
          if (CONFIG.dryRun) {
            likeBtn.style.outline = '2px solid magenta';
            log('DRY-RUN: would click Like');
          } else {
            likeBtn.click();
          }
          await sleep(250);
        }
      }

      // Persist both intended and detected keys to avoid loops and duplicates
      if (
        !CONFIG.requireLikeAsProcessed ||
        (CONFIG.requireLikeAsProcessed && isLiked(findLikeButton(commentEl)))
      ) {
        const ownerComment = editor.closest(
          '[data-urn*="comment"], [data-comment-id], [data-id*="comment"], div[role="comment"], .comments-comment-item, .feed-shared-comment',
        );
        const realKey = ownerComment ? stableCommentKey(ownerComment) : '';
        persistKey(key);
        if (realKey && realKey !== key) persistKey(realKey);
      }

      return true;
    } catch (e) {
      log(`Error in reply flow: ${e?.message || e}`, 'error');
      return false;
    }
  }

  // ================== ORCHESTRATOR ==================
  function findLikeButton(el) {
    const candidates = el.querySelectorAll(
      'button[aria-label*="Like" i], button[aria-label*="React Like" i], button[aria-pressed]',
    );
    for (const b of candidates) {
      if (b.offsetParent === null) continue;
      return b;
    }
    return null;
  }
  function isLiked(btn) {
    if (!btn) return false;
    const pressed = btn.getAttribute('aria-pressed');
    if (pressed === 'true') return true;
    const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
    return aria.includes('unreact like');
  }

  async function process() {
    if (running) {
      log('Already running', 'error');
      return;
    }
    running = true;
    shouldStop = false;

    try {
      if (CONFIG.closeEditorsOnStart) {
        log('Pre-clean: collapsing any open editors');
        await collapseAllEditors();
      }
      progress.processed = Array.from(processedSet);
      saveProgress(progress);

      let scrollChunks = 0;
      let lastProcessedCount = -1;

      while (
        !shouldStop &&
        repliedThisRun < CONFIG.maxRepliesPerRun &&
        scrollChunks < CONFIG.scroll.maxScrollChunks
      ) {
        if (!(await waitWhilePausedOrStopped())) break;

        await clickAllLoadMore(1);
        const comments = findComments();
        if (!comments.length) {
          log('No comments visible yet… scrolling.', 'info');
          await autoScrollChunks(CONFIG.scroll.viewportJumps);
          scrollChunks += 1;
          continue;
        }

        for (
          let i = 0;
          i < comments.length &&
          !shouldStop &&
          repliedThisRun < CONFIG.maxRepliesPerRun;
          i++
        ) {
          if (!(await waitWhilePausedOrStopped())) break;

          const c = comments[i];
          const key = stableCommentKey(c);
          if (!key) continue;

          if (processedSet.has(key)) continue;

          if (CONFIG.skipIfLiked) {
            const lb = findLikeButton(c);
            if (isLiked(lb)) {
              persistKey(key);
              continue;
            }
          }

          const text = getCommentText(c);
          if (!text) continue;
          if (!containsKeyword(text)) continue;

          if (CONFIG.skipIfAlreadyReplied && hasOwnReply(c)) {
            persistKey(key);
            continue;
          }

          const ok = await replyAndMaybeLike(c, key);
          if (ok) {
            repliedThisRun++;
            log(
              `Replied ${repliedThisRun}/${CONFIG.maxRepliesPerRun}`,
              'success',
            );
            await delay(CONFIG.delays.betweenRepliesMs);
          } else {
            log('Reply failed; continuing to next comment', 'error');
          }
        }

        const nowCount = processedSet.size;
        if (nowCount === lastProcessedCount) {
          await autoScrollChunks(CONFIG.scroll.viewportJumps);
          scrollChunks += 1;
        } else {
          lastProcessedCount = nowCount;
        }
      }

      log(
        `Run complete. Replied this run: ${repliedThisRun}. Total processed: ${processedSet.size}`,
        'success',
      );
    } catch (e) {
      log(`Fatal: ${e?.message || e}`, 'error');
    } finally {
      running = false;
    }
  }

  // ================== PUBLIC CONTROLS ==================
  window.liReply = {
    pause() {
      paused = !paused;
      log(paused ? 'Paused' : 'Resumed');
    },
    stop() {
      shouldStop = true;
      paused = false;
      log('Stop requested; exiting ASAP');
    },
    setMax(n) {
      if (Number.isFinite(n) && n > 0) {
        CONFIG.maxRepliesPerRun = n;
        log(`maxRepliesPerRun set to ${n}`);
      }
    },
    setKeywords(arr) {
      CONFIG.keywords = Array.isArray(arr) ? arr : [String(arr)];
      log(`keywords: ${CONFIG.keywords.join(', ')}`);
    },
    stats() {
      const k = getPostKey();
      log(`PostKey: ${k}`);
      log(`Processed total (persisted): ${processedSet.size}`);
      log(`This run replied: ${repliedThisRun}`);
      return { postKey: k, processedTotal: processedSet.size, repliedThisRun };
    },
    debugEditors() {
      const editors = Array.from(
        document.querySelectorAll('div[role="textbox"][contenteditable="true"]'),
      ).filter((n) => n.offsetParent !== null);
      const list = editors.map((ed) => {
        const aria = (ed.getAttribute('aria-label') || '').trim();
        const ph = (ed.getAttribute('data-placeholder') || '').trim();
        const owner = ed.closest(
          '[data-urn*="comment"], [data-comment-id], [data-id*="comment"], div[role="comment"], .comments-comment-item, .feed-shared-comment',
        );
        const key = owner ? stableCommentKey(owner) : '';
        const rect = ed.getBoundingClientRect();
        return {
          aria,
          placeholder: ph,
          ownerKey: key,
          top: Math.round(rect.top + window.scrollY),
          height: Math.round(rect.height),
        };
      });
      console.table?.(list);
      return list;
    },
    start() {
      if (!running) {
        repliedThisRun = 0;
        process();
      } else {
        log('Already running');
      }
    },
  };
  window.addEventListener('keydown', (e) => {
    if (e.key.toLowerCase() === 'p') window.liReply.pause();
    if (e.key.toLowerCase() === 's') window.liReply.stop();
  });

  // ================== START ==================
  log(
    'Loaded. Controls: liReply.start() / liReply.pause() / liReply.stop() / liReply.setMax(n) / m / liReply.stats()  (P=Pause, S=Stop)',
  );
  log(
    `Target keywords: ${CONFIG.keywords.join(', ')}  |  Per-run cap: ${
      CONFIG.maxRepliesPerRun
    } | Dry-run: ${CONFIG.dryRun}`,
  );
  // For testing, it DOESN'T autostart. Call liReply.start() after adjusting anything.
})();
