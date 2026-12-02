// The VTM CRM's window onto the Board and the Schedule.
//
// The CRM manages a client's content from its own screens, so it needs the
// same reads and writes the ScaleSolo Board and Schedule pages make. Rather
// than a second copy of that logic, /api/integrations?op=proxy forwards a
// short, fixed list of those calls to the real endpoints, acting as the
// ScaleSolo owner, the same way the MCP server does.
//
// What keeps it narrow:
//   - Only the routes below. Anything else is refused before it is sent.
//   - Each route has a minimum role, checked against the role sealed in the
//     CRM's signed token, and the token names the route it was minted for,
//     so a token for a read cannot be replayed as a write.
//   - Every call is locked to the token's brand: list calls have profile_id
//     forced to it, and calls naming a card or a post are refused unless that
//     card or post belongs to it.
//   - The internal secret never leaves this server; the CRM only ever holds
//     its own signing secret.
import { supaFetch, isUuid } from './supabase.js'

const RANK = { viewer: 0, manager: 1, admin: 2 }

// key -> what to call. `scope` says how the brand is enforced:
//   'pid'      profile_id query param forced to the token's brand
//   'card'     ?id names a board card that must belong to the brand
//   'post'     ?id names a content_scripts row that must belong to the brand
export const ROUTES = {
  'board.list':         { method: 'GET',    path: '/api/board',             scope: 'pid',  min: 'viewer',  pass: ['archived'] },
  'board.move':         { method: 'POST',   path: '/api/board',             scope: 'card', min: 'manager', action: 'move' },
  'board.send':         { method: 'POST',   path: '/api/board',             scope: 'card', min: 'manager', action: 'send-to-schedule' },
  'content.list':       { method: 'GET',    path: '/api/content',           scope: 'pid',  min: 'viewer',  pass: ['filter', 'q', 'limit', 'from', 'to'] },
  'content.get':        { method: 'GET',    path: '/api/content',           scope: 'post', min: 'viewer' },
  'content.approve':    { method: 'POST',   path: '/api/content',           scope: 'post', min: 'manager', action: 'approve' },
  'content.reject':     { method: 'POST',   path: '/api/content',           scope: 'post', min: 'manager', action: 'reject' },
  'content.schedule':   { method: 'POST',   path: '/api/content',           scope: 'post', min: 'manager', action: 'schedule' },
  'content.unschedule': { method: 'POST',   path: '/api/content',           scope: 'post', min: 'manager', action: 'unschedule' },
  'content.update':     { method: 'PATCH',  path: '/api/content',           scope: 'post', min: 'manager' },
  'content.delete':     { method: 'DELETE', path: '/api/content',           scope: 'post', min: 'admin' },
  'content.slots':      { method: 'GET',    path: '/api/content/next-slots', scope: 'pid', min: 'viewer',  pass: ['count'] },
  'social.profile':     { method: 'GET',    path: '/api/social/profiles',   scope: 'pid',  min: 'viewer' },
  // The brands the owner account can open, for the CRM's picker. Answered
  // here rather than forwarded, and the one route not tied to a brand.
  'brands.mine':        { local: true, scope: 'none', min: 'admin' },
}

function fail(status, message, code) {
  const e = new Error(message); e.status = status; if (code) e.code = code; return e
}

async function ownerOf(table, id) {
  const rows = await supaFetch(`${table}?id=eq.${id}&select=profile_id`)
  return rows?.[0]?.profile_id || null
}

// Brands the ScaleSolo owner has access to. ScaleSolo hosts other people's
// brands too, and the CRM has no business listing those.
async function ownerBrands() {
  const owner = process.env.SCALESOLO_USER_ID
  if (!owner) throw fail(503, 'Proxy is not configured', 'not_configured')
  const access = await supaFetch(`profile_access?user_id=eq.${owner}&select=profile_id,role`) || []
  const ids = access.map(a => a.profile_id).filter(isUuid)
  if (!ids.length) return []
  const rows = await supaFetch(`profiles?id=in.(${ids.join(',')})&select=id,business_name,uploadpost_platforms&order=business_name.asc`) || []
  return rows.map(b => ({ profile_id: b.id, business_name: b.business_name, connected_platforms: Array.isArray(b.uploadpost_platforms) ? b.uploadpost_platforms.filter(Boolean) : [] }))
}

// Forward one call. `claims` are the verified token claims; `req` is what the
// CRM sent: { route, id?, query?, body? }.
export async function proxy(claims, reqBody) {
  const key = String(reqBody?.route || '')
  const r = ROUTES[key]
  if (!r) throw fail(400, `Unknown route "${key}"`, 'unknown_route')
  if (claims.act !== `proxy:${key}`) throw fail(403, 'Token was not minted for this route', 'route_mismatch')
  if ((RANK[claims.role] ?? -1) < RANK[r.min]) throw fail(403, `Role "${claims.role}" cannot use ${key}`, 'role')
  if (key === 'brands.mine') return { status: 200, data: { brands: await ownerBrands() }, write: false, target: null }
  if (!isUuid(claims.pid)) throw fail(400, 'Token is not scoped to a brand')

  const qs = new URLSearchParams()
  if (r.action) qs.set('action', r.action)
  if (r.scope === 'pid') qs.set('profile_id', claims.pid)
  for (const p of r.pass || []) {
    const v = reqBody?.query?.[p]
    if (v !== undefined && v !== null && v !== '') qs.set(p, String(v))
  }
  if (r.scope === 'card' || r.scope === 'post') {
    const id = String(reqBody?.id || '')
    if (!isUuid(id)) throw fail(400, 'id required')
    const owner = await ownerOf(r.scope === 'card' ? 'board_cards' : 'content_scripts', id)
    if (!owner) throw fail(404, 'Not found')
    if (owner !== claims.pid) throw fail(403, 'That belongs to a different brand', 'wrong_brand')
    qs.set('id', id)
  }

  const secret = process.env.SCALESOLO_MCP_SECRET || process.env.WORKFLOW_INTERNAL_SECRET
  const owner = process.env.SCALESOLO_USER_ID
  if (!secret || !owner) throw fail(503, 'Proxy is not configured', 'not_configured')
  const base = (process.env.SCALESOLO_SELF_URL || 'https://www.scalesolo.ai').replace(/\/$/, '')
  const res = await fetch(`${base}${r.path}?${qs}`, {
    method: r.method,
    headers: { 'Content-Type': 'application/json', 'x-internal-secret': secret, 'x-impersonate-user': owner },
    body: r.method === 'GET' || r.method === 'DELETE' ? undefined : JSON.stringify(reqBody?.body || {}),
  })
  const text = await res.text()
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = { raw: text.slice(0, 500) } }
  return { status: res.status, data, write: r.method !== 'GET', target: reqBody?.id || null }
}
