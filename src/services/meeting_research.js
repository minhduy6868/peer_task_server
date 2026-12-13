const WIKIPEDIA_HOSTS = { vi: 'vi.wikipedia.org', en: 'en.wikipedia.org' };

const STOPWORDS = new Set([
  'lam', 'sao', 'de', 'co', 'nhu', 'the', 'nao', 'la', 'gi', 'trong', 'cua',
  'cho', 'toi', 'hay', 'giup', 'voi', 've', 'mot', 'cac', 'nhung', 'duoc',
  'khong', 'can', 'phai', 'nen', 'va', 'hoac', 'nhung', 'thi', 'khi', 'tai',
  'how', 'to', 'what', 'is', 'are', 'the', 'a', 'an', 'in', 'for', 'of', 'with',
  'about', 'can', 'you', 'help', 'me', 'please',
]);

function plainText(value) {
  return String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripDiacritics(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

function extractSearchKeywords(query) {
  const cleaned = String(query || '')
    .replace(/[?!.,;:()[\]{}"']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned.split(' ').filter(Boolean);
  const kept = words.filter(w => {
    const norm = stripDiacritics(w);
    return norm.length >= 2 && !STOPWORDS.has(norm);
  });
  return kept.slice(0, 6).join(' ') || cleaned.slice(0, 120);
}

async function queryWikipedia(host, searchTerm) {
  const url = new URL(`https://${host}/w/api.php`);
  url.search = new URLSearchParams({
    action: 'query',
    list: 'search',
    srsearch: searchTerm.slice(0, 200),
    srlimit: '3',
    srprop: 'snippet',
    format: 'json',
  }).toString();
  const response = await fetch(url, {
    headers: { 'User-Agent': 'PeerTaskMeetingAssistant/1.0 (https://peertask.24now.space)' },
    signal: AbortSignal.timeout(4500),
  });
  if (!response.ok) throw new Error('Source lookup unavailable');
  const data = await response.json();
  return (data.query?.search || [])
    .filter(item => Number.isSafeInteger(item.pageid) && item.pageid > 0)
    .map(item => ({
      title: plainText(item.title).slice(0, 160),
      url: `https://${host}/?curid=${item.pageid}`,
      extract: plainText(item.snippet).slice(0, 320),
    }));
}

async function findMeetingSources(query, language = 'vi') {
  const host = WIKIPEDIA_HOSTS[language] || WIKIPEDIA_HOSTS.vi;
  const keywords = extractSearchKeywords(query);
  let results = await queryWikipedia(host, keywords);
  if (results.length === 0) {
    const shortTerms = keywords.split(' ').slice(0, 3).join(' ');
    if (shortTerms && shortTerms !== keywords) {
      results = await queryWikipedia(host, shortTerms);
    }
  }
  return results;
}

module.exports = { findMeetingSources, extractSearchKeywords };
