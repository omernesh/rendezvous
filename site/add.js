// "Add to my agent" (issue #290, NOTES 195): one sentence for any assistant. It opens the picked app with the sentence
// filled in, where the app's maker documents such a link, and the person still presses send. Everywhere else it copies it.
// Only the choice of app is kept, in this browser. Nothing is sent from here.
(function () {
  'use strict';
  var box = document.getElementById('add');
  if (!box) return;
  // Documented by their makers as filling in the prompt without sending it, for computers only. Add one only after trying it:
  // claude.com/docs/desktop/deep-links, code.claude.com/docs/en/deep-links
  var OPEN = { 'claude-desktop': 'claude://claude.ai/new?q=', 'claude-code': 'claude-cli://open?q=' };
  var KEY = 'rdv-agent';
  var sentence = document.querySelector('[data-add-sentence]'), button = document.getElementById('add-button');
  var row = document.getElementById('add-row'), app = document.getElementById('add-app'), note = document.getElementById('add-note');
  var clip = navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext;
  var phone = /android|iphone|ipad|ipod/i.test(navigator.userAgent) || (/mac/i.test(navigator.platform) && navigator.maxTouchPoints > 1);

  function copied(done) {
    if (!clip) return byHand();
    navigator.clipboard.writeText(sentence.textContent).then(function () { note.textContent = done; }, byHand);
  }
  function byHand() {
    var range = document.createRange(), sel = window.getSelection();
    range.selectNodeContents(sentence);
    sel.removeAllRanges();
    sel.addRange(range);
    note.textContent = 'The sentence is selected: copy it and paste it to your agent.';
  }

  if (phone) {
    row.hidden = true;
  } else {
    try { app.value = localStorage.getItem(KEY) || ''; } catch (e) { /* no storage: nothing to remember */ }
    if (!OPEN[app.value]) app.value = '';
    app.addEventListener('change', function () {
      note.textContent = '';
      try { if (app.value) localStorage.setItem(KEY, app.value); else localStorage.removeItem(KEY); } catch (e) { /* this visit only */ }
    });
  }
  button.addEventListener('click', function () {
    if (phone && navigator.share) {
      navigator.share({ text: sentence.textContent }).catch(function () {}); // closed without choosing
    } else if (!phone && OPEN[app.value]) {
      copied('Press send there. Nothing opened? The sentence is copied too: paste it to your agent.');
      window.location.href = OPEN[app.value] + encodeURIComponent(sentence.textContent);
    } else {
      copied('Copied. Paste it to your agent.');
    }
  });
  button.hidden = false;
})();
