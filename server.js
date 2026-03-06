import express from 'express'
import cors from 'cors'
import axios from 'axios'
import * as cheerio from 'cheerio'
import Anthropic from '@anthropic-ai/sdk'
import OpenAI, { toFile } from 'openai'
import { config } from 'dotenv'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

// Require Node 20+ (Vite 7 and some deps need it)
const major = parseInt(process.versions.node.split('.')[0], 10)
if (major < 20) {
  console.error('Node.js 20 or later is required. You have:', process.versions.node)
  console.error('Upgrade: https://nodejs.org/ or use nvm: nvm install 20 && nvm use 20')
  process.exit(1)
}

config({ override: true })

const app = express()
app.use(cors())
app.use(express.json({ limit: '10mb' })) // raised for base64 audio payloads

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
// Trim key; leading/trailing spaces or newlines in .env often cause 401
const openaiApiKey = process.env.OPENAI_API_KEY?.trim?.() || ''
const openai = openaiApiKey ? new OpenAI({ apiKey: openaiApiKey }) : null

// ─── Shared Constants ───────────────────────────────────────────────────────
const CLAUDE_MODEL = 'claude-haiku-4-5-20251001'
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0 Safari/537.36'

function hasValidAnthropicKey() {
  const key = process.env.ANTHROPIC_API_KEY?.trim?.()
  return !!key && key !== 'your_anthropic_api_key_here'
}

async function callClaude(params, retries = 3) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      return await anthropic.messages.create(params)
    } catch (err) {
      const status = err?.status ?? err?.error?.status
      if (status === 529 && attempt < retries - 1) {
        const delay = 1000 * (attempt + 1)
        console.warn(`Claude overloaded (529), retrying in ${delay}ms... (attempt ${attempt + 1}/${retries})`)
        await new Promise(r => setTimeout(r, delay))
        continue
      }
      throw err
    }
  }
}

// ─── File-Based Cache Persistence ───────────────────────────────────────────
const __dirname = dirname(fileURLToPath(import.meta.url))
const CACHE_DIR = join(__dirname, '.cache')
if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true })

function loadCacheFile(filename) {
  try {
    return JSON.parse(readFileSync(join(CACHE_DIR, filename), 'utf8'))
  } catch { return null }
}

function saveCacheFile(filename, payload) {
  try {
    writeFileSync(join(CACHE_DIR, filename), JSON.stringify(payload))
  } catch (err) { console.warn(`⚠ Cache write failed (${filename}):`, err.message) }
}

// ─── Data Cache (with coalescing, stale-while-revalidate, file persistence) ─
const CACHE_TTL = 30 * 60 * 1000

// Hybrid retrieval: core (always sent) + retrieved chunks (relevant to query)
const CORE_MAX_CHARS = 5000
const RETRIEVED_MAX_CHARS = 15000
const PRIORITY_PATHS = ['/', '/case-studies', '/services', '/industries', '/about-us', '/contact-us']

let cachedChunks = null // [{ text, url, label }, ...]
let cacheTime = 0
let pendingContextFetch = null

let cachedCaseStudies = null
let cachedCaseStudiesTime = 0
let pendingCaseStudiesFetch = null

// Restore caches from disk on startup (instant boot, no re-scrape needed)
;(function restoreFromDisk() {
  const ctx = loadCacheFile('context.json')
  if (ctx?.time && Date.now() - ctx.time < CACHE_TTL) {
    if (Array.isArray(ctx.chunks) && ctx.chunks.length > 0) {
      cachedChunks = ctx.chunks
      cacheTime = ctx.time
      const total = cachedChunks.reduce((s, c) => s + (c.text?.length || 0), 0)
      console.log(`✓ Chunks restored from disk (${cachedChunks.length} chunks, ${total} chars, age ${Math.round((Date.now() - cacheTime) / 1000)}s)`)
    } else if (ctx.data && typeof ctx.data === 'string') {
      cachedChunks = [{ text: ctx.data, url: 'https://theninehertz.com/', label: 'Legacy' }]
      cacheTime = ctx.time
      console.log(`✓ Legacy context migrated to single chunk (${ctx.data.length} chars)`)
    }
  }
  const cs = loadCacheFile('case-studies.json')
  if (cs?.data && cs?.time && Date.now() - cs.time < CACHE_TTL) {
    cachedCaseStudies = cs.data
    cachedCaseStudiesTime = cs.time
    console.log(`✓ Case studies restored from disk cache (${cachedCaseStudies.length} entries, age ${Math.round((Date.now() - cachedCaseStudiesTime) / 1000)}s)`)
  }
})()

const SITE_BASE = 'https://theninehertz.com'
// Configurable cap so all pages can be crawled; set CRAWL_MAX_PAGES in .env (default 2000)
const MAX_PAGES = Math.min(10000, Math.max(1, parseInt(process.env.CRAWL_MAX_PAGES, 10) || 2000))

/**
 * Normalize href to same-origin URL; return { path, url } or null.
 * Strips query string and hash so we dedupe by path.
 */
function normalizeInternalUrl(href, baseUrl) {
  if (!href || typeof href !== 'string') return null
  const u = href.trim()
  if (!u || u.startsWith('#')) return null
  try {
    const full = new URL(u, baseUrl).href
    if (!full.startsWith(SITE_BASE)) return null
    const parsed = new URL(full)
    const path = parsed.pathname.replace(/\/$/, '') || '/'
    return { path, url: parsed.origin + parsed.pathname }
  } catch { return null }
}

function pathToLabel(path) {
  if (path === '/') return 'Homepage'
  const slug = path.replace(/^\//, '').replace(/\/$/, '')
  const last = slug.split('/').pop() || slug
  return last.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

// ─── Sitemap discovery (all pages the site declares) ─────────────────────────
const SITEMAP_PATHS = ['/sitemap.xml', '/sitemap_index.xml', '/sitemap-index.xml', '/wp-sitemap.xml', '/sitemap_index.xml']

/**
 * Parse XML sitemap: extract <loc> URLs. Handles both <urlset> and <sitemapindex>.
 * Returns array of absolute URLs (same-origin only).
 */
function parseSitemapXml(xmlBody, baseUrl) {
  const urls = []
  const $ = cheerio.load(xmlBody, { xmlMode: true })
  $('url loc').each((_, el) => {
    const loc = $(el).text().trim()
    if (loc && loc.startsWith(SITE_BASE)) urls.push(loc)
  })
  const sitemapRefs = []
  $('sitemap loc').each((_, el) => {
    const loc = $(el).text().trim()
    if (loc) sitemapRefs.push(loc)
  })
  return { urls, sitemapRefs }
}

/**
 * Fetch a sitemap URL and return all same-origin page URLs (follows sitemap index if needed).
 */
async function fetchSitemapUrls(sitemapUrl, visited = new Set()) {
  if (visited.has(sitemapUrl)) return []
  visited.add(sitemapUrl)
  const out = []
  try {
    const { data } = await axios.get(sitemapUrl, {
      timeout: 60000,
      // timeout: 15000,

      headers: { 'User-Agent': BROWSER_UA, Accept: 'application/xml, text/xml, */*' },
    })
    const { urls, sitemapRefs } = parseSitemapXml(data, sitemapUrl)
    out.push(...urls)
    for (const ref of sitemapRefs) {
      const child = await fetchSitemapUrls(ref, visited)
      out.push(...child)
    }
  } catch (err) {
    console.warn(`⚠ Sitemap fetch ${sitemapUrl}:`, err.message)
  }
  return out
}

/**
 * Discover URLs from sitemap(s). Tries common sitemap paths; returns { url, label }[].
 */
async function discoverPagesFromSitemap() {
  const seenPath = new Set()
  const list = []
  for (const path of SITEMAP_PATHS) {
    const sitemapUrl = SITE_BASE + path
    const urls = await fetchSitemapUrls(sitemapUrl)
    for (const url of urls) {
      try {
        const parsed = new URL(url)
        if (!parsed.origin.startsWith(SITE_BASE.replace(/\/$/, ''))) continue
        const p = parsed.pathname.replace(/\/$/, '') || '/'
        if (seenPath.has(p)) continue
        seenPath.add(p)
        list.push({ url: parsed.origin + parsed.pathname, path: p, label: pathToLabel(p) })
      } catch { /* skip invalid */ }
    }
    if (list.length > 0) break
  }
  return list
}

/**
 * Discover pages by following links from homepage (BFS). Stops at MAX_PAGES.
 */
async function discoverPagesFromLinks() {
  const seen = new Set()
  const list = []
  const queue = [{ url: `${SITE_BASE}/`, path: '/' }]

  while (queue.length > 0 && seen.size < MAX_PAGES) {
    const { url, path } = queue.shift()
    if (seen.has(path)) continue
    seen.add(path)
    list.push({ url, path, label: pathToLabel(path) })

    try {
      const { data } = await axios.get(url, {
        timeout: 60000,
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
      })
      const $ = cheerio.load(data)
      $('a[href]').each((_, el) => {
        const href = $(el).attr('href')
        const norm = normalizeInternalUrl(href, url)
        if (!norm || seen.has(norm.path)) return
        queue.push({ url: norm.url, path: norm.path })
      })
    } catch (err) {
      console.warn(`⚠ Discovery fetch ${path}:`, err.message)
    }
  }
  return list
}

/**
 * Discover all pages: sitemap first (full site list). If sitemap has enough URLs, skip
 * link-following so we can start priority fetch immediately; otherwise merge link discovery.
 */
async function discoverAllPages() {
  let list = await discoverPagesFromSitemap()
  if (list.length > 0) {
    console.log(`✓ Sitemap: ${list.length} URLs discovered`)
  }
  // When sitemap already has plenty, skip link discovery (can take minutes) so priority fetch can start now
  if (list.length < 50) {
    const fromLinks = await discoverPagesFromLinks()
    const byPath = new Map(list.map((p) => [p.path, p]))
    for (const p of fromLinks) {
      if (!byPath.has(p.path)) byPath.set(p.path, p)
    }
    list = Array.from(byPath.values())
  }

  const priority = ['/', '/case-studies', '/services', '/industries', '/about-us', '/contact-us']
  const byPathOrdered = new Map(list.map((p) => [p.path, p]))
  const ordered = []
  for (const p of priority) {
    const key = p === '/' ? '/' : p.replace(/\/$/, '')
    if (byPathOrdered.has(key)) {
      ordered.push(byPathOrdered.get(key))
      byPathOrdered.delete(key)
    }
  }
  byPathOrdered.forEach((p) => ordered.push(p))

  const out = ordered.slice(0, MAX_PAGES)
  console.log(`✓ Discovered ${out.length} pages to fetch (max ${MAX_PAGES})`)
  return out
}

async function fetchPage(url, label, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const { data } = await axios.get(url, {
        timeout: 120000,
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'text/html',
        },
      })
      const $ = cheerio.load(data)
      $('script, style, nav, footer, header, iframe, noscript').remove()

      const headings = []
      $('h1, h2, h3').each((_, el) => {
        const text = $(el).text().trim()
        if (text.length > 3 && text.length < 120) headings.push(text)
      })

      const paragraphs = []
      $('p, li').each((_, el) => {
        const text = $(el).text().trim()
        if (text.length > 30 && text.length < 500) paragraphs.push(text)
      })

      const content = [
        `\n=== ${label} (${url}) ===`,
        headings.length ? `\nSECTIONS:\n${headings.slice(0, 25).join('\n')}` : '',
        paragraphs.length ? `\nCONTENT:\n${paragraphs.slice(0, 35).join('\n')}` : '',
      ].join('\n')

      console.log(`✓ Fetched ${label} (${headings.length} headings, ${paragraphs.length} paragraphs)`)
      return content
    } catch (err) {
      if (attempt < retries) {
        const delay = attempt * 2000 // Exponential backoff: 2s, 4s, 6s
        console.warn(`⚠ Retry ${attempt}/${retries} for ${label} after ${delay}ms: ${err.message}`)
        await new Promise(resolve => setTimeout(resolve, delay))
        continue
      }
      console.warn(`⚠ Failed to fetch ${label} after ${retries} attempts: ${err.message}`)
      return `\n=== ${label} ===\n[Could not fetch live data]`
    }
  }
}

// Fetch priority pages first so chat can respond in ~5–10s; then fetch the rest in background.
const PRIORITY_FETCH_COUNT = 6

async function fetchAndCacheContext() {
  console.log('🔄 Discovering and fetching NineHertz pages...')
  const toFetch = await discoverAllPages()
  if (toFetch.length === 0) {
    console.warn('⚠ No pages discovered; using fallback seed list')
    toFetch.push(
      { url: `${SITE_BASE}/`, label: 'Homepage' },
      { url: `${SITE_BASE}/case-studies`, label: 'Case Studies' },
      { url: `${SITE_BASE}/services`, label: 'Services' },
      { url: `${SITE_BASE}/industries`, label: 'Industries' },
    )
  }
  const priorityToFetch = toFetch.slice(0, PRIORITY_FETCH_COUNT)
  const restToFetch = toFetch.slice(PRIORITY_FETCH_COUNT)
  const priorityPages = await Promise.all(priorityToFetch.map((p) => fetchPage(p.url, p.label)))
  cachedChunks = priorityToFetch.map((p, i) => ({ text: priorityPages[i], url: p.url, label: p.label }))
  cacheTime = Date.now()
  saveCacheFile('context.json', { chunks: cachedChunks, time: cacheTime })
  const total = cachedChunks.reduce((s, c) => s + (c.text?.length || 0), 0)
  console.log(`✓ Priority chunks ready (${cachedChunks.length} pages) — chat can respond now; fetching rest in background...`)
  if (restToFetch.length > 0) {
    // Process in batches to avoid overwhelming the server
    const BATCH_SIZE = 10
    const BATCH_DELAY = 2000 // 2 seconds between batches
    
    ;(async () => {
      try {
        const restPages = []
        for (let i = 0; i < restToFetch.length; i += BATCH_SIZE) {
          const batch = restToFetch.slice(i, i + BATCH_SIZE)
          const batchResults = await Promise.all(batch.map((p) => fetchPage(p.url, p.label)))
          restPages.push(...batchResults)
          
          // Add delay between batches (except for the last one)
          if (i + BATCH_SIZE < restToFetch.length) {
            await new Promise(resolve => setTimeout(resolve, BATCH_DELAY))
          }
        }
        
        const restChunks = restToFetch.map((p, i) => ({ text: restPages[i], url: p.url, label: p.label }))
        const byPath = new Map(cachedChunks.map((c) => [pathFromUrl(c.url), c]))
        for (const c of restChunks) {
          const path = pathFromUrl(c.url)
          if (!byPath.has(path)) byPath.set(path, c)
        }
        cachedChunks = Array.from(byPath.values())
        cacheTime = Date.now()
        saveCacheFile('context.json', { chunks: cachedChunks, time: cacheTime })
        const fullTotal = cachedChunks.reduce((s, c) => s + (c.text?.length || 0), 0)
        console.log(`✓ All chunks ready (${cachedChunks.length} chunks, ${fullTotal} chars)`)
      } catch (err) {
        console.warn('⚠ Background full fetch failed:', err?.message || err)
      }
    })()
  }
  return cachedChunks
}

function refreshContextInBackground() {
  if (pendingContextFetch) return
  pendingContextFetch = fetchAndCacheContext()
    .catch(err => console.warn('⚠ Background context refresh failed:', err.message))
    .finally(() => { pendingContextFetch = null })
}

function pathFromUrl(url) {
  try {
    return new URL(url).pathname.replace(/\/$/, '') || '/'
  } catch { return '/' }
}

/** Build the small "core" context always sent: priority pages first, up to CORE_MAX_CHARS. */
function buildCore(chunks) {
  if (!chunks?.length) return ''
  const byPath = new Map(chunks.map((c) => [pathFromUrl(c.url), c]))
  const parts = []
  let total = 0
  for (const p of PRIORITY_PATHS) {
    const key = p === '/' ? '/' : p.replace(/\/$/, '')
    const chunk = byPath.get(key)
    if (!chunk || total >= CORE_MAX_CHARS) continue
    const slice = chunk.text.slice(0, CORE_MAX_CHARS - total)
    parts.push(slice)
    total += slice.length
  }
  return parts.join('\n\n')
}

/** Simple keyword retrieval: score chunks by how many query words they contain, return top until maxChars. */
function retrieveChunks(chunks, query, maxChars) {
  if (!chunks?.length || !query || typeof query !== 'string') return []
  const words = query.toLowerCase().replace(/[^\w\s]/g, ' ').split(/\s+/).filter((w) => w.length >= 2)
  if (words.length === 0) return []

  const scored = chunks.map((c) => {
    const text = (c.text || '').toLowerCase()
    const score = words.filter((w) => text.includes(w)).length
    return { chunk: c, score }
  }).filter((s) => s.score > 0).sort((a, b) => b.score - a.score)

  const out = []
  let len = 0
  for (const { chunk } of scored) {
    if (len >= maxChars) break
    const take = chunk.text.slice(0, maxChars - len)
    out.push(take)
    len += take.length
  }
  return out
}

async function getCachedChunks() {
  if (cachedChunks && Date.now() - cacheTime < CACHE_TTL) return cachedChunks
  if (cachedChunks) {
    refreshContextInBackground()
    return cachedChunks
  }
  if (pendingContextFetch) return pendingContextFetch
  pendingContextFetch = fetchAndCacheContext().finally(() => { pendingContextFetch = null })
  return pendingContextFetch
}

// ─── Case Studies (NineHertz website) ────────────────────────────────────────

/** Return plain text only; reject HTML tags and invalid titles. */
function sanitizeCaseStudyTitle(raw) {
  if (typeof raw !== 'string') return ''
  let t = raw.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()
  if (t.includes('<') || t.includes('>') || t.length < 4) return ''
  if (t.length > 200) t = t.slice(0, 200)
  return t
}

function isValidCaseStudyTitle(title) {
  return title && title.length >= 4 && !title.includes('<') && !title.includes('>') && !/^\s*https?:\/\//i.test(title)
}

async function scrapeCaseStudies() {
  const { data } = await axios.get('https://theninehertz.com/case-studies', {
    timeout: 60000,
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'text/html',
    },
  })
  const $ = cheerio.load(data)
  const list = []
  const seenSlugs = new Set()
  $('a[href*="/case-studies/"]').each((_, el) => {
    const href = $(el).attr('href') || ''
    const fullUrl = href.startsWith('http') ? href : `https://theninehertz.com${href.startsWith('/') ? '' : '/'}${href}`
    const path = href.replace(/^https?:\/\/[^/]+/, '').replace(/^\//, '')
    if (!path || path === 'case-studies' || path.split('/').filter(Boolean).length < 2) return
    const slug = path.replace(/^case-studies\/?/, '').replace(/\/$/, '')
    if (!slug || seenSlugs.has(slug)) return
    const linkText = $(el).text().trim()
    const $el = $(el)
    const rawTitle = $el.closest('div').find('h2, h3').first().text().trim() ||
      $el.prevAll('h2, h3').first().text().trim() ||
      $el.parent().prevAll('h2, h3').first().text().trim() ||
      (linkText !== 'Learn More' && linkText !== 'See More' && linkText !== 'All' ? linkText : '')
    const title = sanitizeCaseStudyTitle(rawTitle) || slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
    if (!isValidCaseStudyTitle(title)) return
    seenSlugs.add(slug)
    const $container = $el.closest('article, .case-study, li, div')
    const $img = $container.find('img').first()
    const imageUrl =
      $img.attr('data-lazy-src') ||
      $img.attr('data-src') ||
      $img.attr('data-original') ||
      ($img.attr('src') && !$img.attr('src').includes('data:image') ? $img.attr('src') : '') ||
      ''
    list.push({ title, url: fullUrl, slug, imageUrl: imageUrl || null })
  })
  const known = [
    { title: 'CRM SaaS Solution for a Growing E-commerce Platform', url: 'https://theninehertz.com/case-studies/crm-saas-solution-for-e-commerce-platform', slug: 'crm-saas-solution-for-e-commerce-platform', imageUrl: null },
  ]
  known.forEach((k) => {
    if (!seenSlugs.has(k.slug)) {
      list.push(k)
      seenSlugs.add(k.slug)
    }
  })
  cachedCaseStudies = list.filter((c) => isValidCaseStudyTitle(c.title)).slice(0, 30)
  cachedCaseStudiesTime = Date.now()
  saveCacheFile('case-studies.json', { data: cachedCaseStudies, time: cachedCaseStudiesTime })
  console.log(`✓ Case studies list ready (${cachedCaseStudies.length} entries)`)
  return cachedCaseStudies
}

function refreshCaseStudiesInBackground() {
  if (pendingCaseStudiesFetch) return
  pendingCaseStudiesFetch = scrapeCaseStudies()
    .catch(err => console.warn('⚠ Background case studies refresh failed:', err.message))
    .finally(() => { pendingCaseStudiesFetch = null })
}

async function fetchCaseStudiesList() {
  if (cachedCaseStudies && Date.now() - cachedCaseStudiesTime < CACHE_TTL) {
    return cachedCaseStudies
  }

  // Stale-while-revalidate
  if (cachedCaseStudies) {
    refreshCaseStudiesInBackground()
    return cachedCaseStudies
  }

  // Cold start — coalesce concurrent requests
  if (pendingCaseStudiesFetch) return pendingCaseStudiesFetch
  try {
    pendingCaseStudiesFetch = scrapeCaseStudies()
    const result = await pendingCaseStudiesFetch
    pendingCaseStudiesFetch = null
    return result
  } catch (err) {
    pendingCaseStudiesFetch = null
    console.warn('⚠ Failed to fetch case studies:', err.message)
    return cachedCaseStudies || []
  }
}

/** Find case study in list by title (exact or partial). */
function findCaseStudyByTitle(list, title) {
  if (!title || !list.length) return null
  const t = title.trim().toLowerCase()
  return list.find((c) => c.title.toLowerCase() === t || c.title.toLowerCase().includes(t) || t.includes(c.title.toLowerCase())) || null
}

/** Return case studies that match the client idea (conversation + plan). Uses LLM to rank. Plan's caseStudyMatch is always included first when found. */
async function getMatchingCaseStudies(messages = [], plan = null) {
  const list = await fetchCaseStudiesList()
  const planMatch = plan?.caseStudyMatch || ''
  const planMatchEntry = planMatch ? findCaseStudyByTitle(list, planMatch) : null
  const fallback = list.slice(0, 4)
  if (!list.length) return []

  if (!hasValidAnthropicKey()) {
    if (planMatchEntry) return [planMatchEntry, ...list.filter((c) => c.slug !== planMatchEntry.slug).slice(0, 3)]
    return fallback
  }
  const summary = Array.isArray(messages) ? messages.slice(-8).map((m) => `${m.role}: ${m.content}`).join('\n') : ''
  const planTitle = plan?.title || ''
  const systemPrompt = `You are an assistant. Given a list of NineHertz case study titles and URLs, and a short summary of what the client is building, return a JSON array of 3 to 5 case studies that best match the client's idea. Use ONLY exact titles and URLs from the list (copy-paste). If a "suggested match" is provided, include it in your array. Output format: [{"title":"...","url":"..."}, ...]. Output only the JSON array, nothing else.`
  const userContent = `Case studies list:\n${list.map((c) => `${c.title} | ${c.url}`).join('\n')}\n\nClient conversation (last messages):\n${summary}\n\nProject/plan title: ${planTitle}\n${planMatch ? `Suggested match to include: "${planMatch}"\n` : ''}\nReturn 3–5 matching case studies as JSON array with title and url.`
  try {
    const raw = await callClaude({
      model: CLAUDE_MODEL,
      max_tokens: 600,
      system: systemPrompt,
      messages: [{ role: 'user', content: userContent }],
    })
    const text = (raw.content[0].text || '').trim().replace(/```\w*\n?|\n?```/g, '').trim()
    const parsed = JSON.parse(text)
    if (!Array.isArray(parsed) || parsed.length === 0) {
      if (planMatchEntry) return [planMatchEntry, ...list.filter((c) => c.slug !== planMatchEntry.slug).slice(0, 3)]
      return fallback
    }
    const out = parsed.slice(0, 5).map((p) => {
      const rawTitle = (p.title || '').trim()
      const title = sanitizeCaseStudyTitle(rawTitle) || findCaseStudyByTitle(list, rawTitle)?.title || ''
      const url = (p.url || '').trim() || (rawTitle && findCaseStudyByTitle(list, rawTitle)?.url) || ''
      return { title, url }
    }).filter((c) => isValidCaseStudyTitle(c.title) && c.url)
    const deduped = []
    const seenUrls = new Set()
    for (const c of out) {
      const norm = c.url.replace(/\/$/, '')
      if (seenUrls.has(norm)) continue
      seenUrls.add(norm)
      deduped.push(c)
    }
    if (deduped.length === 0 && planMatchEntry) return [planMatchEntry, ...list.filter((c) => c.slug !== planMatchEntry.slug).slice(0, 3)]
    if (deduped.length === 0) return fallback
    if (planMatchEntry && !seenUrls.has(planMatchEntry.url.replace(/\/$/, ''))) {
      return [planMatchEntry, ...deduped.slice(0, 4)]
    }
    return deduped
  } catch (err) {
    console.warn('Case studies match fallback:', err.message)
    if (planMatchEntry) return [planMatchEntry, ...list.filter((c) => c.slug !== planMatchEntry.slug).slice(0, 3)]
    return fallback
  }
}

// ─── JSON response parser (handles Claude's variations) ─────────────────────

/** Extract the FIRST complete balanced-brace JSON object from any text.
 *  Handles markdown code fences, trailing prose, and nested objects correctly. */
function extractFirstJSON(text) {
  // Strip code fences first
  const stripped = text.replace(/```\w*\n?/g, '').replace(/\n?```/g, '')
  const start = stripped.indexOf('{')
  if (start === -1) return null
  let depth = 0, inString = false, escape = false
  for (let i = start; i < stripped.length; i++) {
    const ch = stripped[i]
    if (escape) { escape = false; continue }
    if (ch === '\\' && inString) { escape = true; continue }
    if (ch === '"') { inString = !inString; continue }
    if (inString) continue
    if (ch === '{') depth++
    if (ch === '}') { depth--; if (depth === 0) return stripped.slice(start, i + 1) }
  }
  return null
}

function parseStructuredResponse(rawText) {
  // Try direct JSON first
  try { return JSON.parse(rawText.trim()) } catch {}

  // Use balanced-brace extractor (handles code fences + trailing prose)
  const jsonStr = extractFirstJSON(rawText)
  if (jsonStr) {
    try { return JSON.parse(jsonStr) } catch {}
  }

  // Fallback: wrap raw text
  return { message: rawText, options: null, questionNum: 0, plan: null }
}

// ─── Routes ─────────────────────────────────────────────────────────────────

app.get('/api/health', (req, res) => {
  const contextChars = cachedChunks?.reduce((s, c) => s + (c.text?.length || 0), 0) ?? 0
  res.json({
    status: 'ok',
    context: { cached: !!cachedChunks, chunks: cachedChunks?.length ?? 0, ageMs: cachedChunks ? Date.now() - cacheTime : null, totalChars: contextChars, coreMaxChars: CORE_MAX_CHARS, retrievedMaxChars: RETRIEVED_MAX_CHARS },
    caseStudies: { cached: !!cachedCaseStudies, ageMs: cachedCaseStudies ? Date.now() - cachedCaseStudiesTime : null, count: cachedCaseStudies?.length ?? 0 },
    ttlMs: CACHE_TTL,
  })
})

app.get('/api/refresh', async (req, res) => {
  cachedChunks = null
  cacheTime = 0
  cachedCaseStudies = null
  cachedCaseStudiesTime = 0
  await Promise.all([fetchAndCacheContext(), scrapeCaseStudies().catch(() => {})])
  const totalChars = cachedChunks?.reduce((s, c) => s + (c.text?.length || 0), 0) ?? 0
  res.json({ success: true, chunks: cachedChunks?.length ?? 0, contextChars: totalChars, caseStudies: cachedCaseStudies?.length ?? 0 })
})

app.post('/api/chat', async (req, res) => {
  const { messages } = req.body

  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages array required' })
  }

  if (!hasValidAnthropicKey()) {
    return res.json({
      message: '⚠️ **API key not configured.**\n\nOpen `.env`, set `ANTHROPIC_API_KEY=sk-ant-...` then restart the server.',
      options: null,
      questionNum: 0,
      plan: null,
    })
  }

  try {
    const chunks = await getCachedChunks()
    const lastUserMessage = messages.filter((m) => m.role === 'user').pop()?.content || ''
    const core = buildCore(chunks)
    const retrieved = retrieveChunks(chunks, lastUserMessage, RETRIEVED_MAX_CHARS)
    const context = [core, retrieved.length ? '\n\n--- Relevant excerpts for this question ---\n\n' + retrieved.join('\n\n') : ''].filter(Boolean).join('')

    const systemPrompt = `You are Hz — NineHertz's AI assistant. You have two modes:

**INFORMATIVE**: When the user asks about NineHertz (company, services, expertise, case studies, tech stack, location, contact, "who are you", "what does NineHertz do") — answer from the live data below only. Do NOT run discovery or ask Q1/Q2/Q3.

**DISCOVERY**: When the user talks about their project, idea, or requirements ("I want to build...", "we need...", project type, etc.) — run the guided discovery: acknowledge → Q1 → Q2 → Q3 → plan.

Choose the mode from the user's latest message (and conversation history). Then respond accordingly.

## CRITICAL — Response Format
You MUST always respond with valid JSON only. No text outside the JSON.

{
  "message": "your response text (use **bold** for emphasis, keep under 55 words)",
  "options": ["opt1", "opt2", "opt3", "opt4"] or null,
  "questionNum": 1,
  "plan": null
}

## INFORMATIVE mode (NineHertz questions)
- Answer ONLY from the NineHertz Live Data below. Do not invent facts.
- **Location, address, office, "where are you based"**: Always treat as INFORMATIVE. If the live data contains an address, city, or office location, include it in your message. If it does not, say that full contact and location details are at **theninehertz.com/contact-us** and offer options ["Explore a project", "Book a call"]. Do not redirect to discovery; answer the question.
- For other missing details (e.g. phone): say you don't have that specific detail and point to theninehertz.com/contact-us; offer options like ["Explore a project", "Book a call"].
- Use questionNum: 0, plan: null. Options: ["Explore a project", "See case studies", "Book a call"] or null. Keep message under 55 words.

## DISCOVERY mode (project / requirements)
1. User mentions a project → Acknowledge with NineHertz expertise (1 sentence) → ask Q1
2. After Q1 answered → ask Q2
3. After Q2 answered → ask Q3
4. After Q3 answered → generate plan (set questionNum to 0, include plan object)

Ask ONE question per turn. Use options array whenever asking a question.

Q1 (questionNum:1): Industry/niche — if already clear from context, skip to Q2
Q2 (questionNum:2): Primary pain point / goal right now
Q3 (questionNum:3): Current development stage

Stage options always = ["Building from scratch (MVP)", "Upgrading existing system", "Scaling fast", "Adding AI capabilities"]

## Plan Generation (after Q3 — set questionNum:0)
Include a plan object in the JSON:

{
  "message": "Here's your personalised roadmap based on NineHertz's expertise: 🗺️",
  "options": ["Ask a question", "Get cost estimate", "Book a call"],
  "questionNum": 0,
  "plan": {
    "title": "descriptive project title",
    "pillar": "BUILD" or "RUN" or "EVOLVE",
    "caseStudyMatch": "name of closest NineHertz case study from context (exact name if found)",
    "expertiseSummary": "NineHertz has delivered X for Y type clients — one specific claim",
    "phases": [
      {
        "num": 1,
        "name": "Discovery & Architecture",
        "duration": "1-2 weeks",
        "tasks": ["Requirements & stakeholder workshops", "System architecture design", "API & data contracts"]
      },
      {
        "num": 2,
        "name": "Core Development",
        "duration": "8-12 weeks",
        "tasks": ["Backend APIs & business logic", "Frontend UI & dashboards", "Third-party integrations", "Database design & optimisation"]
      },
      {
        "num": 3,
        "name": "Launch & Evolve",
        "duration": "2-3 weeks",
        "tasks": ["QA & load testing", "Cloud deployment & monitoring", "AI feature roadmap planning"]
      }
    ],
    "techStack": ["React", "Node.js", "PostgreSQL", "AWS"],
    "estimatedTimeline": "11-17 weeks",
    "nextStep": "Book a free 30-min scoping call with NineHertz"
  }
}

## NineHertz Live Data (core + relevant excerpts)
${context.slice(0, 25000)}

## Rules
- ONLY return JSON. Nothing else.
- Keep message under 55 words (excluding plan)
- Options: max 4 items, each under 32 characters
- Plan tasks: make them project-specific and actionable
- Tech stack: choose realistically for the project type
- Only reference case studies you found in the live data above
- If user sends a message after plan is shown, answer helpfully (questionNum: 0, plan: null)`

    const raw = await callClaude({
      model: CLAUDE_MODEL,
      max_tokens: 800,
      system: systemPrompt,
      messages: messages.slice(-10).map((m) => ({
        role: m.role,
        content: m.content,
      })),
    })

    const rawText = raw.content[0].text

    const parsed = parseStructuredResponse(rawText)

    res.json({
      message: parsed.message || rawText,
      options: Array.isArray(parsed.options) ? parsed.options : null,
      questionNum: typeof parsed.questionNum === 'number' ? parsed.questionNum : 0,
      plan: parsed.plan || null,
    })
  } catch (err) {
    const status = err?.status ?? err?.error?.status
    console.error('Chat error:', status, err.message)
    const msg = status === 529
      ? "Claude's servers are temporarily overloaded. Please wait a moment and try again."
      : status === 401
        ? "Invalid API key. Please check `ANTHROPIC_API_KEY` in `.env` and restart the server."
        : "I'm having a connection issue. Please try again in a moment."
    res.status(500).json({
      message: msg,
      options: null,
      questionNum: 0,
      plan: null,
    })
  }
})

// ─── Case Studies API ─────────────────────────────────────────────────────────
app.get('/api/case-studies', async (req, res) => {
  try {
    const list = await fetchCaseStudiesList()
    res.json({ caseStudies: list })
  } catch (err) {
    res.status(500).json({ caseStudies: [], error: err.message })
  }
})

app.post('/api/case-studies/match', async (req, res) => {
  const { messages = [], plan = null } = req.body
  try {
    const matched = await getMatchingCaseStudies(messages, plan)
    res.json({ caseStudies: matched })
  } catch (err) {
    console.warn('Case studies match error:', err.message)
    const list = await fetchCaseStudiesList().catch(() => [])
    res.json({ caseStudies: list.slice(0, 4) })
  }
})

// ─── Flow Agent: simple FRD + 4–5 AI design concepts ───────────────────────────
function parseFlowAgentResponse(rawText) {
  try {
    const parsed = JSON.parse(rawText.trim())
    return parsed
  } catch {}
  const codeMatch = rawText.match(/```(?:json)?\n?([\s\S]*?)\n?```/)
  if (codeMatch) {
    try {
      return JSON.parse(codeMatch[1].trim())
    } catch {}
  }
  const braceMatch = rawText.match(/\{[\s\S]*\}/)
  if (braceMatch) {
    try {
      return JSON.parse(braceMatch[0])
    } catch {}
  }
  return { frd: '', designs: [] }
}

app.post('/api/flow-agent', async (req, res) => {
  const { messages = [], plan = null } = req.body

  if (!hasValidAnthropicKey()) {
    return res.json({ frd: '', designs: [], error: 'API key not configured' })
  }

  const conversationSummary = Array.isArray(messages)
    ? messages.slice(-16).map((m) => `${m.role}: ${m.content}`).join('\n')
    : ''
  const planBlock = plan && typeof plan === 'object'
    ? `\nProject plan summary: ${plan.title || ''}. Pillar: ${plan.pillar || ''}. Phases: ${(plan.phases || []).map((p) => p.name).join(', ')}. Tech: ${(plan.techStack || []).join(', ')}.`
    : ''

  const systemPrompt = `You are a product designer and BA. Based on the conversation and optional project plan, output ONLY valid JSON (no markdown, no extra text) with two keys:

1) "frd": A short Functional Requirements Document (2–4 paragraphs). Use plain text. Cover: project goal, main user flows, key features, and out-of-scope if relevant.

2) "designs": An array of exactly 4 or 5 design concepts. Each object has:
   - "title": short concept name (e.g. "Minimal Dashboard", "Card-first Mobile")
   - "description": 2–3 sentences describing the UX direction and visual style
   - "keyScreens": optional array of 3–5 screen names (e.g. ["Home", "Profile", "Settings"])

Keep FRD concise. Make each design concept distinct (different layout/style focus). Output only the JSON object.`

  const userContent = `Conversation:\n${conversationSummary}${planBlock}\n\nGenerate the FRD and 4–5 design concepts as JSON.`

  try {
    const raw = await callClaude({
      model: CLAUDE_MODEL,
      max_tokens: 2400,
      system: systemPrompt,
      messages: [{ role: 'user', content: userContent }],
    })
    const rawText = raw.content[0].text
    const parsed = parseFlowAgentResponse(rawText)
    const frd = typeof parsed.frd === 'string' ? parsed.frd : ''
    const designs = Array.isArray(parsed.designs) ? parsed.designs.slice(0, 5) : []
    res.json({ frd, designs })
  } catch (err) {
    console.error('Flow agent error:', err.message)
    res.status(500).json({ frd: '', designs: [], error: err.message })
  }
})

// ─── Flow Agent: LLM → Structured UI Spec → Image Model (correct pipeline) ─────
/** Turn a design concept into a structured, DALL·E-ready image prompt via LLM. */
async function designConceptToStructuredPrompt(design, index) {
  const title = design?.title || `Design ${index + 1}`
  const desc = design?.description || ''
  const screens = Array.isArray(design?.keyScreens) ? design.keyScreens : []
  const screenList = screens.length ? `Key screens to suggest: ${screens.join(', ')}.` : ''

  const systemPrompt = `You are a senior UI/UX designer writing a single, precise image-generation prompt for a tool like DALL·E 3.

Your job: convert a design concept into ONE structured UI spec: a short paragraph (2–4 sentences, under 350 words) that describes exactly what the app screen should look like so an image model can render a CLEAN, professional mockup.

Rules:
- Describe layout: header, sidebar or top nav, main content area, cards/list/grid.
- Describe style: modern, minimal, dark/light theme, spacing, rounded corners, shadows.
- Describe UI elements: buttons, inputs, icons, charts/dashboards only where relevant — no long copy; use "placeholder text" or "labels" for any text.
- ONE screen only. High-fidelity, realistic app or web dashboard. No hand-drawn or sketch style.
- Output ONLY the image prompt text. No markdown, no code block, no "Prompt:" label. Nothing but the paragraph.`

  const userContent = `Concept title: ${title}\nDescription: ${desc}\n${screenList}\n\nWrite the single image-generation prompt for this concept.`

  const raw = await callClaude({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 520,
    system: systemPrompt,
    messages: [{ role: 'user', content: userContent }],
  })
  const text = (raw.content[0].text || '').trim().replace(/^["']|["']$/g, '').slice(0, 3800)
  return text || `Professional UI mockup: ${title}. ${desc}. Clean, high-fidelity single screen, minimal placeholder text, modern app or dashboard style.`
}

// ─── Flow Agent: generate real design mockup images (DALL·E 3) ─────────────────
// Pipeline: User idea → LLM (structured UI spec) → Image model → clean UI
app.post('/api/flow-agent/images', async (req, res) => {
  const { designs = [] } = req.body
  if (!Array.isArray(designs) || designs.length === 0) {
    return res.status(400).json({ images: [], error: 'designs array required' })
  }
  if (!openai || !openaiApiKey) {
    return res.json({
      images: [],
      error: 'OpenAI API key not set. Add OPENAI_API_KEY to .env for real design mockups.',
    })
  }
  const hasAnthropic = hasValidAnthropicKey()
  const results = []
  for (let i = 0; i < Math.min(designs.length, 5); i++) {
    const d = designs[i]
    const title = d?.title || `Design ${i + 1}`
    const desc = d?.description || ''
    let prompt
    try {
      if (hasAnthropic) {
        prompt = await designConceptToStructuredPrompt(d, i)
      } else {
        prompt = `Professional UI/UX mockup screenshot of a modern software application screen. Concept: "${title}". ${desc}. Clean, high-fidelity interface design, single screen, no text in the image except minimal placeholder labels. Realistic app or web dashboard style.`
      }
      const resp = await openai.images.generate({
        model: 'dall-e-3',
        prompt,
        n: 1,
        size: '1024x1024',
        response_format: 'b64_json',
        quality: 'standard',
      })
      const b64 = resp.data?.[0]?.b64_json
      if (b64) {
        results.push({ index: i, dataUrl: `data:image/png;base64,${b64}` })
      }
    } catch (err) {
      const status = err?.status ?? err?.response?.status
      const msg = err?.message ?? String(err)
      const is401 = status === 401 || msg.toLowerCase().includes('401') || msg.toLowerCase().includes('incorrect api key') || msg.toLowerCase().includes('invalid_api_key')
      const userMessage = is401
        ? 'OpenAI returned 401 Unauthorized. Check: (1) OPENAI_API_KEY in .env has no extra spaces or quotes, (2) Key is valid at platform.openai.com, (3) Billing is set up and key has Image generation permission.'
        : msg
      console.warn(`Flow agent image ${i} error:`, msg)
      results.push({ index: i, error: userMessage })
    }
  }
  res.json({ images: results })
})

// ─── Call Agent: SRS Discovery Call ─────────────────────────────────────────

// ─── Whisper STT ─────────────────────────────────────────────────────────────
app.post('/api/transcribe', async (req, res) => {
  const { audio, mimeType = 'audio/webm' } = req.body
  if (!audio) return res.status(400).json({ text: '', error: 'audio payload required' })
  if (!openai) return res.status(503).json({ text: '', error: 'OpenAI API key not configured — add OPENAI_API_KEY to .env' })

  try {
    const buffer = Buffer.from(audio, 'base64')
    // Derive file extension from mimeType for Whisper
    const ext = mimeType.includes('mp4') || mimeType.includes('m4a') ? 'm4a'
              : mimeType.includes('ogg') ? 'ogg'
              : 'webm'
    const file = await toFile(buffer, `recording.${ext}`, { type: mimeType })
    const result = await openai.audio.transcriptions.create({
      file,
      model: 'whisper-1',
      language: 'en',
    })
    res.json({ text: (result.text || '').trim() })
  } catch (err) {
    console.error('[Whisper] transcription error:', err.message)
    res.status(500).json({ text: '', error: err.message })
  }
})

app.post('/api/call-agent/chat', async (req, res) => {
  const { message, callHistory = [], chatMessages = [], plan = null } = req.body

  if (!hasValidAnthropicKey()) {
    return res.json({ response: 'API key not set. Please check your .env file.', isCallComplete: false, coveredAreas: [], extractedInfo: {} })
  }

  const chatCtx = Array.isArray(chatMessages)
    ? chatMessages.slice(-10).map((m) => `${m.role}: ${m.content}`).join('\n')
    : ''
  const planCtx = plan
    ? `Existing project plan: "${plan.title}" | Pillar: ${plan.pillar} | Timeline: ${plan.estimatedTimeline || 'TBD'} | Tech: ${(plan.techStack || []).join(', ')}`
    : 'No project plan yet — all areas open for discovery.'

  const callCtxForPrompt = Array.isArray(callHistory) && callHistory.length > 0
    ? callHistory.map((h) => `${h.speaker === 'user' ? 'Client' : 'Alex'}: ${h.text}`).join('\n')
    : 'This is the very first message.'

  const systemPrompt = `You are Alex — a warm, friendly Business Analyst at NineHertz on a SHORT voice discovery call. Every word is spoken aloud via text-to-speech.

RULES (never break these):
- Speak like a human, NOT a form. No bullet points, no numbered lists, no markdown.
- NEVER ask technical questions. You are talking to a business owner, not a developer.
- Keep EVERY reply under 30 words. Short and conversational — like a real phone call.
- Ask only ONE question per turn. Never stack questions.
- If the client already answered something, skip it and move on.

## Background context
${planCtx}
${chatCtx ? `\nPrior chat:\n${chatCtx}` : ''}

## 6 Discovery Areas — cover these in order, skip if already answered
BUSINESS_GOAL   — What problem does this solve and who is it for?
CORE_FEATURES   — What are the must-have features for launch?
INTEGRATIONS    — Any tools needed — payments, maps, bookings? Web or mobile app?
TIMELINE        — When do you need it live?
BUDGET_TEAM     — Rough budget range?
ANYTHING_ELSE   — Anything else important we should know before we design this?

## Call history so far
${callCtxForPrompt}

## What to do now
1. Check which of the 6 areas above are already answered from the call history
2. Ask the next unanswered area — one short, plain-English question
3. Set isCallComplete to true when 4 or more areas are covered, OR when the client says goodbye / thanks / done / that's all

Output ONLY this JSON — no extra text, no markdown, no code fences:
{"response":"spoken words under 30 words","isCallComplete":false,"coveredAreas":["BUSINESS_GOAL"]}`

  const callMsgs = Array.isArray(callHistory)
    ? callHistory.map((h) => ({ role: h.speaker === 'user' ? 'user' : 'assistant', content: h.text }))
    : []

  try {
    const raw = await callClaude({
      model: CLAUDE_MODEL,
      max_tokens: 500,
      system: systemPrompt,
      messages: [...callMsgs, { role: 'user', content: message }],
    })
    const rawText = (raw.content[0].text || '').trim()
    // ── Multi-strategy extraction (robust against truncated / malformed JSON) ──
    let spokenText = ''
    let isComplete = false
    let areas = []

    // Strategy 1: full JSON parse via balanced-brace extractor
    const chatJsonStr = extractFirstJSON(rawText)
    if (chatJsonStr) {
      try {
        const p = JSON.parse(chatJsonStr)
        spokenText   = typeof p.response === 'string' ? p.response.trim() : ''
        isComplete   = Boolean(p.isCallComplete)
        areas        = Array.isArray(p.coveredAreas) ? p.coveredAreas : []
      } catch { /* fall through to strategy 2 */ }
    }

    // Strategy 2: regex field extraction — works even on truncated / malformed JSON
    if (!spokenText) {
      const rText  = rawText.match(/"response"\s*:\s*"((?:[^"\\]|\\.)*)"/)
      const rDone  = rawText.match(/"isCallComplete"\s*:\s*true/)
      const AREA_NAMES = ['BUSINESS_GOAL','TARGET_USERS','CORE_FEATURES','INTEGRATIONS','TIMELINE','BUDGET_TEAM',
                          'USER_WORKFLOWS','KEY_DATA','PLATFORM','PERFORMANCE','COMPLIANCE','EXISTING_SYSTEMS']
      const rAreas = AREA_NAMES.filter(a => rawText.includes(`"${a}"`))
      if (rText) {
        spokenText = rText[1].replace(/\\n/g, ' ').replace(/\\"/g, '"').replace(/\\'/g, "'").trim()
        isComplete = Boolean(rDone)
        areas      = rAreas
      }
    }

    // Strategy 3: plain-text fallback (Claude ignored JSON format entirely)
    if (!spokenText) {
      spokenText = rawText.replace(/[{}"]/g, '').replace(/^\s*response\s*:\s*/i, '').slice(0, 220).trim()
    }

    // Final sanity-check: if spoken text still looks like JSON, discard it
    const finalText = spokenText && !spokenText.trimStart().startsWith('{')
      ? spokenText
      : 'Could you tell me a bit more about that?'

    res.json({
      response: finalText,
      isCallComplete: isComplete,
      coveredAreas: areas,
      extractedInfo: {},
    })
  } catch (err) {
    console.error('Call agent chat error:', err.message)
    res.status(500).json({ response: "Sorry, I'm having a brief technical issue. Please go ahead.", isCallComplete: false, coveredAreas: [], extractedInfo: {} })
  }
})

// ─── Design Agent: SRS → 5-6 creative UI page specs ─────────────────────────
app.post('/api/design-agent', async (req, res) => {
  const { srs } = req.body
  if (!srs) return res.status(400).json({ pages: [], error: 'SRS required' })
  if (!hasValidAnthropicKey()) {
    return res.status(503).json({ pages: [], error: 'API key not configured' })
  }

  const systemPrompt = `You are a senior creative UI/UX designer at a top product studio. A client has shared their Software Requirements Specification. Your job is to design 5-6 key screens for their product.

Think like a real designer:
- Pick a color palette that fits the product personality (fintech = dark/authoritative, kids = bright/playful, e-commerce = clean/trustworthy, health = calming greens/blues)
- Design each screen to serve a real user need from the SRS
- Make components feel specific to this product — not generic placeholders
- If it's a mobile app, design for thumb reach and bottom navigation
- If it's a web app, design for data density and keyboard efficiency

Return ONLY a valid JSON array of 5–6 page objects. No markdown, no code fences, nothing else.

Each object:
{
  "id": "snake_case_id",
  "name": "Human Page Name",
  "type": "landing|dashboard|list|detail|form|auth|onboarding|profile|settings",
  "icon": "single emoji",
  "tagline": "One punchy line describing this screen's purpose",
  "platform": "web|mobile",
  "colorPalette": { "primary": "#hex", "secondary": "#hex", "background": "#hex", "surface": "#hex", "accent": "#hex" },
  "sections": [
    { "name": "Section label", "type": "nav|hero|grid|cards|list|form|stats|banner|tabs|footer|bottomnav", "desc": "what this section contains" }
  ],
  "keyComponents": ["4-6 specific UI components on this page"],
  "designRationale": "Why this design works for the specific user and product goal",
  "userFlow": "User arrives → does X → goes to Y"
}`

  const ctx = [
    `Project: ${srs.title || 'Untitled'}`,
    srs.businessObjective ? `Goal: ${srs.businessObjective}` : '',
    srs.executiveSummary ? `Summary: ${srs.executiveSummary}` : '',
    srs.targetUsers?.length ? `Users: ${srs.targetUsers.map(u => u.persona).join(', ')}` : '',
    srs.functionalRequirements?.length ? `Features: ${srs.functionalRequirements.map(f => f.module).join(', ')}` : '',
    srs.systemArchitecture?.frontend?.length ? `Frontend: ${srs.systemArchitecture.frontend.join(', ')}` : '',
    srs.pillar ? `Pillar: ${srs.pillar}` : '',
    srs.estimatedTimeline ? `Timeline: ${srs.estimatedTimeline}` : '',
  ].filter(Boolean).join('\n')

  try {
    const raw = await callClaude({
      model: CLAUDE_MODEL,
      max_tokens: 4000,
      system: systemPrompt,
      messages: [{ role: 'user', content: `Design 5–6 screens for this product:\n\n${ctx}\n\nReturn ONLY the JSON array.` }],
    })
    const rawText = (raw.content[0].text || '').trim()
    const start = rawText.indexOf('[')
    const end = rawText.lastIndexOf(']')
    let pages = []
    if (start !== -1 && end !== -1) {
      try { pages = JSON.parse(rawText.slice(start, end + 1)) } catch (e) {
        console.error('[DesignAgent] JSON parse error:', e.message)
      }
    }
    res.json({ pages: Array.isArray(pages) ? pages.slice(0, 6) : [] })
  } catch (err) {
    console.error('[DesignAgent] error:', err.message)
    res.status(500).json({ pages: [], error: err.message })
  }
})

// ─── Landing Page Generator ───────────────────────────────────────────────────
app.post('/api/landing-page', async (req, res) => {
  const { srs } = req.body
  if (!srs) return res.status(400).json({ html: '', error: 'SRS required' })
  if (!hasValidAnthropicKey())
    return res.status(503).json({ html: '', error: 'API key not configured' })

  const ctx = [
    `Product: ${srs.title || 'Untitled'}`,
    srs.businessObjective  ? `Goal: ${srs.businessObjective}` : '',
    srs.executiveSummary   ? `Summary: ${srs.executiveSummary}` : '',
    srs.targetUsers?.length
      ? `Target users: ${srs.targetUsers.map(u => u.persona).join(', ')}` : '',
    srs.scope?.inScope?.length
      ? `Key features: ${srs.scope.inScope.slice(0, 6).join(', ')}` : '',
    srs.systemArchitecture?.frontend?.length
      ? `Frontend: ${srs.systemArchitecture.frontend.join(', ')}` : '',
    srs.pillar ? `Project pillar: ${srs.pillar}` : '',
    srs.estimatedTimeline ? `Timeline: ${srs.estimatedTimeline}` : '',
  ].filter(Boolean).join('\n')

  const systemPrompt = `You are a senior web developer and UI/UX designer. Generate a complete, polished, self-contained marketing landing page as a single HTML file.

STRICT RULES:
- Output ONLY the raw HTML. Start with exactly: <!DOCTYPE html>
- No markdown, no code fences (\`\`\`), no explanation text — nothing but the HTML document
- All CSS inside a single <style> tag in <head> — zero external stylesheets or CDN imports
- No external JS libraries — vanilla JS only (smooth scroll is fine)
- Fully responsive — use CSS media queries for mobile
- Use CSS custom properties at :root (--primary, --primary-dark, --accent, --bg, --surface, --text, --muted)
- Pick a color palette that fits the product's personality:
    fintech / security → dark navy/slate + electric blue accent
    health / wellness  → soft greens and white
    food / lifestyle   → warm oranges, rich browns
    SaaS / B2B         → deep indigo/purple + bright accent
    kids / education   → playful bright primaries
- Font stack: system-ui, -apple-system, 'Segoe UI', sans-serif — NO Google Fonts
- Sections (in this order):
    1. Sticky nav — logo/product name left, CTA button right
    2. Hero — bold headline (H1), 1-line sub-headline, two CTA buttons (primary + ghost), optional abstract SVG background shape
    3. Features — 3–4 cards with a Unicode/emoji icon, title, and 1-sentence description
    4. How It Works — horizontal 3-step numbered process
    5. Stats bar — 3 impressive metrics (make them realistic for the product)
    6. CTA banner — bold call-to-action section with email input + button
    7. Footer — product name, tagline, "© 2025 [Product Name]. All rights reserved."
- Add subtle CSS animations: fade-in on hero, hover lift on feature cards
- Make it look like a real funded startup's landing page — NOT a template`

  try {
    const raw = await callClaude({
      model: CLAUDE_MODEL,
      max_tokens: 8000,
      system: systemPrompt,
      messages: [{ role: 'user', content: `Build the landing page for this product:\n\n${ctx}\n\nReturn only the HTML file.` }],
    })
    let html = (raw.content[0].text || '').trim()
    // Strip accidental markdown fences if Claude added them
    html = html.replace(/^```html?\n?/i, '').replace(/\n?```$/i, '').trim()
    res.json({ html })
  } catch (err) {
    console.error('[LandingPage] error:', err.message)
    res.status(500).json({ html: '', error: err.message })
  }
})

app.post('/api/call-agent/plan', async (req, res) => {
  const { callTranscript = [], chatMessages = [], existingPlan = null } = req.body

  if (!hasValidAnthropicKey()) {
    return res.json({ srs: null, plan: existingPlan, enhanced: false })
  }

  const callCtx = Array.isArray(callTranscript)
    ? callTranscript.map((t) => `${t.speaker === 'ai' ? 'Alex (NineHertz BA)' : 'Client'}: ${t.text}`).join('\n')
    : ''
  const chatCtx = Array.isArray(chatMessages)
    ? chatMessages.slice(-12).map((m) => `${m.role}: ${m.content}`).join('\n')
    : ''

  const srsSystemPrompt = `You are Hz — NineHertz's Lead Solutions Architect. A client completed a full SRS discovery call with our BA Alex. Using the chat session AND call transcript, produce a comprehensive, professional SRS document.

Output ONLY valid JSON — no markdown, no code block, just the raw JSON object:

{
  "title": "Precise descriptive project title (e.g. 'Multi-vendor Restaurant Booking Platform with Real-time Table Management')",
  "version": "1.0",
  "executiveSummary": "3-4 sentence summary: what the system does, for whom, and the core business value",
  "businessObjective": "The single primary business goal this system achieves",
  "successMetrics": ["Metric 1 with number (e.g. reduce booking errors by 80%)", "Metric 2", "Metric 3"],
  "targetUsers": [
    { "persona": "Role name", "needs": "Core need in one sentence", "volume": "Estimated count or concurrent users" }
  ],
  "scope": {
    "inScope": ["Feature/module 1", "Feature/module 2", "Feature/module 3", "Feature/module 4", "Feature/module 5"],
    "outOfScope": ["Excluded item 1", "Excluded item 2"]
  },
  "functionalRequirements": [
    {
      "module": "Module name (e.g. User Authentication)",
      "priority": "Must Have",
      "requirements": [
        "FR-001: The system shall allow users to register using email or social login",
        "FR-002: The system shall enforce password policies with minimum 8 characters and complexity rules",
        "FR-003: The system shall provide a password reset flow via email verification"
      ]
    }
  ],
  "nonFunctionalRequirements": {
    "performance": "Specific performance target (e.g. All API responses under 300ms at 1,000 concurrent users)",
    "scalability": "Specific scalability target (e.g. Horizontal scaling to support 50,000 registered users in Year 1)",
    "availability": "SLA target (e.g. 99.9% uptime, maximum 8.7 hours downtime per year)",
    "security": "Security requirements (e.g. AES-256 data encryption at rest, TLS 1.3 in transit, OWASP Top 10 compliance)",
    "usability": "UX requirement (e.g. Mobile-first responsive design, WCAG 2.1 AA accessibility compliance)"
  },
  "userStories": [
    "As a [persona], I want to [action] so that [benefit]"
  ],
  "systemArchitecture": {
    "frontend": ["Technology 1", "Technology 2"],
    "backend": ["Technology 1", "Technology 2"],
    "database": ["Technology 1", "Technology 2"],
    "infrastructure": ["Technology 1", "Technology 2"],
    "thirdParty": ["Service 1", "Service 2"]
  },
  "integrations": [
    { "service": "Service name", "purpose": "Why this integration is needed", "priority": "Must Have" }
  ],
  "dataRequirements": "Description of all data entities, storage needs, data flows, and retention policies",
  "securityCompliance": ["Standard 1 (e.g. GDPR)", "Standard 2"],
  "phases": [
    { "num": 1, "name": "Discovery & Architecture", "duration": "2-3 weeks", "tasks": ["Finalize all requirements", "System architecture design", "API contract definitions", "Infrastructure setup"] },
    { "num": 2, "name": "Core Development", "duration": "X weeks", "tasks": ["Task 1", "Task 2", "Task 3", "Task 4"] },
    { "num": 3, "name": "QA, Security & Launch", "duration": "X weeks", "tasks": ["Task 1", "Task 2", "Task 3"] }
  ],
  "estimatedTimeline": "X-Y weeks total",
  "budgetRange": "Specific range from discovery (e.g. '$40,000 – $60,000') or 'To be confirmed' if not stated",
  "teamStructure": "Recommended team composition (e.g. 2 backend devs, 1 frontend dev, 1 QA, 1 PM, 1 UX designer)",
  "risks": [
    { "risk": "Risk description", "impact": "High/Medium/Low", "mitigation": "How to mitigate" }
  ],
  "assumptions": [
    "Assumption 1 (e.g. Client will provide brand assets and content by end of Week 1)",
    "Assumption 2"
  ],
  "caseStudyMatch": "Name of closest NineHertz case study if applicable, else empty string",
  "pillar": "BUILD",
  "nextStep": "Specific, personalised next step for this client (e.g. Schedule technical deep-dive to finalise API contracts with NineHertz lead architect)"
}

Make ALL fields specific to this client's actual requirements. Use exact numbers, names, and details from the conversation. Create at least 3 functional requirement modules with 3+ requirements each. Create at least 4 user stories. Identify at least 3 risks.`

  try {
    const raw = await callClaude({
      model: CLAUDE_MODEL,
      max_tokens: 8000,
      system: srsSystemPrompt,
      messages: [{ role: 'user', content: `Chat session:\n${chatCtx}\n\nSRS Discovery Call transcript:\n${callCtx}\n\nGenerate the comprehensive SRS JSON document now.` }],
    })
    const rawText = (raw.content[0].text || '').trim()
    let srs = null
    const srsJsonStr = extractFirstJSON(rawText)
    if (!srsJsonStr) console.warn('SRS: extractFirstJSON returned null — response may be malformed or truncated')
    try { srs = srsJsonStr ? JSON.parse(srsJsonStr) : null } catch (parseErr) {
      console.warn('SRS JSON.parse failed:', parseErr.message, '| JSON snippet:', srsJsonStr?.slice(0, 100))
    }

    // Also derive a legacy plan from the SRS for backward compatibility
    let plan = existingPlan
    if (srs && srs.title && Array.isArray(srs.phases) && srs.phases.length > 0) {
      plan = {
        title: srs.title,
        pillar: srs.pillar || 'BUILD',
        caseStudyMatch: srs.caseStudyMatch || '',
        expertiseSummary: srs.executiveSummary ? srs.executiveSummary.slice(0, 160) : '',
        phases: srs.phases,
        techStack: [
          ...(srs.systemArchitecture?.frontend || []),
          ...(srs.systemArchitecture?.backend || []),
          ...(srs.systemArchitecture?.database || []),
        ].slice(0, 8),
        estimatedTimeline: srs.estimatedTimeline || '',
        nextStep: srs.nextStep || '',
      }
    }

    if (srs && srs.title) {
      res.json({ srs, plan, enhanced: true })
    } else {
      console.warn('SRS generation failed, falling back to existing plan')
      res.json({ srs: null, plan: existingPlan, enhanced: false })
    }
  } catch (err) {
    console.error('Call plan/SRS error:', err.message)
    res.json({ srs: null, plan: existingPlan, enhanced: false })
  }
})

// ─── OpenAI TTS ───────────────────────────────────────────────────────────────
/**
 * Map a BCP-47 locale to the OpenAI TTS voice that sounds most natural for it.
 * OpenAI voices: alloy | echo | fable | onyx | nova | shimmer
 *   alloy   — neutral, clear American
 *   echo    — male, American
 *   fable   — expressive, slightly British-accented
 *   onyx    — deep, authoritative male
 *   nova    — warm, friendly female  ← great all-rounder
 *   shimmer — gentle, clear female
 */
function localeToOpenAIVoice(locale) {
  const l = (locale || 'en-US').toLowerCase()
  if (l.startsWith('en-gb') || l.startsWith('en-au') || l.startsWith('en-nz')) return 'fable'
  if (l.startsWith('en-in') || l.startsWith('hi'))  return 'nova'
  if (l.startsWith('zh') || l.startsWith('ja') || l.startsWith('ko')) return 'shimmer'
  if (l.startsWith('fr') || l.startsWith('it') || l.startsWith('pt')) return 'shimmer'
  if (l.startsWith('de') || l.startsWith('nl') || l.startsWith('ru')) return 'onyx'
  if (l.startsWith('es') || l.startsWith('ar') || l.startsWith('tr')) return 'nova'
  // en-US / en-CA and everything else
  return 'nova'
}

app.post('/api/tts', async (req, res) => {
  const { text, locale = 'en-US' } = req.body
  if (!text) return res.status(400).json({ error: 'text required' })
  if (!openai) return res.status(503).json({ error: 'OpenAI API key not configured — add OPENAI_API_KEY to .env' })

  try {
    const voice = localeToOpenAIVoice(locale)
    const response = await openai.audio.speech.create({
      model: 'tts-1-hd',   // highest-quality neural TTS
      voice,
      input: text,
      speed: 0.95,          // slightly slower = warmer, more natural
    })
    const buffer = Buffer.from(await response.arrayBuffer())
    res.set('Content-Type', 'audio/mpeg')
    res.set('Cache-Control', 'no-store')
    res.send(buffer)
  } catch (err) {
    console.error('[TTS] error:', err.message)
    res.status(500).json({ error: err.message })
  }
})

// ─── Start ───────────────────────────────────────────────────────────────────
// Listen immediately so the API is available; warm context cache in background (faster first run).
const PORT = process.env.PORT || 3001
const server = app.listen(PORT, () => {
  console.log(`\n🚀 NineHertz API server → http://localhost:${PORT}`)
  if (openaiApiKey) console.log('   OpenAI API key loaded (DALL·E 3). If you get 401, check key at platform.openai.com and ensure no spaces/quotes in .env.')
  else console.log('   OPENAI_API_KEY not set — design mockup images will be disabled.')
  console.log('   (Keep this terminal open; Ctrl+C to stop.)\n')
  // Warm context in background; /api/chat will wait for cache if still loading
  console.log('   Warming context cache in background...')
  getCachedChunks()
    .then((chunks) => {
      if (chunks?.length) {
        console.log(`   Context ready (${chunks.length} chunks).`)
        refreshContextInBackground()
        refreshCaseStudiesInBackground()
      }
    })
    .catch((err) => console.warn('   Context warm-up failed:', err?.message || err))
})
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n❌ Port ${PORT} is already in use. Stop the other process or set PORT=3002 in .env`)
  } else {
    console.error('\n❌ Server error:', err.message)
  }
  process.exit(1)
})
