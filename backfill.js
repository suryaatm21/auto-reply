(() => {
  'use strict';

  // ===================================
  // 🔧 USER CONFIGURATION SECTION
  // ===================================

  const CONFIG = {
    // 👤 Your Profile Information
    user: {
      profileHrefStartsWith: '/in/your-linkedin-username', // Replace with your LinkedIn profile path
      displayName: 'Your Name', // Your display name (optional fallback)
    },

    // 📝 Reply Templates to Detect - Add your message templates here
    replyTemplates: [

      // Add your own templates here:
      // 'thanks fo sharing! check this out: yourlink.com',
      // 'great post! here\'s a resource: yourlink.com',
    ],

    // ⚡ Scanning Performance Settings
    scanning: {
      maxRounds: 800, // Maximum scanning rounds (safety limit)
      loadMoreRoundsEach: 2, // How many "load more" clicks per round
      scrollByViewport: 1.0, // How much to scroll per round (1.0 = full screen)
      pauseBetweenRoundsMs: [600, 1200], // Pause between scanning rounds
      pauseAfterClicksMs: [800, 1500], // Pause after clicking "load more" buttons
      sleepBetweenBatchesMs: [1500, 2500], // Longer pause between batches
      persistEveryN: 20, // Save progress every N discoveries
      idleStopAfter: 10, // Stop after this many rounds with no new finds
    },

    // 🎯 Detection Settings
    detection: {
      caseSensitive: false, // Whether template matching is case-sensitive
      partialMatch: true, // Allow partial template matches
      includeReplies: true, // Scan replies to comments (not just top-level)
      skipIfNoProfileMatch: false, // Skip if can't verify it's your reply
    },
  };

  // ===================================
  // 📊 SCRIPT STATE & UTILITIES
  // ===================================

  let running = false;
  let paused = false;
  let shouldStop = false;

  const log = (m, t = 'info') => {
    const p = t === 'error' ? '❌' : t === 'success' ? '✅' : 'ℹ️';
    console.log(`${p} LinkedIn Backfill: ${m}`);
  };

  const rand = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const delay = ([a, b]) => sleep(rand(a, b));

  async function waitWhilePaused() {
    while (paused && !shouldStop) {
      await sleep(200);
    }
    return !shouldStop;
  }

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
    } catch (e) {
      log(`Save error: ${e.message}`, 'error');
    }
  }

  const progress = loadProgress();
  const processedSet = new Set(progress.processed || []);

  // ===================================
  // 🔍 CONTENT DISCOVERY
  // ===================================

  function normalizeHref(href) {
    if (!href) return '';
    try {
      const u = new URL(href, location.origin);
      let p = u.pathname;
      if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
      return p;
    } catch {
      let p = href;
      if (!p.startsWith('/')) return '';
      if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
      return p;
    }
  }

  const norm = (s = '') =>
    CONFIG.detection.caseSensitive ? s.trim() : s.trim().toLowerCase();

  async function clickAllLoadMore(rounds = 1) {
    const selectors = [
      'button[aria-label*="more comments" i]',
      'button[aria-label*="see more comments" i]',
      'button[aria-label*="more replies" i]',
      'button[aria-label*="view more replies" i]',
      'button[aria-label*="load more comments" i]',
    ];

    for (let r = 0; r < rounds; r++) {
      let clicks = 0;

      for (const sel of selectors) {
        document.querySelectorAll(sel).forEach((b) => {
          if (!b.disabled && b.offsetParent !== null) {
            b.click();
            clicks++;
          }
        });
      }

      if (!clicks) break;
      await delay(CONFIG.scanning.pauseAfterClicksMs);
      if (!(await waitWhilePaused())) return;
    }
  }

  function findComments() {
    const selectors = [
      '[data-urn*="comment"]', // Prefer URN-backed elements
      '[data-comment-id]',
      '[data-id*="comment"]',
      'div[role="comment"]',
      '.comments-comment-item',
      '.feed-shared-comment',
    ];

    for (const s of selectors) {
      const list = Array.from(document.querySelectorAll(s)).filter(
        (n) => n.offsetParent !== null,
      );
      if (list.length) return list;
    }

    return [];
  }

  function extractUrnFrom(el) {
    if (!el) return '';

    // Check the element itself
    const own = el.getAttribute('data-urn') || '';
    if (own && /urn:li:comment:\(/.test(own)) return normalizeStoredKey(own);

    // Check child elements
    const cand = el.querySelector('[data-urn*="comment"]');
    if (cand) {
      const u = cand.getAttribute('data-urn') || '';
      if (u) return normalizeStoredKey(u);
    }

    return '';
  }

  function stableCommentKey(el) {
    // Prefer stable comment URNs
    const urn = extractUrnFrom(el);
    if (urn) return urn;

    // Fallback to other IDs
    const cid =
      el.getAttribute('data-comment-id') ||
      el.getAttribute('data-id') ||
      el.id ||
      '';
    return cid.trim();
  }

  function getCommentText(el) {
    const selectors = [
      '[data-test-id="comment-body"]',
      '[data-test-reusable-comment__text] .update-components-text',
      '.comments-comment-item-content-body',
      '.update-components-comment__comment',
      '[data-test-id*="text"]',
    ];

    for (const s of selectors) {
      const n = el.querySelector(s);
      if (n && n.textContent?.trim()) return n.textContent.trim();
    }

    return el.textContent?.trim() || '';
  }

  function replyBlocksUnder(el) {
    return el.querySelectorAll(
      '[data-urn*="comment"], .comments-comment-item--reply, [id*="reply-"], li, article',
    );
  }

  // ===================================
  // 🔍 REPLY DETECTION LOGIC
  // ===================================

  function isReplyByMe(block) {
    // Method 1: Check profile links
    const myPrefix = normalizeHref(CONFIG.user.profileHrefStartsWith);
    if (myPrefix) {
      const links = block.querySelectorAll('a[href*="/in/"]');
      for (const a of links) {
        const href = normalizeHref(a.getAttribute('href') || '');
        if (href && (href === myPrefix || href.startsWith(myPrefix + '/'))) {
          return true;
        }
      }
    }

    // Method 2: Check display name
    if (CONFIG.user.displayName) {
      const nameSelectors = [
        '[data-test-reusable-actor__name]',
        '.update-components-actor__name',
        'a[href*="/in/"]',
      ];

      for (const sel of nameSelectors) {
        const nm = block.querySelector(sel);
        const txt = norm(nm?.textContent || '');
        if (txt && txt.includes(norm(CONFIG.user.displayName))) {
          return true;
        }
      }
    }

    // Method 3: Check for LinkedIn's "own comment" styling
    if (block.querySelector('.comments-comment-item__main-content--own')) {
      return true;
    }

    return false;
  }

  function replyLooksLikeTemplate(block) {
    const txt = norm(block.textContent || '');

    return CONFIG.replyTemplates.some((template) => {
      const normalizedTemplate = norm(template);

      if (CONFIG.detection.partialMatch) {
        return txt.includes(normalizedTemplate);
      } else {
        return txt === normalizedTemplate;
      }
    });
  }

  function hasMyReplyInComment(commentEl) {
    const replies = replyBlocksUnder(commentEl);

    for (const reply of replies) {
      // Skip if we can't verify ownership and setting requires it
      if (CONFIG.detection.skipIfNoProfileMatch && !isReplyByMe(reply)) {
        continue;
      }

      // Check if it looks like our template or is clearly ours
      if (isReplyByMe(reply) || replyLooksLikeTemplate(reply)) {
        return true;
      }
    }

    return false;
  }

  // ===================================
  // 📊 BATCH PROCESSING
  // ===================================

  async function scanVisibleBatch(processedCounter) {
    const comments = findComments();
    let added = 0;

    for (const comment of comments) {
      if (!(await waitWhilePaused())) break;

      const key = stableCommentKey(comment);
      if (!key || processedSet.has(key)) continue;

      // Check if this comment has our reply
      if (hasMyReplyInComment(comment)) {
        processedSet.add(key);
        added++;

        // Periodically save progress
        if (
          (processedCounter.count + added) % CONFIG.scanning.persistEveryN ===
          0
        ) {
          progress.processed = Array.from(processedSet);
          saveProgress(progress);
        }
      }
    }

    return added;
  }

  // ===================================
  // 🚀 MAIN PROCESSING FUNCTION
  // ===================================

  async function process() {
    if (running) {
      log('Already running', 'error');
      return;
    }

    running = true;
    shouldStop = false;

    try {
      log('Starting backfill scan...');
      log(`Post key: ${getPostKey()}`);
      log(`Loaded ${processedSet.size} previously processed comments`);

      // Save any migrated keys
      progress.processed = Array.from(processedSet);
      saveProgress(progress);

      let totalAdded = 0;
      let idleRounds = 0;
      const maxRounds = CONFIG.scanning.maxRounds;

      for (let round = 0; round < maxRounds; round++) {
        if (!(await waitWhilePaused())) break;

        log(`Round ${round + 1}/${maxRounds}`);

        // Expand visible "load more" controls
        await clickAllLoadMore(CONFIG.scanning.loadMoreRoundsEach);

        // Scan what's currently visible
        const added = await scanVisibleBatch({ count: totalAdded });
        totalAdded += added;

        if (added === 0) {
          idleRounds++;
        } else {
          idleRounds = 0;
        }

        // Save progress after each round
        progress.processed = Array.from(processedSet);
        saveProgress(progress);

        log(
          `Round ${
            round + 1
          }: +${added} new (total +${totalAdded} this run) | stored=${
            processedSet.size
          }`,
        );

        // Stop if no progress for several rounds
        if (idleRounds >= CONFIG.scanning.idleStopAfter) {
          log(
            `No new items for ${CONFIG.scanning.idleStopAfter} rounds — stopping.`,
            'success',
          );
          break;
        }

        // Scroll to load more content
        window.scrollBy(
          0,
          window.innerHeight * CONFIG.scanning.scrollByViewport,
        );
        await delay(CONFIG.scanning.pauseBetweenRoundsMs);

        // Longer pause between batches
        if ((round + 1) % 5 === 0) {
          await delay(CONFIG.scanning.sleepBetweenBatchesMs);
        }
      }

      // Final save
      progress.processed = Array.from(processedSet);
      saveProgress(progress);

      log(`Backfill complete!`, 'success');
      log(`• New discoveries this run: ${totalAdded}`);
      log(`• Total processed comments: ${processedSet.size}`);
      log(`• Storage key: ${getPostKey()}`);
    } catch (e) {
      log(`Fatal error: ${e?.message || e}`, 'error');
    } finally {
      running = false;
      shouldStop = false;
    }
  }

  // ===================================
  // 🎮 PUBLIC CONTROLS
  // ===================================

  window.linkedinBackfill = {
    // Start the backfill process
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
      log(paused ? 'Paused ⏸️' : 'Resumed ▶️');
    },

    // Stop the process
    stop() {
      shouldStop = true;
      running = false;
      paused = false;
      log('Stop requested — will exit after current round', 'info');
    },

    // Get current statistics
    stats() {
      return {
        running,
        paused,
        processedTotal: processedSet.size,
        currentPostKey: getPostKey(),
        templates: CONFIG.replyTemplates.length,
        userProfile: CONFIG.user.profileHrefStartsWith,
      };
    },

    // Update user profile settings
    setProfile(profilePath, displayName = null) {
      CONFIG.user.profileHrefStartsWith = profilePath;
      if (displayName) {
        CONFIG.user.displayName = displayName;
      }
      log(`Profile updated: ${profilePath}`);
    },

    // Update reply templates
    setTemplates(templates) {
      CONFIG.replyTemplates = Array.isArray(templates)
        ? templates
        : [templates];
      log(`Templates updated: ${CONFIG.replyTemplates.length} total`);
    },

    // Add a single template
    addTemplate(template) {
      CONFIG.replyTemplates.push(template);
      log(`Template added: "${template}"`);
    },

    // Clear progress for current post
    clearProgress() {
      processedSet.clear();
      progress.processed = [];
      saveProgress(progress);
      log('Progress cleared for current post!');
    },

    // Export current progress data
    exportProgress() {
      const data = {
        postKey: getPostKey(),
        processed: Array.from(processedSet),
        exportedAt: new Date().toISOString(),
        config: {
          userProfile: CONFIG.user.profileHrefStartsWith,
          templates: CONFIG.replyTemplates,
        },
      };

      const blob = new Blob([JSON.stringify(data, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `linkedin-backfill-${Date.now()}.json`;
      a.click();

      log('Progress exported!', 'success');
    },

    // Import progress data
    importProgress(data) {
      try {
        const imported = typeof data === 'string' ? JSON.parse(data) : data;

        if (imported.processed && Array.isArray(imported.processed)) {
          imported.processed.forEach((key) => processedSet.add(key));
          progress.processed = Array.from(processedSet);
          saveProgress(progress);
          log(
            `Imported ${imported.processed.length} processed items`,
            'success',
          );
        }
      } catch (e) {
        log(`Import error: ${e.message}`, 'error');
      }
    },

    // Manual check: test if a comment element has your reply
    checkComment(commentElement) {
      if (!commentElement) {
        log('Please provide a comment element', 'error');
        return false;
      }

      const hasReply = hasMyReplyInComment(commentElement);
      const key = stableCommentKey(commentElement);

      log(`Comment ${key}: ${hasReply ? 'HAS' : 'NO'} reply detected`);
      return hasReply;
    },

    // Configuration helpers
    config: {
      get() {
        return { ...CONFIG };
      },

      setMaxRounds(n) {
        CONFIG.scanning.maxRounds = parseInt(n) || 800;
        log(`Max rounds set to: ${CONFIG.scanning.maxRounds}`);
      },

      setScrollSpeed(viewport = 1.0) {
        CONFIG.scanning.scrollByViewport = parseFloat(viewport) || 1.0;
        log(
          `Scroll speed set to: ${CONFIG.scanning.scrollByViewport}x viewport`,
        );
      },

      setCaseSensitive(enabled = true) {
        CONFIG.detection.caseSensitive = enabled;
        log(`Case sensitive matching: ${enabled ? 'ON' : 'OFF'}`);
      },
    },
  };

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey) return; // Don't interfere with browser shortcuts

    if (e.key.toLowerCase() === 'p') {
      e.preventDefault();
      window.linkedinBackfill.pause();
    }
    if (e.key.toLowerCase() === 's') {
      e.preventDefault();
      window.linkedinBackfill.stop();
    }
  });

  // ===================================
  // 🎉 INITIALIZATION
  // ===================================

  log('🔍 LinkedIn Backfill Scanner loaded!');
  log('');
  log('📋 Quick Setup:');
  log('1. Update CONFIG.user section with your LinkedIn profile info');
  log('2. Add your reply templates to CONFIG.replyTemplates');
  log('3. Run: linkedinBackfill.start()');
  log('');
  log('🎮 Controls:');
  log('• linkedinBackfill.start() - Start scanning');
  log('• linkedinBackfill.pause() - Pause/resume (or press P)');
  log('• linkedinBackfill.stop() - Stop (or press S)');
  log('• linkedinBackfill.stats() - View current stats');
  log('• linkedinBackfill.clearProgress() - Clear current post progress');
  log('• linkedinBackfill.exportProgress() - Download progress data');
  log('');
  log('⚙️  Advanced:');
  log('• linkedinBackfill.setProfile("/in/your-username")');
  log('• linkedinBackfill.setTemplates(["template1", "template2"])');
  log('• linkedinBackfill.config.setMaxRounds(500)');
  log('');
  log('⚠️  Configure your profile and templates before running!');
})();
