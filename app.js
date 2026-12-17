(function () {
  'use strict';

  var AUTH_SALT = 'drive-vault-2026:';
  // Salted SHA-256 hex digest (plaintext password is never stored)
  var EXPECTED_AUTH_HASH =
    '883975cb2011f8cf894a03f250dd54d662b72697c30e6ae66ec5a9ae0226660a';

  var STORAGE_SCRIPT_URL = 'drive_vault_script_url';
  var STORAGE_FOLDER_URL = 'drive_vault_folder_url';
  var STORAGE_THEME = 'drive_vault_theme';
  var SESSION_AUTH_KEY = 'drive_vault_auth_hash';
  var CACHE_PREFIX = 'drive_vault_cache_';
  var CACHE_TTL_MS = 15 * 60 * 1000;
  var MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

  // Prefilled default Apps Script & Drive folder URLs (can still be changed in the UI)
  var DEFAULT_SCRIPT_URL =
    'https://script.google.com/macros/s/AKfycbx7L5IOIG1pntXbK_ibOhaL6nwy14azU0JZ7kuL-apaFM-8lK4k61vOmSDZFk0h4BHi/exec';
  var LEGACY_DEFAULT_SCRIPT_URLS = [
    'https://script.google.com/macros/s/AKfycbwtBrmL_xhGXgeGfH0IEz6LX7QaKFsD9PpYe7cQEGEmPP54lr-LY3NmMw1W2xvifMtQ/exec',
    'https://script.google.com/macros/s/AKfycbyp05Ub_gMVTJB3lpoONOYybt27zoL6zKZzEphb1sGopOmx_fACyMOltGJ7zyiwP-iC/exec',
  ];
  var DEFAULT_FOLDER_URL =
    'https://drive.google.com/drive/folders/1a9Jsdl6KL6u23cExd3FJGl2OCkplF-ir?usp=drive_link';

  var state = {
    scriptUrl: '',
    folderUrl: '',
    rootFolderId: '',
    rootFolderName: '',
    folderId: '',
    folderName: '',
    folderTrail: [],
    folders: [],
    uploadTargetFolderId: '',
    authHash: '',
    files: [],
    loading: false,
    fromCache: false,
    cachedAt: null,
    error: null,
    activeCategory: 'all',
    searchQuery: '',
    sortBy: 'date-desc',
    selectedIndex: -1,
    uploadQueue: [],
    uploading: false,
    zipping: false,
  };

  var inFlightByFolder = new Map();
  var thumbnailDataCache = new Map();
  var thumbnailPromiseCache = new Map();
  var thumbQueue = [];
  var activeThumbRequests = 0;
  var MAX_THUMB_CONCURRENCY = 4;
  var thumbObserver = null;

  function drainThumbQueue() {
    while (activeThumbRequests < MAX_THUMB_CONCURRENCY && thumbQueue.length > 0) {
      var task = thumbQueue.shift();
      activeThumbRequests += 1;
      task()
        .catch(function () {})
        .finally(function () {
          activeThumbRequests -= 1;
          drainThumbQueue();
        });
    }
  }

  function fetchScriptImageDataUrl(fileId, preferThumbnail) {
    if (thumbnailDataCache.has(fileId)) {
      return Promise.resolve(thumbnailDataCache.get(fileId));
    }
    if (thumbnailPromiseCache.has(fileId)) {
      return thumbnailPromiseCache.get(fileId);
    }

    var p = new Promise(function (resolve, reject) {
      thumbQueue.push(async function () {
        try {
          var res = await callAppsScript(state.scriptUrl, {
            action: 'getMediaData',
            authHash: state.authHash,
            fileId: fileId,
            preferThumbnail: Boolean(preferThumbnail),
          });
          var dataUrl = 'data:' + res.mimeType + ';base64,' + res.base64Data;
          thumbnailDataCache.set(fileId, dataUrl);
          resolve(dataUrl);
        } catch (err) {
          reject(err);
        } finally {
          thumbnailPromiseCache.delete(fileId);
        }
      });
      drainThumbQueue();
    });

    thumbnailPromiseCache.set(fileId, p);
    return p;
  }

  function observeThumbFallback(card, onVisible) {
    if (typeof IntersectionObserver === 'undefined') {
      onVisible();
      return;
    }
    if (!thumbObserver) {
      thumbObserver = new IntersectionObserver(
        function (entries) {
          entries.forEach(function (entry) {
            if (entry.isIntersecting) {
              thumbObserver.unobserve(entry.target);
              if (typeof entry.target._onThumbVisible === 'function') {
                var cb = entry.target._onThumbVisible;
                delete entry.target._onThumbVisible;
                cb();
              }
            }
          });
        },
        { rootMargin: '300px' }
      );
    }
    card._onThumbVisible = onVisible;
    thumbObserver.observe(card);
  }

  // DOM References
  var loginView = document.getElementById('login-view');
  var appView = document.getElementById('app-view');
  var loginForm = document.getElementById('login-form');
  var loginScriptInput = document.getElementById('login-script-url');
  var loginFolderInput = document.getElementById('login-folder-url');
  var loginPasswordInput = document.getElementById('login-password');
  var togglePasswordBtn = document.getElementById('toggle-password-btn');
  var loginErrorEl = document.getElementById('login-error');
  var loginSubmitBtn = document.getElementById('login-submit-btn');
  var loginThemeBtn = document.getElementById('login-theme-btn');

  var folderLabelEl = document.getElementById('folder-label');
  var itemCountSepEl = document.getElementById('item-count-sep');
  var itemCountEl = document.getElementById('item-count');
  var syncStatusEl = document.getElementById('sync-status');
  var toggleUploadBtn = document.getElementById('toggle-upload-btn');
  var refreshBtn = document.getElementById('refresh-btn');
  var refreshIconEl = document.getElementById('refresh-icon');
  var themeToggleBtn = document.getElementById('theme-toggle-btn');
  var lockBtn = document.getElementById('lock-btn');
  var mobileBottomNav = document.getElementById('mobile-bottom-nav');

  var uploadPanel = document.getElementById('upload-panel');
  var closeUploadBtn = document.getElementById('close-upload-btn');
  var uploadTargetSelect = document.getElementById('upload-target-select');
  var uploadNewFolderBtn = document.getElementById('upload-new-folder-btn');
  var dropzone = document.getElementById('dropzone');
  var fileInput = document.getElementById('file-input');
  var uploadQueueWrap = document.getElementById('upload-queue-wrap');
  var uploadQueueList = document.getElementById('upload-queue');
  var uploadSummaryEl = document.getElementById('upload-summary');
  var clearQueueBtn = document.getElementById('clear-queue-btn');
  var startUploadBtn = document.getElementById('start-upload-btn');

  var categoryTabsEl = document.getElementById('category-tabs');
  var searchInput = document.getElementById('search-input');
  var clearSearchBtn = document.getElementById('clear-search-btn');
  var sortSelect = document.getElementById('sort-select');

  var folderBar = document.getElementById('folder-bar');
  var folderBreadcrumbsEl = document.getElementById('folder-breadcrumbs');
  var downloadFolderBtn = document.getElementById('download-folder-btn');
  var newFolderBtn = document.getElementById('new-folder-btn');
  var foldersSection = document.getElementById('folders-section');
  var foldersGrid = document.getElementById('folders-grid');

  var inlineErrorEl = document.getElementById('inline-error');
  var inlineErrorTextEl = document.getElementById('inline-error-text');
  var inlineRetryBtn = document.getElementById('inline-retry-btn');
  var statusContainer = document.getElementById('status-container');
  var mediaGrid = document.getElementById('media-grid');

  var settingsModal = document.getElementById('settings-modal');
  var settingsForm = document.getElementById('settings-form');
  var settingsScriptInput = document.getElementById('settings-script-url');
  var settingsFolderInput = document.getElementById('settings-folder-url');
  var settingsErrorEl = document.getElementById('settings-error');
  var closeSettingsBtn = document.getElementById('close-settings-btn');
  var cancelSettingsBtn = document.getElementById('cancel-settings-btn');
  var saveSettingsBtn = document.getElementById('save-settings-btn');

  var folderModal = document.getElementById('folder-modal');
  var folderModalTitleEl = document.getElementById('folder-modal-title');
  var folderModalForm = document.getElementById('folder-modal-form');
  var folderNameInput = document.getElementById('folder-name-input');
  var folderModalErrorEl = document.getElementById('folder-modal-error');
  var closeFolderModalBtn = document.getElementById('close-folder-modal-btn');
  var cancelFolderModalBtn = document.getElementById('cancel-folder-modal-btn');
  var folderModalSubmitBtn = document.getElementById('folder-modal-submit-btn');

  var lightboxModal = document.getElementById('lightbox-modal');
  var modalBadgeEl = document.getElementById('modal-badge');
  var modalCounterEl = document.getElementById('modal-counter');
  var modalTitleEl = document.getElementById('modal-title');
  var modalDownloadBtn = document.getElementById('modal-download-btn');
  var modalCloseBtn = document.getElementById('modal-close-btn');
  var modalPrevBtn = document.getElementById('modal-prev-btn');
  var modalNextBtn = document.getElementById('modal-next-btn');
  var modalStageContent = document.getElementById('modal-stage-content');
  var modalFooterEl = document.getElementById('modal-footer');

  // --- Crypto / SHA-256 (Web Crypto + pure-JS fallback for file://) ---
  function sha256HexFallback(ascii) {
    function rightRotate(value, amount) {
      return (value >>> amount) | (value << (32 - amount));
    }

    var mathPow = Math.pow;
    var maxWord = mathPow(2, 32);
    var result = '';
    var words = [];
    var asciiBitLength = ascii.length * 8;
    var hash = [];
    var k = [];
    var primeCounter = 0;
    var isComposite = {};

    for (var candidate = 2; primeCounter < 64; candidate++) {
      if (!isComposite[candidate]) {
        for (var i = 0; i < 313; i += candidate) {
          isComposite[i] = candidate;
        }
        hash[primeCounter] = (mathPow(candidate, 0.5) * maxWord) | 0;
        k[primeCounter++] = (mathPow(candidate, 1 / 3) * maxWord) | 0;
      }
    }

    ascii += '\x80';
    while ((ascii.length % 64) - 56) ascii += '\x00';
    for (var j = 0; j < ascii.length; j++) {
      var code = ascii.charCodeAt(j);
      words[j >> 2] |= code << (((3 - j) % 4) * 8);
    }
    words[words.length] = (asciiBitLength / maxWord) | 0;
    words[words.length] = asciiBitLength;

    for (var wIdx = 0; wIdx < words.length; ) {
      var w = words.slice(wIdx, (wIdx += 16));
      var oldHash = hash.slice(0);
      hash = hash.slice(0, 8);

      for (var t = 0; t < 64; t++) {
        var w15 = w[t - 15];
        var w2 = w[t - 2];
        var a = hash[0];
        var e = hash[4];
        var temp1 =
          hash[7] +
          (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25)) +
          ((e & hash[5]) ^ (~e & hash[6])) +
          k[t] +
          (w[t] =
            t < 16
              ? w[t]
              : (w[t - 16] +
                  (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3)) +
                  w[t - 7] +
                  (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10))) |
                0);
        var temp2 =
          (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22)) +
          ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));

        hash = [(temp1 + temp2) | 0].concat(hash);
        hash[4] = (hash[4] + temp1) | 0;
      }

      for (var h = 0; h < 8; h++) {
        hash[h] = (hash[h] + oldHash[h]) | 0;
      }
    }

    for (var out = 0; out < 8; out++) {
      for (var b = 3; b + 1; b--) {
        var byte = (hash[out] >> (b * 8)) & 255;
        result += (byte < 16 ? '0' : '') + byte.toString(16);
      }
    }
    return result;
  }

  async function hashPassword(password) {
    var input = AUTH_SALT + password;
    if (window.crypto && window.crypto.subtle && window.TextEncoder) {
      var data = new TextEncoder().encode(input);
      var buffer = await window.crypto.subtle.digest('SHA-256', data);
      return Array.from(new Uint8Array(buffer))
        .map(function (b) {
          return b.toString(16).padStart(2, '0');
        })
        .join('');
    }
    var utf8 = unescape(encodeURIComponent(input));
    return sha256HexFallback(utf8);
  }

  // --- Utilities ---
  function extractFolderId(input) {
    if (!input) return '';
    var raw = String(input).trim();
    var m1 = raw.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
    if (m1 && m1[1]) return m1[1];
    var m2 = raw.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
    if (m2 && m2[1]) return m2[1];
    if (/^[a-zA-Z0-9_-]{10,}$/.test(raw)) return raw;
    return '';
  }

  function getMediaCategory(mimeType) {
    if (!mimeType) return 'other';
    if (mimeType.indexOf('image/') === 0) return 'image';
    if (mimeType.indexOf('video/') === 0) return 'video';
    if (mimeType.indexOf('audio/') === 0) return 'audio';
    return 'other';
  }

  function getFileBadge(mimeType, name) {
    var match = String(name || '').match(/\.([a-zA-Z0-9]{2,5})$/);
    if (match) return match[1].toUpperCase();
    var sub = String(mimeType || '').split('/')[1];
    if (!sub) return 'FILE';
    return sub.replace(/^x-/, '').split('+')[0].toUpperCase().slice(0, 6);
  }

  function formatFileSize(bytes) {
    if (bytes === null || bytes === undefined || isNaN(bytes) || bytes <= 0) {
      return '—';
    }
    var units = ['B', 'KB', 'MB', 'GB', 'TB'];
    var val = Number(bytes);
    var idx = 0;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx += 1;
    }
    var decimals = val >= 100 || idx === 0 ? 0 : 1;
    return val.toFixed(decimals) + ' ' + units[idx];
  }

  function formatDate(iso) {
    if (!iso) return 'Unknown date';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return 'Unknown date';
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(d);
  }

  function formatTimeAgo(ts) {
    if (!ts) return '';
    var sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (sec < 10) return 'just now';
    if (sec < 60) return sec + 's ago';
    var min = Math.floor(sec / 60);
    if (min < 60) return min + 'm ago';
    return formatDate(new Date(ts).toISOString());
  }

  function toggleTheme() {
    var current = document.documentElement.getAttribute('data-theme') || 'light';
    var next = current === 'light' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', next);
    var metaTheme = document.getElementById('meta-theme-color');
    if (metaTheme) {
      metaTheme.setAttribute('content', next === 'dark' ? '#121210' : '#f6f4ef');
    }
    try {
      localStorage.setItem(STORAGE_THEME, next);
    } catch (e) {}
  }

  // --- Apps Script API Client ---
  async function callAppsScript(scriptUrl, body) {
    var response;
    try {
      response = await fetch(scriptUrl, {
        method: 'POST',
        headers: {
          // text/plain avoids CORS preflight OPTIONS, which Apps Script does not handle
          'Content-Type': 'text/plain;charset=utf-8',
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw new Error(
        'Could not reach your Google Apps Script URL. Verify the Web App URL and ensure access is set to "Anyone".'
      );
    }

    if (!response.ok) {
      throw new Error('Apps Script returned HTTP ' + response.status);
    }

    var text = await response.text();
    var parsed;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      throw new Error(
        'Unexpected non-JSON response from Apps Script. Make sure you deployed as a Web App and used the /exec URL.'
      );
    }

    if (!parsed.ok) {
      var err = new Error(parsed.error || 'Request rejected by Apps Script.');
      err.code = parsed.code || 'SCRIPT_ERROR';
      throw err;
    }

    return parsed;
  }

  function readCache(folderId) {
    if (!folderId) return null;
    try {
      var raw = localStorage.getItem(CACHE_PREFIX + folderId);
      if (!raw) return null;
      var data = JSON.parse(raw);
      if (
        !data ||
        typeof data.timestamp !== 'number' ||
        !Array.isArray(data.files) ||
        !Array.isArray(data.folders)
      ) {
        return null;
      }
      if (Date.now() - data.timestamp > CACHE_TTL_MS) {
        return null;
      }
      return data;
    } catch (e) {
      return null;
    }
  }

  function writeCache(folderId, folderName, files, folders) {
    var timestamp = Date.now();
    try {
      localStorage.setItem(
        CACHE_PREFIX + folderId,
        JSON.stringify({
          timestamp: timestamp,
          folderName: folderName,
          files: files,
          folders: Array.isArray(folders) ? folders : [],
        })
      );
    } catch (e) {}
    return timestamp;
  }

  function clearFolderCache(folderId) {
    if (!folderId) return;
    try {
      localStorage.removeItem(CACHE_PREFIX + folderId);
    } catch (e) {}
  }

  var createdFoldersByParent = new Map();

  function mergeFolders(serverFolders, parentId) {
    var map = {};
    (serverFolders || []).forEach(function (f) {
      if (f && f.id) map[f.id] = f;
    });
    var localExtra = createdFoldersByParent.get(parentId) || [];
    localExtra.forEach(function (f) {
      if (f && f.id && !map[f.id]) map[f.id] = f;
    });
    var list = Object.keys(map).map(function (k) {
      return map[k];
    });
    list.sort(function (a, b) {
      return String(a.name).localeCompare(String(b.name), undefined, {
        numeric: true,
      });
    });
    return list;
  }

  async function fetchAllFolderMedia(forceRefresh, onFirstPage) {
    var folderId = state.folderId;
    if (!forceRefresh) {
      var cached = readCache(folderId);
      if (cached) {
        return {
          files: cached.files,
          folders: mergeFolders(cached.folders, folderId),
          folderName: cached.folderName || state.folderName,
          fromCache: true,
          cachedAt: cached.timestamp,
        };
      }
    }

    if (inFlightByFolder.has(folderId)) {
      return inFlightByFolder.get(folderId);
    }

    var promise = (async function () {
      try {
        var collected = [];
        var collectedFolders = [];
        var pageToken = null;
        var resolvedFolderName = state.folderName;
        var isFirstPage = true;

        do {
          var res = await callAppsScript(state.scriptUrl, {
            action: 'list',
            authHash: state.authHash,
            folderId: folderId,
            folderUrl: state.folderUrl,
            pageToken: pageToken,
            pageSize: 300,
          });
          if (res.folderName) resolvedFolderName = res.folderName;
          if (isFirstPage && Array.isArray(res.folders)) {
            collectedFolders = mergeFolders(res.folders, folderId);
          }
          if (Array.isArray(res.files)) {
            for (var i = 0; i < res.files.length; i++) {
              collected.push(res.files[i]);
            }
          }
          pageToken = res.nextPageToken || null;
          if (isFirstPage && pageToken && typeof onFirstPage === 'function') {
            onFirstPage({
              folderId: folderId,
              folderName: resolvedFolderName,
              folders: collectedFolders,
              files: collected.slice(),
            });
          }
          isFirstPage = false;
        } while (pageToken);

        collectedFolders = mergeFolders(collectedFolders, folderId);
        var cachedAt = writeCache(
          folderId,
          resolvedFolderName,
          collected,
          collectedFolders
        );
        return {
          files: collected,
          folders: collectedFolders,
          folderName: resolvedFolderName,
          fromCache: false,
          cachedAt: cachedAt,
        };
      } finally {
        inFlightByFolder.delete(folderId);
      }
    })();

    inFlightByFolder.set(folderId, promise);
    return promise;
  }

  // --- Filtering & Sorting ---
  function getFilteredSortedFiles() {
    var q = state.searchQuery.trim().toLowerCase();
    var filtered = state.files.filter(function (f) {
      if (
        state.activeCategory !== 'all' &&
        getMediaCategory(f.mimeType) !== state.activeCategory
      ) {
        return false;
      }
      if (q && String(f.name || '').toLowerCase().indexOf(q) === -1) {
        return false;
      }
      return true;
    });

    filtered.sort(function (a, b) {
      if (state.sortBy === 'name-asc') {
        return String(a.name).localeCompare(String(b.name), undefined, { numeric: true });
      }
      if (state.sortBy === 'name-desc') {
        return String(b.name).localeCompare(String(a.name), undefined, { numeric: true });
      }
      var ta = a.createdTime ? new Date(a.createdTime).getTime() : 0;
      var tb = b.createdTime ? new Date(b.createdTime).getTime() : 0;
      return state.sortBy === 'date-asc' ? ta - tb : tb - ta;
    });

    return filtered;
  }

  function updateCategoryCounts() {
    var counts = { all: state.files.length, image: 0, video: 0, audio: 0 };
    state.files.forEach(function (f) {
      var cat = getMediaCategory(f.mimeType);
      if (cat in counts) counts[cat] += 1;
    });
    Object.keys(counts).forEach(function (key) {
      var el = categoryTabsEl.querySelector('[data-count="' + key + '"]');
      if (el) el.textContent = String(counts[key]);
    });
  }

  function updateHeaderMeta() {
    folderLabelEl.textContent = state.folderName
      ? state.folderName.toUpperCase()
      : 'CONNECTED DRIVE FOLDER';

    if (state.files.length > 0) {
      itemCountSepEl.hidden = false;
      itemCountEl.textContent = state.files.length + ' ITEMS';
    } else {
      itemCountSepEl.hidden = true;
      itemCountEl.textContent = '';
    }

    if (state.loading) {
      syncStatusEl.textContent = 'Syncing with Drive…';
      refreshBtn.disabled = true;
      refreshIconEl.classList.add('spinning');
    } else {
      refreshBtn.disabled = false;
      refreshIconEl.classList.remove('spinning');
      if (state.cachedAt) {
        var ago = formatTimeAgo(state.cachedAt);
        syncStatusEl.textContent = state.fromCache
          ? 'Cached · ' + ago
          : 'Updated ' + ago;
      } else {
        syncStatusEl.textContent = 'Ready';
      }
    }
  }

  // --- Rendering Status & Grid ---
  function renderStatusPanel(opts) {
    statusContainer.innerHTML = '';
    var panel = document.createElement('div');
    panel.className = 'state-panel' + (opts.isError ? ' is-error' : '');
    if (opts.isError) panel.setAttribute('role', 'alert');

    var kicker = document.createElement('span');
    kicker.className = 'state-kicker font-mono';
    kicker.textContent = opts.kicker;

    var title = document.createElement('h2');
    title.className = 'state-title font-serif';
    title.textContent = opts.title;

    var desc = document.createElement('p');
    desc.className = 'state-desc';
    desc.textContent = opts.description;

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'primary-btn';
    btn.textContent = opts.buttonLabel;
    btn.addEventListener('click', opts.onAction);

    panel.appendChild(kicker);
    panel.appendChild(title);
    panel.appendChild(desc);
    panel.appendChild(btn);
    statusContainer.appendChild(panel);
  }

  function renderLoadingSkeletons() {
    statusContainer.innerHTML = '';
    var grid = document.createElement('div');
    grid.className = 'skeleton-grid';
    for (var i = 0; i < 8; i++) {
      var card = document.createElement('div');
      card.className = 'skeleton-card';
      var thumb = document.createElement('div');
      thumb.className = 'skeleton-thumb skeleton-shimmer';
      var meta = document.createElement('div');
      meta.className = 'skeleton-meta';
      var l1 = document.createElement('div');
      l1.className = 'skeleton-line wide skeleton-shimmer';
      var l2 = document.createElement('div');
      l2.className = 'skeleton-line short skeleton-shimmer';
      meta.appendChild(l1);
      meta.appendChild(l2);
      card.appendChild(thumb);
      card.appendChild(meta);
      grid.appendChild(card);
    }
    statusContainer.appendChild(grid);
  }

  function buildMediaCard(file, index) {
    var category = getMediaCategory(file.mimeType);
    var badge = getFileBadge(file.mimeType, file.name);
    var sizeText = formatFileSize(file.size);
    var dateText = formatDate(file.createdTime);
    var streamUrl =
      file.webContentLink ||
      'https://drive.google.com/uc?export=download&id=' + encodeURIComponent(file.id);
    var thumbUrl =
      file.thumbnailLink ||
      'https://drive.google.com/thumbnail?id=' + encodeURIComponent(file.id) + '&sz=w640';
    var viewUrl =
      file.viewLink ||
      'https://drive.google.com/file/d/' + encodeURIComponent(file.id) + '/view';

    var card = document.createElement('article');
    card.className = 'media-card';

    if (category === 'image') {
      var trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.className = 'photo-trigger';
      trigger.setAttribute('aria-label', 'Open photo ' + file.name);
      trigger.addEventListener('click', function () {
        openLightbox(index);
      });

      var frame = document.createElement('div');
      frame.className = 'media-frame';

      var skeleton = document.createElement('div');
      skeleton.className = 'skeleton-layer skeleton-shimmer';

      var img = document.createElement('img');
      img.src = thumbnailDataCache.get(file.id) || thumbUrl;
      img.alt = file.name;
      img.loading = 'lazy';
      img.decoding = 'async';
      img.className = 'photo-img';

      img.addEventListener('load', function () {
        img.classList.add('loaded');
        skeleton.remove();
      });

      function showPhotoFallbackBox() {
        skeleton.remove();
        img.remove();
        var fb = document.createElement('div');
        fb.className = 'fallback-box';
        var lb = document.createElement('span');
        lb.className = 'fallback-label';
        lb.textContent = 'Preview unavailable';
        var sb = document.createElement('span');
        sb.className = 'fallback-sub font-mono';
        sb.textContent = 'Click to open in Drive';
        fb.appendChild(lb);
        fb.appendChild(sb);
        frame.appendChild(fb);
      }

      img.addEventListener('error', function () {
        if (img.dataset.scriptFallbackAttempted === '1') {
          showPhotoFallbackBox();
          return;
        }
        img.dataset.scriptFallbackAttempted = '1';
        observeThumbFallback(card, function () {
          fetchScriptImageDataUrl(file.id, true)
            .then(function (dataUrl) {
              if (!img.isConnected) return;
              img.src = dataUrl;
            })
            .catch(function () {
              if (img.isConnected) showPhotoFallbackBox();
            });
        });
      });

      var pill = document.createElement('span');
      pill.className = 'type-pill font-mono';
      pill.textContent = badge;

      frame.appendChild(skeleton);
      frame.appendChild(img);
      frame.appendChild(pill);
      trigger.appendChild(frame);
      card.appendChild(trigger);
    } else if (category === 'video') {
      var vFrame = document.createElement('div');
      vFrame.className = 'media-frame';

      var video = document.createElement('video');
      video.className = 'video-player';
      video.setAttribute('preload', 'none');
      video.controls = true;
      video.playsInline = true;
      video.poster = thumbUrl;
      video.src = streamUrl;

      video.addEventListener('error', function () {
        video.remove();
        var fb = document.createElement('div');
        fb.className = 'fallback-box';
        var lb = document.createElement('p');
        lb.className = 'fallback-label';
        lb.textContent = 'Direct stream unavailable';
        var sb = document.createElement('p');
        sb.className = 'fallback-sub';
        sb.textContent = 'Use Drive preview modal or open in Drive.';
        var acts = document.createElement('div');
        acts.className = 'fallback-actions';

        var previewBtn = document.createElement('button');
        previewBtn.type = 'button';
        previewBtn.className = 'mini-btn';
        previewBtn.textContent = 'Open preview';
        previewBtn.addEventListener('click', function () {
          openLightbox(index);
        });

        var link = document.createElement('a');
        link.href = viewUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.className = 'mini-link';
        link.textContent = 'Drive ↗';

        acts.appendChild(previewBtn);
        acts.appendChild(link);
        fb.appendChild(lb);
        fb.appendChild(sb);
        fb.appendChild(acts);
        vFrame.appendChild(fb);
      });

      var vPill = document.createElement('span');
      vPill.className = 'type-pill font-mono';
      vPill.textContent = badge;

      var expandBtn = document.createElement('button');
      expandBtn.type = 'button';
      expandBtn.className = 'expand-btn';
      expandBtn.title = 'Open in preview modal';
      expandBtn.textContent = '⤢';
      expandBtn.addEventListener('click', function () {
        openLightbox(index);
      });

      vFrame.appendChild(video);
      vFrame.appendChild(vPill);
      vFrame.appendChild(expandBtn);
      card.appendChild(vFrame);
    } else {
      var aFrame = document.createElement('div');
      aFrame.className = 'audio-frame';

      var visual = document.createElement('div');
      visual.className = 'audio-visual';

      var bars = document.createElement('div');
      bars.className = 'audio-bars';
      bars.setAttribute('aria-hidden', 'true');
      for (var b = 0; b < 9; b++) {
        bars.appendChild(document.createElement('span'));
      }

      var aPill = document.createElement('span');
      aPill.className = 'type-pill font-mono';
      aPill.textContent = badge;

      var aExpand = document.createElement('button');
      aExpand.type = 'button';
      aExpand.className = 'expand-btn';
      aExpand.title = 'Open in preview modal';
      aExpand.textContent = '⤢';
      aExpand.addEventListener('click', function () {
        openLightbox(index);
      });

      visual.appendChild(bars);
      visual.appendChild(aPill);
      visual.appendChild(aExpand);

      var controlsWrap = document.createElement('div');
      controlsWrap.className = 'audio-controls-wrap';

      var audio = document.createElement('audio');
      audio.className = 'audio-player';
      audio.setAttribute('preload', 'none');
      audio.controls = true;
      audio.src = streamUrl;

      audio.addEventListener('error', function () {
        audio.remove();
        var fb = document.createElement('div');
        fb.className = 'audio-fallback';
        var msg = document.createElement('span');
        msg.textContent = 'Stream unavailable directly.';
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'inline-link-btn';
        btn.textContent = 'Try Drive preview';
        btn.addEventListener('click', function () {
          openLightbox(index);
        });
        fb.appendChild(msg);
        fb.appendChild(btn);
        controlsWrap.appendChild(fb);
      });

      controlsWrap.appendChild(audio);
      aFrame.appendChild(visual);
      aFrame.appendChild(controlsWrap);
      card.appendChild(aFrame);
    }

    var footer = document.createElement('footer');
    footer.className = 'card-footer';

    var titleBtn = document.createElement('button');
    titleBtn.type = 'button';
    titleBtn.className = 'file-title';
    titleBtn.title = file.name;
    titleBtn.textContent = file.name;
    titleBtn.addEventListener('click', function () {
      openLightbox(index);
    });

    var metaRow = document.createElement('div');
    metaRow.className = 'meta-row font-mono';
    var sizeSpan = document.createElement('span');
    sizeSpan.textContent = sizeText;
    var sep = document.createElement('span');
    sep.textContent = '·';
    var timeEl = document.createElement('time');
    timeEl.dateTime = file.createdTime || '';
    timeEl.textContent = dateText;

    metaRow.appendChild(sizeSpan);
    metaRow.appendChild(sep);
    metaRow.appendChild(timeEl);
    footer.appendChild(titleBtn);
    footer.appendChild(metaRow);
    card.appendChild(footer);

    return card;
  }

  function renderFolderBar() {
    if (!folderBreadcrumbsEl) return;
    folderBreadcrumbsEl.innerHTML = '';

    var trail = state.folderTrail.length
      ? state.folderTrail
      : [{ id: state.folderId, name: state.folderName || 'Drive Folder' }];

    trail.forEach(function (crumb, idx) {
      if (idx > 0) {
        var sep = document.createElement('span');
        sep.className = 'crumb-sep font-mono';
        sep.setAttribute('aria-hidden', 'true');
        sep.textContent = '/';
        folderBreadcrumbsEl.appendChild(sep);
      }

      var isCurrent = idx === trail.length - 1;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'crumb-btn' + (isCurrent ? ' is-current' : '');
      btn.textContent = crumb.name || 'Folder';
      btn.title = crumb.name || 'Folder';
      if (isCurrent) {
        btn.setAttribute('aria-current', 'location');
        btn.disabled = true;
      } else {
        btn.addEventListener('click', function () {
          openTrailIndex(idx);
        });
      }
      folderBreadcrumbsEl.appendChild(btn);
    });

    if (downloadFolderBtn) {
      downloadFolderBtn.hidden = !state.folderId;
    }
  }

  // --- Client-Side ZIP Builder (PKZIP STORE, zero dependencies) ---
  var crcTable = null;
  function getCrcTable() {
    if (crcTable) return crcTable;
    crcTable = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c >>> 0;
    }
    return crcTable;
  }

  function computeCrc32(bytes) {
    var table = getCrcTable();
    var crc = 0xffffffff;
    for (var i = 0; i < bytes.length; i++) {
      crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function encodeUtf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(str);
    }
    var utf8 = unescape(encodeURIComponent(str));
    var out = new Uint8Array(utf8.length);
    for (var i = 0; i < utf8.length; i++) {
      out[i] = utf8.charCodeAt(i);
    }
    return out;
  }

  function toDosDateTime(dateObj) {
    var d = dateObj instanceof Date && !isNaN(dateObj.getTime()) ? dateObj : new Date();
    var year = Math.max(1980, d.getFullYear());
    var dosTime =
      ((d.getHours() & 0x1f) << 11) |
      ((d.getMinutes() & 0x3f) << 5) |
      ((d.getSeconds() >> 1) & 0x1f);
    var dosDate =
      (((year - 1980) & 0x7f) << 9) |
      (((d.getMonth() + 1) & 0x0f) << 5) |
      (d.getDate() & 0x1f);
    return { time: dosTime, date: dosDate };
  }

  function buildZipBlob(entries) {
    var localParts = [];
    var centralParts = [];
    var offset = 0;

    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      var nameBytes = encodeUtf8Bytes(entry.name);
      var data = entry.data;
      var crc = computeCrc32(data);
      var dos = toDosDateTime(entry.date);

      // Local file header (30 bytes + filename)
      var lh = new Uint8Array(30 + nameBytes.length);
      var lv = new DataView(lh.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true); // version needed: 2.0
      lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
      lv.setUint16(8, 0, true); // compression: STORE
      lv.setUint16(10, dos.time, true);
      lv.setUint16(12, dos.date, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, data.length, true);
      lv.setUint32(22, data.length, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      lh.set(nameBytes, 30);

      localParts.push(lh, data);

      // Central directory header (46 bytes + filename)
      var ch = new Uint8Array(46 + nameBytes.length);
      var cv = new DataView(ch.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, dos.time, true);
      cv.setUint16(14, dos.date, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      ch.set(nameBytes, 46);

      centralParts.push(ch);
      offset += lh.length + data.length;
    }

    var centralSize = 0;
    for (var j = 0; j < centralParts.length; j++) {
      centralSize += centralParts[j].length;
    }

    // End of central directory (22 bytes)
    var eocd = new Uint8Array(22);
    var ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob(localParts.concat(centralParts, [eocd]), {
      type: 'application/zip',
    });
  }

  function sanitizeArchiveEntryName(rawName, usedNames) {
    var clean = String(rawName || 'file')
      .replace(/[\\/:*?"<>|]/g, '_')
      .trim() || 'file';
    if (!usedNames[clean]) {
      usedNames[clean] = 1;
      return clean;
    }
    var dot = clean.lastIndexOf('.');
    var stem = dot > 0 ? clean.slice(0, dot) : clean;
    var ext = dot > 0 ? clean.slice(dot) : '';
    var counter = usedNames[clean] + 1;
    var candidate = stem + ' (' + counter + ')' + ext;
    while (usedNames[candidate]) {
      counter += 1;
      candidate = stem + ' (' + counter + ')' + ext;
    }
    usedNames[clean] = counter;
    usedNames[candidate] = 1;
    return candidate;
  }

  function base64ToUint8Array(b64) {
    var binary = atob(b64);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  function saveBase64ViaAndroidBridge(fileName, mimeType, base64Data) {
    if (!window.AndroidVault) return false;
    if (
      typeof window.AndroidVault.beginChunkedSave === 'function' &&
      typeof window.AndroidVault.appendChunk === 'function' &&
      typeof window.AndroidVault.finishChunkedSave === 'function'
    ) {
      var transferId = 'dl_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
      var chunkSize = 262144; // 256 KB (multiple of 4 for clean base64 decoding)
      window.AndroidVault.beginChunkedSave(transferId, fileName, mimeType);
      for (var pos = 0; pos < base64Data.length; pos += chunkSize) {
        window.AndroidVault.appendChunk(
          transferId,
          base64Data.slice(pos, pos + chunkSize)
        );
      }
      window.AndroidVault.finishChunkedSave(transferId);
      return true;
    }
    if (
      typeof window.AndroidVault.saveBase64File === 'function' &&
      base64Data.length <= 900000
    ) {
      window.AndroidVault.saveBase64File(fileName, mimeType, base64Data);
      return true;
    }
    return false;
  }

  function triggerZipBlobDownload(blob, zipFileName) {
    if (window.AndroidVault) {
      var reader = new FileReader();
      reader.onloadend = function () {
        var result = String(reader.result || '');
        var idx = result.indexOf(',');
        if (idx >= 0) {
          var b64 = result.slice(idx + 1);
          if (saveBase64ViaAndroidBridge(zipFileName, 'application/zip', b64)) {
            return;
          }
        }
        var fallbackUrl = URL.createObjectURL(blob);
        var aFallback = document.createElement('a');
        aFallback.href = fallbackUrl;
        aFallback.download = zipFileName;
        document.body.appendChild(aFallback);
        aFallback.click();
        aFallback.remove();
        setTimeout(function () {
          URL.revokeObjectURL(fallbackUrl);
        }, 5000);
      };
      reader.readAsDataURL(blob);
      return;
    }

    var objectUrl = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = objectUrl;
    a.download = zipFileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () {
      URL.revokeObjectURL(objectUrl);
    }, 5000);
  }

  async function listFolderFilesDirect(targetFolderId) {
    if (
      targetFolderId === state.folderId &&
      !state.loading &&
      state.files.length > 0
    ) {
      return state.files.slice();
    }
    var cached = readCache(targetFolderId);
    if (cached && Array.isArray(cached.files) && cached.files.length > 0) {
      return cached.files.slice();
    }

    var collected = [];
    var pageToken = null;
    do {
      var res = await callAppsScript(state.scriptUrl, {
        action: 'list',
        authHash: state.authHash,
        folderId: targetFolderId,
        folderUrl: state.folderUrl,
        pageToken: pageToken,
        pageSize: 300,
      });
      if (Array.isArray(res.files)) {
        for (var i = 0; i < res.files.length; i++) {
          collected.push(res.files[i]);
        }
      }
      pageToken = res.nextPageToken || null;
    } while (pageToken);

    return collected;
  }

  async function downloadFolderAsZip(targetFolderId, folderName, triggerBtn, idleLabel) {
    if (state.zipping || !targetFolderId) return;
    state.zipping = true;
    inlineErrorEl.hidden = true;
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = 'Listing…';
    }

    try {
      var folderFiles = await listFolderFilesDirect(targetFolderId);
      if (!folderFiles.length) {
        throw new Error('This folder has no media files to download.');
      }

      var entries = [];
      var usedNames = {};
      var skipped = 0;
      var completed = 0;
      var nextIdx = 0;
      var total = folderFiles.length;

      async function worker() {
        while (nextIdx < total) {
          var current = folderFiles[nextIdx++];
          if (current.size && current.size > 10 * 1024 * 1024) {
            skipped += 1;
            completed += 1;
            if (triggerBtn) {
              triggerBtn.textContent = 'Zipping ' + completed + '/' + total + '…';
            }
            continue;
          }
          try {
            var res = await callAppsScript(state.scriptUrl, {
              action: 'getMediaData',
              authHash: state.authHash,
              fileId: current.id,
              preferThumbnail: false,
            });
            entries.push({
              name: sanitizeArchiveEntryName(current.name, usedNames),
              data: base64ToUint8Array(res.base64Data),
              date: current.createdTime ? new Date(current.createdTime) : new Date(),
            });
          } catch (fileErr) {
            skipped += 1;
          }
          completed += 1;
          if (triggerBtn) {
            triggerBtn.textContent = 'Zipping ' + completed + '/' + total + '…';
          }
        }
      }

      var workers = [];
      var workerCount = Math.min(3, total);
      for (var w = 0; w < workerCount; w++) {
        workers.push(worker());
      }
      await Promise.all(workers);

      if (!entries.length) {
        throw new Error(
          'Could not pack files into zip (files may exceed 10 MB Apps Script limit).'
        );
      }

      if (triggerBtn) {
        triggerBtn.textContent = 'Creating zip…';
      }

      var zipBlob = buildZipBlob(entries);
      var safeZipName =
        String(folderName || 'drive-folder')
          .replace(/[\\/:*?"<>|]/g, '_')
          .trim() + '.zip';

      triggerZipBlobDownload(zipBlob, safeZipName);

      if (skipped > 0) {
        inlineErrorTextEl.textContent =
          'Downloaded ' +
          safeZipName +
          ' (' +
          entries.length +
          ' files; skipped ' +
          skipped +
          ' over 10 MB limit).';
        inlineErrorEl.hidden = false;
      }
    } catch (err) {
      inlineErrorTextEl.textContent =
        err && err.message ? err.message : 'Failed to create folder zip.';
      inlineErrorEl.hidden = false;
    } finally {
      state.zipping = false;
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = idleLabel;
      }
    }
  }

  function renderFoldersGrid() {
    if (!foldersSection || !foldersGrid) return;
    var q = state.searchQuery.trim().toLowerCase();
    var visibleFolders = state.folders.filter(function (folder) {
      if (!q) return true;
      return String(folder.name || '').toLowerCase().indexOf(q) !== -1;
    });

    if (visibleFolders.length === 0) {
      foldersSection.hidden = true;
      foldersGrid.innerHTML = '';
      return;
    }

    foldersGrid.innerHTML = '';
    var frag = document.createDocumentFragment();

    visibleFolders.forEach(function (folder) {
      var card = document.createElement('div');
      card.className = 'folder-card';

      var openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'folder-open-btn';
      openBtn.title = 'Open folder ' + folder.name;
      openBtn.innerHTML =
        '<svg class="folder-card-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>';
      var nameSpan = document.createElement('span');
      nameSpan.className = 'folder-card-name';
      nameSpan.textContent = folder.name;
      openBtn.appendChild(nameSpan);
      openBtn.addEventListener('click', function () {
        openSubfolder(folder);
      });

      var actionsWrap = document.createElement('div');
      actionsWrap.className = 'folder-card-actions';

      var zipBtn = document.createElement('button');
      zipBtn.type = 'button';
      zipBtn.className = 'folder-download-btn';
      zipBtn.textContent = '↓ Zip';
      zipBtn.setAttribute('aria-label', 'Download folder ' + folder.name + ' as zip');
      zipBtn.addEventListener('click', function () {
        downloadFolderAsZip(folder.id, folder.name, zipBtn, '↓ Zip');
      });

      var renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'folder-rename-btn';
      renameBtn.textContent = 'Rename';
      renameBtn.setAttribute('aria-label', 'Rename folder ' + folder.name);
      renameBtn.addEventListener('click', function () {
        openFolderModal('rename', {
          id: folder.id,
          name: folder.name,
          isCurrent: false,
        });
      });

      actionsWrap.appendChild(zipBtn);
      actionsWrap.appendChild(renameBtn);

      card.appendChild(openBtn);
      card.appendChild(actionsWrap);
      frag.appendChild(card);
    });

    foldersGrid.appendChild(frag);
    foldersSection.hidden = false;
  }

  function syncUploadTargetOptions() {
    if (!uploadTargetSelect) return;
    var options = [];
    var seen = {};

    function addOpt(id, label) {
      if (!id || seen[id]) return;
      seen[id] = true;
      options.push({ id: id, label: label });
    }

    addOpt(
      state.folderId,
      (state.folderName || 'Current Folder') + ' (current)'
    );
    state.folders.forEach(function (f) {
      addOpt(f.id, '↳ ' + f.name);
    });
    if (state.rootFolderId && state.rootFolderId !== state.folderId) {
      addOpt(
        state.rootFolderId,
        (state.rootFolderName || 'Main Folder') + ' (root)'
      );
    }

    uploadTargetSelect.innerHTML = '';
    options.forEach(function (opt) {
      var el = document.createElement('option');
      el.value = opt.id;
      el.textContent = opt.label;
      uploadTargetSelect.appendChild(el);
    });

    if (
      state.uploadTargetFolderId &&
      seen[state.uploadTargetFolderId]
    ) {
      uploadTargetSelect.value = state.uploadTargetFolderId;
    } else {
      state.uploadTargetFolderId = state.folderId;
      uploadTargetSelect.value = state.folderId;
    }
  }

  function openSubfolder(folder) {
    if (!folder || !folder.id) return;
    if (!state.folderTrail.length) {
      state.folderTrail = [
        {
          id: state.rootFolderId || state.folderId,
          name: state.rootFolderName || state.folderName || 'Home',
        },
      ];
    }
    state.folderTrail.push({ id: folder.id, name: folder.name });
    state.folderId = folder.id;
    state.folderName = folder.name;
    state.uploadTargetFolderId = folder.id;
    state.files = [];
    state.folders = [];
    loadGallery(false);
  }

  function openTrailIndex(idx) {
    if (idx < 0 || idx >= state.folderTrail.length) return;
    state.folderTrail = state.folderTrail.slice(0, idx + 1);
    var target = state.folderTrail[idx];
    state.folderId = target.id;
    state.folderName = target.name;
    state.uploadTargetFolderId = target.id;
    state.files = [];
    state.folders = [];
    loadGallery(false);
  }

  function renderGallery() {
    updateHeaderMeta();
    updateCategoryCounts();
    renderFolderBar();
    syncUploadTargetOptions();

    if (state.loading && state.files.length === 0 && state.folders.length === 0) {
      inlineErrorEl.hidden = true;
      mediaGrid.hidden = true;
      if (foldersSection) foldersSection.hidden = true;
      renderLoadingSkeletons();
      return;
    }

    if (state.error && state.files.length === 0 && state.folders.length === 0) {
      inlineErrorEl.hidden = true;
      mediaGrid.hidden = true;
      if (foldersSection) foldersSection.hidden = true;
      renderStatusPanel({
        isError: true,
        kicker: 'CONNECTION ERROR',
        title: 'Unable to load Drive folder',
        description: state.error,
        buttonLabel: 'Retry fetch',
        onAction: function () {
          loadGallery(true);
        },
      });
      return;
    }

    if (state.error) {
      inlineErrorTextEl.textContent = state.error;
      inlineErrorEl.hidden = false;
    } else {
      inlineErrorEl.hidden = true;
    }

    renderFoldersGrid();

    if (state.files.length === 0) {
      mediaGrid.hidden = true;
      renderStatusPanel({
        isError: false,
        kicker: state.folders.length > 0 ? 'SUBFOLDERS READY' : 'EMPTY FOLDER',
        title: 'No media files in this folder',
        description:
          state.folders.length > 0
            ? 'Open a subfolder above or upload photos, videos, or audio files here.'
            : 'This Google Drive folder has no photos, videos, or audio files yet. Create a folder or upload media.',
        buttonLabel: 'Open upload section',
        onAction: function () {
          setUploadPanelOpen(true);
        },
      });
      return;
    }

    var visible = getFilteredSortedFiles();
    if (visible.length === 0) {
      mediaGrid.hidden = true;
      renderStatusPanel({
        isError: false,
        kicker: 'NO MATCHES',
        title: 'Nothing matches your filters',
        description:
          'Clear the filename search or switch back to All media types.',
        buttonLabel: 'Reset filters',
        onAction: function () {
          state.activeCategory = 'all';
          state.searchQuery = '';
          searchInput.value = '';
          clearSearchBtn.hidden = true;
          syncCategoryButtons();
          renderGallery();
        },
      });
      return;
    }

    statusContainer.innerHTML = '';
    mediaGrid.innerHTML = '';
    var frag = document.createDocumentFragment();
    visible.forEach(function (file, idx) {
      frag.appendChild(buildMediaCard(file, idx));
    });
    mediaGrid.appendChild(frag);
    mediaGrid.hidden = false;
  }

  function syncCategoryButtons() {
    var btns = categoryTabsEl.querySelectorAll('.tab-btn');
    btns.forEach(function (btn) {
      var isActive = btn.getAttribute('data-category') === state.activeCategory;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', String(isActive));
    });
  }

  async function loadGallery(forceRefresh) {
    var targetFolderId = state.folderId;
    state.loading = true;
    state.error = null;
    renderGallery();

    try {
      var result = await fetchAllFolderMedia(Boolean(forceRefresh), function (first) {
        if (state.folderId !== first.folderId) return;
        state.files = first.files;
        state.folders = first.folders;
        state.folderName = first.folderName || state.folderName;
        if (state.folderId === state.rootFolderId && first.folderName) {
          state.rootFolderName = first.folderName;
        }
        if (state.folderTrail.length) {
          state.folderTrail[state.folderTrail.length - 1].name =
            state.folderName || state.folderTrail[state.folderTrail.length - 1].name;
        }
        renderGallery();
      });
      if (state.folderId !== targetFolderId) return;
      state.files = result.files;
      state.folders = mergeFolders(result.folders, state.folderId);
      state.folderName = result.folderName || state.folderName;
      if (state.folderId === state.rootFolderId && result.folderName) {
        state.rootFolderName = result.folderName;
      }
      if (!state.folderTrail.length) {
        state.folderTrail = [
          { id: state.folderId, name: state.folderName || 'Drive Folder' },
        ];
      } else {
        state.folderTrail[state.folderTrail.length - 1].name =
          state.folderName || state.folderTrail[state.folderTrail.length - 1].name;
      }
      state.fromCache = result.fromCache;
      state.cachedAt = result.cachedAt;
    } catch (err) {
      if (state.folderId !== targetFolderId) return;
      state.error = err && err.message ? err.message : 'Failed to load files.';
    } finally {
      if (state.folderId === targetFolderId) {
        state.loading = false;
        renderGallery();
      }
    }
  }

  // --- Lightbox / Preview Modal ---
  function openLightbox(index) {
    var visible = getFilteredSortedFiles();
    if (!visible.length || index < 0 || index >= visible.length) return;
    state.selectedIndex = index;
    renderLightboxContent();
    lightboxModal.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function closeLightbox() {
    lightboxModal.hidden = true;
    modalStageContent.innerHTML = '';
    state.selectedIndex = -1;
    document.body.style.overflow = '';
  }

  function renderLightboxContent() {
    var visible = getFilteredSortedFiles();
    if (state.selectedIndex < 0 || state.selectedIndex >= visible.length) {
      closeLightbox();
      return;
    }

    var file = visible[state.selectedIndex];
    var category = getMediaCategory(file.mimeType);
    var badge = getFileBadge(file.mimeType, file.name);

    modalBadgeEl.textContent = badge;
    modalCounterEl.textContent = state.selectedIndex + 1 + ' / ' + visible.length;
    modalTitleEl.textContent = file.name;
    modalTitleEl.title = file.name;
    modalDownloadBtn.disabled = false;
    modalDownloadBtn.textContent = '↓ Download';

    modalPrevBtn.hidden = visible.length <= 1;
    modalNextBtn.hidden = visible.length <= 1;

    modalFooterEl.textContent =
      file.mimeType +
      ' · ' +
      formatFileSize(file.size) +
      ' · ' +
      formatDate(file.createdTime);

    modalStageContent.innerHTML = '';

    var streamUrl =
      file.webContentLink ||
      'https://drive.google.com/uc?export=download&id=' + encodeURIComponent(file.id);
    var previewUrl =
      file.previewLink ||
      'https://drive.google.com/file/d/' + encodeURIComponent(file.id) + '/preview';

    if (category === 'image') {
      var loadingNote = document.createElement('div');
      loadingNote.className = 'stage-loading font-mono';
      loadingNote.textContent = 'Loading full resolution…';
      modalStageContent.appendChild(loadingNote);

      var candidates = [
        file.fullImageLink ||
          'https://drive.google.com/thumbnail?id=' + encodeURIComponent(file.id) + '&sz=w2048',
        'https://drive.google.com/uc?export=view&id=' + encodeURIComponent(file.id),
      ];
      var attempt = 0;

      var img = document.createElement('img');
      img.className = 'stage-image';
      img.alt = file.name;
      img.hidden = true;

      img.addEventListener('load', function () {
        loadingNote.remove();
        img.hidden = false;
      });

      var triedScriptFallback = false;
      img.addEventListener('error', async function () {
        attempt += 1;
        if (attempt < candidates.length) {
          img.src = candidates[attempt];
          return;
        }
        if (triedScriptFallback) {
          loadingNote.textContent =
            'Unable to render image inline. Try "Download" above.';
          return;
        }
        triedScriptFallback = true;
        // Final fallback via Apps Script getMediaData (supports private Drive folders)
        try {
          loadingNote.textContent = 'Fetching image via Apps Script…';
          var dataUrl = await fetchScriptImageDataUrl(file.id, false);
          img.src = dataUrl;
        } catch (err) {
          loadingNote.textContent =
            'Unable to render image inline. Try "Download" above.';
        }
      });

      img.src = thumbnailDataCache.get(file.id) || candidates[0];
      modalStageContent.appendChild(img);
    } else if (category === 'video') {
      var wrap = document.createElement('div');
      wrap.className = 'player-wrap';

      var useEmbed = false;
      var playerMount = document.createElement('div');

      var bar = document.createElement('div');
      bar.className = 'player-bar';
      var note = document.createElement('span');
      note.textContent = 'Native video player';
      var switchBtn = document.createElement('button');
      switchBtn.type = 'button';
      switchBtn.className = 'switch-btn';
      switchBtn.textContent = 'Switch to Drive embed';

      function mountVideo() {
        playerMount.innerHTML = '';
        if (useEmbed) {
          var iframe = document.createElement('iframe');
          iframe.className = 'drive-iframe';
          iframe.src = previewUrl;
          iframe.allow = 'autoplay; fullscreen';
          iframe.allowFullscreen = true;
          playerMount.appendChild(iframe);
          switchBtn.textContent = 'Use native player';
        } else {
          var vid = document.createElement('video');
          vid.className = 'stage-video';
          vid.controls = true;
          vid.preload = 'metadata';
          vid.playsInline = true;
          vid.poster = file.thumbnailLink || '';
          vid.src = streamUrl;
          vid.addEventListener('error', function () {
            useEmbed = true;
            note.textContent = 'Direct stream failed; switched to Google Drive player.';
            mountVideo();
          });
          playerMount.appendChild(vid);
          switchBtn.textContent = 'Switch to Drive embed';
        }
      }

      switchBtn.addEventListener('click', function () {
        useEmbed = !useEmbed;
        mountVideo();
      });

      mountVideo();
      bar.appendChild(note);
      bar.appendChild(switchBtn);
      wrap.appendChild(playerMount);
      wrap.appendChild(bar);
      modalStageContent.appendChild(wrap);
    } else {
      var aStage = document.createElement('div');
      aStage.className = 'audio-stage';

      var disc = document.createElement('div');
      disc.className = 'audio-disc font-mono';
      disc.textContent = 'AUDIO';

      var aUseEmbed = false;
      var aMount = document.createElement('div');
      aMount.style.width = '100%';

      var aBar = document.createElement('div');
      aBar.className = 'player-bar';
      var aNote = document.createElement('span');
      aNote.textContent = 'Direct audio playback';
      var aSwitch = document.createElement('button');
      aSwitch.type = 'button';
      aSwitch.className = 'switch-btn';
      aSwitch.textContent = 'Switch to Drive embed';

      function mountAudio() {
        aMount.innerHTML = '';
        if (aUseEmbed) {
          var iframe = document.createElement('iframe');
          iframe.className = 'drive-audio-iframe';
          iframe.src = previewUrl;
          iframe.allow = 'autoplay';
          aMount.appendChild(iframe);
          aSwitch.textContent = 'Use native player';
        } else {
          var aud = document.createElement('audio');
          aud.className = 'stage-audio';
          aud.controls = true;
          aud.preload = 'metadata';
          aud.src = streamUrl;
          aud.addEventListener('error', function () {
            aUseEmbed = true;
            aNote.textContent = 'Direct stream failed; switched to Google Drive player.';
            mountAudio();
          });
          aMount.appendChild(aud);
          aSwitch.textContent = 'Switch to Drive embed';
        }
      }

      aSwitch.addEventListener('click', function () {
        aUseEmbed = !aUseEmbed;
        mountAudio();
      });

      mountAudio();
      aBar.appendChild(aNote);
      aBar.appendChild(aSwitch);
      aStage.appendChild(disc);
      aStage.appendChild(aMount);
      aStage.appendChild(aBar);
      modalStageContent.appendChild(aStage);
    }
  }

  function syncMobileBottomNav() {
    if (!mobileBottomNav) return;
    var activeTab = !uploadPanel.hidden ? 'upload' : 'gallery';
    mobileBottomNav.querySelectorAll('.bottom-nav-btn').forEach(function (btn) {
      var isCurrent = btn.getAttribute('data-nav') === activeTab;
      btn.classList.toggle('is-active', isCurrent);
      if (isCurrent) {
        btn.setAttribute('aria-current', 'page');
      } else {
        btn.removeAttribute('aria-current');
      }
    });
  }

  // --- Upload Section ---
  function setUploadPanelOpen(open) {
    uploadPanel.hidden = !open;
    appView.classList.toggle('is-upload-open', Boolean(open));
    toggleUploadBtn.setAttribute('aria-expanded', String(open));
    syncMobileBottomNav();
  }

  function addFilesToQueue(fileList) {
    var added = 0;
    for (var i = 0; i < fileList.length; i++) {
      var f = fileList[i];
      if (!f.type || getMediaCategory(f.type) === 'other') {
        continue;
      }
      state.uploadQueue.push({
        id: Date.now() + '-' + Math.random().toString(36).slice(2, 7),
        file: f,
        status: f.size > MAX_UPLOAD_BYTES ? 'warn' : 'ready',
        message:
          f.size > MAX_UPLOAD_BYTES
            ? 'Over 25 MB limit'
            : 'Ready',
      });
      added += 1;
    }
    if (added > 0) renderUploadQueue();
  }

  function renderUploadQueue() {
    if (state.uploadQueue.length === 0) {
      uploadQueueWrap.hidden = true;
      uploadQueueList.innerHTML = '';
      return;
    }

    uploadQueueWrap.hidden = false;
    uploadQueueList.innerHTML = '';

    var readyCount = 0;
    state.uploadQueue.forEach(function (item) {
      if (item.status === 'ready') readyCount += 1;

      var li = document.createElement('li');
      li.className = 'queue-item';

      var info = document.createElement('div');
      info.className = 'queue-info';

      var badge = document.createElement('span');
      badge.className = 'queue-badge font-mono';
      badge.textContent = getFileBadge(item.file.type, item.file.name);

      var name = document.createElement('span');
      name.className = 'queue-name';
      name.textContent = item.file.name;

      var size = document.createElement('span');
      size.className = 'queue-size font-mono';
      size.textContent = formatFileSize(item.file.size);

      info.appendChild(badge);
      info.appendChild(name);
      info.appendChild(size);

      var statusWrap = document.createElement('div');
      statusWrap.className = 'queue-status-wrap';

      var pill = document.createElement('span');
      pill.className = 'status-pill font-mono ' + item.status;
      pill.textContent = item.message;
      statusWrap.appendChild(pill);

      if (!state.uploading && item.status !== 'done') {
        var removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'remove-queue-btn';
        removeBtn.setAttribute('aria-label', 'Remove ' + item.file.name);
        removeBtn.textContent = '×';
        removeBtn.addEventListener('click', function () {
          state.uploadQueue = state.uploadQueue.filter(function (q) {
            return q.id !== item.id;
          });
          renderUploadQueue();
        });
        statusWrap.appendChild(removeBtn);
      }

      li.appendChild(info);
      li.appendChild(statusWrap);
      uploadQueueList.appendChild(li);
    });

    uploadSummaryEl.textContent =
      state.uploadQueue.length + ' queued · ' + readyCount + ' eligible';
    startUploadBtn.disabled = state.uploading || readyCount === 0;
    clearQueueBtn.disabled = state.uploading;
  }

  function readFileAsBase64(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var result = String(reader.result || '');
        var commaIdx = result.indexOf(',');
        resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
      };
      reader.onerror = function () {
        reject(new Error('Failed to read file from disk.'));
      };
      reader.readAsDataURL(file);
    });
  }

  async function processUploadQueue() {
    if (state.uploading) return;
    state.uploading = true;
    renderUploadQueue();

    var targetFolderId =
      (uploadTargetSelect && uploadTargetSelect.value) ||
      state.uploadTargetFolderId ||
      state.folderId;
    var uploadedAny = false;

    for (var i = 0; i < state.uploadQueue.length; i++) {
      var item = state.uploadQueue[i];
      if (item.status !== 'ready') continue;

      item.status = 'uploading';
      item.message = 'Uploading…';
      renderUploadQueue();

      try {
        var base64Data = await readFileAsBase64(item.file);
        var res = await callAppsScript(state.scriptUrl, {
          action: 'upload',
          authHash: state.authHash,
          targetFolderId: targetFolderId,
          folderUrl: state.folderUrl,
          fileName: item.file.name,
          mimeType: item.file.type,
          base64Data: base64Data,
        });
        item.status = 'done';
        item.message = 'Uploaded ✓';
        if (res.file) {
          if (targetFolderId === state.folderId) {
            state.files.unshift(res.file);
          }
          uploadedAny = true;
        }
      } catch (err) {
        item.status = 'error';
        item.message = err && err.message ? err.message : 'Upload failed';
      }

      renderUploadQueue();
    }

    state.uploading = false;
    renderUploadQueue();

    if (uploadedAny) {
      if (targetFolderId === state.folderId) {
        state.cachedAt = writeCache(
          state.folderId,
          state.folderName,
          state.files,
          state.folders
        );
        state.fromCache = false;
        renderGallery();
      } else {
        clearFolderCache(targetFolderId);
      }
    }
  }

  // --- Auth & Session ---
  function showLoginScreen(errorMessage) {
    appView.hidden = true;
    loginView.hidden = false;
    loginScriptInput.value = state.scriptUrl || DEFAULT_SCRIPT_URL;
    loginFolderInput.value = state.folderUrl || DEFAULT_FOLDER_URL;
    loginPasswordInput.value = '';
    if (errorMessage) {
      loginErrorEl.textContent = errorMessage;
      loginErrorEl.hidden = false;
    } else {
      loginErrorEl.hidden = true;
    }
  }

  function showAppScreen() {
    loginView.hidden = true;
    appView.hidden = false;
    loadGallery(false);
  }

  function lockSession() {
    state.authHash = '';
    state.files = [];
    state.folders = [];
    state.folderTrail = [];
    state.uploadQueue = [];
    createdFoldersByParent.clear();
    thumbnailDataCache.clear();
    thumbnailPromiseCache.clear();
    thumbQueue = [];
    try {
      sessionStorage.removeItem(SESSION_AUTH_KEY);
    } catch (e) {}
    closeLightbox();
    if (folderModal && !folderModal.hidden) closeFolderModal();
    setUploadPanelOpen(false);
    showLoginScreen('');
  }

  // --- Event Wiring ---
  loginThemeBtn.addEventListener('click', toggleTheme);
  themeToggleBtn.addEventListener('click', toggleTheme);

  togglePasswordBtn.addEventListener('click', function () {
    var showing = loginPasswordInput.type === 'text';
    loginPasswordInput.type = showing ? 'password' : 'text';
    togglePasswordBtn.textContent = showing ? 'Show' : 'Hide';
  });

  loginForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    loginErrorEl.hidden = true;

    var scriptUrl = loginScriptInput.value.trim();
    var folderUrl = loginFolderInput.value.trim();
    var password = loginPasswordInput.value;
    var folderId = extractFolderId(folderUrl);

    if (!scriptUrl || scriptUrl.indexOf('https://script.google.com/') !== 0) {
      loginErrorEl.textContent =
        'Enter a valid Google Apps Script Web App URL (https://script.google.com/macros/s/.../exec).';
      loginErrorEl.hidden = false;
      return;
    }

    if (!folderId) {
      loginErrorEl.textContent =
        'Enter a valid Google Drive folder URL (or folder ID).';
      loginErrorEl.hidden = false;
      return;
    }

    if (!password) {
      loginErrorEl.textContent = 'Enter the access password.';
      loginErrorEl.hidden = false;
      return;
    }

    loginSubmitBtn.disabled = true;
    loginSubmitBtn.textContent = 'Verifying…';

    try {
      var digest = await hashPassword(password);
      if (digest !== EXPECTED_AUTH_HASH) {
        throw new Error('Incorrect access password.');
      }

      var verifyRes = await callAppsScript(scriptUrl, {
        action: 'verify',
        authHash: digest,
        folderUrl: folderUrl,
      });

      state.scriptUrl = scriptUrl;
      state.folderUrl = folderUrl;
      state.rootFolderId = verifyRes.folderId || folderId;
      state.rootFolderName = verifyRes.folderName || 'Drive Folder';
      state.folderId = state.rootFolderId;
      state.folderName = state.rootFolderName;
      state.folderTrail = [
        { id: state.rootFolderId, name: state.rootFolderName },
      ];
      state.uploadTargetFolderId = state.rootFolderId;
      state.authHash = digest;

      try {
        localStorage.setItem(STORAGE_SCRIPT_URL, scriptUrl);
        localStorage.setItem(STORAGE_FOLDER_URL, folderUrl);
        sessionStorage.setItem(SESSION_AUTH_KEY, digest);
      } catch (storageErr) {}

      showAppScreen();
    } catch (err) {
      loginErrorEl.textContent =
        err && err.message ? err.message : 'Authentication failed.';
      loginErrorEl.hidden = false;
    } finally {
      loginSubmitBtn.disabled = false;
      loginSubmitBtn.textContent = 'Unlock & Connect';
    }
  });

  toggleUploadBtn.addEventListener('click', function () {
    setUploadPanelOpen(uploadPanel.hidden);
  });

  closeUploadBtn.addEventListener('click', function () {
    setUploadPanelOpen(false);
  });

  dropzone.addEventListener('click', function () {
    fileInput.click();
  });

  dropzone.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });

  dropzone.addEventListener('dragover', function (e) {
    e.preventDefault();
    dropzone.classList.add('is-dragover');
  });

  dropzone.addEventListener('dragleave', function () {
    dropzone.classList.remove('is-dragover');
  });

  dropzone.addEventListener('drop', function (e) {
    e.preventDefault();
    dropzone.classList.remove('is-dragover');
    if (e.dataTransfer && e.dataTransfer.files) {
      addFilesToQueue(e.dataTransfer.files);
    }
  });

  fileInput.addEventListener('change', function () {
    if (fileInput.files) {
      addFilesToQueue(fileInput.files);
      fileInput.value = '';
    }
  });

  clearQueueBtn.addEventListener('click', function () {
    if (state.uploading) return;
    state.uploadQueue = [];
    renderUploadQueue();
  });

  startUploadBtn.addEventListener('click', processUploadQueue);

  refreshBtn.addEventListener('click', function () {
    loadGallery(true);
  });

  inlineRetryBtn.addEventListener('click', function () {
    loadGallery(true);
  });

  lockBtn.addEventListener('click', lockSession);

  // Settings Modal
  function closeSettings() {
    settingsModal.hidden = true;
    syncMobileBottomNav();
  }

  if (mobileBottomNav) {
    mobileBottomNav.addEventListener('click', function (e) {
      var btn = e.target.closest('.bottom-nav-btn');
      if (!btn) return;
      var target = btn.getAttribute('data-nav');
      if (target === 'gallery') {
        if (!settingsModal.hidden) closeSettings();
        if (!uploadPanel.hidden) setUploadPanelOpen(false);
        window.scrollTo({ top: 0, behavior: 'smooth' });
        syncMobileBottomNav();
      } else if (target === 'upload') {
        if (!settingsModal.hidden) closeSettings();
        setUploadPanelOpen(true);
        window.scrollTo({ top: 0, behavior: 'auto' });
      } else if (target === 'lock') {
        lockSession();
      }
    });
  }

  closeSettingsBtn.addEventListener('click', closeSettings);
  cancelSettingsBtn.addEventListener('click', closeSettings);
  settingsModal.addEventListener('click', function (e) {
    if (e.target === settingsModal) closeSettings();
  });

  settingsForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    settingsErrorEl.hidden = true;

    var scriptUrl = settingsScriptInput.value.trim();
    var folderUrl = settingsFolderInput.value.trim();
    var folderId = extractFolderId(folderUrl);

    if (!scriptUrl || !folderId) {
      settingsErrorEl.textContent =
        'Provide both a valid Apps Script Web App URL and Drive Folder URL.';
      settingsErrorEl.hidden = false;
      return;
    }

    saveSettingsBtn.disabled = true;
    saveSettingsBtn.textContent = 'Checking…';

    try {
      var res = await callAppsScript(scriptUrl, {
        action: 'verify',
        authHash: state.authHash,
        folderUrl: folderUrl,
      });

      state.scriptUrl = scriptUrl;
      state.folderUrl = folderUrl;
      state.folderId = res.folderId || folderId;
      state.folderName = res.folderName || '';
      state.files = [];

      try {
        localStorage.setItem(STORAGE_SCRIPT_URL, scriptUrl);
        localStorage.setItem(STORAGE_FOLDER_URL, folderUrl);
      } catch (err) {}

      closeSettings();
      loadGallery(true);
    } catch (err) {
      settingsErrorEl.textContent =
        err && err.message ? err.message : 'Unable to connect to folder.';
      settingsErrorEl.hidden = false;
    } finally {
      saveSettingsBtn.disabled = false;
      saveSettingsBtn.textContent = 'Save & Reload';
    }
  });

  // Filters & Sorting
  categoryTabsEl.addEventListener('click', function (e) {
    var btn = e.target.closest('.tab-btn');
    if (!btn) return;
    state.activeCategory = btn.getAttribute('data-category') || 'all';
    syncCategoryButtons();
    renderGallery();
  });

  searchInput.addEventListener('input', function () {
    state.searchQuery = searchInput.value;
    clearSearchBtn.hidden = !state.searchQuery;
    renderGallery();
  });

  clearSearchBtn.addEventListener('click', function () {
    state.searchQuery = '';
    searchInput.value = '';
    clearSearchBtn.hidden = true;
    renderGallery();
  });

  sortSelect.addEventListener('change', function () {
    state.sortBy = sortSelect.value;
    renderGallery();
  });

  // Lightbox Events
  async function downloadActiveFile() {
    var visible = getFilteredSortedFiles();
    var file = visible[state.selectedIndex];
    if (!file) return;

    modalDownloadBtn.disabled = true;
    modalDownloadBtn.textContent = 'Downloading…';

    try {
      if (!file.size || file.size <= 10 * 1024 * 1024) {
        var res = await callAppsScript(state.scriptUrl, {
          action: 'getMediaData',
          authHash: state.authHash,
          fileId: file.id,
          preferThumbnail: false,
        });
        if (
          saveBase64ViaAndroidBridge(
            file.name || 'download',
            res.mimeType || file.mimeType || 'application/octet-stream',
            res.base64Data
          )
        ) {
          return;
        }
        var binary = atob(res.base64Data);
        var bytes = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
        var blob = new Blob([bytes], {
          type: res.mimeType || file.mimeType || 'application/octet-stream',
        });
        var objectUrl = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = objectUrl;
        a.download = file.name || 'download';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () {
          URL.revokeObjectURL(objectUrl);
        }, 1000);
        return;
      }
      throw new Error('FILE_TOO_LARGE');
    } catch (err) {
      var fallbackUrl =
        file.webContentLink ||
        'https://drive.google.com/uc?export=download&id=' +
          encodeURIComponent(file.id);
      var link = document.createElement('a');
      link.href = fallbackUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.download = file.name || 'download';
      document.body.appendChild(link);
      link.click();
      link.remove();
    } finally {
      modalDownloadBtn.disabled = false;
      modalDownloadBtn.textContent = '↓ Download';
    }
  }

  modalDownloadBtn.addEventListener('click', downloadActiveFile);
  modalCloseBtn.addEventListener('click', closeLightbox);
  lightboxModal.addEventListener('click', function (e) {
    if (e.target === lightboxModal) closeLightbox();
  });
  modalPrevBtn.addEventListener('click', function () {
    var visible = getFilteredSortedFiles();
    if (visible.length <= 1) return;
    state.selectedIndex = (state.selectedIndex - 1 + visible.length) % visible.length;
    renderLightboxContent();
  });
  modalNextBtn.addEventListener('click', function () {
    var visible = getFilteredSortedFiles();
    if (visible.length <= 1) return;
    state.selectedIndex = (state.selectedIndex + 1) % visible.length;
    renderLightboxContent();
  });

  // Folder Create & Rename Modal
  var folderModalState = {
    mode: 'create',
    target: null,
    fromUpload: false,
  };

  function openFolderModal(mode, target, fromUpload) {
    folderModalState.mode = mode;
    folderModalState.target = target || null;
    folderModalState.fromUpload = Boolean(fromUpload);
    folderModalErrorEl.hidden = true;

    if (mode === 'rename' && target) {
      folderModalTitleEl.textContent = 'Rename Folder';
      folderNameInput.value = target.name || '';
      folderModalSubmitBtn.textContent = 'Save Name';
    } else {
      folderModalTitleEl.textContent = 'Create New Folder';
      folderNameInput.value = '';
      folderModalSubmitBtn.textContent = 'Create Folder';
    }

    folderModal.hidden = false;
    setTimeout(function () {
      folderNameInput.focus();
      folderNameInput.select();
    }, 30);
  }

  function closeFolderModal() {
    folderModal.hidden = true;
    folderModalErrorEl.hidden = true;
  }

  if (newFolderBtn) {
    newFolderBtn.addEventListener('click', function () {
      openFolderModal('create', null, false);
    });
  }

  if (uploadNewFolderBtn) {
    uploadNewFolderBtn.addEventListener('click', function () {
      openFolderModal('create', null, true);
    });
  }

  if (downloadFolderBtn) {
    downloadFolderBtn.addEventListener('click', function () {
      downloadFolderAsZip(
        state.folderId,
        state.folderName || 'Drive-Folder',
        downloadFolderBtn,
        '↓ Download Zip'
      );
    });
  }

  if (uploadTargetSelect) {
    uploadTargetSelect.addEventListener('change', function () {
      state.uploadTargetFolderId = uploadTargetSelect.value;
    });
  }

  if (closeFolderModalBtn) {
    closeFolderModalBtn.addEventListener('click', closeFolderModal);
  }
  if (cancelFolderModalBtn) {
    cancelFolderModalBtn.addEventListener('click', closeFolderModal);
  }
  if (folderModal) {
    folderModal.addEventListener('click', function (e) {
      if (e.target === folderModal) closeFolderModal();
    });
  }

  if (folderModalForm) {
    folderModalForm.addEventListener('submit', async function (e) {
      e.preventDefault();
      folderModalErrorEl.hidden = true;

      var name = folderNameInput.value.trim();
      if (!name) {
        folderModalErrorEl.textContent = 'Please enter a folder name.';
        folderModalErrorEl.hidden = false;
        return;
      }

      folderModalSubmitBtn.disabled = true;
      folderModalSubmitBtn.textContent =
        folderModalState.mode === 'rename' ? 'Saving…' : 'Creating…';

      try {
        if (folderModalState.mode === 'rename' && folderModalState.target) {
          var renameRes = await callAppsScript(state.scriptUrl, {
            action: 'renameFolder',
            authHash: state.authHash,
            targetFolderId: folderModalState.target.id,
            name: name,
          });
          var updated = renameRes.folder || {
            id: folderModalState.target.id,
            name: name,
          };

          if (updated.id === state.folderId) {
            state.folderName = updated.name;
            if (state.folderTrail.length) {
              state.folderTrail[state.folderTrail.length - 1].name = updated.name;
            }
          }
          if (updated.id === state.rootFolderId) {
            state.rootFolderName = updated.name;
          }
          state.folders.forEach(function (f) {
            if (f.id === updated.id) f.name = updated.name;
          });
          createdFoldersByParent.forEach(function (list) {
            list.forEach(function (f) {
              if (f.id === updated.id) f.name = updated.name;
            });
          });
          state.folders.sort(function (a, b) {
            return String(a.name).localeCompare(String(b.name), undefined, {
              numeric: true,
            });
          });
          state.folderTrail.forEach(function (c) {
            if (c.id === updated.id) c.name = updated.name;
          });

          clearFolderCache(updated.id);
          state.cachedAt = writeCache(
            state.folderId,
            state.folderName,
            state.files,
            state.folders
          );
          closeFolderModal();
          renderGallery();
        } else {
          var createRes = await callAppsScript(state.scriptUrl, {
            action: 'createFolder',
            authHash: state.authHash,
            parentFolderId: state.folderId,
            name: name,
          });
          if (createRes.folder) {
            var createdList = createdFoldersByParent.get(state.folderId) || [];
            createdList.push(createRes.folder);
            createdFoldersByParent.set(state.folderId, createdList);
            state.folders.push(createRes.folder);
            state.folders = mergeFolders(state.folders, state.folderId);
            if (folderModalState.fromUpload) {
              state.uploadTargetFolderId = createRes.folder.id;
            }
            state.cachedAt = writeCache(
              state.folderId,
              state.folderName,
              state.files,
              state.folders
            );
          }
          closeFolderModal();
          renderGallery();
        }
      } catch (err) {
        folderModalErrorEl.textContent =
          err && err.message ? err.message : 'Folder operation failed.';
        folderModalErrorEl.hidden = false;
      } finally {
        folderModalSubmitBtn.disabled = false;
        folderModalSubmitBtn.textContent =
          folderModalState.mode === 'rename' ? 'Save Name' : 'Create Folder';
      }
    });
  }

  window.addEventListener('keydown', function (e) {
    if (!lightboxModal.hidden) {
      if (e.key === 'Escape') closeLightbox();
      else if (e.key === 'ArrowLeft') modalPrevBtn.click();
      else if (e.key === 'ArrowRight') modalNextBtn.click();
    } else if (folderModal && !folderModal.hidden && e.key === 'Escape') {
      closeFolderModal();
    } else if (!settingsModal.hidden && e.key === 'Escape') {
      closeSettings();
    }
  });

  // --- Bootstrap ---
  (function init() {
    if (window.AndroidVault) {
      var headerApk = document.getElementById('header-apk-link');
      var loginApk = document.getElementById('login-apk-banner');
      if (headerApk) headerApk.hidden = true;
      if (loginApk) loginApk.hidden = true;
    }

    try {
      var savedScriptUrl = localStorage.getItem(STORAGE_SCRIPT_URL) || '';
      if (
        !savedScriptUrl ||
        LEGACY_DEFAULT_SCRIPT_URLS.indexOf(savedScriptUrl) !== -1
      ) {
        savedScriptUrl = DEFAULT_SCRIPT_URL;
        localStorage.setItem(STORAGE_SCRIPT_URL, DEFAULT_SCRIPT_URL);
      }
      state.scriptUrl = savedScriptUrl;
      state.folderUrl = localStorage.getItem(STORAGE_FOLDER_URL) || DEFAULT_FOLDER_URL;
      state.authHash = sessionStorage.getItem(SESSION_AUTH_KEY) || '';
    } catch (e) {}

    state.rootFolderId = extractFolderId(state.folderUrl);
    state.folderId = state.rootFolderId;
    state.uploadTargetFolderId = state.rootFolderId;

    if (
      state.authHash === EXPECTED_AUTH_HASH &&
      state.scriptUrl &&
      state.folderId
    ) {
      showAppScreen();
    } else {
      showLoginScreen('');
    }
  })();
})();
