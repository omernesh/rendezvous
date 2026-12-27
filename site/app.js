// Rendezvous site: copy buttons, install tabs, card flip, theme toggle, demo clips. No dependencies.
(function () {
  'use strict';
  var live = document.getElementById('live');
  function announce(msg) {
    if (!live) return;
    live.textContent = '';
    setTimeout(function () { live.textContent = msg; }, 30);
  }

  // ---- copy buttons on every command ------------------------------------
  var SVG_NS = 'http://www.w3.org/2000/svg';
  // Builds a small stroked icon from constant path data (no HTML parsing).
  function icon(cls, shapes) {
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('class', cls);
    shapes.forEach(function (s) {
      var el = document.createElementNS(SVG_NS, s[0]);
      Object.keys(s[1]).forEach(function (k) { el.setAttribute(k, s[1][k]); });
      svg.appendChild(el);
    });
    return svg;
  }
  function copyIcon() {
    return icon('i-copy', [
      ['rect', { x: '8', y: '8', width: '12', height: '12', rx: '2' }],
      ['path', { d: 'M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2' }],
    ]);
  }
  function doneIcon() {
    return icon('i-done', [['path', { d: 'M5 12.5l4.5 4.5L19 7.5' }]]);
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    return new Promise(function (resolve, reject) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.className = 'sr-only';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      if (ok) resolve(); else reject(new Error('copy failed'));
    });
  }

  Array.prototype.forEach.call(document.querySelectorAll('.cmd, .codeblock'), function (block) {
    var code = block.querySelector('code');
    if (!code) return;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'copy';
    btn.setAttribute('aria-label', block.classList.contains('codeblock') ? 'Copy code' : 'Copy command');
    var label = document.createElement('span');
    label.className = 'copy-label';
    label.textContent = 'Copy';
    btn.appendChild(copyIcon());
    btn.appendChild(doneIcon());
    btn.appendChild(label);
    var timer = null;
    btn.addEventListener('click', function () {
      copyText(code.textContent).then(function () {
        btn.classList.add('done');
        label.textContent = 'Copied';
        announce('Copied to the clipboard');
        clearTimeout(timer);
        timer = setTimeout(function () {
          btn.classList.remove('done');
          label.textContent = 'Copy';
        }, 1800);
      }, function () {
        var range = document.createRange();
        range.selectNodeContents(code);
        var sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        announce('Copy is blocked here. The command is selected: press Ctrl+C or Cmd+C.');
      });
    });
    block.appendChild(btn);
  });

  // ---- tabs (WAI-ARIA tabs pattern), synced across both install blocks ---
  var tabGroups = Array.prototype.slice.call(document.querySelectorAll('[data-tabs]'));
  // A selection only touches the groups that offer it (OS tabs sync; the setup mode tabs stand alone).
  function selectOs(os, focusGroup) {
    tabGroups.forEach(function (group) {
      if (!group.querySelector('[role="tab"][data-os="' + os + '"]')) return;
      Array.prototype.forEach.call(group.querySelectorAll('[role="tab"]'), function (tab) {
        var on = tab.getAttribute('data-os') === os;
        tab.setAttribute('aria-selected', on ? 'true' : 'false');
        tab.tabIndex = on ? 0 : -1;
        document.getElementById(tab.getAttribute('aria-controls')).hidden = true;
        if (on && group === focusGroup) tab.focus();
      });
      // After all of them: the cloud apps at the top share a panel, which then shows the steps of the picked one.
      var picked = group.querySelector('[role="tab"][data-os="' + os + '"]');
      var panel = document.getElementById(picked.getAttribute('aria-controls'));
      panel.hidden = false;
      panel.setAttribute('aria-labelledby', picked.id);
      if (!group.classList.contains('pick-apps')) return;
      Array.prototype.forEach.call(panel.querySelectorAll('[data-pick-app]'), function (el) { el.hidden = 'app-' + el.getAttribute('data-pick-app') !== os; });
    });
  }
  tabGroups.forEach(function (group) {
    var tabs = Array.prototype.slice.call(group.querySelectorAll('[role="tab"]'));
    tabs.forEach(function (tab, i) {
      tab.addEventListener('click', function () { selectOs(tab.getAttribute('data-os'), null); });
      tab.addEventListener('keydown', function (e) {
        var next = null;
        if (e.key === 'ArrowRight') next = tabs[(i + 1) % tabs.length];
        else if (e.key === 'ArrowLeft') next = tabs[(i - 1 + tabs.length) % tabs.length];
        else if (e.key === 'Home') next = tabs[0];
        else if (e.key === 'End') next = tabs[tabs.length - 1];
        if (next) { e.preventDefault(); selectOs(next.getAttribute('data-os'), group); }
      });
    });
  });
  var ua = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || '';
  if (/win/i.test(ua)) {
    selectOs('win', null);
    Array.prototype.forEach.call(document.querySelectorAll('[data-windows-href]'), function (a) { a.href = a.getAttribute('data-windows-href'); });
  }

  // ---- "Which assistant do you use?" at the top (issue #248) ---------------
  // The picked app also opens in the setup section below. Setup needs a computer: on a phone the page goes there, with the pick.
  var start = document.getElementById('start');
  if (start) {
    var picked = /^#app=([a-z-]+)$/.exec(location.hash);
    // The whole name ("app-grok", "agent-cursor"), or the short one of older links ("cursor").
    if (picked) selectOs([picked[1], 'agent-' + picked[1], 'app-' + picked[1]].filter(function (os) {
      return start.querySelector('.pick-apps [data-os="' + os + '"]');
    })[0] || 'agent-' + picked[1], null);
    var appRow = start.querySelector('[data-app-pick]');
    var appSelect = appRow.querySelector('select');
    var fillApp = function () {
      Array.prototype.forEach.call(start.querySelectorAll('.app-arg'), function (el) { el.textContent = appSelect.value; });
      Array.prototype.forEach.call(start.querySelectorAll('[data-app-add]'), function (el) { el.hidden = el.getAttribute('data-app-add') !== appSelect.value; });
    };
    appSelect.addEventListener('change', fillApp);
    appRow.hidden = false;
    fillApp(); // a browser may keep the last choice over a reload
    if (/android|iphone|ipad|ipod/i.test(navigator.userAgent) || (/mac/i.test(navigator.platform) && navigator.maxTouchPoints > 1)) {
      var send = document.getElementById('pick-send');
      var share = !!navigator.share;
      var clip = !!(navigator.clipboard && navigator.clipboard.writeText);
      if (!share) send.textContent = 'Copy the address';
      send.hidden = !share && !clip;
      send.addEventListener('click', function () {
        var on = start.querySelector('.pick-apps [aria-selected="true"]').getAttribute('data-os');
        var link = 'https://rendezvous.nesher.co/#app=' + on;
        if (share) navigator.share({ url: link }).catch(function () {}); // closed without choosing
        else navigator.clipboard.writeText(link).then(function () { send.textContent = 'Copied'; announce('Copied to the clipboard'); }, function () { send.textContent = 'rendezvous.nesher.co'; });
      });
      document.getElementById('pick-phone').hidden = false;
      document.getElementById('pick-panels').hidden = true;
    }
  }

  // ---- calling card flip --------------------------------------------------
  var flip = document.querySelector('.flip');
  var card = document.querySelector('.calling-card');
  if (flip && card) {
    var front = card.querySelector('.cc-front');
    var back = card.querySelector('.cc-back');
    var backPre = back.querySelector('pre');
    function setFace(showBack) {
      card.setAttribute('data-face', showBack ? 'back' : 'front');
      flip.setAttribute('aria-pressed', showBack ? 'true' : 'false');
      flip.textContent = showBack ? 'Turn it back' : 'Turn the card over';
      front.setAttribute('aria-hidden', showBack ? 'true' : 'false');
      back.setAttribute('aria-hidden', showBack ? 'false' : 'true');
      backPre.tabIndex = showBack ? 0 : -1;
    }
    setFace(false);
    flip.addEventListener('click', function () { setFace(card.getAttribute('data-face') !== 'back'); });
  }

  // ---- theme toggle: system -> light -> dark -> system ---------------------
  var toggle = document.querySelector('.theme-toggle');
  var root = document.documentElement;
  function current() { return root.getAttribute('data-theme') || 'system'; }
  function apply(mode) {
    if (mode === 'system') root.removeAttribute('data-theme'); else root.setAttribute('data-theme', mode);
    toggle.setAttribute('aria-label', 'Color theme: ' + mode);
    toggle.setAttribute('data-mode', mode);
    try {
      if (mode === 'system') localStorage.removeItem('rdv-theme'); else localStorage.setItem('rdv-theme', mode);
    } catch (e) { /* not persisted; still applied for this visit */ }
  }
  if (toggle) {
    toggle.setAttribute('data-mode', current());
    toggle.setAttribute('aria-label', 'Color theme: ' + current());
    toggle.addEventListener('click', function () {
      var order = ['system', 'light', 'dark'];
      var next = order[(order.indexOf(current()) + 1) % order.length];
      apply(next);
      announce('Color theme: ' + next);
    });
  }
  // ---- demo clips: play while on screen, never under reduced motion ---------
  var videos = Array.prototype.slice.call(document.querySelectorAll('.demo-video'));
  var reduce = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  function pauseIcon() { return icon('i-pause', [['rect', { x: '6', y: '5', width: '4', height: '14', rx: '1' }], ['rect', { x: '14', y: '5', width: '4', height: '14', rx: '1' }]]); }
  function playIcon() { return icon('i-play', [['path', { d: 'M7 4.5v15l13-7.5z' }]]); }
  function setToggle(btn, playing) {
    btn.textContent = '';
    btn.appendChild(playing ? pauseIcon() : playIcon());
    var label = document.createElement('span');
    label.className = 'demo-toggle-label';
    label.textContent = playing ? 'Pause' : 'Play';
    btn.appendChild(label);
    btn.setAttribute('aria-label', (playing ? 'Pause' : 'Play') + ' this demo');
  }
  function tryPlay(v) {
    var p = v.play();
    if (p && p.catch) p.catch(function () { v.controls = true; if (v._toggle) v._toggle.hidden = true; });
  }
  if (videos.length && !(reduce && reduce.matches)) {
    var seen = 'IntersectionObserver' in window ? new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        var v = en.target;
        v._visible = en.isIntersecting;
        if (en.isIntersecting && !v._userPaused) { v.preload = 'auto'; tryPlay(v); }
        else if (!en.isIntersecting && !v.paused) v.pause();
      });
    }, { threshold: 0.35 }) : null;
    videos.forEach(function (v) {
      v.controls = false;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'demo-toggle';
      setToggle(btn, true);
      btn.addEventListener('click', function () {
        if (v.paused) { v._userPaused = false; tryPlay(v); } else { v._userPaused = true; v.pause(); }
      });
      v.addEventListener('play', function () { setToggle(btn, true); });
      v.addEventListener('pause', function () { setToggle(btn, false); });
      v._toggle = btn;
      v.parentNode.appendChild(btn);
      if (seen) seen.observe(v); else tryPlay(v);
    });
  }
  // ---- the locked-message picture: plays once when it comes into view, and again on request ----
  var secure = document.querySelector('[data-secure]');
  if (secure && 'IntersectionObserver' in window && !(reduce && reduce.matches)) {
    var again = secure.querySelector('.sv-again');
    var playOnce = function () {
      secure.classList.remove('play');
      void secure.offsetWidth; // so the browser starts the animation again
      secure.classList.add('play');
    };
    again.hidden = false;
    again.addEventListener('click', playOnce);
    new IntersectionObserver(function (entries, o) {
      if (!entries.some(function (en) { return en.isIntersecting; })) return;
      o.disconnect();
      playOnce();
    }, { rootMargin: '-35% 0px -35% 0px' }).observe(secure);   // when it reaches the middle, also where it is taller than the screen
  }
  if (reduce && reduce.addEventListener) {
    reduce.addEventListener('change', function () {
      if (!reduce.matches) return;
      videos.forEach(function (v) { v._userPaused = true; v.pause(); v.controls = true; if (v._toggle) v._toggle.hidden = true; });
    });
  }
})();
