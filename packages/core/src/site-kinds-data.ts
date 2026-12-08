// Hand-curated list of well-known sites by kind, keyed by registrable domain (or a host whose own subdomain is the
// site, such as docs.python.org). A site that is not here has no kind. Lowercase, no scheme, no port.
export const SITE_KINDS = ['news', 'shopping', 'docs'] as const;
export type SiteKind = (typeof SITE_KINDS)[number];

const NEWS = [
  'nytimes.com', 'washingtonpost.com', 'wsj.com', 'theguardian.com', 'bbc.com', 'bbc.co.uk', 'cnn.com', 'reuters.com',
  'apnews.com', 'npr.org', 'bloomberg.com', 'ft.com', 'economist.com', 'theatlantic.com', 'newyorker.com', 'wired.com',
  'theverge.com', 'techcrunch.com', 'arstechnica.com', 'engadget.com', 'cnet.com', 'forbes.com', 'businessinsider.com',
  'usatoday.com', 'latimes.com', 'nbcnews.com', 'cbsnews.com', 'abcnews.go.com', 'foxnews.com', 'politico.com', 'axios.com',
  'vox.com', 'slate.com', 'huffpost.com', 'buzzfeednews.com', 'time.com', 'newsweek.com', 'independent.co.uk',
  'telegraph.co.uk', 'dailymail.co.uk', 'thetimes.co.uk', 'aljazeera.com', 'dw.com', 'lemonde.fr', 'spiegel.de',
  'japantimes.co.jp', 'smh.com.au', 'abc.net.au', 'cbc.ca', 'theglobeandmail.com', 'scmp.com', 'timesofindia.indiatimes.com',
  'thehindu.com', 'news.ycombinator.com', 'sfchronicle.com', 'chicagotribune.com', 'bostonglobe.com', 'seattletimes.com',
  'nypost.com', 'vice.com', 'theintercept.com', 'propublica.org', 'motherjones.com', 'thehill.com', 'rollingstone.com',
  'variety.com', 'espn.com', 'theathletic.com',
];

const SHOPPING = [
  'amazon.com', 'amazon.co.uk', 'amazon.de', 'amazon.ca', 'amazon.co.jp', 'amazon.fr', 'amazon.in', 'ebay.com', 'etsy.com',
  'walmart.com', 'target.com', 'bestbuy.com', 'costco.com', 'homedepot.com', 'lowes.com', 'wayfair.com', 'ikea.com',
  'macys.com', 'nordstrom.com', 'kohls.com', 'zappos.com', 'nike.com', 'adidas.com', 'rei.com', 'sephora.com', 'ulta.com',
  'newegg.com', 'bhphotovideo.com', 'adorama.com', 'overstock.com', 'chewy.com', 'wish.com', 'aliexpress.com',
  'alibaba.com', 'temu.com', 'shein.com', 'zalando.com', 'asos.com', 'argos.co.uk', 'johnlewis.com', 'currys.co.uk',
  'otto.de', 'rakuten.com', 'mercari.com', 'poshmark.com', 'depop.com', 'stockx.com', 'goat.com', 
  'bedbathandbeyond.com', 'crateandbarrel.com', 'westelm.com', 'potterybarn.com', 'uniqlo.com', 'hm.com', 'zara.com',
  'gap.com', 'oldnavy.com', 'jcrew.com', 'llbean.com', 'patagonia.com', 'thenorthface.com', 'thomann.de', 'sweetwater.com', 'guitarcenter.com', 'reverb.com',
];

const DOCS = [
  'developer.mozilla.org', 'docs.python.org', 'docs.djangoproject.com', 'nodejs.org', 'react.dev', 'vuejs.org',
  'angular.dev', 'svelte.dev', 'nextjs.org', 'typescriptlang.org', 'rust-lang.org', 'doc.rust-lang.org', 'go.dev',
  'pkg.go.dev', 'docs.oracle.com', 'learn.microsoft.com', 'docs.microsoft.com', 'developer.apple.com',
  'developer.android.com', 'docs.aws.amazon.com', 'kubernetes.io', 'docs.docker.com', 'docs.github.com',
  'docs.gitlab.com', 'git-scm.com', 'postgresql.org', 'sqlite.org', 'redis.io', 'dev.mysql.com',
  'tailwindcss.com', 'getbootstrap.com', 'webpack.js.org', 'vitejs.dev', 'vite.dev', 'eslint.org', 'jestjs.io',
  'playwright.dev', 'pytorch.org', 'tensorflow.org', 'numpy.org', 'pandas.pydata.org', 'scikit-learn.org',
  'readthedocs.io', 'readthedocs.org', 'docs.rs', 'docs.anthropic.com', 'platform.openai.com', 'developers.cloudflare.com', 'docs.stripe.com', 'devdocs.io', 'man7.org', 'cppreference.com',
  'ruby-doc.org', 'php.net', 'kotlinlang.org', 'swift.org', 'dart.dev', 'flutter.dev', 'electronjs.org',
];

function table(kind: SiteKind, hosts: readonly string[]): Array<[string, SiteKind]> {
  return hosts.map((h): [string, SiteKind] => [h, kind]);
}

// A host listed under two kinds would be a mistake in the lists above: the first entry wins, and the harness
// checks there is none.
export const SITE_KIND_ENTRIES: ReadonlyArray<readonly [string, SiteKind]> = [
  ...table('news', NEWS), ...table('shopping', SHOPPING), ...table('docs', DOCS),
];
