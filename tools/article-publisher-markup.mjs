import { createHash } from 'node:crypto';

const publishers = {
  gdc: ['https://www.gazzettinodelchianti.it', 'Il Gazzettino del Chianti e delle colline fiorentine'],
  colli: ['https://daicollifiorentini.it', 'Notizie in Tempo Reale dal Territorio'],
};
// Entities in titles can produce adjacent text nodes in linkedom.
const textOnly = el => el.firstChild && [...el.childNodes].every(child => child.nodeType === 3);
const onlyAttributes = (node, attrs) => node?.attributes?.length === Object.keys(attrs).length &&
  Object.entries(attrs).every(([name, value]) => node.getAttribute(name) === value);

// The last paragraph of these RSS items is an attribution added by the feed.
// A short self-link, even an exact one, is insufficient. Verify the entire
// paragraph and both destinations before removing anything from the worker DOM.
export function stripFeedAttribution(root, site, link) {
  const [origin, name] = publishers[site];
  if (typeof link !== 'string' || !link.startsWith(origin + '/') || link === origin + '/') return;
  let p = root.lastChild;
  while (p?.nodeType === 3 && !p.textContent.trim()) p = p.previousSibling;
  if (p?.tagName !== 'P' || p.attributes.length || p.childNodes.length !== 5) return;
  const [start, article, from, publisher, end] = p.childNodes;
  if (start.nodeType !== 3 || start.data !== "L'articolo " || from.nodeType !== 3 || from.data !== ' proviene da ' ||
      end.nodeType !== 3 || end.data !== '.') return;
  const anchor = (el, href) => el.tagName === 'A' && textOnly(el) &&
    (onlyAttributes(el, { href }) || onlyAttributes(el, { href, rel: 'nofollow' }));
  if (!anchor(article, link) || !article.textContent.trim() || !(anchor(publisher, origin) || anchor(publisher, origin + '/')) ||
      publisher.textContent !== name || p.textContent.length > 600) return;
  p.remove();
  return true;
}

// Only this complete Newspaper gallery stylesheet is inert for a plain
// disclosure. Every rule must set a single local JPEG background on a slide.
// No arbitrary selector, URL, declaration, comment, escape or leftover text.
export function gdcGallery(node) {
  if (!onlyAttributes(node, { type: 'text/css' }) || !textOnly(node)) return false;
  const css = node.textContent.trim();
  if (!css || css.length > 16_384) return false;
  const rule = /#tdi_\d{1,6}\s+\.td-doubleSlider-2 \.td-item\d{1,3}\s*\{\s*background: url\(https:\/\/www\.gazzettinodelchianti\.it\/wp-content\/uploads\/\d{4}\/\d{2}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}\.jpe?g\) 0 0 no-repeat;\s*\}\s*/y;
  let count = 0;
  while (rule.lastIndex < css.length) if (++count > 32 || !rule.test(css)) return false;
  return true;
}

export function gdcEmptyParagraph(node) {
  return node.tagName === 'P' && !node.firstChild && onlyAttributes(node, { class: 'wp-block-paragraph' });
}

// The reviewed Elementor 3.20 drop-cap defaults affect only drop-cap classes.
// Never extend this exception to custom CSS or a different plugin revision.
export function colliDropCapStyle(node) {
  return !node.attributes.length && textOnly(node) && node.textContent.length < 2048 &&
    createHash('sha256').update(node.textContent).digest('hex') === '835196ead2becf6681785b2bd4e7be0034fbd06ee0658f785d23307e1179ba50';
}

function firstContent(parent) {
  let child = parent?.firstChild;
  while (child?.nodeType === 3 && !child.textContent.trim()) child = child.nextSibling;
  return child;
}

// Dai Colli also prints an isolated "Contenuto Adv." at the end of the first
// introductory heading. Only accept that separate span in the first text
// widget of the post, never an incidental phrase in a heading or body.
export function colliIntro(root, style) {
  let block = firstContent(root);
  const postId = block?.getAttribute?.('data-elementor-id');
  if (block?.tagName !== 'DIV' || !/^\d{1,10}$/.test(postId) || !onlyAttributes(block, {
    'data-elementor-type': 'wp-post', 'data-elementor-id': postId,
    class: `elementor elementor-${postId}`, 'data-elementor-post-type': 'post',
  })) return false;
  block = firstContent(block);
  const containerId = block?.getAttribute?.('data-id');
  if (block?.tagName !== 'DIV' || !/^[a-f0-9]{6,10}$/.test(containerId) || !onlyAttributes(block, {
    class: `elementor-element elementor-element-${containerId} e-flex e-con-boxed e-con e-parent`,
    'data-id': containerId, 'data-element_type': 'container', 'data-core-v316-plus': 'true',
  })) return false;
  block = firstContent(block);
  if (block?.tagName !== 'DIV' || !onlyAttributes(block, { class: 'e-con-inner' })) return false;
  block = firstContent(block);
  const widgetId = block?.getAttribute?.('data-id');
  if (block?.tagName !== 'DIV' || !/^[a-f0-9]{6,10}$/.test(widgetId) || !onlyAttributes(block, {
    class: `elementor-element elementor-element-${widgetId} elementor-widget elementor-widget-text-editor`,
    'data-id': widgetId, 'data-element_type': 'widget', 'data-widget_type': 'text-editor.default',
  })) return false;
  block = firstContent(block);
  if (block?.tagName !== 'DIV' || !onlyAttributes(block, { class: 'elementor-widget-container' })) return false;
  let heading = firstContent(block);
  if (style) {
    if (heading !== style) return false;
    heading = style.nextSibling;
    while (heading?.nodeType === 3 && !heading.textContent.trim()) heading = heading.nextSibling;
  }
  if (heading?.tagName !== 'H5' || !onlyAttributes(heading, { style: 'text-align: center;' }) ||
      heading.textContent.length > 600 || heading.nextElementSibling?.tagName !== 'P') return false;
  const label = heading.lastChild;
  if (label?.tagName !== 'SPAN' || !onlyAttributes(label, { class: 'Apple-converted-space' }) ||
      label.textContent.replace(/\s+/g, ' ').trim() !== 'Contenuto Adv.' ||
      label.lastElementChild?.tagName !== 'I' || label.lastElementChild.textContent.trim() !== 'Adv.' ||
      heading.firstElementChild === label) return false;
  return [...heading.querySelectorAll('*')].every(el => el === label ||
    ['B', 'I', 'SPAN'].includes(el.tagName) && (!el.attributes.length ||
      onlyAttributes(el, { style: 'color: #000000;' }) || onlyAttributes(el, { style: 'caret-color: #000000;' })));
}
