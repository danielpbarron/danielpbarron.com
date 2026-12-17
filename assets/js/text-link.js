// Link to a selected passage.
//
// When a reader selects text inside a post, the address bar changes to a
// link that points at that passage (#text=...). Opening that link scrolls to
// the passage and highlights it.
//
// The format mirrors the browser "text fragment" syntax
// (prefix-,start,end,-suffix), but uses a plain #text= hash: browsers strip
// the native #:~:text= form from any URL a page sets itself, so it can't be
// put in the address bar from script.
(function () {
  var prose = document.querySelector('.prose');
  if (!prose || !window.getSelection || !history.replaceState) return;

  var BLOCKS = 'p,li,blockquote,h1,h2,h3,h4,h5,h6,pre,td,th,dd,dt,figcaption';
  var WORD = /[\p{L}\p{N}'’_]/u;
  var EDGE_WORDS = 4;    // words used for each end of a long selection
  var EXACT_WORDS = 10;  // selections up to this many words are quoted whole
  var CONTEXT_WORDS = 3; // words of prefix/suffix to make the match unique
  var cleanUrl = location.pathname + location.search;
  var ours = false;
  var timer = null;

  // ---- Selection -> link ------------------------------------------------

  function blockOf(node) {
    var el = node.nodeType === 1 ? node : node.parentElement;
    var b = el && el.closest(BLOCKS);
    return b && prose.contains(b) ? b : prose;
  }

  function textBetween(sc, so, ec, eo) {
    var r = document.createRange();
    r.setStart(sc, so);
    r.setEnd(ec, eo);
    return r.toString();
  }

  function words(s) {
    return s.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  }

  // If a boundary falls inside a word, move the partial word to the
  // selected side so the link always covers whole words.
  function wholeWords(before, sel, after) {
    var m;
    if (sel && WORD.test(sel[0]) && (m = before.match(/[\p{L}\p{N}'’_]+$/u))) {
      sel = m[0] + sel;
      before = before.slice(0, -m[0].length);
    }
    if (sel && WORD.test(sel[sel.length - 1]) && (m = after.match(/^[\p{L}\p{N}'’_]+/u))) {
      sel = sel + m[0];
      after = after.slice(m[0].length);
    }
    return { before: before, sel: sel, after: after };
  }

  function enc(list) {
    return encodeURIComponent(list.join(' ')).replace(/-/g, '%2D');
  }

  function fragmentFor(range) {
    var sb = blockOf(range.startContainer);
    var eb = blockOf(range.endContainer);
    var before = textBetween(sb, 0, range.startContainer, range.startOffset);
    var after = textBetween(range.endContainer, range.endOffset, eb, eb.childNodes.length);
    var startPart, endPart;

    if (sb === eb) {
      var w = wholeWords(before, range.toString(), after);
      before = w.before; after = w.after;
      startPart = endPart = words(w.sel);
    } else {
      var s = wholeWords(before, textBetween(range.startContainer, range.startOffset, sb, sb.childNodes.length), '');
      var e = wholeWords('', textBetween(eb, 0, range.endContainer, range.endOffset), after);
      before = s.before; after = e.after;
      startPart = words(s.sel);
      endPart = words(e.sel);
    }
    if (!startPart.length || !endPart.length) return null;

    var middle;
    if (sb === eb && startPart.length <= EXACT_WORDS) {
      middle = enc(startPart);
    } else {
      middle = enc(startPart.slice(0, EDGE_WORDS)) + ',' + enc(endPart.slice(-EDGE_WORDS));
    }
    var pre = words(before).slice(-CONTEXT_WORDS);
    var suf = words(after).slice(0, CONTEXT_WORDS);
    return 'text=' +
      (pre.length ? enc(pre) + '-,' : '') +
      middle +
      (suf.length ? ',-' + enc(suf) : '');
  }

  function update() {
    var sel = window.getSelection();
    if (!sel.rangeCount || sel.isCollapsed) {
      if (ours) {
        history.replaceState(history.state, '', cleanUrl);
        ours = false;
      }
      return;
    }
    var range = sel.getRangeAt(0);
    if (!prose.contains(range.startContainer) || !prose.contains(range.endContainer)) return;
    if (!range.toString().trim()) return;
    var frag = fragmentFor(range);
    if (!frag) return;
    history.replaceState(history.state, '', cleanUrl + '#' + frag);
    ours = true;
  }

  document.addEventListener('selectionchange', function () {
    clearTimeout(timer);
    timer = setTimeout(update, 250);
  });

  // ---- Link -> highlighted passage --------------------------------------

  // Flatten the post into one whitespace-collapsed, lower-case string, with
  // a map from each character back to its text node and offset.
  function flatten() {
    var text = '', map = [], lastBlock = null;
    var walker = document.createTreeWalker(prose, NodeFilter.SHOW_TEXT);
    var node;
    while ((node = walker.nextNode())) {
      var block = blockOf(node);
      if (block !== lastBlock && text && text[text.length - 1] !== ' ') {
        text += ' '; map.push(null);
      }
      lastBlock = block;
      var d = node.data;
      for (var i = 0; i < d.length; i++) {
        var c = d[i];
        if (/\s/.test(c)) {
          if (!text || text[text.length - 1] === ' ') continue;
          c = ' ';
        }
        text += c.toLowerCase();
        map.push([node, i]);
      }
    }
    return { text: text, map: map };
  }

  function wordAt(text, i) { return i >= 0 && i < text.length && WORD.test(text[i]); }

  // All positions where `needle` occurs in `text` on word boundaries, at or after `from`.
  function find(text, needle, from) {
    var out = [];
    if (!needle) return out;
    var i = from;
    while ((i = text.indexOf(needle, i)) !== -1) {
      var j = i + needle.length;
      if (!(wordAt(text, i - 1) && wordAt(text, i)) && !(wordAt(text, j - 1) && wordAt(text, j))) out.push(i);
      i++;
    }
    return out;
  }

  function dec(s) {
    try { return decodeURIComponent(s).replace(/\s+/g, ' ').trim().toLowerCase(); }
    catch (e) { return ''; }
  }

  function parse(hash) {
    var m = /^#text=(.+)$/.exec(hash);
    if (!m) return null;
    var parts = m[1].split(','), spec = { prefix: '', suffix: '' };
    if (parts.length && /-$/.test(parts[0])) spec.prefix = dec(parts.shift().slice(0, -1));
    if (parts.length && /^-/.test(parts[parts.length - 1])) spec.suffix = dec(parts.pop().slice(1));
    if (parts.length < 1 || parts.length > 2) return null;
    spec.start = dec(parts[0]);
    spec.end = parts.length === 2 ? dec(parts[1]) : '';
    return spec.start ? spec : null;
  }

  function locate(spec, text) {
    function afterSpace(i) { return text[i] === ' ' ? i + 1 : i; }
    var starts;
    if (spec.prefix) {
      starts = find(text, spec.prefix, 0).map(function (p) { return afterSpace(p + spec.prefix.length); })
        .filter(function (s) { return text.substr(s, spec.start.length) === spec.start &&
          find(text, spec.start, s)[0] === s; });
    } else {
      starts = find(text, spec.start, 0);
    }
    for (var k = 0; k < starts.length; k++) {
      var s = starts[k], startEnd = s + spec.start.length;
      var ends = spec.end ? find(text, spec.end, startEnd).map(function (e) { return e + spec.end.length; }) : [startEnd];
      for (var n = 0; n < ends.length; n++) {
        var e = ends[n];
        if (!spec.suffix) return [s, e];
        var sp = afterSpace(e);
        if (text.substr(sp, spec.suffix.length) === spec.suffix && find(text, spec.suffix, sp)[0] === sp) return [s, e];
      }
    }
    // Fall back to ignoring the context words.
    if (spec.prefix || spec.suffix) return locate({ start: spec.start, end: spec.end, prefix: '', suffix: '' }, text);
    return null;
  }

  function clearMarks() {
    var marks = prose.querySelectorAll('mark.linked-text');
    for (var i = 0; i < marks.length; i++) {
      var m = marks[i], parent = m.parentNode;
      while (m.firstChild) parent.insertBefore(m.firstChild, m);
      parent.removeChild(m);
      parent.normalize();
    }
  }

  function highlight() {
    var spec = parse(location.hash);
    if (!spec) return;
    clearMarks();
    var flat = flatten();
    var hit = locate(spec, flat.text);
    if (!hit) return;
    // Character positions -> per-text-node pieces.
    var pieces = [], cur = null;
    for (var i = hit[0]; i < hit[1]; i++) {
      var m = flat.map[i];
      if (!m) continue;
      if (cur && cur.node === m[0]) cur.end = m[1] + 1;
      else pieces.push(cur = { node: m[0], start: m[1], end: m[1] + 1 });
    }
    var first = null;
    for (var p = pieces.length - 1; p >= 0; p--) {
      var pc = pieces[p], node = pc.node;
      if (!node.data.slice(pc.start, pc.end).trim()) continue;
      if (pc.end < node.length) node.splitText(pc.end);
      var target = pc.start > 0 ? node.splitText(pc.start) : node;
      var mark = document.createElement('mark');
      mark.className = 'linked-text';
      target.parentNode.insertBefore(mark, target);
      mark.appendChild(target);
      first = mark;
    }
    if (first) {
      setTimeout(function () { first.scrollIntoView({ block: 'center' }); }, 0);
    }
  }

  highlight();
  window.addEventListener('hashchange', highlight);
})();
