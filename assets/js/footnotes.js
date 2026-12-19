// Footnotes that work like the ones on God's Holy Word: tap a marker to read
// the note in a small box beside it, "Show in notes" jumps to the list, and
// the numeral in the list jumps back to the marker.
(function () {
  var prose = document.querySelector('.post .prose');
  var notes = prose && prose.querySelector('div.footnotes, ol.footnotes');
  if (!notes) return;
  // Archived posts from the old WordPress site use other markup: a bare
  // <ol class="footnotes"> and markers without the "footnote" class. Reshape
  // them into the markup new posts get, so both work the same way.
  if (notes.tagName === 'OL') {
    var wrap = document.createElement('div');
    wrap.className = 'footnotes';
    notes.classList.remove('footnotes');
    notes.parentNode.insertBefore(wrap, notes);
    wrap.appendChild(notes);
    var hr = wrap.previousElementSibling;
    if (hr && hr.tagName === 'HR') hr.remove();
    notes = wrap;
    Array.prototype.forEach.call(notes.querySelectorAll('ol > li'), function (li) {
      Array.prototype.forEach.call(li.querySelectorAll('a.footnote, a.backlink'), function (x) {
        var p = x.parentNode; x.remove();
        if (p !== li && p.tagName === 'P' && !p.textContent.trim() && !p.children.length) p.remove();
        else if (p.lastChild && p.lastChild.nodeType === 3) p.lastChild.textContent = p.lastChild.textContent.replace(/\s+$/, '');
      });
      Array.prototype.forEach.call(prose.querySelectorAll('a[href="#' + li.id + '"]'), function (a) {
        if (notes.contains(a)) return;
        a.classList.add('footnote'); a.removeAttribute('title');
      });
    });
  }
  function roman(n) {
    var r = '', t = [[1000,'m'],[900,'cm'],[500,'d'],[400,'cd'],[100,'c'],[90,'xc'],[50,'l'],[40,'xl'],[10,'x'],[9,'ix'],[5,'v'],[4,'iv'],[1,'i']];
    t.forEach(function (p) { while (n >= p[0]) { r += p[1]; n -= p[0]; } });
    return r;
  }
  var num = {};
  Array.prototype.forEach.call(notes.querySelectorAll('ol > li'), function (li, i) {
    var r = roman(i + 1);
    num[li.id] = r;
    Array.prototype.forEach.call(li.querySelectorAll('a.reversefootnote'), function (x) { x.remove(); });
    var body = document.createElement('div');
    while (li.firstChild) body.appendChild(li.firstChild);
    var n = document.createElement('a');
    n.className = 'n'; n.textContent = r; n.setAttribute('role', 'button'); n.tabIndex = 0;
    n.setAttribute('aria-label', 'Back to footnote ' + r + ' in the text');
    li.appendChild(n); li.appendChild(body);
  });
  Array.prototype.forEach.call(prose.querySelectorAll('a.footnote'), function (a) {
    var id = decodeURIComponent((a.getAttribute('href') || '').slice(1));
    if (num[id]) { a.textContent = num[id]; a.dataset.fn = id; }
  });
  notes.classList.add('js'); prose.classList.add('fn-js');

  var pop = null;
  function closePop() { if (pop) { pop.remove(); pop = null; } }
  function mark(sel, el) {
    Array.prototype.forEach.call(prose.querySelectorAll(sel), function (x) { x.classList.remove('on'); });
    el.classList.add('on'); el.scrollIntoView({ block: 'center' });
  }
  function act(e) {
    var a = e.target.closest('a.footnote[data-fn]');
    if (a && prose.contains(a)) {
      e.preventDefault();
      var li = document.getElementById(a.dataset.fn);
      if (!li) return;
      closePop();
      pop = document.createElement('div'); pop.className = 'fn-pop';
      var n = document.createElement('span'); n.className = 'n'; n.textContent = num[li.id];
      var body = li.querySelector('div').cloneNode(true);
      var go = document.createElement('a'); go.href = '#' + li.id; go.className = 'go'; go.textContent = 'Show in notes';
      pop.appendChild(n); pop.appendChild(body); pop.appendChild(go);
      document.body.appendChild(pop);
      var r = a.getBoundingClientRect(), w = pop.offsetWidth;
      pop.style.left = Math.max(8, Math.min(window.scrollX + r.left - w / 2, window.scrollX + document.documentElement.clientWidth - w - 8)) + 'px';
      pop.style.top = (window.scrollY + r.bottom + 8) + 'px';
      return;
    }
    var go2 = e.target.closest('.fn-pop a.go');
    if (go2) {
      e.preventDefault();
      var t = document.getElementById(go2.getAttribute('href').slice(1));
      closePop();
      if (t) mark('.footnotes li.on', t);
      return;
    }
    var back = e.target.closest('.footnotes li > a.n');
    if (back) {
      e.preventDefault();
      var s = prose.querySelector('a.footnote[data-fn="' + back.parentNode.id + '"]');
      if (s) mark('sup.on', s.closest('sup'));
      return;
    }
    if (pop && !e.target.closest('.fn-pop')) closePop();
  }
  document.addEventListener('click', act);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closePop();
    if (e.key === 'Enter' && e.target.matches && e.target.matches('.footnotes li > a.n')) act(e);
  });
})();
