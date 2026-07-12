const express = require('express');
const cors = require('cors');
const fetch = (...args) => import('node-fetch').then(({default: f}) => f(...args));
const Parser = require('rss-parser');

const app = express();
const parser = new Parser({
  headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': 'application/rss+xml, application/xml, text/xml, */*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache'
  },
  timeout: 15000,
  maxRedirects: 5
});
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

// ── CONFIG ──
const GHOST_URL = process.env.GHOST_URL || 'https://copywithkunal.ghost.io';
const GHOST_ADMIN_KEY = process.env.GHOST_ADMIN_KEY || '';

// ── RSS SOURCES — multiple fallback URLs per source ──
const RSS_SOURCES = [
  { 
    id: 'afaqs', name: 'afaqs', 
    urls: [
      'https://www.afaqs.com/rss/news.xml',
      'https://www.afaqs.com/rss/advertising.xml',
      'https://www.afaqs.com/rss/media.xml'
    ]
  },
  { 
    id: 'e4m', name: 'e4m', 
    urls: [
      'https://www.exchange4media.com/rss/news.xml',
      'https://www.exchange4media.com/rss/advertising-news.xml',
      'https://www.exchange4media.com/rss/digital-news.xml'
    ]
  },
  { 
    id: 'campaign', name: 'Campaign India', 
    urls: [
      'https://www.campaignindia.in/rss',
      'https://www.campaignindia.in/rss/news',
      'https://www.campaignindia.in/feed'
    ]
  },
  { 
    id: 'storyboard', name: 'Storyboard18', 
    urls: [
      'https://www.storyboard18.com/feed',
      'https://www.storyboard18.com/rss',
      'https://www.storyboard18.com/feed/news'
    ]
  }
];

// ── TAG GUESSER ──
function guessTag(title, desc) {
  const text = (title + ' ' + desc).toLowerCase();
  if (/\bai\b|artificial intel|machine learn|genai|generative|chatgpt|llm/.test(text)) return 'AI & Tech';
  if (/pitch|win|account|mandate|retained|appoint|hires?|joins?|exits?|promoted|elevation|named/.test(text)) return 'Agency News';
  if (/campaign|ad film|tvc|commercial|launch|creative|brand film/.test(text)) return 'Campaigns';
  if (/tv|television|ott|streaming|ctv|hotstar|jiocinema|netflix|print|radio|newspaper/.test(text)) return 'Media';
  if (/data|report|ficci|madison|dentsu|survey|research|spend|crore|revenue|market/.test(text)) return 'Data';
  if (/opinion|view|column|perspective|analysis|why/.test(text)) return 'Opinion';
  if (/global|wpp|publicis|omnicom|interpublic|cannes|festival|international/.test(text)) return 'Global';
  return 'Agency News';
}

// ── GHOST JWT TOKEN ──
function generateGhostToken() {
  const [id, secret] = GHOST_ADMIN_KEY.split(':');
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: id })).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ iat: now, exp: now + 300, aud: '/admin/' })).toString('base64url');
  const crypto = require('crypto');
  const signature = crypto.createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(`${header}.${payload}`)
    .digest('base64url');
  return `${header}.${payload}.${signature}`;
}

// ── HEALTH CHECK ──
app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'copywithkunal editorial backend', version: '1.0' });
});

// ── SCAN RSS ──
app.get('/api/scan', async (req, res) => {
  const results = [];
  for (const source of RSS_SOURCES) {
    let fetched = false;
    for (const url of source.urls) {
      try {
        console.log(`Trying ${source.name}: ${url}`);
        const feed = await parser.parseURL(url);
        if (feed.items && feed.items.length) {
          const items = feed.items.slice(0, 10).map(item => ({
            id: Buffer.from(item.link || item.title || '').toString('base64').slice(0, 16),
            source: source.id,
            sourceName: source.name,
            title: item.title || '',
            excerpt: (item.contentSnippet || item.content || item.summary || '').slice(0, 250),
            link: item.link || '',
            pubDate: item.pubDate || item.isoDate || '',
            tag: guessTag(item.title || '', item.contentSnippet || ''),
            status: 'pending',
            rewrite: null,
            isFallback: false
          }));
          results.push(...items);
          console.log(`✓ ${items.length} stories from ${source.name} via ${url}`);
          fetched = true;
          break;
        }
      } catch (e) {
        console.log(`✗ Failed ${url}: ${e.message}`);
      }
    }
    if (!fetched) {
      console.log(`✗ All URLs failed for ${source.name}`);
    }
  }
  res.json({ stories: results, count: results.length, timestamp: new Date().toISOString() });
});

// ── PUBLISH TO GHOST ──
app.post('/api/publish', async (req, res) => {
  const { title, html, tag, excerpt, status, author } = req.body;
  if (!title) return res.status(400).json({ error: 'Title is required' });
  if (!GHOST_ADMIN_KEY) return res.status(500).json({ error: 'Ghost Admin Key not configured' });

  try {
    const token = generateGhostToken();
    const post = {
      title,
      html: html || `<p>${excerpt || ''}</p>`,
      status: status || 'draft',
      excerpt: excerpt || '',
      tags: [{ name: tag || 'Agency News' }],
      authors: [{ name: author || 'Kunal Kumar' }]
    };

    const response = await fetch(`${GHOST_URL}/ghost/api/admin/posts/`, {
      method: 'POST',
      headers: {
        'Authorization': `Ghost ${token}`,
        'Content-Type': 'application/json',
        'Accept-Version': 'v5.0'
      },
      body: JSON.stringify({ posts: [post] })
    });

    const data = await response.json();
    if (!response.ok) {
      console.error('Ghost error:', data);
      return res.status(response.status).json({ error: data.errors?.[0]?.message || 'Ghost publish failed' });
    }

    const published = data.posts?.[0];
    console.log(`✓ Published: ${published.title} (${published.status})`);
    res.json({ success: true, post: { id: published.id, title: published.title, url: published.url, status: published.status } });
  } catch (e) {
    console.error('Publish error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── BULK PUBLISH ──
app.post('/api/publish-bulk', async (req, res) => {
  const { posts } = req.body;
  if (!posts || !posts.length) return res.status(400).json({ error: 'No posts provided' });

  const results = [];
  for (const post of posts) {
    try {
      const token = generateGhostToken();
      const response = await fetch(`${GHOST_URL}/ghost/api/admin/posts/`, {
        method: 'POST',
        headers: {
          'Authorization': `Ghost ${token}`,
          'Content-Type': 'application/json',
          'Accept-Version': 'v5.0'
        },
        body: JSON.stringify({ posts: [{ title: post.title, html: post.html || `<p>${post.excerpt || ''}</p>`, status: post.status || 'draft', excerpt: post.excerpt || '', tags: [{ name: post.tag || 'Agency News' }], authors: [{ name: post.author || 'Kunal Kumar' }] }] })
      });
      const data = await response.json();
      if (response.ok) {
        results.push({ success: true, title: post.title, url: data.posts?.[0]?.url });
      } else {
        results.push({ success: false, title: post.title, error: data.errors?.[0]?.message });
      }
      await new Promise(r => setTimeout(r, 300));
    } catch (e) {
      results.push({ success: false, title: post.title, error: e.message });
    }
  }
  res.json({ results, published: results.filter(r => r.success).length, failed: results.filter(r => !r.success).length });
});

// ── GET GHOST STATS ──
app.get('/api/stats', async (req, res) => {
  if (!GHOST_ADMIN_KEY) return res.status(500).json({ error: 'Ghost Admin Key not configured' });
  try {
    const token = generateGhostToken();
    const [postsRes, draftsRes] = await Promise.all([
      fetch(`${GHOST_URL}/ghost/api/admin/posts/?limit=1&filter=status:published`, { headers: { 'Authorization': `Ghost ${token}`, 'Accept-Version': 'v5.0' } }),
      fetch(`${GHOST_URL}/ghost/api/admin/posts/?limit=1&filter=status:draft`, { headers: { 'Authorization': `Ghost ${token}`, 'Accept-Version': 'v5.0' } })
    ]);
    const postsData = await postsRes.json();
    const draftsData = await draftsRes.json();
    res.json({ published: postsData.meta?.pagination?.total || 0, drafts: draftsData.meta?.pagination?.total || 0 });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.listen(PORT, () => console.log(`copywithkunal backend running on port ${PORT}`));
