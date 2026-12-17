const fetch = require('node-fetch');
const Digest = require('../models/Digest');
const { getTodayIST, getDaysAgoIST } = require('../utils/dateIST');
const { cleanNewsText, enrichDigestSections } = require('./aiService');

const NEWS_API_KEY = process.env.NEWS_API_KEY;
const BASE_URL = 'https://newsapi.org/v2';

/**
 * Premium royalty-free stock images from Unsplash so cards never appear empty.
 */
const categoryStockImages = {
  Jobs:          'https://images.unsplash.com/photo-1486312338219-ce68d2c6f44d?auto=format&fit=crop&w=600&q=80',
  AI:            'https://images.unsplash.com/photo-1677442136019-21780efad99a?auto=format&fit=crop&w=600&q=80',
  Cybersecurity: 'https://images.unsplash.com/photo-1550751827-4bd374c3f58b?auto=format&fit=crop&w=600&q=80',
  Software:      'https://images.unsplash.com/photo-1555066931-4365d14bab8c?auto=format&fit=crop&w=600&q=80',
  Cloud:         'https://images.unsplash.com/photo-1544197150-b99a580bb7a8?auto=format&fit=crop&w=600&q=80',
  IT:            'https://images.unsplash.com/photo-1518770660439-4636190af475?auto=format&fit=crop&w=600&q=80',
  Technology:    'https://images.unsplash.com/photo-1519389950473-47ba0277781c?auto=format&fit=crop&w=600&q=80',
  Science:       'https://images.unsplash.com/photo-1451187580459-43490279c0fa?auto=format&fit=crop&w=600&q=80',
  Education:     'https://images.unsplash.com/photo-1523050854058-8df90110c9f1?auto=format&fit=crop&w=600&q=80',
  Research:      'https://images.unsplash.com/photo-1532094349884-543bc11b234d?auto=format&fit=crop&w=600&q=80',
  Business:      'https://images.unsplash.com/photo-1460925895917-afdab827c52f?auto=format&fit=crop&w=600&q=80',
  General:       'https://images.unsplash.com/photo-1454165804606-c3d57bc86b40?auto=format&fit=crop&w=600&q=80',
};

const getCategoryStockImage = (category) => {
  return categoryStockImages[category] || categoryStockImages.General;
};

const decodeXmlEntities = (str = '') => {
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
};

// ── Robust Deduplication Helpers (Exact URL + Normalized Title + Fuzzy Overlap) ──
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'are', 'not', 'but', 'you', 'all', 'can', 'had', 'her',
  'was', 'one', 'our', 'out', 'day', 'get', 'has', 'him', 'his', 'how', 'its',
  'may', 'now', 'old', 'see', 'two', 'way', 'who', 'per', 'via', 'use', 'off',
  'with', 'that', 'this', 'from', 'into', 'over', 'amid', 'after', 'before',
  'about', 'india', 'indian', 'news', 'today', 'latest', 'report', 'reports',
  'says', 'said', 'will', 'have', 'been', 'more', 'most', 'your', 'their',
  'what', 'when', 'where', 'here', 'why', 'than', 'only', 'also', 'added',
  'first', 'new', 'big', 'top', 'year', 'years', '2025', '2026', '2027',
]);

const normalizeTitleExact = (title = '') => {
  return cleanNewsText(title)
    .toLowerCase()
    .replace(/['’"“”]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
};

const extractTitleTokens = (title = '') => {
  const words = normalizeTitleExact(title).split(' ');
  const tokens = new Set();
  for (const w of words) {
    if (w.length >= 3 && !STOP_WORDS.has(w)) {
      tokens.add(w);
    }
  }
  return tokens;
};

const canonicalizeUrl = (rawUrl = '') => {
  try {
    const u = new URL(rawUrl);
    u.search = '';
    u.hash = '';
    return u.toString().toLowerCase();
  } catch {
    return String(rawUrl).toLowerCase().trim();
  }
};

const isFuzzyTitleDuplicate = (candidateTokens, existingTokenSets) => {
  if (!candidateTokens || candidateTokens.size < 2) return false;
  for (const existingSet of existingTokenSets) {
    if (existingSet.size < 2) continue;
    let overlap = 0;
    for (const tok of candidateTokens) {
      if (existingSet.has(tok)) overlap++;
    }
    const minLen = Math.min(candidateTokens.size, existingSet.size);
    if (minLen === 2 && overlap === 2) {
      return true;
    }
    // If >= 60% of meaningful words match (and at least 3 distinct shared words), treat as duplicate/syndicated story
    if (minLen >= 3 && overlap >= 3 && overlap / minLen >= 0.60) {
      return true;
    }
  }
  return false;
};

/**
 * Create shared deduplication state seeded with ALL articles from the last N days of digests
 * (regardless of status: sent/failed/draft — excludes today's current date only if regenerating today).
 */
const createDedupTracker = async (days = 7, excludeDate = null) => {
  const seenUrls = new Set();
  const seenTitles = new Set();
  const tokenSets = [];

  try {
    const query = excludeDate ? { date: { $lt: excludeDate } } : {};
    const recentDigests = await Digest.find(query)
      .sort({ date: -1 })
      .limit(days)
      .select('date itNews educationNews generalNews');

    for (const digest of recentDigests) {
      for (const section of [digest.itNews, digest.educationNews, digest.generalNews]) {
        if (!section) continue;
        for (const article of section) {
          if (article.url) seenUrls.add(canonicalizeUrl(article.url));
          if (article.title) {
            const norm = normalizeTitleExact(article.title);
            if (norm) seenTitles.add(norm);
            const toks = extractTitleTokens(article.title);
            if (toks.size >= 2) tokenSets.push(toks);
          }
        }
      }
    }
    console.log(`   📋 Loaded ${seenTitles.size} unique historical titles across last ${recentDigests.length} digests (7-day + cross-section dedup)`);
  } catch (err) {
    console.warn('   ⚠️ Could not load recent digest history for dedup:', err.message);
  }

  return {
    isDuplicate(url, title) {
      const cUrl = canonicalizeUrl(url);
      const norm = normalizeTitleExact(title);
      if (!norm) return true;
      if (cUrl && seenUrls.has(cUrl)) return true;
      if (seenTitles.has(norm)) return true;
      const toks = extractTitleTokens(title);
      if (isFuzzyTitleDuplicate(toks, tokenSets)) return true;
      return false;
    },
    markUsed(url, title) {
      const cUrl = canonicalizeUrl(url);
      const norm = normalizeTitleExact(title);
      if (cUrl) seenUrls.add(cUrl);
      if (norm) seenTitles.add(norm);
      const toks = extractTitleTokens(title);
      if (toks.size >= 2) tokenSets.push(toks);
    },
  };
};

/**
 * Safe NewsAPI JSON fetcher with timeout
 */
const safeFetchArticles = async (url) => {
  if (!NEWS_API_KEY) {
    console.warn('⚠️ NEWS_API_KEY is not defined in environment variables.');
    return [];
  }
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 9000);
  try {
    const response = await fetch(url, { signal: controller.signal });
    clearTimeout(timeoutId);
    if (!response.ok) {
      console.warn(`NewsAPI non-ok response: ${response.status}`);
      return [];
    }
    const data = await response.json();
    if (data.status !== 'ok') {
      console.warn('NewsAPI status warning:', data.message);
      return [];
    }
    return data.articles || [];
  } catch (error) {
    clearTimeout(timeoutId);
    console.error('Error fetching from NewsAPI:', error.message);
    return [];
  }
};

/**
 * Fetch real-time India-focused news from Google News India RSS
 */
const safeFetchGoogleNewsRSS = async (searchQuery, markAsIndia = true, limit = 20) => {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 9000);
  try {
    const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(`(${searchQuery}) when:2d`)}&hl=en-IN&gl=IN&ceid=IN:en`;
    const response = await fetch(rssUrl, {
      headers: { 'User-Agent': 'NexBrief/1.0 (+https://nexbrief-news.onrender.com)' },
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    if (!response.ok) return [];

    const xml = await response.text();
    const itemMatches = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
    const articles = [];
    const maxAgeMs = 3 * 24 * 60 * 60 * 1000;

    for (const block of itemMatches) {
      if (articles.length >= limit) break;
      const rawTitle = (block.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '';
      const rawLink = (block.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '';
      const rawPub = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '';
      const rawSource = (block.match(/<source[^>]*>([\s\S]*?)<\/source>/) || [])[1] || '';

      const sourceName = cleanNewsText(decodeXmlEntities(rawSource)) || 'India News';
      let title = cleanNewsText(decodeXmlEntities(rawTitle));
      if (sourceName && title.endsWith(` - ${sourceName}`)) {
        title = title.slice(0, -(` - ${sourceName}`.length)).trim();
      } else {
        title = title.replace(/\s+-\s+[^-]+$/, '').trim();
      }

      const url = decodeXmlEntities(rawLink).trim();
      if (!title || !url || !/^https?:\/\//i.test(url)) continue;

      const pubDate = rawPub ? new Date(rawPub) : new Date();
      if (Number.isNaN(pubDate.getTime()) || Date.now() - pubDate.getTime() > maxAgeMs) continue;

      articles.push({
        title,
        description: `Published by ${sourceName}. Open full coverage for complete details, deadlines, and technical breakdown.`,
        url,
        urlToImage: null,
        source: { name: sourceName },
        publishedAt: pubDate.toISOString(),
        _forceIndia: markAsIndia,
      });
    }

    return articles;
  } catch (err) {
    clearTimeout(timeoutId);
    console.warn('Google News RSS warning:', err.message);
    return [];
  }
};

/**
 * STRICT RELEVANCE FILTER (Blocks gaming, entertainment, sports, politics op-eds, package upload spam, irrelevant junk)
 */
const IRRELEVANT_KEYWORDS = [
  'gta', 'grand theft auto', 'playstation', 'xbox', 'nintendo', 'gaming',
  'game review', 'esports', 'twitch', 'streamer', 'fortnite', 'minecraft',
  'valorant', 'pubg', 'free fire', 'call of duty', 'elden ring', 'steam sale',
  'movie', 'film', 'trailer', 'celebrity', 'actor', 'actress', 'singer',
  'music album', 'box office', 'ott release', 'web series', 'reality show',
  'reality tv', 'talk show', 'award show', 'oscar', 'grammy', 'golden globe',
  'cricket', 'ipl', 'football', 'fifa', 'nba', 'tennis', 'wrestling', 'wwe',
  'icc', 'bcci', 'olympics', 'asian games', 'sports match', 'khel mahakumbh',
  'unveils mascot', 'mascot of', 'sports festival',
  'bollywood', 'fashion', 'beauty tips', 'recipe', 'cooking', 'horoscope',
  'astrology', 'zodiac', 'makeup', 'skincare', 'diet', 'weight loss',
  'leaked video', 'leaked photos', 'viral video', 'meme', 'tiktok viral',
  'election rally', 'vote bank', 'voters weigh', 'political party', 'minister speech',
  'democrats', 'republicans', 'gop ', 'gop.', 'senator', 'congressman',
  'white house', 'oval office', 'partisan', 'new york post', 'breitbart',
  'trump', 'bjp', 'oppn ', 'undermining democratic',
  'khabarhub', 'nepal', 'kathmandu', 'disaster shelter', 'cyclone shelter',
  'jsw motors', 'maiden car venture', 'handouts to a system',
  'pypi.org', 'added to pypi', 'npmjs.com', 'crates.io', 'rubygems.org', 'packagist.org',
];

const PACKAGE_RELEASE_TITLE_REGEX = /^[a-z0-9][a-z0-9._-]{1,50}\s+v?\d+\.\d+(?:\.\d+)*(?:[a-z0-9._-]*)?$/i;

// Block any non-Latin scripts (Chinese, Japanese, Korean, Thai, Arabic/Persian, Cyrillic, Hebrew, Greek, Indic, fullwidth CJK punct)
const NON_ENGLISH_SCRIPT_REGEX = /[\u0370-\u03ff\u0400-\u04ff\u0590-\u05ff\u0600-\u08ff\u0900-\u0d7f\u0e00-\u0e7f\u1100-\u11ff\u3000-\u30ff\u3130-\u318f\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/;

// Distinct non-English function words (require >= 2 matches so loanwords/names never false-positive)
const FOREIGN_STOPWORDS = new Set([
  'pour', 'avec', 'dans', 'sont', 'cette', 'nous', 'vous', 'selon', 'nouvelle', 'nouveau', 'après', 'être',
  'como', 'sobre', 'cuando', 'donde', 'pero', 'también', 'según', 'hacer', 'puede', 'desde', 'ahora', 'empresa',
  'wird', 'nicht', 'eine', 'einer', 'einem', 'sich', 'über', 'durch', 'gegen', 'werden', 'kann', 'auch', 'noch', 'unter', 'wenn', 'dass', 'für',
  'adalah', 'untuk', 'dengan', 'yang', 'akan', 'pada', 'dalam', 'bisa', 'tidak', 'dari', 'secara', 'lebih', 'sebagai', 'sudah',
  'nella', 'della', 'sono', 'anche', 'perché', 'questo', 'questa', 'pela', 'pelo', 'não', 'você', 'muito',
]);

const isEnglishArticle = (title, description, source = '') => {
  const cleanTitle = cleanNewsText(title || '');
  const cleanDesc = cleanNewsText(description || '');
  const cleanSource = cleanNewsText(source || '');
  const combined = `${cleanTitle} ${cleanDesc} ${cleanSource}`;

  if (NON_ENGLISH_SCRIPT_REGEX.test(combined)) return false;

  // Reject articles whose headline contains no ASCII English words
  if (!/[a-zA-Z]{2,}/.test(cleanTitle)) return false;

  // Reject Latin-script non-English articles (heavy diacritics or 2+ foreign function words)
  const accentedMatches = `${cleanTitle} ${cleanDesc}`.match(/[\u00c0-\u024f]/g) || [];
  if (accentedMatches.length >= 3) return false;

  const words = `${cleanTitle} ${cleanDesc}`.toLowerCase().match(/\p{L}{3,}/gu) || [];
  const foreignHits = new Set();
  for (const w of words) {
    if (FOREIGN_STOPWORDS.has(w)) foreignHits.add(w);
    if (foreignHits.size >= 2) return false;
  }

  return true;
};

const isRelevantArticle = (title, description, source, url = '') => {
  const cleanTitle = cleanNewsText(title || '');
  if (PACKAGE_RELEASE_TITLE_REGEX.test(cleanTitle)) return false;
  if (!isEnglishArticle(cleanTitle, description, source)) return false;
  const text = `${cleanTitle} ${description || ''} ${source || ''} ${url || ''}`.toLowerCase();
  return !IRRELEVANT_KEYWORDS.some((kw) => text.includes(kw));
};

/**
 * Section-specific topic validators so unrelated articles cannot leak into IT or Education.
 */
const IT_TOPIC_REGEX = /\b(ai|artificial intelligence|machine learning|llm|chatgpt|openai|gemini|claude|copilot|software|developer|developers|coding|programming|python|javascript|typescript|react|node\.js|flutter|rust|java|github|open source|framework|api|sdk|cybersecurity|cyber|data breach|ransomware|malware|vulnerability|zero-day|zero day|cert-in|cloud|aws|azure|google cloud|devops|docker|kubernetes|microservice|tcs|infosys|wipro|hcl|hcltech|cognizant|accenture|tech mahindra|capgemini|ltimindtree|it hiring|tech hiring|tech job|software engineer|internship|fresher|campus placement|off-campus|semiconductor|nvidia|chipmaker|tech layoff|saas|startup|tech sector|database|sql|mongodb|data center)\b/i;

const EDU_TOPIC_REGEX = /\b(university|college|campus|student|students|degree|education|edtech|b\.tech|m\.tech|engineering|gate|aicte|ugc|iit|nit|iiit|iisc|bits|scholarship|placement|placements|hackathon|nptel|swayam|exam|curriculum|research|researchers|scientists|scientific|study|discovery|breakthrough|space|isro|nasa|satellite|pslv|quantum|physics|chemistry|biology|robotics)\b/i;

const isValidForSection = (sectionType, title, description) => {
  const text = `${title || ''} ${description || ''}`;
  if (sectionType === 'it') return IT_TOPIC_REGEX.test(text);
  if (sectionType === 'edu') return EDU_TOPIC_REGEX.test(text);
  return true;
};

/**
 * INDIA DETECTION — EXPANDED (Word-boundary matched to avoid false substring hits like 'nit' in 'united')
 */
const INDIA_KEYWORDS = [
  'india', 'indian', 'bharat',
  'bangalore', 'bengaluru', 'mumbai', 'delhi', 'chennai',
  'hyderabad', 'kolkata', 'pune', 'noida', 'gurugram', 'gurgaon',
  'ahmedabad', 'coimbatore', 'kochi', 'bhubaneswar', 'jaipur',
  'indore', 'nagpur', 'lucknow', 'chandigarh', 'thiruvananthapuram',
  'iit', 'nit', 'iiit', 'iisc', 'bits pilani', 'nit trichy',
  'aicte', 'ugc', 'mhrd', 'nep', 'nirf', 'swayam', 'nptel',
  'isro', 'rbi', 'upi', 'cert-in', 'startup india', 'digital india',
  'meity', 'nasscom', 'sebi', 'niti aayog', 'union budget',
  'tcs', 'infosys', 'wipro', 'hcl', 'hcltech', 'cognizant', 'tech mahindra',
  'mphasis', 'hexaware', 'mindtree', 'ltimindtree', 'persistent systems',
  'freshworks', 'razorpay', 'cred', 'byju', 'naukri', 'zerodha',
  'paytm', 'ola', 'flipkart', 'jio', 'reliance', 'adani',
  'angel one', 'zoho', 'accenture india', 'amazon india',
  'microsoft india', 'google india', 'oracle india', 'ibm india',
  'deloitte india', 'capgemini india', 'times of india', 'economic times',
  'hindustan times', 'moneycontrol', 'livemint', 'ndtv', 'business standard',
  'analytics insight', 'analytics india',
  'nifty', 'sensex', 'bse', 'nse',
  'smart india hackathon', 'hiring india', 'placement india',
  'tier 2', 'campus recruitment india',
];

const INDIA_KEYWORDS_REGEX = new RegExp(
  `\\b(${INDIA_KEYWORDS.map((kw) => kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`,
  'i'
);

const isIndiaRelated = (title, description, source, forceIndia = false) => {
  if (forceIndia) return true;
  const text = `${title || ''} ${description || ''} ${source || ''}`;
  return INDIA_KEYWORDS_REGEX.test(text);
};

const IT_PRIORITY = {
  'Jobs': 1,
  'AI': 2,
  'Software': 3,
  'Cybersecurity': 4,
  'Cloud': 5,
  'IT': 6,
  'Technology': 7,
};

const isJobRelated = (text) => {
  const t = text.toLowerCase();
  const jobRegex = /\b(hiring|recruitment|internship|internships|intern|fresher|freshers|off-campus|off campus|campus placement|placement drive|walk-in|job opening|jobs|vacancy|vacancies|layoff|layoffs|entry level|junior developer|graduate trainee|associate engineer|naukri|software engineer role|tech hiring)\b/i;
  return jobRegex.test(t);
};

/**
 * Select & mix section articles while enforcing:
 * - Global 7-day + Cross-section uniqueness via shared `dedupTracker`
 * - Strict relevance & section-topic filters
 * - 60% India / 40% World target balance
 */
const mixIndiaAndWorld = (liveArticles, min, max, categorizeFn, dedupTracker, sectionType = 'general') => {
  const cleanArticles = (liveArticles || []).filter(
    (a) =>
      a.title &&
      a.title !== '[Removed]' &&
      a.description &&
      a.url &&
      !a.title.toLowerCase().includes('removed')
  );

  const relevantArticles = cleanArticles.filter(
    (a) =>
      isRelevantArticle(a.title, a.description, a.source?.name, a.url) &&
      isValidForSection(sectionType, a.title, a.description)
  );

  // Deduplicate within raw candidates + against 7-day history + previously selected sections
  const batchSeenUrls = new Set();
  const batchSeenTitles = new Set();
  const batchTokenSets = [];
  const uniqueLive = [];

  for (const a of relevantArticles) {
    const cleanTitle = cleanNewsText(a.title);
    const cleanDesc = cleanNewsText(a.description) || 'Click to read the full article.';
    const titleNorm = normalizeTitleExact(cleanTitle);
    const cUrl = canonicalizeUrl(a.url);
    const toks = extractTitleTokens(cleanTitle);

    if (!titleNorm || !cUrl) continue;
    if (dedupTracker.isDuplicate(a.url, cleanTitle)) continue;
    if (batchSeenUrls.has(cUrl) || batchSeenTitles.has(titleNorm)) continue;
    if (isFuzzyTitleDuplicate(toks, batchTokenSets)) continue;

    batchSeenUrls.add(cUrl);
    batchSeenTitles.add(titleNorm);
    if (toks.size >= 2) batchTokenSets.push(toks);

    const cat = categorizeFn(`${cleanTitle} ${cleanDesc}`);

    uniqueLive.push({
      title: cleanTitle,
      description: cleanDesc,
      url: a.url,
      urlToImage: a.urlToImage || getCategoryStockImage(cat),
      source: a.source?.name || 'News Source',
      publishedAt: a.publishedAt || new Date().toISOString(),
      category: cat,
      isIndia: isIndiaRelated(cleanTitle, cleanDesc, a.source?.name, Boolean(a._forceIndia)),
    });
  }

  const liveIndia = uniqueLive.filter((a) => a.isIndia);
  const liveWorld = uniqueLive.filter((a) => !a.isIndia);

  let C = uniqueLive.length;
  if (C < min) C = min;
  if (C > max) C = max;

  const targetIndiaCount = Math.round(C * 0.6);
  const targetWorldCount = C - targetIndiaCount;

  const finalIndia = liveIndia.slice(0, targetIndiaCount);
  const finalWorld = liveWorld.slice(0, targetWorldCount);

  if (finalWorld.length < targetWorldCount && liveIndia.length > targetIndiaCount) {
    const extraNeeded = targetWorldCount - finalWorld.length;
    finalIndia.push(...liveIndia.slice(targetIndiaCount, targetIndiaCount + extraNeeded));
  }
  if (finalIndia.length < targetIndiaCount && liveWorld.length > targetWorldCount) {
    const extraNeeded = targetIndiaCount - finalIndia.length;
    finalWorld.push(...liveWorld.slice(targetWorldCount, targetWorldCount + extraNeeded));
  }

  const combined = [...finalIndia, ...finalWorld];
  combined.sort((a, b) => {
    if (a.isIndia && !b.isIndia) return -1;
    if (!a.isIndia && b.isIndia) return 1;
    return new Date(b.publishedAt) - new Date(a.publishedAt);
  });

  // Register selected articles into shared tracker so later sections NEVER repeat them!
  for (const selected of combined) {
    dedupTracker.markUsed(selected.url, selected.title);
  }

  return combined;
};

const categorizeIT = (text) => {
  const t = text.toLowerCase();

  if (isJobRelated(t)) return 'Jobs';

  if (
    t.includes('artificial intelligence') || t.includes(' ai ') || t.includes('machine learning') ||
    t.includes('chatgpt') || t.includes('llm') || t.includes('generative') || t.includes('deep learning') ||
    t.includes('copilot') || t.includes('openai') || t.includes('gemini') || t.includes('claude') ||
    t.includes('agentic') || t.includes('large language model') || t.includes('neural network')
  ) return 'AI';

  if (
    t.includes('cyber') || t.includes('hack') || t.includes('breach') || t.includes('malware') ||
    t.includes('ransomware') || t.includes('vulnerability') || t.includes('phishing') ||
    t.includes('security') || t.includes('cert-in') || t.includes('zero day') || t.includes('ddos')
  ) return 'Cybersecurity';

  if (
    t.includes('software') || t.includes('developer') || t.includes('coding') || t.includes('programming') ||
    t.includes('github') || t.includes('open source') || t.includes('framework') || t.includes('react') ||
    t.includes('node.js') || t.includes('python') || t.includes('rust') || t.includes('typescript') ||
    t.includes('flutter') || t.includes('dart') || t.includes('swift') || t.includes('kotlin') ||
    t.includes('next.js') || t.includes('vue') || t.includes('django') || t.includes('fastapi') ||
    t.includes('mongodb') || t.includes('postgresql') || t.includes('redis') || t.includes('vs code') ||
    t.includes('visual studio') || t.includes('api') || t.includes('sdk') || t.includes('release')
  ) return 'Software';

  if (
    t.includes('cloud') || t.includes('aws') || t.includes('azure') || t.includes('google cloud') ||
    t.includes('data center') || t.includes('saas') || t.includes('devops') || t.includes('docker') ||
    t.includes('kubernetes') || t.includes('serverless') || t.includes('microservices')
  ) return 'Cloud';

  return 'IT';
};

const categorizeEducation = (text) => {
  const t = text.toLowerCase();
  if (
    t.includes('university') || t.includes('college') || t.includes('campus') ||
    t.includes('student') || t.includes('degree') || t.includes('education') ||
    t.includes('b.tech') || t.includes('engineering') || t.includes('gate') ||
    t.includes('aicte') || t.includes('ugc') || t.includes('scholarship') ||
    t.includes('placement') || t.includes('hackathon') || t.includes('edtech') ||
    t.includes('nptel') || t.includes('swayam') || t.includes('iit') || t.includes('nit')
  ) return 'Education';

  if (
    t.includes('research') || t.includes('study') || t.includes('scientists') ||
    t.includes('discovery') || t.includes('innovation') || t.includes('breakthrough') ||
    t.includes('journal') || t.includes('paper published') || t.includes('quantum')
  ) return 'Research';

  if (
    t.includes('space') || t.includes('nasa') || t.includes('isro') ||
    t.includes('physics') || t.includes('chemistry') || t.includes('biology') ||
    t.includes('astronomy') || t.includes('satellite') || t.includes('rocket')
  ) return 'Science';

  return 'Education';
};

/**
 * Helper to build NewsAPI `/everything` URL using a 2-day IST date range
 */
const EXCLUDED_DOMAINS = [
  'pypi.org', 'npmjs.com', 'crates.io', 'rubygems.org', 'hub.docker.com', 'packagist.org',
  '36kr.com', 'blognone.com', 'ithome.com.tw', 'cna.com.tw', 'udn.com', 'ltn.com.tw',
  'ettoday.net', 'yahoo.co.jp', 'itmedia.co.jp', 'gigazine.net', 'impress.co.jp',
  'techbang.com', 'habr.com', 'xataka.com', 'heise.de', 'golem.de',
].join(',');

const buildEverythingUrl = (query, pageSize = 25) => {
  const fromDate = getDaysAgoIST(2);
  const toDate = getTodayIST();
  return `${BASE_URL}/everything?q=${encodeURIComponent(query)}&excludeDomains=${EXCLUDED_DOMAINS}&language=en&from=${fromDate}&to=${toDate}&sortBy=publishedAt&pageSize=${pageSize}&apiKey=${NEWS_API_KEY}`;
};

const fetchRawITPool = async () => {
  const indiaJobsUrl = buildEverythingUrl(
    'India AND ("IT hiring" OR "tech hiring" OR internship OR "campus placement" OR fresher OR TCS OR Infosys OR Wipro OR HCL OR Cognizant OR Accenture OR "software engineer")',
    40
  );
  const devToolsUrl = buildEverythingUrl(
    '(OpenAI OR ChatGPT OR Gemini OR Claude OR "Agentic AI" OR React OR Python OR GitHub OR cybersecurity OR AWS OR Kubernetes) AND (developer OR software OR AI OR cloud OR programming)',
    40
  );
  const globalTechUrl = `${BASE_URL}/top-headlines?category=technology&language=en&pageSize=30&apiKey=${NEWS_API_KEY}`;

  const [indiaJobsRss, indiaTechRss, devTools, indiaJobsApi, globalTech] = await Promise.all([
    safeFetchGoogleNewsRSS('("IT hiring" OR "tech jobs" OR "campus placement" OR internship OR fresher) AND (TCS OR Infosys OR Wipro OR HCL OR Cognizant OR software OR developer) AND India', true, 16),
    safeFetchGoogleNewsRSS('("Artificial Intelligence" OR "Software Engineering" OR Cybersecurity OR "Cloud Computing" OR OpenAI OR "Data Breach") AND India', true, 14),
    safeFetchArticles(devToolsUrl),
    safeFetchArticles(indiaJobsUrl),
    safeFetchArticles(globalTechUrl),
  ]);

  return [...indiaJobsRss, ...indiaTechRss, ...indiaJobsApi, ...devTools, ...globalTech];
};

const fetchRawEducationPool = async () => {
  const indiaEduUrl = buildEverythingUrl(
    'India AND (GATE OR IIT OR NIT OR AICTE OR UGC OR "B.Tech" OR scholarship OR "campus placement" OR ISRO OR hackathon)',
    25
  );
  const globalScienceUrl = `${BASE_URL}/top-headlines?category=science&language=en&pageSize=20&apiKey=${NEWS_API_KEY}`;

  const [indiaEduRss, indiaEduApi, globalSci] = await Promise.all([
    safeFetchGoogleNewsRSS('(IIT OR NIT OR GATE OR AICTE OR UGC OR "B.Tech" OR scholarship OR ISRO OR hackathon) AND India', true, 16),
    safeFetchArticles(indiaEduUrl),
    safeFetchArticles(globalScienceUrl),
  ]);

  return [...indiaEduRss, ...indiaEduApi, ...globalSci];
};

const fetchRawGeneralPool = async () => {
  const globalPolicyUrl = buildEverythingUrl(
    '(economy OR "startup funding" OR fintech OR "Digital India" OR "AI regulation" OR semiconductor OR GCC) AND (India OR global OR tech)',
    20
  );
  const globalBizUrl = `${BASE_URL}/top-headlines?category=business&language=en&pageSize=20&apiKey=${NEWS_API_KEY}`;

  const [indiaBizRss, globalPolicyApi, globalBiz] = await Promise.all([
    safeFetchGoogleNewsRSS('("startup funding" OR fintech OR unicorn OR "Digital India" OR semiconductor OR "GCC hiring") AND India', true, 14),
    safeFetchArticles(globalPolicyUrl),
    safeFetchArticles(globalBizUrl),
  ]);

  return [...indiaBizRss, ...globalPolicyApi, ...globalBiz];
};

const fetchITNews = async (dedupTracker) => {
  const tracker = dedupTracker || (await createDedupTracker(7, getTodayIST()));
  const raw = await fetchRawITPool();
  const results = mixIndiaAndWorld(raw, 10, 20, categorizeIT, tracker, 'it');

  results.sort((a, b) => {
    if (a.isIndia && !b.isIndia) return -1;
    if (!a.isIndia && b.isIndia) return 1;
    const pa = IT_PRIORITY[a.category] || 99;
    const pb = IT_PRIORITY[b.category] || 99;
    if (pa !== pb) return pa - pb;
    return new Date(b.publishedAt) - new Date(a.publishedAt);
  });

  return results;
};

const fetchEducationNews = async (dedupTracker) => {
  const tracker = dedupTracker || (await createDedupTracker(7, getTodayIST()));
  const raw = await fetchRawEducationPool();
  return mixIndiaAndWorld(raw, 6, 12, categorizeEducation, tracker, 'edu');
};

const fetchGeneralNews = async (dedupTracker) => {
  const tracker = dedupTracker || (await createDedupTracker(7, getTodayIST()));
  const raw = await fetchRawGeneralPool();
  return mixIndiaAndWorld(raw, 4, 8, () => 'General', tracker, 'general');
};

const fetchAllNewsForDigest = async () => {
  console.log('📰 Fetching FRESH zero-repeat student-focused news (60% India / 40% World)...');

  const todayIST = getTodayIST();
  // Seed shared dedup tracker across last 7 days (all non-empty prior digests)
  const dedupTracker = await createDedupTracker(7, todayIST);

  // Fetch all raw sources in parallel for maximum speed
  const [rawItPool, rawEduPool, rawGenPool] = await Promise.all([
    fetchRawITPool(),
    fetchRawEducationPool(),
    fetchRawGeneralPool(),
  ]);

  // Select sequentially through the shared tracker so IT, Education, and World NEVER overlap!
  const rawItNews = mixIndiaAndWorld(rawItPool, 10, 20, categorizeIT, dedupTracker, 'it');
  rawItNews.sort((a, b) => {
    if (a.isIndia && !b.isIndia) return -1;
    if (!a.isIndia && b.isIndia) return 1;
    const pa = IT_PRIORITY[a.category] || 99;
    const pb = IT_PRIORITY[b.category] || 99;
    if (pa !== pb) return pa - pb;
    return new Date(b.publishedAt) - new Date(a.publishedAt);
  });

  const rawEduNews = mixIndiaAndWorld(rawEduPool, 6, 12, categorizeEducation, dedupTracker, 'edu');
  const rawGenNews = mixIndiaAndWorld(rawGenPool, 4, 8, () => 'General', dedupTracker, 'general');

  const { itNews, educationNews, generalNews } = await enrichDigestSections({
    itNews: rawItNews,
    educationNews: rawEduNews,
    generalNews: rawGenNews,
  });

  console.log(`   ✅ Zero-repeat Fresh News -> IT: ${itNews.length} | Education: ${educationNews.length} | World: ${generalNews.length}`);

  return { itNews, educationNews, generalNews };
};

module.exports = { fetchITNews, fetchEducationNews, fetchGeneralNews, fetchAllNewsForDigest, isEnglishArticle };
