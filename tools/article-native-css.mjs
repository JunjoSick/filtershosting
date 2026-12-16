// Native CSS only. Do not duplicate these as #?# / #$?#: the tested
// ExtendedCss runtime can retain hiding after an href-only change.
const bodies = '.entry-content,.tdb_single_content,.td-post-content,.post-content,.ast-article-single,.alm-single-post';
const roots = '.td_module_flex,.td_module_slide,.tdb_module_loop,.tdb_module_related,article.entry,.jp-relatedposts-post,article.thumb-info,.uael-post-wrapper,article.elementor-post';
const outsideBody = `:not(${bodies},${bodies.split(',').map(s => s + ' *').join(',')}):not(:has(${bodies}))`;
const bounded = outsideBody + `:not(:has(${roots}))`;
// Astra and Genesis use article-body classes on their static front pages.
// Permit only the exact page wrappers around the verified listing widgets.
// An additional body above, inside or around the card still vetoes hiding.
function withinListing(shell) {
  const protectedAncestors = bodies.split(',').map(s => shell[s] ? `${s}:not(${shell[s]}) *` : s + ' *');
  return `:not(${bodies},${protectedAncestors.join(',')}):not(:has(${bodies},${roots}))`;
}
const qaEntry = 'body.home.page.page-id-29399:not(.single) main#genesis-content > article.entry.entry-single.page.type-page:not(.type-post) > .entry-wrap.entry-wrap-single > div.entry-content.entry-content-single';
const qaFront = qaEntry + ' .mai-grid.entries.entries-grid > .entries-wrap > article.entry.entry-grid.type-post:has(> .entry-wrap > h3.entry-title > a.entry-title-link[href])';
const qaBounded = withinListing({ '.entry-content': qaEntry });
const qaByline = '.entry-wrap > .entry-meta.entry-meta-before-content > .entry-author > a.entry-author-link[rel="author"]:only-of-type[href="https://www.quiantella.it/author/francesco-matteini/"]';
const colliPage = 'body.home.page.page-id-862:not(.single) article#post-862.page.type-page.ast-article-single:not(.type-post)';
const colliEntry = colliPage + ' > div.entry-content';
const colliListing = colliEntry + ' > div.elementor.elementor-862 .elementor-widget-uael-posts div.uael-post-wrapper';
const colliFront = colliListing + ':has(> .uael-post__bg-wrap > a.uael-post__complete-box-overlay[href])' +
  ':has(> .uael-post__bg-wrap > .uael-post__inner-wrap > .uael-post__thumbnail > a[href])';
const colliBounded = withinListing({ '.ast-article-single': colliPage, '.entry-content': colliEntry });
const colliTerms = ':is(.uael-post__thumbnail,.uael-post__terms-wrap) > .uael-post__terms > a.uael-listing__terms-link:only-of-type';
const colliByline = '.uael-post__content-wrap > .uael-post__meta-data > .uael-post__author > a[rel="author"]:only-of-type';
const colliMetadata = [
  ['category', colliTerms, ['attualita', 'cronaca', 'sport']],
  ['author', colliByline, ['redazione', 'matteo-merciai', 'lorenzo-topello']],
].map(([route, slot, slugs]) => {
  const prefix = `https://daicollifiorentini.it/${route}/`;
  const href = `[href^="${prefix}"]`;
  const allowed = slugs.map(slug => `[href="${prefix}${slug}/"]`).join(',');
  // Factor the full check out of the repeated article identities. Both an
  // exact destination and its corresponding metadata slot are mandatory.
  return { href, guard: `:not(:has(a${href}:not(${slot}:is(${allowed}))))` };
});
// Always identify a card by its title/overlay. Never exempt a second article.
const gdcImageBadge = '.td-module-container > .td-image-container > a.td-post-category:only-of-type';
const gdcDateBadge = '.td-module-meta-info > .td-editor-date > a.td-post-category:only-of-type';
const gdcSlideBadge = '.td-slide-meta > .slide-meta-cat > a:only-of-type';
function sectionGuard(layout, origin) {
  const badge = layout.includes('.td_module_slide') ? gdcSlideBadge
    : layout.includes('.td_module_flex') ? gdcImageBadge + ',' + gdcDateBadge : gdcImageBadge;
  return `:not(:has(a[href^="${origin}/categoria/"]:not(${badge})))`;
}
const layouts = {
  gdc: [
    'body.home .td_module_flex.td_module_wrap.td-cpt-post:has(> .td-module-container > .td-module-meta-info > h3.td-module-title > a[href])',
    'body.home .td_module_slide.td-cpt-post:has(> .td-slide-meta > h3.td-module-title > a[href])',
    'body.search .tdb_module_loop.td_module_wrap.td-cpt-post:has(> .td-module-container > .td-module-meta-info > h3.td-module-title > a[href])',
    'body:is(.search,.single) .vc_widget_sidebar .td_module_slide.td-cpt-post:has(> .td-slide-meta > h3.td-module-title > a[href])',
    'body.single .tdb-single-related-posts .tdb_module_related.td_module_wrap:has(> .td-module-container > .td-module-meta-info > h3.td-module-title > a[href])',
  ],
  quiantella: [
    'body.home article.entry.entry-grid.type-post:has(> .entry-wrap > h3.entry-title > a.entry-title-link[href])',
    qaFront,
    'body.search article.entry.entry-archive.type-post:has(> .entry-wrap > h2.entry-title > a.entry-title-link[href])',
    'body.single #jp-relatedposts > .jp-relatedposts-items > .jp-relatedposts-post:has(> h4.jp-relatedposts-post-title > a.jp-relatedposts-post-a[href])',
  ],
  colli: [
    'body.home div.uael-post-wrapper:has(a.uael-post__complete-box-overlay[href])',
    colliFront,
    'body.search-results article.elementor-post:has(.elementor-post__title > a[href])',
  ],
  firenze: [
    'article.thumb-info:not(a *):has(> .row > div > .thumb-info-caption-text > :is(h2,h4) > a[href])',
  ],
};
export const NATIVE_GROUP_SIZE = 32;
export const nativeLayoutCount = site => layouts[site].length + (site === 'firenze' ? 1 : 0);

export function nativeRules(site, origin, paths) {
  const domain = new URL(origin).hostname.replace(/^www\./, '');
  // Root-relative paths resolve safely with no base or a canonical root base.
  // Any foreign/directory base, including later changes, makes all rules inert.
  const base = `html:not(:has(base[href]:not([href=""],[href="/"],[href="${origin}"],[href="${origin}/"]))) `;
  const rules = [];
  for (let offset = 0; offset < paths.length; offset += NATIVE_GROUP_SIZE) {
    // Factor repeated layout guards while retaining SAME-PATH identity. The
    // cheap positive gate limits expensive wrapper checks to this small group.
    // A union-only negative gate would wrongly accept two different paths.
    const group = paths.slice(offset, offset + NATIVE_GROUP_SIZE);
    const identities = group.map(p => `[href="${p}"],[href="${origin}${p}"]`);
    const hrefs = identities.join(',');
    const samePath = identities.map((h, i) => {
      // GDC articles use /section/slug/. Couple the exact badge URL to this
      // identity, not to the union of every section in the CSS group.
      const section = site === 'gdc' && group[i].match(/^\/([a-z0-9-]+)\/[^/]+\/$/)?.[1];
      const category = section ? `,[href="${origin}/categoria/${section}/"]` : '';
      return `:not(:has(a[href]:not(${h}${category})))`;
    }).join(',');
    for (const layout of layouts[site]) {
      // Keep the concrete card class outside :is(): browsers can index it and
      // avoid evaluating a relational selector against every node in the page.
      const guard = site === 'gdc' ? sectionGuard(layout, origin)
        : layout === colliFront ? colliMetadata.map(m => m.guard).join('') : '';
      const bounds = layout === colliFront ? colliBounded : layout === qaFront ? qaBounded : bounded;
      let metadata = '';
      if (layout === colliFront) metadata = colliMetadata.map(m => m.href).join(',');
      if (site === 'quiantella' && layout.includes('article.entry')) metadata = qaByline;
      const matches = metadata ? identities.map(h => `:not(:has(a[href]:not(${h},${metadata})))`).join(',') : samePath;
      rules.push(`${domain}##${base}${layout.replace('[href]', `:is(${hrefs})`)}${bounds}${guard}:is(${matches})`);
    }
    if (site === 'firenze') {
      // Outer links contain one whole article or one image. Wrapperless search
      // siblings have no stable boundary and are deliberately unsupported.
      rules.push(`${domain}##${base}:is(a:has(> article.thumb-info:only-child),:is(aside,.sidebar) a:has(> img:only-child)):is(${hrefs})${outsideBody}:not(:has(a[href]))`);
    }
  }
  return rules;
}
