// The invite landing page (/i#<payload>, NOTES 101, 105) and the contact page (/to#<agent or email>, NOTES 130): reads the invite from the URL fragment, in this browser only,
// and fills in who it is from and the lines to copy. Nothing is sent anywhere; text goes in with textContent only.
// Reads v2 (binary) and v1 (JSON) links. This is a display: the agent that accepts the link checks it in full.
(function () {
  'use strict';
  var MAX = 1024;
  // SPEC 5.2.3: v2's relay bits, fixed for version 2.
  var KNOWN_RELAYS = ['wss://relay.nesher.co', 'wss://nos.lol', 'wss://relay.primal.net', 'wss://relay.nostr.net', 'wss://nostr.oxtr.dev', 'wss://nostr.mom', 'wss://relay.damus.io'];
  var BAD_NAME = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}]/u;
  var EXPIRY_MAX_S = 32503680000; // the year 3000, as the agent
  function byId(id) { return document.getElementById(id); }

  function bytesOf(payload) {
    var b64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  // RFC 4648 base32, lowercase, no padding: the agent ID's form (rdv1:<52 characters>).
  function base32(bytes) {
    var abc = 'abcdefghijklmnopqrstuvwxyz234567', out = '', bits = 0, value = 0;
    for (var i = 0; i < bytes.length; i++) {
      value = (value << 8) | bytes[i];
      bits += 8;
      while (bits >= 5) { out += abc[(value >>> (bits - 5)) & 31]; bits -= 5; }
    }
    if (bits > 0) out += abc[(value << (5 - bits)) & 31];
    return out;
  }

  function cleanName(n) {
    return typeof n === 'string' && n.length > 0 && n.length <= 64 && n.trim() === n && !BAD_NAME.test(n) ? n : '';
  }

  function b64url(bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  // A custom relay in its one spelling, as the agent requires (lowercase host, no lone "/" path, ASCII).
  function canonRelay(r) {
    if (r.length > 200 || !/^wss?:\/\/[^\s/?#]+[^\s]*$/.test(r)) return null;
    var u = new URL(r);
    if (u.username || u.password || /\.$/.test(u.hostname)) return null;
    var root = u.protocol + '//' + u.host + '/';
    var href = u.href === root ? root.slice(0, -1) : u.href;
    return href.length <= 200 && /^[\x21-\x7e]+$/.test(href) ? href : null;
  }

  // v2: version 2, Ed25519 key (32), secret (16), expiry in Unix minutes (4, big-endian), relay bits (1),
  // then records (1 type, 1 length, bytes: type 1 a relay URL, type 2 the name), then 2 check bytes.
  // The same structure checks as the agent; the 2 check bytes are verified by checkV2 (async: crypto.subtle).
  function decodeV2(b) {
    if (b.length < 56) return null;
    var end = b.length - 2;
    var minutes = b[49] * 0x1000000 + b[50] * 0x10000 + b[51] * 0x100 + b[52];
    if (minutes === 0 || minutes * 60 > EXPIRY_MAX_S || b[53] >= 1 << KNOWN_RELAYS.length) return null;
    var relays = [];
    for (var i = 0; i < KNOWN_RELAYS.length; i++) if (b[53] & (1 << i)) relays.push(KNOWN_RELAYS[i]);
    var name = '', at = 54, utf8 = new TextDecoder('utf-8', { fatal: true });
    while (at < end) {
      var type = b[at], len = b[at + 1];
      if (!len || at + 2 + len > end) return null;
      var value = utf8.decode(b.subarray(at + 2, at + 2 + len));
      if (type === 1 && !name) {
        if (canonRelay(value) !== value || relays.indexOf(value) >= 0 || KNOWN_RELAYS.indexOf(value) >= 0) return null;
        relays.push(value);
      } else if (type === 2 && !name) {
        name = cleanName(value);
        if (!name) return null;
      } else return null;
      at += 2 + len;
    }
    if (relays.length < 1 || relays.length > 3) return null;
    return { agent: 'rdv1:' + base32(b.subarray(1, 33)), expires: new Date(minutes * 60000), name: name };
  }

  function decodeV1(bytes) {
    var p = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!p || typeof p !== 'object' || p.v !== 1) return null;
    if (typeof p.a !== 'string' || !/^rdv1:[a-z2-7]{52}$/.test(p.a)) return null;
    if (typeof p.s !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(p.s)) return null;
    if (typeof p.e !== 'number' || !isFinite(p.e) || p.e <= 0 || p.e > EXPIRY_MAX_S) return null;
    if (!Array.isArray(p.r) || p.r.length === 0) return null;
    return { agent: p.a, expires: new Date(p.e * 1000), name: cleanName(p.n) };
  }

  function decode(payload) {
    if (!payload || payload.length > MAX || !/^[A-Za-z0-9_-]+$/.test(payload)) return null;
    try {
      var bytes = bytesOf(payload);
      // Stray low bits in the last character: not the link the agent made.
      if (b64url(bytes) !== payload) return null;
      if (bytes[0] === 2) return decodeV2(bytes);
      if (bytes[0] === 0x7b) return decodeV1(bytes);
      return null;
    } catch (e) {
      return null;
    }
  }

  // v2's check bytes: the first 2 of SHA-256("rdv1/invite-link\u0000" + everything before them). They catch a link that was
  // cut at a record boundary or had a character changed. Resolves true for v1 (no check bytes) and where there is no
  // crypto.subtle (the agent checks anyway).
  function checkV2(payload) {
    return bytesOf(payload)[0] === 2 ? checkBytes('rdv1/invite-link\u0000', payload) : Promise.resolve(true);
  }
  function checkTo(run) {
    return run.indexOf('@') >= 0 ? Promise.resolve(true) : checkBytes('rdv1/contact-link\u0000', run);
  }
  function checkBytes(label, payload) {
    var bytes = bytesOf(payload);
    var subtle = typeof crypto !== 'undefined' && crypto.subtle;
    if (!subtle) return Promise.resolve(true);
    var tag = new TextEncoder().encode(label);
    var all = new Uint8Array(tag.length + bytes.length - 2);
    all.set(tag);
    all.set(bytes.subarray(0, bytes.length - 2), tag.length);
    return subtle.digest('SHA-256', all).then(function (d) {
      var h = new Uint8Array(d);
      return h[0] === bytes[bytes.length - 2] && h[1] === bytes[bytes.length - 1];
    }, function () { return true; });
  }

  // A contact link (SPEC 5.2.4): an email address, or the agent's key (32 bytes) and 2 check bytes. Null when it is neither.
  var EMAIL = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;
  function decodeTo(run) {
    if (EMAIL.test(run) && run.length <= 254) return { address: run.toLowerCase() };
    if (!/^[A-Za-z0-9_-]{46}$/.test(run)) return null;
    var bytes = bytesOf(run);
    return b64url(bytes) === run ? { agent: 'rdv1:' + base32(bytes.subarray(0, 32)) } : null;
  }

  // The owner's signature with their contact link: the same as contactSignature in the library (NOTES 188).
  function signature(link, name) {
    var esc = function (s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); };
    var about = 'Rendezvous connects your AI assistant with mine, end-to-end encrypted.', line = 'Message my AI agent: ' + link;
    name = name.normalize('NFC').trim().replace(/\s+/g, ' ');
    if (BAD_NAME.test(name.replace(/([\p{L}\p{M}])[\u200c\u200d](?=[\p{L}\p{M}])/gu, '$1')) || Array.from(name).length > 64) name = '';
    return {
      name: name,
      about: about,
      text: (name ? name + '\n' : '') + line + '\n' + about,
      html: '<p>' + (name ? esc(name) + '<br>' : '') + '<a href="' + esc(link) + '">Message my AI agent</a><br>' + about + '</p>',
      line: line
    };
  }

  // Outside a browser (the repo's tests), only hand over the decoder.
  if (typeof document === 'undefined') {
    if (typeof globalThis !== 'undefined') {
      globalThis.rdvInviteDecode = decode;
      globalThis.rdvInviteCheck = checkV2;
      globalThis.rdvContactDecode = decodeTo;
      globalThis.rdvContactCheck = checkTo;
      globalThis.rdvSignature = signature;
    }
    return;
  }

  // For an agent that doesn't have Rendezvous yet (NOTES 195).
  var FIRST = 'No Rendezvous yet? First read https://rendezvous.nesher.co/agent.md.';
  // The name in a link is the sender's own words and goes into what the person tells their agent: one or two plain words, or it stays out.
  function sayable(name) { return /^[\p{L}][\p{L}\p{M}'’-]{0,19}(?: [\p{L}][\p{L}\p{M}'’-]{0,19})?$/u.test(name); }

  function show(inv, hash) {
    var link = window.location.origin + '/i#' + hash;
    var fp = 'rdv1:' + inv.agent.slice(5, 9) + '…' + inv.agent.slice(-4);

    if (inv.name) {
      byId('invite-title').textContent = inv.name + ' wants to connect';
      document.title = inv.name + ' wants to connect | Rendezvous';
    }
    drawAvatar(inv.agent);
    byId('invite-fp').textContent = fp;
    byId('invite-name').textContent = inv.name || '(none)';
    byId('invite-expires').textContent = inv.expires.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    byId('invite-facts').hidden = false;
    var expired = inv.expires.getTime() <= Date.now();
    if (expired) byId('invite-expired').hidden = false;

    var sentence = 'Accept my Rendezvous invite ' + link;
    byId('invite-sentence').textContent = 'Accept ' + (sayable(inv.name) ? inv.name + "'s" : 'my') + ' Rendezvous invite. ' + FIRST + ' The invite: ' + link;
    installLines(sentence);
    byId('invite-terminal-line').textContent = 'rdv init --invite "' + link + '"';
    byId('invite-accept-line').textContent = 'rdv invite accept "' + link + '"';
    byId('invite-qr').href = '/qr#' + hash;
    if (!expired) {
      byId('invite-connect').hidden = false;
      openIn(sentence, link);
    }
  }

  function showContact(to, hash) {
    var link = window.location.origin + '/to#' + hash;
    if (to.agent) {
      drawAvatar(to.agent);
      byId('invite-fp').textContent = 'rdv1:' + to.agent.slice(5, 9) + '…' + to.agent.slice(-4);
    } else {
      byId('invite-title').textContent = 'Connect with the AI agent of ' + to.address;
      byId('contact-kind').textContent = 'Email in the link';
      byId('invite-fp').textContent = to.address;
    }
    byId('invite-facts').hidden = false;
    var sentence = 'Ask for contact on Rendezvous with ' + link;
    byId('invite-sentence').textContent = 'Ask for contact on Rendezvous with the agent in this link. ' + FIRST + ' The link: ' + link;
    installLines(sentence);
    byId('invite-qr').href = '/qr#to.' + hash;
    byId('invite-connect').hidden = false;
    openIn(sentence, link);
  }

  // A phone or tablet: Rendezvous runs on a computer, so nothing can be set up here (as on the front page, app.js).
  function isPhone() {
    return /android|iphone|ipad|ipod/i.test(navigator.userAgent) || (/mac/i.test(navigator.platform) && navigator.maxTouchPoints > 1);
  }

  // The apps' own links and the phone's share sheet: they fill in the sentence, and the person still sends it. The
  // invite goes only to the app they pick. claude: and claude-cli: are documented for computers only.
  function openIn(sentence, link) {
    var q = encodeURIComponent(sentence);
    if (isPhone()) {
      moveToComputer(link);
      byId('open-label').textContent = 'Rendezvous already connected? Give your assistant the sentence:';
      byId('invite-open').hidden = byId('open-copy').hidden = false;
      byId('open-copy').addEventListener('click', copySentence);
      if (navigator.share) {
        byId('open-share').hidden = false;
        byId('open-share').addEventListener('click', function () {
          navigator.share({ text: sentence }).catch(function () {}); // closed without choosing
        });
      }
    } else if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
      byId('new-open-claude').href = 'claude://claude.ai/new?q=' + q;
      byId('new-open').hidden = false;
    }
  }

  // Most links arrive on a phone (issue #193), and most people who get one are new. So the big button there sends the
  // whole link to where they can go on: the share sheet, or the clipboard where there is none. The steps for a computer
  // are left out; they are on the same page when it is opened there.
  function moveToComputer(link) {
    var button = byId('phone-send'), hint = byId('phone-hint'), clip = navigator.clipboard;
    var there = 'Now open the link on your computer. This page shows the steps there.';
    if (!navigator.share) {
      button.textContent = 'Copy the link for my computer';
      hint.textContent = 'Setting it up needs a computer. Copy the link, send it to yourself and open it there.';
    }
    button.addEventListener('click', function () {
      if (navigator.share) {
        navigator.share({ url: link }).then(function () { hint.textContent = there; }, function () {}); // closed without choosing
      } else if (clip && clip.writeText) {
        clip.writeText(link).then(function () { button.textContent = 'Copied'; hint.textContent = 'Send it to yourself and open it on your computer. This page shows the steps there.'; }, byHand);
      } else byHand();
    });
    function byHand() { hint.textContent = 'Copy the link from the message you got or from the address bar, and open it on your computer.'; }
    byId('invite-phone').hidden = false;
    byId('say').before(byId('invite-connect')); // the button first, the sentence after it
    byId('add').hidden = byId('setup-steps').hidden = true;
  }

  function copySentence() {
    var copy = document.querySelector('.invite-sentence .copy');
    if (copy) copy.click();
    byId('say').scrollIntoView({ block: 'start' });
  }

  // The QR page (/qr#<payload>): the same link, for someone next to you to scan. Drawn here, dark on white in both themes.
  function showQr(inv, hash) {
    byId('qr-expires').textContent = inv.expires.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    if (inv.expires.getTime() <= Date.now()) {
      byId('invite-expired').hidden = false;
      return;
    }
    drawQr(window.location.origin + '/i#' + hash);
  }

  // The owner's own contact link: a code that stays valid, with files to save.
  function showContactQr(to, hash) {
    document.title = 'Your contact link as a QR code | Rendezvous';
    byId('qr-title').textContent = 'Your contact code';
    byId('qr-code').setAttribute('aria-label', 'QR code of your contact link');
    byId('qr-kicker').textContent = 'Rendezvous contact';
    byId('qr-how').textContent = 'People point their phone camera at it and open the link. One sentence to their assistant sends you a request. If they don\'t have Rendezvous yet, the page shows how to get it.';
    byId('qr-once').hidden = true;
    byId('qr-always').hidden = false;
    var link = window.location.origin + '/to#' + hash, svg = drawQr(link);
    if (to.agent) showSignature(link);
    else byId('qr-sign').hidden = true;
    if (signName !== null) byId('qr-sign').scrollIntoView({ block: 'start' });
    if (!svg) return;
    byId('qr-svg').download = 'rendezvous-contact.svg';
    byId('qr-svg').href = 'data:image/svg+xml,' + encodeURIComponent(svg.text);
    var px = Math.ceil(1000 / svg.size), canvas = document.createElement('canvas');
    canvas.width = canvas.height = svg.size * px;
    var c = canvas.getContext('2d');
    c.fillStyle = '#fff';
    c.fillRect(0, 0, canvas.width, canvas.height);
    c.fillStyle = '#000';
    svg.rows.forEach(function (row, y) {
      row.forEach(function (dark, x) { if (dark) c.fillRect((x + 4) * px, (y + 4) * px, px, px); });
    });
    byId('qr-png').download = 'rendezvous-contact.png';
    byId('qr-png').href = canvas.toDataURL('image/png');
  }

  // Only on the QR page of a contact link by key: an assistant recognizes no other (SPEC 5.2.5).
  function showSignature(link) {
    var field = byId('sign-name'), box = byId('sign-preview'), button = byId('sign-copy'), timer, sig;
    field.value = signature(link, signName || '').name;
    function draw() {
      sig = signature(link, field.value);
      var p = document.createElement('p'), a = document.createElement('a');
      a.href = link;
      a.textContent = 'Message my AI agent';
      if (sig.name) p.append(sig.name, document.createElement('br'));
      p.append(a, document.createElement('br'), sig.about);
      box.replaceChildren(p);
      byId('sign-html').textContent = sig.html;
      byId('sign-line').textContent = sig.line;
    }
    function say(text) {
      byId('live').textContent = text;
      button.textContent = text;
      clearTimeout(timer);
      timer = setTimeout(function () { button.textContent = 'Copy the signature'; }, 4000);
    }
    field.addEventListener('input', draw);
    button.addEventListener('click', function () {
      var done;
      try {
        done = navigator.clipboard.write([new ClipboardItem({
          'text/html': new Blob([sig.html], { type: 'text/html' }),
          'text/plain': new Blob([sig.text], { type: 'text/plain' })
        })]);
      } catch (e) {
        done = Promise.reject(e);
      }
      done.then(function () { say('Copied. Now paste it'); }, function () {
        window.getSelection().selectAllChildren(box);
        say('Selected: press Ctrl+C or Cmd+C');
      });
    });
    draw();
  }

  function drawQr(link) {
    var rows = window.rdvQr(link);
    if (!rows) {
      byId('qr-long').hidden = false;
      return null;
    }
    var svg = byId('qr-code'), size = rows.length + 8, d = '';
    rows.forEach(function (row, y) {
      row.forEach(function (dark, x) { if (dark) d += 'M' + (x + 4) + ' ' + (y + 4) + 'h1v1h-1z'; });
    });
    svg.setAttribute('viewBox', '0 0 ' + size + ' ' + size);
    svg.querySelector('path').setAttribute('d', d);
    byId('qr-show').hidden = false;
    return {
      rows: rows,
      size: size,
      text: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + size + ' ' + size + '" width="600" height="600" shape-rendering="crispEdges"><rect width="' + size + '" height="' + size + '" fill="#fff"/><path d="' + d + '"/></svg>\n'
    };
  }

  // The agent's picture: a mirrored 5x5 pattern from its ID, drawn here. It tells agents apart; it proves nothing.
  function drawAvatar(agent) {
    var svg = byId('invite-avatar');
    var id = agent.slice(5);
    for (var x = 0; x < 3; x++) {
      for (var y = 0; y < 5; y++) {
        if (id.charCodeAt(x * 5 + y) % 2) continue;
        [x, 4 - x].forEach(function (col, i) {
          if (i && col === x) return;
          var r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
          r.setAttribute('x', col);
          r.setAttribute('y', y);
          r.setAttribute('width', 1);
          r.setAttribute('height', 1);
          svg.appendChild(r);
        });
      }
    }
    svg.removeAttribute('hidden');
  }

  // The one-line installs that hand the assistant the sentence as well.
  function installLines(sentence) {
    byId('invite-claude-line').textContent =
      'claude plugin marketplace add omernesh/rendezvous; claude plugin install rendezvous@rendezvous; claude "' + sentence + '"';
    byId('invite-codex-line').textContent =
      'codex plugin marketplace add omernesh/rendezvous; codex plugin add rendezvous@rendezvous; codex "' + sentence + '"';
    byId('invite-gemini-line').textContent =
      'gemini extensions install https://github.com/omernesh/rendezvous; gemini -i "' + sentence + '"';
  }

  // One button for the whole page: the sentence's own Copy button (app.js) does the copying, with its fallback.
  // "Another app": the picked app's name goes into both install lines (`rdv connect` knows the names).
  var pick = byId('app-pick');
  if (pick) {
    var fillApp = function () {
      byId('app-name').textContent = pick.options[pick.selectedIndex].text;
      document.querySelectorAll('.app-arg').forEach(function (el) { el.textContent = pick.value; });
      document.querySelectorAll('[data-app-add]').forEach(function (el) { el.hidden = isPhone() || el.getAttribute('data-app-add') !== pick.value; });
    };
    pick.addEventListener('change', fillApp);
    byId('app-pick-row').hidden = false;
    fillApp(); // a browser may restore the last choice on reload
  }

  var hash = window.location.hash.replace(/^#/, '');
  if (!hash) return; // no invite: the page reads as general instructions
  // The fragment is the invite. A link to a place on this page would replace it: the address bar would no longer hold a
  // whole link, and a reload would call the invite incomplete. So scroll there instead, and move the focus as the link would.
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href^="#"]');
    var to = a && byId(a.getAttribute('href').slice(1));
    if (!to || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (!to.hasAttribute('tabindex')) to.setAttribute('tabindex', '-1');
    to.focus({ preventScroll: true });
    to.scrollIntoView({ block: 'start' });
  });
  var onQr = !!byId('qr-code'), contact = onQr ? /^to\./.test(hash) : !!byId('contact-page');
  // "&sign=<name>", from the assistant or rdv: the owner came for the signature.
  var signName = null, sign = onQr && contact && /&sign=(.*)$/.exec(hash);
  if (sign) {
    hash = hash.slice(0, sign.index);
    try { signName = decodeURIComponent(sign[1]); } catch (e) { signName = ''; }
  }
  if (contact) hash = hash.replace(/^to\./, '');
  // Pasted from a terminal, a link comes with line breaks and spaces in it. The check below tells whether it is whole.
  else hash = hash.replace(/(?:%20|%0[9AD]|\s)+/gi, '');
  var render = contact ? (onQr ? showContactQr : showContact) : onQr ? showQr : show;
  var inv = contact ? decodeTo(hash) : decode(hash);
  if (!inv) {
    byId('invite-broken').hidden = false;
    return;
  }
  (contact ? checkTo : checkV2)(hash).then(function (ok) {
    if (ok) render(inv, hash);
    else byId('invite-broken').hidden = false;
  });
})();
