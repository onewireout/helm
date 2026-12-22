// Minimal markdown renderer for model replies. No dependencies.
// Invariant: escape HTML first, then transform, so model output can't inject markup.
// Covers headings, bold/italic/strike, inline code, fenced code, lists, links,
// blockquotes, rules, paragraphs. Not tables or nested lists.

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function inline(md) {
  const codes = [];
  md = md.replace(/`([^`]+)`/g, (m, c) => {
    codes.push('<code>' + c + '</code>');
    return '\u0000' + (codes.length - 1) + '\u0000';
  });
  md = md.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t, u) => {
    if (/^(https?:|mailto:|#|\/)/i.test(u)) return '<a href="' + u + '" target="_blank" rel="noopener">' + t + '</a>';
    return t;
  });
  md = md.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  md = md.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  md = md.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
  md = md.replace(/(^|[^_])_([^_]+)_/g, '$1<em>$2</em>');
  md = md.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  md = md.replace(/\u0000(\d+)\u0000/g, (m, i) => codes[+i]);
  return md;
}

function renderMarkdown(src) {
  const lines = escapeHtml(src).split('\n');
  const out = [];
  let para = [];
  let i = 0;
  const flush = () => {
    if (para.length) { out.push('<p>' + para.map(inline).join('<br>') + '</p>'); para = []; }
  };
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      flush();
      const buf = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) { buf.push(lines[i]); i++; }
      i++;
      out.push('<pre><code>' + buf.join('\n') + '</code></pre>');
      continue;
    }
    if (/^\s*$/.test(line)) { flush(); i++; continue; }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { flush(); const l = h[1].length; out.push('<h' + l + '>' + inline(h[2]) + '</h' + l + '>'); i++; continue; }
    if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) { flush(); out.push('<hr>'); i++; continue; }
    if (/^&gt;\s?/.test(line)) {
      flush();
      const buf = [];
      while (i < lines.length && /^&gt;\s?/.test(lines[i])) { buf.push(lines[i].replace(/^&gt;\s?/, '')); i++; }
      out.push('<blockquote><p>' + buf.map(inline).join('<br>') + '</p></blockquote>');
      continue;
    }
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      flush();
      const tag = ul ? 'ul' : 'ol';
      const re = ul ? /^\s*[-*+]\s+(.*)$/ : /^\s*\d+[.)]\s+(.*)$/;
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(re);
        if (!m) break;
        items.push('<li>' + inline(m[1]) + '</li>');
        i++;
      }
      out.push('<' + tag + '>' + items.join('') + '</' + tag + '>');
      continue;
    }
    para.push(line);
    i++;
  }
  flush();
  return out.join('\n');
}