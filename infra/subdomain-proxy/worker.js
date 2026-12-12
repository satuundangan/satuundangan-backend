const PASSTHROUGH_HOSTS = new Set([
  'satuundangan.id',
  'www.satuundangan.id',
  'api.satuundangan.id',
  'dev.satuundangan.id',
  'api-dev.satuundangan.id',
  'cdn.satuundangan.id',
  'stiker.satuundangan.id',
])

const PAGES_ORIGIN = 'https://satuundangan.id'

export default {
  async fetch(request) {
    const url = new URL(request.url)

    if (PASSTHROUGH_HOSTS.has(url.hostname.toLowerCase())) {
      return fetch(request)
    }

    const targetUrl = new URL(url.pathname + url.search, PAGES_ORIGIN)
    const upstreamReq = new Request(targetUrl.toString(), {
      method: request.method,
      headers: request.headers,
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
      redirect: 'manual',
    })

    let res = await fetch(upstreamReq)

    // Jangan timpa response 404 dari /api/* dengan index.html
    const isAssetPath = /\.[a-z0-9]+$/i.test(url.pathname)
    const isApiPath = url.pathname.startsWith('/api/')
    if (res.status === 404 && !isAssetPath && !isApiPath) {
      res = await fetch(new URL('/index.html', PAGES_ORIGIN).toString(), {
        headers: request.headers,
      })
    }

    return res
  },
}