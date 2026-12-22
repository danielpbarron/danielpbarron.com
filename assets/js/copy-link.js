// "Copy link" button under a post's title.
//
// Copies the post's plain address from data-url, not the address bar, which
// may carry a #text= part (see text-link.js).
(function () {
  var button = document.querySelector('.copy-link');
  if (!button) return;
  var label = button.querySelector('.copy-link-label');
  var status = document.querySelector('.copy-link-status');
  var idle = label.textContent;
  var timer = null;

  function show(text, copied) {
    label.textContent = text;
    status.textContent = text;
    button.classList.toggle('is-copied', copied);
    clearTimeout(timer);
    timer = setTimeout(function () {
      label.textContent = idle;
      status.textContent = '';
      button.classList.remove('is-copied');
    }, 2000);
  }

  // For browsers without the clipboard API, or when it is refused.
  function copyFallback(text) {
    var field = document.createElement('textarea');
    field.value = text;
    field.readOnly = true;
    field.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px';
    document.body.appendChild(field);
    field.select();
    field.setSelectionRange(0, text.length);
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { /* not supported */ }
    document.body.removeChild(field);
    button.focus({ preventScroll: true });
    return ok;
  }

  function finish(ok) { show(ok ? 'Link copied' : 'Couldn’t copy', ok); }

  button.addEventListener('click', function () {
    var url = button.getAttribute('data-url');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(
        function () { finish(true); },
        function () { finish(copyFallback(url)); }
      );
    } else {
      finish(copyFallback(url));
    }
  });

  button.hidden = false; // useless without script, so hidden until now
})();
