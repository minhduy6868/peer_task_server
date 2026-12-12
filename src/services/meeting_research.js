const WIKIPEDIA_HOSTS = { vi: 'vi.wikipedia.org', en: 'en.wikipedia.org' };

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

async function findMeetingSources(query, language = 'vi') {
  const host = WIKIPEDIA_HOSTS[language] || WIKIPEDIA_HOSTS.vi;
  const url = new URL(`https://${host}/w/api.php`);
  url.search = new URLSearchParams({
    action: 'query',
    list: 'search',
    srsearch: query.slice(0, 300),
    srlimit: '3',
    srprop: 'snippet',
    format: 'json',
  }).toString();
  const response = await fetch(url, {
    headers: { 'User-Agent': 'PeerTaskMeetingAssistant/1.0 (https://peertask.24now.space)' },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Source lookup unavailable');
  const data = await response.json();
  return (data.query?.search || [])
    .filter(item => Number.isSafeInteger(item.pageid) && item.pageid > 0)
    .map(item => ({
      title: plainText(item.title).slice(0, 160),
      url: `https://${host}/?curid=${item.pageid}`,
      extract: plainText(item.snippet).slice(0, 400),
    }));
}

module.exports = { findMeetingSources };
