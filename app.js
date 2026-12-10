/* =============================================================================
   Doki Doki Web Launcher - app.js
   -----------------------------------------------------------------------------
   Sections:
     1.  Curated mod catalog (data + DOM rendering)
     2.  URL query parameter (?mod=mod-id) deep-linking
     3.  Local mod upload (drag & drop + file picker -> Blob URL)
     3b. game.zip URL resolution helpers (.zip passthrough, .rpa -> wrap)
     4.  Ren'Py Web runtime bootstrap (intercept Module / gameZipURL)
     5.  Loading overlay + progress bar (hooks into Module.setStatus)
     6.  View switching (catalog <-> game)
     7.  Fullscreen toggle
     8.  IndexedDB save manager:
            - exportSavesForActiveMod()  -> .zip / .json download
            - importSavesFromBackup()    <- .zip / .json upload
     9.  Toast notifications
    10.  Boot

   SUPPORTED MOD FORMATS
   ---------------------
     .zip  Used as-is. Must be a proper Ren'Py game.zip (a zip whose top
           level contains a game/ folder with at least one .rpyc / .rpy).
     .rpa  Ren'Py Archive. Auto-wrapped client-side into a synthetic
           game.zip containing game/<filename>.rpa. Ren'Py scans every
           .rpa in game/ at startup and loads any scripts inside, so a
           standalone .rpa that bundles its own .rpyc scripts boots fine.
           Wrapping uses JSZip (loaded from CDN); no server round-trip.

   ASSUMPTIONS ABOUT THE REN'PY 8 WEB BUILD
   ----------------------------------------
   The standard Ren'Py 8 web build ships these files in a single folder:

       renpy-pre.js   - tiny prelude that defines the Emscripten Module config
       renpy.js       - main Emscripten glue (created by emscripten)
       renpy.wasm     - compiled Ren'Py runtime
       renpy.data     - preloaded filesystem data (game/ template, libs)
       game.zip       - the visual novel itself (we OVERRIDE this URL)

   The web build expects `Module.gameZipURL` (string) to point at the
   game.zip to load. We set this BEFORE renpy.js runs.

   Saves are persisted by Emscripten's IDBFS into an IndexedDB database.
   The conventional layout for Ren'Py Web is:

       Database name  : "/home/web_user"
       Object store   : "FILE_DATA"
       Key pattern    : "/home/web_user/.renpy/saves/<slot>"
       Value shape    : { timestamp: Number, contents: Uint8Array }

   We read & write those records directly. On the next Ren'Py boot the
   runtime calls IDBFS.syncfs(true) and picks up our writes.
   ========================================================================== */

(function () {
  'use strict';

  /* =========================================================================
     0. Constants & state
     ====================================================================== */

  /** Path to the Ren'Py web runtime folder (relative to index.html). */
  const RUNTIME_DIR = 'runtime';

  /** IndexedDB layout used by Emscripten IDBFS for Ren'Py Web saves. */
  const IDB_CONFIG = {
    db: '/home/web_user',     // Ren'Py Web convention
    store: 'FILE_DATA',       // Emscripten IDBFS convention
    savePrefix: '/home/web_user/.renpy/saves'  // Ren'Py save dir inside FS
  };

  /** Application state. */
  const state = {
    /** The mod currently being played (catalog object or synthesized one). */
    activeMod: null,
    /** The resolved game.zip URL the runtime will load (http(s) or blob:). */
    gameZipURL: null,
    /** True once renpy.js has been injected and started running. */
    runtimeStarted: false,
    /** The Emscripten Module object once it exists. */
    Module: null
  };

  /* =========================================================================
     1. Curated mod catalog
     ------------------------------------------------------------------------
     Replace these entries (or load them from /catalog.json at runtime) with
     your own hosted mods. Each `url` must point to a valid Ren'Py game.zip
     (a zip whose top level contains game/, archive files, or options.rpy).
     The `id` is used by ?mod=<id> deep links.
     ====================================================================== */

  const MOD_CATALOG = [
    {
      id: 'example-firstrun',
      title: 'Example: First Launch',
      author: 'Demo Author',
      description: 'A placeholder curated mod entry shipped as a Ren\u2019Py game.zip. Replace this URL with your own hosted game.zip.',
      url: 'runtime/example-game.zip',
      thumb: ''  // empty -> gradient placeholder
    },
    {
      id: 'example-spook',
      title: 'Example: Spooky Route',
      author: 'Demo Author',
      description: 'Another placeholder game.zip. Curated mods load instantly because they are already online.',
      url: 'runtime/example-spooky.zip',
      thumb: ''
    },
    {
      id: 'example-rpa',
      title: 'Example: .rpa Archive Mod',
      author: 'Demo Author',
      description: 'A placeholder mod shipped as a .rpa archive. The launcher fetches it and auto-wraps it into a game.zip (game/<file>.rpa) entirely in your browser before booting Ren\u2019Py.',
      url: 'runtime/example-mod.rpa',
      thumb: ''
    }
  ];

  /**
   * Render the catalog grid into #mod-grid.
   * @returns {void}
   */
  function renderCatalog() {
    const grid = document.getElementById('mod-grid');
    if (!grid) return;
    grid.innerHTML = '';

    MOD_CATALOG.forEach((mod) => {
      const card = document.createElement('article');
      card.className = 'mod-card';
      card.tabIndex = 0;
      card.setAttribute('role', 'button');
      card.setAttribute('aria-label', `Play ${mod.title} by ${mod.author}`);

      // Thumbnail (image or gradient placeholder)
      const thumb = document.createElement('div');
      if (mod.thumb) {
        const img = document.createElement('img');
        img.className = 'mod-card__thumb';
        img.src = mod.thumb;
        img.alt = '';
        img.loading = 'lazy';
        // Fall back to placeholder if the thumbnail fails to load.
        img.addEventListener('error', () => {
          thumb.classList.add('mod-card__thumb', 'mod-card__thumb--placeholder');
          thumb.textContent = '\u{1F4D6}';
          img.remove();
        });
        thumb.appendChild(img);
      } else {
        thumb.className = 'mod-card__thumb mod-card__thumb--placeholder';
        thumb.textContent = '\u{1F4D6}';
      }
      card.appendChild(thumb);

      // Body
      const body = document.createElement('div');
      body.className = 'mod-card__body';

      const title = document.createElement('h3');
      title.className = 'mod-card__title';
      title.textContent = mod.title;
      body.appendChild(title);

      const author = document.createElement('p');
      author.className = 'mod-card__author';
      author.textContent = `by ${mod.author}`;
      body.appendChild(author);

      const desc = document.createElement('p');
      desc.className = 'mod-card__desc';
      desc.textContent = mod.description;
      body.appendChild(desc);

      const cta = document.createElement('div');
      cta.className = 'mod-card__cta';
      cta.textContent = 'Play';
      body.appendChild(cta);

      card.appendChild(body);

      // Click + keyboard activation
      card.addEventListener('click', () => launchMod(mod));
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          launchMod(mod);
        }
      });

      grid.appendChild(card);
    });
  }

  /* =========================================================================
     2. URL deep-linking (?mod=mod-id)
     ====================================================================== */

  /**
   * Read `?mod=...` from the URL and auto-launch the matching catalog entry.
   * @returns {void}
   */
  function maybeAutoLaunchFromQuery() {
    const params = new URLSearchParams(window.location.search);
    const modId = params.get('mod');
    if (!modId) return;

    const match = MOD_CATALOG.find((m) => m.id === modId);
    if (match) {
      toast(`Loading "${match.title}" from link…`, 'info');
      launchMod(match);
    } else {
      toast(`No curated mod with id "${modId}" was found.`, 'err');
    }
  }

  /* =========================================================================
     3. Local mod upload (drag & drop / file picker -> Blob URL)
     ------------------------------------------------------------------------
     Accepted formats:
       .zip  -> used as-is (assumed to already be a proper Ren'Py game.zip,
                i.e. a zip whose top level contains a game/ folder).
       .rpa  -> auto-wrapped into a synthetic game.zip whose structure is
                game/<filename>.rpa. Ren'Py scans every .rpa in game/ at
                startup, so scripts and assets inside the archive are picked
                up automatically. The wrapping happens entirely client-side
                with JSZip; the .rpa never leaves the browser.
     ====================================================================== */

  /**
   * Wire up the upload dropzone and the hidden file input.
   * @returns {void}
   */
  function initUploadDropzone() {
    const dropzone  = document.getElementById('upload-dropzone');
    const fileInput = document.getElementById('file-input');
    const browseBtn = document.getElementById('browse-btn');
    if (!dropzone || !fileInput || !browseBtn) return;

    // Click anywhere on the dropzone (or the "browse" link) opens the picker
    dropzone.addEventListener('click', (e) => {
      // Avoid double-trigger from the inner <button>
      if (e.target === browseBtn) return;
      fileInput.click();
    });
    browseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      fileInput.click();
    });

    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files[0]) {
        handleUploadedFile(fileInput.files[0]);
      }
      fileInput.value = ''; // allow re-selecting the same file later
    });

    // Drag & drop
    ['dragenter', 'dragover'].forEach((evt) =>
      dropzone.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropzone.classList.add('is-dragover');
      })
    );
    ['dragleave', 'dragend'].forEach((evt) =>
      dropzone.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropzone.classList.remove('is-dragover');
      })
    );
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropzone.classList.remove('is-dragover');
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) handleUploadedFile(file);
    });

    // Allow dropping anywhere on the page (drops outside the dropzone still work)
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop',     (e) => e.preventDefault());
  }

  /**
   * Validate and launch a user-selected local .zip or .rpa file.
   * @param {File} file
   * @returns {void}
   */
  function handleUploadedFile(file) {
    // Basic validation - check extension. We accept .zip and .rpa.
    // MIME checks are unreliable for .rpa (browsers report "" or
    // "application/octet-stream"), so we trust the extension.
    const isZip = /\.zip$/i.test(file.name);
    const isRpa = /\.rpa$/i.test(file.name);
    if (!isZip && !isRpa) {
      toast(`"${file.name}" isn't a .zip or .rpa. A Ren'Py mod ships as a game.zip or a .rpa archive.`, 'err');
      return;
    }

    // Revoke any previous blob URL to free memory
    if (state.gameZipURL && state.gameZipURL.startsWith('blob:')) {
      URL.revokeObjectURL(state.gameZipURL);
      state.gameZipURL = null;
    }

    const baseTitle = file.name.replace(/\.(zip|rpa)$/i, '');
    const fmtLabel = isRpa ? '.rpa archive (auto-wrapped into game.zip)' : '.zip';

    // Synthesize the mod descriptor up front so the UI can show it even
    // during the (fast) wrapping step.
    state.activeMod = {
      id: 'local-' + Date.now(),
      title: baseTitle,
      author: 'Local upload',
      description: `Loaded from your device as ${fmtLabel}. The file never leaves your browser.`,
      url: '',           // filled in below once the URL is resolved
      thumb: '',
      _local: true,
      _format: isRpa ? 'rpa' : 'zip'
    };

    toast(`Preparing "${file.name}" (${formatBytes(file.size)})…`, 'info');

    // Resolve the final game.zip URL (.zip -> direct blob; .rpa -> wrapped blob)
    prepareGameZipFromFile(file)
      .then((gameZipURL) => {
        state.gameZipURL = gameZipURL;
        state.activeMod.url = gameZipURL;
        toast(`Loaded "${file.name}". Booting…`, 'info');
        bootRenpyRuntime(state.activeMod);
      })
      .catch((err) => {
        console.error(err);
        toast(`Failed to prepare "${file.name}": ${err.message}`, 'err');
        state.activeMod = null;
      });
  }

  /* --------------------------------------------------------------------------
     3b. game.zip URL resolution helpers (shared by upload + curated catalog)
     -------------------------------------------------------------------------- */

  /**
   * Given a user-selected File, return the final game.zip URL the runtime
   * should load.
   *   - .zip  -> Blob URL of the file itself
   *   - .rpa  -> Blob URL of a freshly-built game.zip containing game/<name>.rpa
   * @param {File} file
   * @returns {Promise<string>} blob: URL
   */
  async function prepareGameZipFromFile(file) {
    if (/\.rpa$/i.test(file.name)) {
      return wrapRpaBlobAsGameZip(file, file.name);
    }
    // .zip (and any other accepted type) is used as-is
    return URL.createObjectURL(file);
  }

  /**
   * Given a catalog mod descriptor, resolve the final game.zip URL.
   *   - url ends in .rpa  -> fetch it, wrap it, return a blob: URL
   *   - url ends in .zip  -> return url unchanged
   *   - otherwise         -> return url unchanged (let the runtime decide)
   * Curated .rpa URLs require CORS to be enabled on the hosting server.
   * @param {object} mod
   * @returns {Promise<string>}
   */
  async function prepareGameZipFromMod(mod) {
    if (/\.rpa(\?|$)/i.test(mod.url)) {
      return wrapRpaFromURL(mod.url, mod.title);
    }
    return mod.url;
  }

  /**
   * Fetch a remote .rpa and wrap it into a game.zip blob URL.
   * @param {string} rpaUrl
   * @param {string} modTitle  (used for the fallback filename)
   * @returns {Promise<string>} blob: URL
   */
  async function wrapRpaFromURL(rpaUrl, modTitle) {
    if (!window.JSZip) {
      throw new Error('JSZip is required to load .rpa files. Please reload the page.');
    }
    const resp = await fetch(rpaUrl, { mode: 'cors' });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} ${resp.statusText} fetching .rpa`);
    }
    const rpaBlob = await resp.blob();
    // Derive a clean filename from the URL, falling back to the mod title
    let rpaName = rpaUrl.split('/').pop().split('?')[0];
    if (!/\.rpa$/i.test(rpaName)) {
      rpaName = (modTitle || 'mod').replace(/[^a-z0-9_-]+/gi, '_') + '.rpa';
    }
    return wrapRpaBlobAsGameZip(rpaBlob, rpaName);
  }

  /**
   * Wrap a Blob/File .rpa into a synthetic game.zip containing
   * `game/<rpaFilename>.rpa`, then return a blob: URL for that zip.
   * @param {Blob|File} rpaBlob
   * @param {string} rpaFilename
   * @returns {Promise<string>} blob: URL
   */
  async function wrapRpaBlobAsGameZip(rpaBlob, rpaFilename) {
    if (!window.JSZip) {
      throw new Error('JSZip is required to load .rpa files. Please reload the page (check your network connection to the CDN).');
    }
    const zip = new JSZip();
    // Ren'Py expects every mod file to live under game/. A .rpa dropped
    // into game/ is automatically scanned at startup; any .rpyc / .rpy
    // scripts inside the archive are picked up and loaded.
    zip.folder('game').file(rpaFilename, rpaBlob);
    const gameZipBlob = await zip.generateAsync({
      type: 'blob',
      compression: 'STORE'   // .rpa is already compressed; no point re-deflating
    });
    return URL.createObjectURL(gameZipBlob);
  }

  /* =========================================================================
     4. Ren'Py Web runtime bootstrap
     ------------------------------------------------------------------------
     The trick: we MUST set Module.gameZipURL before renpy.js executes. To do
     that we (a) define window.Module ourselves, (b) load renpy-pre.js (which
     augments our Module), then (c) load renpy.js. Ren'Py's prelude will see
     our gameZipURL and use it instead of the default ./game.zip.
     ====================================================================== */

  /**
   * Launch a mod: resolve its final game.zip URL (wrapping .rpa if needed),
   * set state, and boot the runtime (or reload if already up).
   * @param {object} mod
   * @returns {Promise<void>}
   */
  async function launchMod(mod) {
    if (!mod || !mod.url) {
      toast('This mod has no game.zip URL configured.', 'err');
      return;
    }

    // Resolve the final game.zip URL. For .zip this is a passthrough;
    // for .rpa we fetch + wrap client-side. This may throw on network/CORS
    // errors, so we surface a toast and bail.
    let resolvedURL;
    try {
      if (/\.rpa(\?|$)/i.test(mod.url)) {
        toast(`Fetching & wrapping "${mod.title}" (.rpa)…`, 'info');
      }
      resolvedURL = await prepareGameZipFromMod(mod);
    } catch (err) {
      console.error(err);
      toast(`Failed to prepare mod: ${err.message}`, 'err');
      return;
    }

    state.activeMod  = mod;
    state.gameZipURL = resolvedURL;

    // If Ren'Py is already running, the cleanest way to swap mods is a full
    // page reload (the Emscripten runtime can't be cleanly torn down). We
    // persist the chosen mod so it re-launches automatically after reload.
    // NOTE: a blob: URL from this page is invalid after reload, so local
    // uploads (both .zip and .rpa) cannot survive a reload - only
    // http(s) catalog URLs can. The boot() resume logic filters accordingly.
    if (state.runtimeStarted) {
      try {
        sessionStorage.setItem('ddlc-web-launcher:pending', JSON.stringify({
          modId:      mod.id || null,
          gameZipURL: mod.url,  // store original URL; re-wrap on resume
          title:      mod.title,
          author:     mod.author,
          _local:     !!mod._local
        }));
      } catch (_) { /* sessionStorage may be unavailable in some sandboxes */ }
      window.location.href = window.location.pathname;
      return;
    }

    bootRenpyRuntime(mod);
  }

  /**
   * Boot the Ren'Py web runtime for the active mod.
   * @param {object} mod
   * @returns {void}
   */
  function bootRenpyRuntime(mod) {
    showLoadingOverlay(`Loading "${mod.title}"…`);

    // Switch to the game view so the canvas is in the DOM
    switchToGameView(mod);

    // Configure the Emscripten Module BEFORE renpy-pre.js / renpy.js load.
    // Ren'Py's prelude reads Module.gameZipURL (and a few other fields).
    state.Module = window.Module = window.Module || {};
    state.Module.gameZipURL = state.gameZipURL;

    // Point Emscripten at our canvas
    state.Module.canvas = document.getElementById('canvas');

    // Progress hook (Emscripten calls Module.setStatus with status text)
    state.Module.setStatus = handleRuntimeStatus;
    state.Module.print     = (t) => console.log('[renpy]', t);
    state.Module.printErr  = (t) => console.warn('[renpy]', t);

    // Some Ren'Py builds look for Module.locateFile to resolve renpy.wasm /
    // renpy.data paths. Make sure they resolve under /runtime/.
    state.Module.locateFile = function (path) {
      if (/^https?:\/\//.test(path) || path.startsWith('blob:')) return path;
      return RUNTIME_DIR + '/' + path.replace(/^\.?\//, '');
    };

    // Hide the loading overlay once the runtime has fully started.
    // Emscripten calls Module.onRuntimeInitialized when wasm is ready; some
    // Ren'Py builds call Module.setStatus('Running...') instead. We handle
    // both.
    state.Module.onRuntimeInitialized = function () {
      hideLoadingOverlay();
      toast(`"${mod.title}" is ready. Enjoy!`, 'ok');
    };

    // Inject renpy-pre.js, then renpy.js, in order.
    injectScript(RUNTIME_DIR + '/renpy-pre.js', function () {
      // renpy-pre.js may have replaced window.Module; re-apply our overrides
      // so the gameZipURL survives.
      const afterPre = window.Module || {};
      afterPre.gameZipURL = state.gameZipURL;
      afterPre.canvas     = state.Module.canvas;
      afterPre.setStatus  = state.Module.setStatus;
      afterPre.locateFile = state.Module.locateFile;
      afterPre.onRuntimeInitialized = state.Module.onRuntimeInitialized;
      afterPre.print      = state.Module.print;
      afterPre.printErr   = state.Module.printErr;
      state.Module = window.Module = afterPre;

      injectScript(RUNTIME_DIR + '/renpy.js', function () {
        state.runtimeStarted = true;
        // Some Ren'Py builds don't call onRuntimeInitialized; the status hook
        // will hide the overlay when it sees "Running...".
      }, function () {
        toast('Failed to load renpy.js. Make sure the Ren\'Py 8 web build is in /runtime/.', 'err');
        hideLoadingOverlay();
      });
    }, function () {
      toast('Failed to load renpy-pre.js. Make sure the Ren\'Py 8 web build is in /runtime/.', 'err');
      hideLoadingOverlay();
    });
  }

  /**
   * Inject a <script src=...> tag and call onDone / onErr.
   * @param {string} src
   * @param {function} [onDone]
   * @param {function} [onErr]
   * @returns {void}
   */
  function injectScript(src, onDone, onErr) {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload  = onDone || function () {};
    s.onerror = function () {
      (onErr || function () {}).call(s);
    };
    document.body.appendChild(s);
  }

  /* =========================================================================
     5. Loading overlay + progress bar
     ====================================================================== */

  /**
   * Emscripten calls Module.setStatus(text). The text looks like one of:
   *   "Downloading..."                          -> indeterminate
   *   "Downloading... (1234 / 5678)"            -> 21%
   *   "Running..."                              -> done
   * We also accept "All downloads complete." as a done signal.
   * @param {string} text
   * @returns {void}
   */
  function handleRuntimeStatus(text) {
    if (!text) return;

    const status = document.getElementById('loading-status');
    if (status) status.textContent = text;

    // Try to parse a "x / y" progress fraction
    const m = text.match(/(\d+)\s*\/\s*(\d+)/);
    let pct = null;
    if (m) {
      pct = Math.min(100, Math.max(0, (parseInt(m[1], 10) / parseInt(m[2], 10)) * 100));
    } else if (/running/i.test(text) || /all downloads complete/i.test(text)) {
      pct = 100;
      // Give the bar a beat to fill, then hide the overlay
      setTimeout(hideLoadingOverlay, 350);
    }

    if (pct !== null) {
      const fill = document.getElementById('loading-bar-fill');
      if (fill) fill.style.width = pct.toFixed(1) + '%';
    }
  }

  /**
   * Show the loading overlay with a custom title.
   * @param {string} title
   * @returns {void}
   */
  function showLoadingOverlay(title) {
    const overlay = document.getElementById('loading-overlay');
    const titleEl = document.getElementById('loading-title');
    const fill    = document.getElementById('loading-bar-fill');
    const status  = document.getElementById('loading-status');
    if (titleEl) titleEl.textContent = title || 'Loading…';
    if (fill)    fill.style.width = '0%';
    if (status)  status.textContent = 'Initializing';
    if (overlay) overlay.setAttribute('aria-hidden', 'false');
  }

  /**
   * Hide the loading overlay.
   * @returns {void}
   */
  function hideLoadingOverlay() {
    const overlay = document.getElementById('loading-overlay');
    if (overlay) overlay.setAttribute('aria-hidden', 'true');
  }

  /* =========================================================================
     6. View switching (catalog <-> game)
     ====================================================================== */

  /**
   * Show the catalog grid, hide the canvas.
   * @returns {void}
   */
  function switchToCatalogView() {
    document.getElementById('catalog-view')?.classList.remove('is-hidden');
    document.getElementById('game-view')?.classList.add('is-hidden');
    const name = document.getElementById('active-mod-name');
    if (name) name.textContent = '';
  }

  /**
   * Show the canvas, hide the catalog. Update the active mod label.
   * @param {object} mod
   * @returns {void}
   */
  function switchToGameView(mod) {
    document.getElementById('catalog-view')?.classList.add('is-hidden');
    document.getElementById('game-view')?.classList.remove('is-hidden');
    const name = document.getElementById('active-mod-name');
    if (name) name.textContent = mod ? `${mod.title} — ${mod.author}` : '';
  }

  /* =========================================================================
     7. Fullscreen toggle
     ====================================================================== */

  /**
   * Toggle browser fullscreen on the game view (or the document).
   * @returns {void}
   */
  function toggleFullscreen() {
    const el = document.getElementById('game-view') || document.documentElement;
    const isFs = document.fullscreenElement || document.webkitFullscreenElement;
    if (!isFs) {
      (el.requestFullscreen || el.webkitRequestFullscreen || function () {})
        .call(el);
    } else {
      (document.exitFullscreen || document.webkitExitFullscreen || function () {})
        .call(document);
    }
  }

  /* =========================================================================
     8. IndexedDB save manager (export + import)
     ------------------------------------------------------------------------
     We open the IDBFS database Ren'Py uses, scan FILE_DATA for keys under
     the save prefix, and bundle them as a .zip (preferred) or .json fallback.

     Exported backup format (JSON inside the zip, or a standalone .json):
       {
         "format": "ddlc-web-launcher/saves/v1",
         "exportedAt": "<ISO timestamp>",
         "mod": { "title": "...", "id": "..." },
         "files": [
           { "path": "/home/web_user/.renpy/saves/1-1.save",
             "contents": "<base64>" },
           ...
         ]
       }
     ====================================================================== */

  /**
   * Open the Ren'Py save IndexedDB and return the FILE_DATA store (readwrite).
   * @param {"readonly"|"readwrite"} [mode="readonly"]
   * @returns {Promise<IDBObjectStore>}
   */
  function openRenpySaveStore(mode) {
    mode = mode || 'readonly';
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        reject(new Error('IndexedDB is not available in this browser.'));
        return;
      }
      const req = indexedDB.open(IDB_CONFIG.db);
      req.onerror = () => reject(new Error('Cannot open Ren\'Py save database.'));
      req.onupgradeneeded = (e) => {
        // If the DB doesn't exist yet (fresh launch), create the store so we
        // can write imported saves into it before Ren'Py ever boots.
        const db = e.target.result;
        if (!db.objectStoreNames.contains(IDB_CONFIG.store)) {
          db.createObjectStore(IDB_CONFIG.store);
        }
      };
      req.onsuccess = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(IDB_CONFIG.store)) {
          // The DB exists but is missing our store (very rare). Reopen with
          // version bump so onupgradeneeded fires.
          const v = (db.version || 1) + 1;
          db.close();
          const req2 = indexedDB.open(IDB_CONFIG.db, v);
          req2.onupgradeneeded = (ev) => {
            const db2 = ev.target.result;
            if (!db2.objectStoreNames.contains(IDB_CONFIG.store)) {
              db2.createObjectStore(IDB_CONFIG.store);
            }
          };
          req2.onsuccess = (ev) => {
            const db2 = ev.target.result;
            resolve(db2.transaction(IDB_CONFIG.store, mode).objectStore(IDB_CONFIG.store));
          };
          req2.onerror = () => reject(new Error('Cannot upgrade Ren\'Py save database.'));
          return;
        }
        resolve(db.transaction(IDB_CONFIG.store, mode).objectStore(IDB_CONFIG.store));
      };
    });
  }

  /**
   * Read all save records (key under IDB_CONFIG.savePrefix).
   * @returns {Promise<Array<{path:string, contents:Uint8Array, timestamp:number}>>}
   */
  async function readAllSaves() {
    const store = await openRenpySaveStore('readonly');
    return new Promise((resolve, reject) => {
      const range = IDBKeyRange.bound(
        IDB_CONFIG.savePrefix,
        IDB_CONFIG.savePrefix + '\uffff'
      );
      const req = store.getAll(range);
      const keysReq = store.getAllKeys(range);
      let values = null, keys = null;
      const finish = () => {
        if (values === null || keys === null) return;
        if (!Array.isArray(values) || !Array.isArray(keys) || values.length !== keys.length) {
          // Some browsers don't support getAll on key ranges well; fall back
          // to a cursor walk.
          cursorCollect(store, range).then(resolve, reject);
          return;
        }
        const out = [];
        for (let i = 0; i < keys.length; i++) {
          const rec = values[i];
          const path = typeof keys[i] === 'string' ? keys[i] : (keys[i] && keys[i].toString ? keys[i].toString() : String(keys[i]));
          const contents = rec instanceof Uint8Array ? rec
                         : (rec && rec.contents instanceof Uint8Array ? rec.contents
                         : (rec && rec.contents ? new Uint8Array(rec.contents) : new Uint8Array()));
          const timestamp = (rec && typeof rec.timestamp === 'number') ? rec.timestamp : Date.now();
          out.push({ path, contents, timestamp });
        }
        resolve(out);
      };
      req.onsuccess = () => { values = req.result || []; finish(); };
      keysReq.onsuccess = () => { keys = keysReq.result || []; finish(); };
      req.onerror = () => reject(req.error);
      keysReq.onerror = () => reject(keysReq.error);
    });
  }

  /**
   * Fallback cursor-based reader for browsers that don't support getAll(range).
   * @param {IDBObjectStore} store
   * @param {IDBKeyRange} range
   * @returns {Promise<Array>}
   */
  function cursorCollect(store, range) {
    return new Promise((resolve, reject) => {
      const out = [];
      const req = store.openCursor(range);
      req.onsuccess = (e) => {
        const cursor = e.target.result;
        if (!cursor) { resolve(out); return; }
        const rec = cursor.value;
        const path = typeof cursor.key === 'string' ? cursor.key : String(cursor.key);
        const contents = rec instanceof Uint8Array ? rec
                       : (rec && rec.contents instanceof Uint8Array ? rec.contents
                       : (rec && rec.contents ? new Uint8Array(rec.contents) : new Uint8Array()));
        const timestamp = (rec && typeof rec.timestamp === 'number') ? rec.timestamp : Date.now();
        out.push({ path, contents, timestamp });
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
  }

  /**
   * Build a backup payload (object) from the active mod's saves.
   * @returns {Promise<object>}
   */
  async function buildBackupPayload() {
    const files = await readAllSaves();
    const mod = state.activeMod || {};
    return {
      format: 'ddlc-web-launcher/saves/v1',
      exportedAt: new Date().toISOString(),
      mod: { id: mod.id || null, title: mod.title || 'Unknown mod' },
      files: files.map((f) => ({
        path: f.path,
        contents: uint8ToBase64(f.contents),
        timestamp: f.timestamp
      }))
    };
  }

  /**
   * Trigger a browser download of the active mod's saves.
   * Preferred: a single .zip containing saves.json + every .save file.
   * Fallback: a single saves.json.
   * @returns {Promise<void>}
   */
  async function exportSavesForActiveMod() {
    if (!state.activeMod) {
      toast('Play a mod first, then export its saves.', 'warn');
      return;
    }
    toast('Reading saves from IndexedDB…', 'info');
    try {
      const payload = await buildBackupPayload();

      if (!payload.files.length) {
        toast('No save files found for this mod yet.', 'warn');
        return;
      }

      const safeTitle = (state.activeMod.title || 'mod').replace(/[^a-z0-9_-]+/gi, '_');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');

      // Preferred path: a .zip via JSZip (saves.json + raw .save files)
      if (window.JSZip) {
        const zip = new JSZip();
        zip.file('saves.json', JSON.stringify(payload, null, 2));
        const raw = zip.folder('saves');
        payload.files.forEach((f) => {
          const shortName = f.path.split('/').pop() || 'file.save';
          raw.file(shortName, base64ToUint8(f.contents));
        });
        const blob = await zip.generateAsync({ type: 'blob' });
        downloadBlob(blob, `${safeTitle}_saves_${stamp}.zip`);
        toast(`Exported ${payload.files.length} save file(s) as .zip.`, 'ok');
      } else {
        // Fallback: a single JSON file
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        downloadBlob(blob, `${safeTitle}_saves_${stamp}.json`);
        toast(`Exported ${payload.files.length} save file(s) as JSON.`, 'ok');
      }
    } catch (err) {
      console.error(err);
      toast(`Export failed: ${err.message}`, 'err');
    }
  }

  /**
   * Read an uploaded backup (.zip or .json) and write each save back to the
   * exact IndexedDB keys so Ren'Py picks them up on next boot.
   * @param {File} file
   * @returns {Promise<void>}
   */
  async function importSavesFromBackup(file) {
    toast('Parsing backup…', 'info');
    try {
      let payload;
      const lower = file.name.toLowerCase();

      if (lower.endsWith('.zip') && window.JSZip) {
        const zip = await JSZip.loadAsync(file);
        // Prefer saves.json inside the zip; otherwise rebuild from raw files
        const jsonEntry = zip.file('saves.json') || zip.file(/saves\.json$/i)[0];
        if (jsonEntry) {
          const text = await jsonEntry.async('string');
          payload = JSON.parse(text);
        } else {
          // No manifest: synthesize from raw .save files
          payload = {
            format: 'ddlc-web-launcher/saves/v1',
            exportedAt: new Date().toISOString(),
            mod: { id: null, title: file.name },
            files: []
          };
          const entries = Object.values(zip.files);
          for (const entry of entries) {
            if (entry.dir) continue;
            const u8 = await entry.async('uint8array');
            const shortName = entry.name.split('/').pop();
            payload.files.push({
              path: IDB_CONFIG.savePrefix + '/' + shortName,
              contents: uint8ToBase64(u8),
              timestamp: Date.now()
            });
          }
        }
      } else {
        // Plain JSON
        const text = await file.text();
        payload = JSON.parse(text);
      }

      if (!payload || !Array.isArray(payload.files) || !payload.files.length) {
        toast('No save files found in this backup.', 'warn');
        return;
      }

      // Write each record back to IndexedDB at the original path
      const store = await openRenpySaveStore('readwrite');
      await new Promise((resolve, reject) => {
        let remaining = payload.files.length;
        if (remaining === 0) { resolve(); return; }
        payload.files.forEach((f) => {
          // Ren'Py expects { timestamp, contents: Uint8Array } as the value.
          const contents = base64ToUint8(f.contents);
          const value = { timestamp: f.timestamp || Date.now(), contents: contents };
          const req = store.put(value, f.path);
          req.onsuccess = () => {
            if (--remaining === 0) resolve();
          };
          req.onerror = () => {
            if (--remaining === 0) resolve(); // resolve anyway; report errors below
            console.warn('IDB put failed for', f.path, req.error);
          };
        });
      });

      toast(`Imported ${payload.files.length} save file(s). Reload the mod to see them.`, 'ok');
    } catch (err) {
      console.error(err);
      toast(`Import failed: ${err.message}`, 'err');
    }
  }

  /* --------------------------------------------------------------------------
     IndexedDB save manager: small binary helpers
     -------------------------------------------------------------------------- */

  /** @param {Uint8Array} u8 @returns {string} base64 */
  function uint8ToBase64(u8) {
    let s = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < u8.length; i += CHUNK) {
      s += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK));
    }
    return btoa(s);
  }

  /** @param {string} b64 @returns {Uint8Array} */
  function base64ToUint8(b64) {
    const bin = atob(b64);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }

  /** @param {Blob} blob @param {string} filename */
  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      a.remove();
    }, 1000);
  }

  /** @param {number} bytes @returns {string} */
  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(u.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return (bytes / Math.pow(1024, i)).toFixed(i ? 1 : 0) + ' ' + u[i];
  }

  /* =========================================================================
     9. Toast notifications
     ====================================================================== */

  /**
   * Show a toast. Auto-dismisses after `ms` (default 4.5s).
   * @param {string} message
   * @param {"info"|"ok"|"warn"|"err"} [type="info"]
   * @param {number} [ms]
   * @returns {void}
   */
  function toast(message, type, ms) {
    type = type || 'info';
    ms   = ms || 4500;
    const container = document.getElementById('toast-container');
    if (!container) {
      console.log('[toast]', type, message);
      return;
    }
    const el = document.createElement('div');
    el.className = `toast toast--${type}`;
    el.textContent = message;
    container.appendChild(el);

    setTimeout(() => {
      el.classList.add('is-leaving');
      setTimeout(() => el.remove(), 240);
    }, ms);
  }

  /* =========================================================================
     10. Boot
     ====================================================================== */

  /**
   * Wire up all UI events and decide what to auto-launch on first paint.
   * @returns {void}
   */
  function boot() {
    renderCatalog();
    initUploadDropzone();

    // Top-bar buttons
    document.getElementById('back-to-catalog-btn')
      ?.addEventListener('click', () => switchToCatalogView());
    document.getElementById('fullscreen-btn')
      ?.addEventListener('click', toggleFullscreen);
    document.getElementById('export-saves-btn')
      ?.addEventListener('click', exportSavesForActiveMod);

    const importBtn = document.getElementById('import-saves-btn');
    const importInput = document.getElementById('import-saves-input');
    if (importBtn && importInput) {
      importBtn.addEventListener('click', () => importInput.click());
      importInput.addEventListener('change', () => {
        if (importInput.files && importInput.files[0]) {
          importSavesFromBackup(importInput.files[0]);
        }
        importInput.value = '';
      });
    }

    // Resume a pending mod swap (we reloaded to change mods)
    try {
      const pending = sessionStorage.getItem('ddlc-web-launcher:pending');
      if (pending) {
        sessionStorage.removeItem('ddlc-web-launcher:pending');
        const p = JSON.parse(pending);
        const mod = {
          id: p.modId || 'pending',
          title: p.title || 'Resumed mod',
          author: p.author || '',
          url: p.gameZipURL,
          thumb: '',
          _local: !!p._local
        };
        // Note: a blob: URL from the previous page is invalid after reload,
        // so local uploads can't survive a session reload. Only http(s)
        // catalog URLs can be resumed. We filter accordingly.
        if (mod.url && !mod.url.startsWith('blob:')) {
          launchMod(mod);
          return;
        }
      }
    } catch (_) { /* ignore */ }

    // Otherwise honor ?mod=mod-id, then fall back to the catalog.
    maybeAutoLaunchFromQuery();

    // Hide the initial "Preparing launcher…" overlay once the UI is ready.
    if (!state.runtimeStarted) {
      setTimeout(() => {
        const overlay = document.getElementById('loading-overlay');
        const titleEl = document.getElementById('loading-title');
        const status  = document.getElementById('loading-status');
        if (overlay && overlay.getAttribute('aria-hidden') === 'false') {
          if (titleEl) titleEl.textContent = 'Ready';
          if (status)  status.textContent  = 'Pick a mod to begin';
          // Keep the overlay hidden by default once UI is ready, unless a
          // launch is in progress.
          if (!state.activeMod) {
            setTimeout(hideLoadingOverlay, 600);
          }
        }
      }, 400);
    }
  }

  // DOM is already loaded because app.js is loaded at the end of <body>.
  boot();
})();
