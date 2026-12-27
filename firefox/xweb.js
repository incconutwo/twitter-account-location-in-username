// ─────────────────────────────────────────────────────────────
//  X's rebuilt web app (<html data-app-version="…">)
//  It renders no data-testid attributes, so posts and their authors are found
//  by structure and marked with our own data-tf-* attributes. The classic app
//  is left to the existing selectors in content.js.
// ─────────────────────────────────────────────────────────────
const XWeb = (() => {
  const HANDLE = /^@([A-Za-z0-9_]{1,15})$/;
  const QUOTE = '[role="link"][data-href]';
  const POST_TEXT = 'div[dir="auto"][lang], div[dir="auto"].whitespace-pre-wrap';

  const isActive = () => document.documentElement.hasAttribute('data-app-version');

  // A quoted post is an <article> nested in another; only the outer one is a post
  function outermostArticle(el) {
    let post = el.closest('article');
    for (let up = post?.parentElement?.closest('article'); up; up = up.parentElement?.closest('article')) post = up;
    return post;
  }

  function handleIn(scope) {
    for (const span of scope.querySelectorAll('span[dir="ltr"]')) {
      if (span.closest('.tf-flag')) continue;
      const m = span.textContent.trim().match(HANDLE);
      if (m) return m[1];
    }
    return null;
  }

  // Quote cards and @mentions in the text never name the post's author
  function isForeign(el, article) {
    if (el.closest('article') !== article) return true;
    for (const selector of [QUOTE, POST_TEXT]) {
      const wrap = el.closest(selector);
      if (wrap && article.contains(wrap)) return true;
    }
    return false;
  }

  const linksTo = (el, handle) => {
    const href = `/${handle}`.toLowerCase();
    return [el, ...el.querySelectorAll('a[href]')].some(a => a.getAttribute('href')?.toLowerCase() === href);
  };

  // block: avatar + name + handle (X's hover-card trigger). The badge goes right
  // after it, so hovering the badge doesn't open X's card.
  function findAuthor(article) {
    const blocks = [
      ...article.querySelectorAll('[data-anchor-to-hovered-child]'),
      ...Array.from(article.querySelectorAll('[id$="-author"]'), line => line.parentElement),
    ];
    for (const block of blocks) {
      if (isForeign(block, article) || block.parentElement === article) continue;
      // A display name can look like "@someone": only trust a handle the block links to
      for (const span of block.querySelectorAll('span[dir="ltr"]')) {
        const handle = span.textContent.trim().match(HANDLE)?.[1];
        if (handle && linksTo(block, handle)) return { block, handle };
      }
    }
    // Fallback: the profile link whose text is "@handle"
    for (const link of article.querySelectorAll('a[href^="/"]')) {
      if (isForeign(link, article)) continue;
      const handle = handleIn(link);
      if (handle && linksTo(link, handle)) {
        return { block: link, handle };
      }
    }
    return null;
  }

  function mark(article) {
    const author = findAuthor(article);
    if (!author) return null;   // not fully rendered yet; a later mutation retries
    const group = author.block.parentElement;
    if (!group.hasAttribute('data-tf-name')) {
      article.querySelectorAll('[data-tf-name], [data-tf-block]').forEach(el => {
        el.removeAttribute('data-tf-name');
        el.removeAttribute('data-tf-block');
      });
    }
    article.setAttribute('data-tf-post', '');
    group.setAttribute('data-tf-name', author.handle);
    author.block.setAttribute('data-tf-block', '');
    return { article, handle: author.handle };
  }

  // All ready posts at, around or below `root`
  function scan(root) {
    const outer = outermostArticle(root);
    const articles = outer
      ? [outer]
      : Array.from(root.querySelectorAll('article')).filter(a => outermostArticle(a) === a);
    return articles.map(mark).filter(Boolean);
  }

  return { isActive, scan };
})();
