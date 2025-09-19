(() => {
  'use strict';

  // ===================================
  // 🔧 USER CONFIGURATION SECTION
  // ===================================

  const CONFIG = {
    // 📝 Message Templates - The script will randomly pick from these
    messageTemplates: [
      // Add your own templates here:
      // 'thanks for sharing! check this out: yourlink.com',
      // 'great post! here's a resource: yourlink.com',
    ],

    // 🔍 Keywords to Target - Comments containing these words will get replies
    keywords: [],

    // 🚦 Behavior Settings
    maxRepliesPerRun: 50, // Max replies per session (start small!)
    skipIfAlreadyReplied: true, // Skip comments you've already replied to
    skipIfLiked: true, // Skip comments you've already liked
    likeAfterReply: true, // Like the comment after replying
    requireLikeAsProcessed: false, // Mark as processed only if like succeeds
    dryRun: false, // Set to true to test without actually posting

    // ⏱️ Timing Settings (in milliseconds) - Adjust for more human-like behavior
    delays: {
      betweenActionsMs: [800, 1500], // Pause between clicks/focus actions
      betweenRepliesMs: [3000, 8000], // Pause between replies (important!)
      afterLoadMoreMs: [1000, 2000], // Pause after clicking "load more"
      typingPerCharMs: [40, 80], // Typing speed per character
    },

    // 📜 Scrolling Settings
    scroll: {
      viewportJumps: 1.5, // How much to scroll per round
      pauseMs: [1000, 2000], // Pause between scrolls
      maxScrollChunks: 200, // Max scroll iterations
    },

    // 🔧 Advanced Settings
    editorSettleMs: [400, 700], // Wait time after typing before submit
    submitGuardTimeoutMs: 3000, // Max wait for submit button
    closeEditorsOnStart: true, // Close open editors when starting
    closeEditorBeforeEachReply: true, // Close editor before each new reply
  };

  // ===================================
  // 📊 SCRIPT STATE & UTILITIES
  // ===================================

  let running = false;
  let paused = false;
  let shouldStop = false;
  let repliedThisRun = 0;

  // Utility functions
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rand = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;
  const pick = (arr) => arr[rand(0, arr.length - 1)];
  const delay = ([a, b]) => sleep(rand(a, b));

  const log = (m, t = 'info') => {
    const p = t === 'error' ? '❌' : t === 'success' ? '✅' : 'ℹ️';
    console.log(`${p} LinkedIn Auto-Reply: ${m}`);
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

  // ===================================
  // 💾 PROGRESS TRACKING
  // ===================================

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

  // ===================================
  // 🔍 CONTENT DISCOVERY
  // ===================================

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
      window.scrollBy(0, window.innerHeight * CONFIG.scroll.viewportJumps);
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

  // ===================================
  // 🔧 INTERACTION HELPERS
  // ===================================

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
    if (ae.getAttribute && ae.getAttribute('contenteditable') === 'true')
      return ae;
    const near =
      ae.closest && ae.closest('div[role="textbox"][contenteditable="true"]');
    if (near && near.offsetParent !== null) return near;
    return null;
  }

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

    // 2) In an immediately following sibling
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

    // Optionally close any open editors first
    if (CONFIG.closeEditorBeforeEachReply) {
      await collapseAllEditors();
    }

    // Click and wait for a reply editor
    replyBtn.click();
    const start = Date.now();
    let editor = null;

    while (!editor) {
      if (Date.now() - start > timeoutMs) break;
      editor =
        focusedEditor() ||
        findReplyEditorForComment(commentEl) ||
        findEditorNearComment(commentEl);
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
      const btns = Array.from(container.querySelectorAll(s)).filter(
        (b) => b.offsetParent !== null && !b.disabled,
      );

      for (const b of btns) {
        const txt = (b.innerText || b.textContent || '').trim().toLowerCase();
        const aria = (b.getAttribute('aria-label') || '').toLowerCase();

        if (
          aria.includes('post') ||
          aria.includes('reply') ||
          txt === 'post' ||
          txt === 'reply' ||
          txt.includes('submit')
        ) {
          return b;
        }
      }
    }

    return null;
  }

  // ===================================
  // 👍 LIKE FUNCTIONALITY
  // ===================================

  function findLikeButton(el) {
    const candidates = el.querySelectorAll(
      'button[aria-label*="Like" i], button[aria-label*="React Like" i], button[aria-pressed]',
    );

    for (const b of candidates) {
      const aria = (b.getAttribute('aria-label') || '').toLowerCase();
      if (aria.includes('like') && b.offsetParent !== null) return b;
    }

    return null;
  }

  function isLiked(btn) {
    if (!btn) return false;
    const pressed = btn.getAttribute('aria-pressed');
    const selected = btn.getAttribute('aria-selected');
    const label = (btn.getAttribute('aria-label') || '').toLowerCase();

    return (
      pressed === 'true' || selected === 'true' || label.includes('unlike')
    );
  }

  // ===================================
  // ✏️ TYPING & EDITOR FUNCTIONS
  // ===================================

  async function appendIntoEditor(editorEl, text) {
    if (!editorEl || !text) return false;

    try {
      // Focus the editor
      editorEl.focus();
      await delay([50, 150]);

      // Clear existing content
      editorEl.innerHTML = '';
      await delay([50, 100]);

      // Type character by character
      for (let i = 0; i < text.length; i++) {
        if (shouldStop) return false;

        const char = text[i];
        editorEl.innerHTML += char;

        // Trigger input events
        editorEl.dispatchEvent(new Event('input', { bubbles: true }));
        editorEl.dispatchEvent(new Event('keyup', { bubbles: true }));

        // Typing delay
        await delay(CONFIG.delays.typingPerCharMs);
      }

      // Final events
      editorEl.dispatchEvent(new Event('input', { bubbles: true }));
      editorEl.dispatchEvent(new Event('change', { bubbles: true }));

      return true;
    } catch (e) {
      log(`Typing error: ${e.message}`, 'error');
      return false;
    }
  }

  async function closeEditor(editorEl) {
    if (!editorEl) return;

    try {
      // Try to find and click a close/cancel button
      const container =
        editorEl.closest(
          '.comments-comment-box, form, .comments-comment-item',
        ) || document;
      const closeBtns = container.querySelectorAll(
        'button[aria-label*="cancel" i], button[aria-label*="close" i], .artdeco-button--tertiary',
      );

      for (const btn of closeBtns) {
        if (btn.offsetParent !== null) {
          btn.click();
          await delay([100, 200]);
          break;
        }
      }

      // Alternative: try ESC key
      editorEl.focus();
      editorEl.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    } catch (e) {
      log(`Close editor error: ${e.message}`, 'error');
    }
  }

  async function collapseAllEditors() {
    const editors = document.querySelectorAll(
      'div[role="textbox"][contenteditable="true"]',
    );
    for (const ed of editors) {
      if (ed.offsetParent !== null) {
        await closeEditor(ed);
      }
    }
  }

  // ===================================
  // 🔍 CONTENT FILTERS
  // ===================================

  function replyBlocksUnder(el) {
    return el.querySelectorAll(
      '[data-urn*="comment"], .comments-comment-item--reply, [id*="reply-"], li, article',
    );
  }

  function replyLooksLikeTemplate(block) {
    const txt = (block.textContent || '').toLowerCase();
    return CONFIG.messageTemplates.some((t) => txt.includes(t.toLowerCase()));
  }

  function hasOwnReply(el) {
    const replies = replyBlocksUnder(el);

    for (const r of replies) {
      if (replyLooksLikeTemplate(r)) return true;
    }

    return false;
  }

  // ===================================
  // 🚀 MAIN REPLY ACTION
  // ===================================

  async function replyAndMaybeLike(commentEl, key, attempt = 0) {
    const MAX_ATTEMPTS = 3;

    if (attempt >= MAX_ATTEMPTS) {
      log(`Failed after ${MAX_ATTEMPTS} attempts`, 'error');
      return false;
    }

    try {
      log(`Attempting reply (attempt ${attempt + 1})`);

      // Check if dry run
      if (CONFIG.dryRun) {
        log('DRY RUN: Would reply here', 'info');
        persistKey(key);
        return true;
      }

      // Step 1: Click reply button and get editor
      const editor = await clickReplyAndGetEditor(
        commentEl,
        CONFIG.submitGuardTimeoutMs,
      );
      if (!editor) {
        log('No reply editor found', 'error');
        return false;
      }

      await delay(CONFIG.delays.betweenActionsMs);

      // Step 2: Type the message
      const message = pick(CONFIG.messageTemplates);
      log(`Typing: "${message}"`);

      const typed = await appendIntoEditor(editor, message);
      if (!typed) {
        log('Failed to type message', 'error');
        return await replyAndMaybeLike(commentEl, key, attempt + 1);
      }

      // Step 3: Wait for editor to settle
      await delay(CONFIG.editorSettleMs);

      // Step 4: Find and click submit button
      const submitBtn = findSubmitNear(editor);
      if (!submitBtn) {
        log('No submit button found', 'error');
        return await replyAndMaybeLike(commentEl, key, attempt + 1);
      }

      submitBtn.click();
      log('Reply submitted!', 'success');

      // Step 5: Like the comment if configured
      if (CONFIG.likeAfterReply) {
        await delay(CONFIG.delays.betweenActionsMs);
        const likeBtn = findLikeButton(commentEl);

        if (likeBtn && !isLiked(likeBtn)) {
          likeBtn.click();
          log('Comment liked!', 'success');
        }
      }

      // Step 6: Mark as processed
      persistKey(key);
      repliedThisRun++;

      return true;
    } catch (e) {
      log(`Reply error: ${e.message}`, 'error');
      return await replyAndMaybeLike(commentEl, key, attempt + 1);
    }
  }

  // ===================================
  // 🎯 MAIN ORCHESTRATOR
  // ===================================

  async function process() {
    if (running) {
      log('Already running', 'error');
      return;
    }

    running = true;
    repliedThisRun = 0;
    shouldStop = false;

    try {
      log('Starting auto-reply process...');
      log(`Target keywords: ${CONFIG.keywords.join(', ')}`);
      log(`Max replies: ${CONFIG.maxRepliesPerRun}`);
      log(`Dry run: ${CONFIG.dryRun}`);

      // Close any open editors
      if (CONFIG.closeEditorsOnStart) {
        await collapseAllEditors();
      }

      let scrollRounds = 0;
      const maxScrollRounds = CONFIG.scroll.maxScrollChunks;

      while (
        scrollRounds < maxScrollRounds &&
        repliedThisRun < CONFIG.maxRepliesPerRun
      ) {
        if (!(await waitWhilePausedOrStopped())) break;

        // Load more comments
        await clickAllLoadMore(2);

        // Find and process comments
        const comments = findComments();
        log(`Found ${comments.length} comments on screen`);

        for (const comment of comments) {
          if (!(await waitWhilePausedOrStopped())) break;
          if (repliedThisRun >= CONFIG.maxRepliesPerRun) break;

          const key = stableCommentKey(comment);
          if (!key || processedSet.has(key)) continue;

          const text = getCommentText(comment);
          if (!containsKeyword(text)) continue;

          // Check if we should skip
          if (CONFIG.skipIfAlreadyReplied && hasOwnReply(comment)) {
            persistKey(key);
            continue;
          }

          if (CONFIG.skipIfLiked) {
            const likeBtn = findLikeButton(comment);
            if (likeBtn && isLiked(likeBtn)) {
              persistKey(key);
              continue;
            }
          }

          log(`Target found: "${text.substring(0, 100)}..."`);

          // Scroll comment into view
          comment.scrollIntoView({ behavior: 'smooth', block: 'center' });
          await delay([500, 1000]);

          // Attempt the reply
          const success = await replyAndMaybeLike(comment, key);

          if (success) {
            log(
              `✅ Reply ${repliedThisRun}/${CONFIG.maxRepliesPerRun} completed`,
              'success',
            );
            await delay(CONFIG.delays.betweenRepliesMs);
          } else {
            log('❌ Reply failed', 'error');
          }
        }

        // Scroll down for more content
        await autoScrollChunks(1);
        scrollRounds++;
      }

      log(`Process complete! Replied to ${repliedThisRun} comments`, 'success');
    } catch (e) {
      log(`Fatal error: ${e.message}`, 'error');
    } finally {
      running = false;
      shouldStop = false;
    }
  }

  // ===================================
  // 🎮 PUBLIC CONTROLS
  // ===================================

  window.linkedinAutoReply = {
    // Start the auto-reply process
    start() {
      if (running) {
        log('Already running!', 'error');
        return;
      }
      process();
    },

    // Pause/unpause the process
    pause() {
      paused = !paused;
      log(paused ? 'Paused' : 'Resumed');
    },

    // Stop the process
    stop() {
      shouldStop = true;
      running = false;
      paused = false;
      log('Stopped');
    },

    // Set max replies for this run
    setMax(n) {
      CONFIG.maxRepliesPerRun = parseInt(n) || 50;
      log(`Max replies set to: ${CONFIG.maxRepliesPerRun}`);
    },

    // Toggle dry run mode
    dryRun(enabled = true) {
      CONFIG.dryRun = enabled;
      log(`Dry run: ${CONFIG.dryRun ? 'ON' : 'OFF'}`);
    },

    // Update keywords
    setKeywords(keywords) {
      CONFIG.keywords = Array.isArray(keywords) ? keywords : [keywords];
      log(`Keywords updated: ${CONFIG.keywords.join(', ')}`);
    },

    // Update message templates
    setTemplates(templates) {
      CONFIG.messageTemplates = Array.isArray(templates)
        ? templates
        : [templates];
      log(`Templates updated (${CONFIG.messageTemplates.length} total)`);
    },

    // Get current stats
    stats() {
      return {
        running,
        paused,
        repliedThisRun,
        maxReplies: CONFIG.maxRepliesPerRun,
        processedTotal: processedSet.size,
        dryRun: CONFIG.dryRun,
        keywords: CONFIG.keywords,
        templates: CONFIG.messageTemplates.length,
      };
    },

    // Clear processed comments for this post
    clearProgress() {
      processedSet.clear();
      progress.processed = [];
      saveProgress(progress);
      log('Progress cleared!');
    },

    // Manual mode: reply to a specific comment element
    replyTo(commentElement) {
      if (!commentElement) {
        log('Please provide a comment element', 'error');
        return;
      }
      const key = stableCommentKey(commentElement);
      return replyAndMaybeLike(commentElement, key);
    },
  };

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey) return; // Don't interfere with browser shortcuts

    if (e.key.toLowerCase() === 'p') {
      e.preventDefault();
      window.linkedinAutoReply.pause();
    }
    if (e.key.toLowerCase() === 's') {
      e.preventDefault();
      window.linkedinAutoReply.stop();
    }
  });

  // ===================================
  // 🎉 INITIALIZATION
  // ===================================

  log('🚀 LinkedIn Auto-Reply loaded!');
  log('');
  log('📋 Quick Setup:');
  log('1. Edit CONFIG section above with your templates & keywords');
  log('2. Run: linkedinAutoReply.start()');
  log('');
  log('🎮 Controls:');
  log('• linkedinAutoReply.start() - Start the process');
  log('• linkedinAutoReply.pause() - Pause/resume (or press P)');
  log('• linkedinAutoReply.stop() - Stop (or press S)');
  log('• linkedinAutoReply.setMax(50) - Set max replies');
  log('• linkedinAutoReply.dryRun(true) - Enable test mode');
  log('• linkedinAutoReply.stats() - View current stats');
  log('');
  log('⚠️  Start with small numbers and dryRun:true to test!');
})();
