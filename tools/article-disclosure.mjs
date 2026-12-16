import { parseHTML } from 'linkedom';
import { colliDropCapStyle, colliIntro, gdcEmptyParagraph, gdcGallery, stripFeedAttribution } from './article-publisher-markup.mjs';

const labels = {
  gdc: /^(?:CONTENUTO SPONSORIZZATO|\(CONTENUTO SPONSORIZZATO\))$/i,
  quiantella: /^(?:Informazione promozionale|\(Informazione promozionale\))$/i,
  colli: /^(?:(?:Articolo ADV|Contenuto adv|#adv)|\((?:Articolo ADV|Contenuto adv|#adv)\))$/i,
};
// Evidence and its ancestor chain must be plain prose/formatting. Ordinary
// markup elsewhere is allowed, but document-active content can affect a label
// from outside that chain and therefore still holds the whole body for review.
const supported = new Set(['MAIN', 'ARTICLE', 'SECTION', 'DIV', 'P', 'PRE', 'BR', 'SPAN', 'STRONG', 'B', 'EM', 'I', 'SMALL', 'U']);
const active = new Set(['STYLE', 'SCRIPT', 'LINK', 'IFRAME', 'OBJECT', 'EMBED']);
const normalize = text => text.replace(/\s+/g, ' ').trim();
// Diagnostic only. A WordPress theme change can make real disclosures fail
// the strict checks below. Look for their wording in held text, including
// labels split across spans, without treating a mention as block evidence.
const hints = {
  quiantella: /(?:^|[^\p{L}\p{N}_])informazione promozionale(?![\p{L}\p{N}_])/iu,
  colli: /(?:^|[^\p{L}\p{N}_])(?:articolo adv|contenuto adv|#adv)(?![\p{L}\p{N}_])/iu,
};
const ignoreForHints = new Set([...active, 'TEMPLATE', 'NOSCRIPT', 'SVG']);
function hasDisclosureHint(pattern, root, deadline, maxNodes, maxDepth) {
  const pending = [{ node: root, depth: 0 }];
  let tail = ''; let seen = 0;
  while (pending.length) {
    const { node, depth } = pending.pop();
    if (++seen > maxNodes || depth > maxDepth || (seen % 128 === 1 && performance.now() > deadline)) return null;
    if (node !== root && node.nextSibling) pending.push({ node: node.nextSibling, depth });
    if (node.nodeType === 3) {
      const text = normalize(tail + ' ' + node.data);
      if (pattern.test(text)) return true;
      tail = text.slice(-48);
    } else if (node.firstChild && !ignoreForHints.has(node.tagName)) {
      pending.push({ node: node.firstChild, depth: depth + 1 });
    }
  }
  return false;
}
// The only style tolerated on the ordinary GDC evidence chain: a horizontal
// alignment declaration. It cannot hide, move or overlay text. Everything else
// (any other declaration, comments, var(), class, id, aria-*) stays review-only.
const inertStyle = /^\s*text-align\s*:\s*(?:left|right|center|justify)\s*;?\s*$/i;
const inertAttribute = attribute => attribute.name.toLowerCase() === 'style' && inertStyle.test(attribute.value);

const empty = () => ({ text: '', long: false, lastLine: '', lineLong: false, br: false });
function append(to, child) {
  // Fixed-size summaries keep nested containers and repeated labels linear.
  const text = (to.text + child.text).replace(/ +/g, ' ');
  to.long ||= child.long || text.length > 602;
  to.text = text.slice(0, 602);
  const line = child.br ? child.lastLine : (to.lastLine + child.lastLine).replace(/ +/g, ' ');
  to.lineLong = child.br ? child.lineLong : to.lineLong || child.lineLong || line.length > 64;
  to.lastLine = line.slice(0, 64);
  to.br ||= child.br;
}
const tailJoin = (a, b) => normalize(a + ' ' + b).slice(0, 600);

export function classify(site, html, { link, colliFeed = false, budgetMs = 250, maxNodes = 50000, maxDepth = 128, metrics = {} } = {}) {
  // Diagnostics describe the evidence contract, never a keep/ad decision.
  // Clear prior results if a caller reuses its metrics object.
  delete metrics.reason; delete metrics.limited; delete metrics.disclosureHint;
  const review = reason => { metrics.reason = reason; return 'review'; };
  if (!labels[site]) return review('unsupported-disclosure-site');
  if (typeof html !== 'string' || html.length > 2_000_000) return review('unreadable-content');
  const deadline = performance.now() + budgetMs;
  const limit = reason => { metrics.limited = reason; return 'review'; };
  if (budgetMs <= 0) return limit('time-limit');
  const { document } = parseHTML('<html><body><main></main></body></html>');
  const root = document.querySelector('main'); root.innerHTML = html;
  const reviewWithHint = reason => {
    if (hints[site]) {
      const hint = hasDisclosureHint(hints[site], root, deadline, maxNodes, maxDepth);
      if (hint === null) return limit('disclosure-hint-limit');
      if (hint) metrics.disclosureHint = true;
    }
    return review(reason);
  };
  if (site === 'gdc') stripFeedAttribution(root, site, link);
  // RSS tracking parameters are not registry identities. Require independent
  // corroboration from the publisher's untracked self-link on this exact item.
  if (site === 'colli' && colliFeed && !stripFeedAttribution(root, site, link)) return review('unverified-feed-attribution');
  let introStyle;
  const nodes = []; const metadata = new Map(); const stack = [{ node: root, depth: 0, context: true }];
  metrics.nodes = 0; metrics.operations = 0;
  while (stack.length) {
    const { node, depth, context } = stack.pop();
    if (++metrics.nodes > maxNodes) return limit('node-limit');
    if (depth > maxDepth) return limit('depth-limit');
    if (metrics.nodes % 128 === 0 && performance.now() > deadline) return limit('time-limit');
    let plain = true;
    if (node.nodeType === 1) {
      const tag = node.tagName.toUpperCase(); const attributes = node.attributes;
      if (tag === 'STYLE' && site === 'colli' && !introStyle && colliDropCapStyle(node)) introStyle = node;
      else if (active.has(tag) && !(site === 'gdc' && tag === 'STYLE' && gdcGallery(node))) return reviewWithHint('document-active-content');
      for (const attribute of attributes) {
        metrics.operations++;
        if (metrics.operations % 128 === 0 && performance.now() > deadline) return limit('time-limit');
        // Case-insensitive event handlers are active even on an unrelated
        // image/link. Ordinary href/src/class/id/style attributes are not.
        if (attribute.name.toLowerCase().startsWith('on')) return reviewWithHint('document-active-content');
      }
      plain = supported.has(tag) && (!attributes.length || site === 'gdc' &&
        ([...attributes].every(inertAttribute) || gdcEmptyParagraph(node)));
    }
    const eligibleContext = context && plain;
    metadata.set(node, { summary: empty(), tail: '', context: eligibleContext, plainTree: plain }); nodes.push(node);
    for (let child = node.lastChild; child; child = child.previousSibling) stack.push({ node: child, depth: depth + 1, context: eligibleContext });
  }
  // The heading exception must pass the same whole-fragment checks as any
  // other label. Never ignore even the pinned CSS outside that exact shape.
  if (site === 'colli') {
    const intro = colliIntro(root, introStyle);
    if (performance.now() > deadline) return limit('time-limit');
    if (intro) return 'block';
    if (introStyle) return reviewWithHint('document-active-content');
  }
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]; const info = metadata.get(node); const summary = info.summary;
    metrics.operations++;
    if (i % 128 === 0 && performance.now() > deadline) return limit('time-limit');
    if (node.nodeType === 3) {
      const text = node.textContent.replace(/\s+/g, ' ');
      summary.text = text.slice(0, 602); summary.long = text.length > 602;
      summary.lastLine = text.slice(0, 64); summary.lineLong = text.length > 64;
    } else if (node.nodeType === 1 && node.tagName === 'BR') { summary.text = '\n'; summary.br = true; }
    else if (node.nodeType === 1) for (let child = node.firstChild; child; child = child.nextSibling) {
      const childInfo = metadata.get(child);
      append(summary, childInfo.summary); info.plainTree &&= childInfo.plainTree; metrics.operations++;
    }
  }
  let heldLabelReason;
  for (const node of nodes) {
    const info = metadata.get(node); let following = '';
    // Parent-first traversal shares each ancestor's already bounded suffix.
    for (let child = node.lastChild; child; child = child.previousSibling) {
      const childInfo = metadata.get(child);
      childInfo.tail = tailJoin(following, info.tail);
      // Preserve conservative trailing-context handling: unsupported following
      // content is not silently treated as an empty/short attribution.
      following = tailJoin(childInfo.summary.long || !childInfo.plainTree ? 'x'.repeat(600) : childInfo.summary.text, following);
      metrics.operations++;
    }
    if (metrics.operations % 128 === 0 && performance.now() > deadline) return limit('time-limit');
    if (!['P', 'DIV', 'PRE'].includes(node.tagName)) continue;
    const s = info.summary;
    const matched = !s.long && labels[site].test(normalize(s.text)) || node.tagName !== 'PRE' && s.br && !s.lineLong && labels[site].test(normalize(s.lastLine));
    if (!matched) continue;
    if (!info.context || !info.plainTree) { heldLabelReason ??= 'unsupported-disclosure-context'; continue; }
    if (info.tail.length >= 600) { heldLabelReason ??= 'unsafe-disclosure-tail'; continue; }
    return 'block';
  }
  return heldLabelReason ? review(heldLabelReason) : reviewWithHint('no-supported-disclosure');
}
