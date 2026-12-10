// Anonymous comments for blog posts, stored in Upstash Redis.
// Comments go live straight away; the checks below keep out the worst of it,
// and the moderation page (/admin/comments.html) can hide or delete any comment.
import { randomBytes, timingSafeEqual } from 'node:crypto'

const NAME_MAX = 40
const TEXT_MIN = 2
const TEXT_MAX = 1000
const MAX_LINKS = 1
// Reports from this many different visitors hide a comment until it's reviewed
const REPORTS_TO_HIDE = 3

const SLUG = /^[A-Za-z0-9-]{1,120}$/
const ID = /^[a-f0-9]{16}$/
const LINK =
	/(https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(com|net|org|io|co|xyz|ru|cn|info|biz|ly|gg|me)\b/gi
// Slurs and abuse only; ordinary swearing is fine
const BLOCKED = [
	/\bn[i1!]gg(a|er|uh)s?\b/i,
	/\bf[a@]gg?(ot|it)?s?\b/i,
	/\bk[i1]ke?s?\b/i,
	/\bch[i1]nks?\b/i,
	/\bsp[i1]cs?\b/i,
	/\bwetbacks?\b/i,
	/\bpak[i1]s?\b/i,
	/\bretards?\b/i,
	/\btrann(y|ies)\b/i,
	/\bkys\b/i,
	/\bkill\s+your\s*self\b/i
]

// Upstash's REST API: one command per call, e.g. ['HGET', key, field]
async function redis(...command) {
	const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL
	const token =
		process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN
	if (!url || !token) throw new Error('Comment storage is not configured')

	const res = await fetch(url, {
		method: 'POST',
		headers: { Authorization: `Bearer ${token}` },
		body: JSON.stringify(command)
	})
	const data = await res.json()
	if (!res.ok || data.error)
		throw new Error(data.error || `Redis ${res.status}`)
	return data.result
}

const key = (slug) => `comments:${slug}`

async function listComments(slug) {
	const values = (await redis('HVALS', key(slug))) || []
	return values
		.map((v) => JSON.parse(v))
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

// Normalise so "Great post!!" and "great post" count as the same comment
const normalise = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '')

function validate(name, text) {
	if (text.length < TEXT_MIN) return 'Write a little more first.'
	if (text.length > TEXT_MAX)
		return `Keep it under ${TEXT_MAX.toLocaleString()} characters.`
	if (name.length > NAME_MAX)
		return `Keep your name under ${NAME_MAX} characters.`
	if ((`${name} ${text}`.match(LINK) || []).length > MAX_LINKS)
		return 'Only one link per comment, please.'
	if (BLOCKED.some((re) => re.test(name) || re.test(text)))
		return 'That comment contains language that isn’t allowed here.'
	return null
}

function isAdmin(req) {
	const expected = process.env.COMMENTS_ADMIN_KEY
	const given = (req.headers.authorization || '').replace(/^Bearer\s+/, '')
	if (!expected || !given) return false
	const a = Buffer.from(given)
	const b = Buffer.from(expected)
	return a.length === b.length && timingSafeEqual(a, b)
}

const publicView = ({ id, name, text, createdAt }) => ({
	id,
	name,
	text,
	createdAt
})

function send(res, status, body) {
	res.setHeader('Content-Type', 'application/json')
	res.setHeader('Cache-Control', 'no-store')
	res.statusCode = status
	res.end(JSON.stringify(body))
}

async function handleGet(req, res) {
	// Moderation view: the latest comments across every post, hidden ones included
	if (req.query.admin !== undefined) {
		if (!isAdmin(req)) return send(res, 401, { error: 'Wrong key.' })
		const recent =
			(await redis('ZRANGE', 'comments:recent', 0, 199, 'REV')) || []
		const comments = []
		for (const ref of recent) {
			const [slug, id] = ref.split('/')
			const raw = await redis('HGET', key(slug), id)
			if (raw) comments.push({ slug, ...JSON.parse(raw) })
		}
		return send(res, 200, { comments })
	}

	const slug = String(req.query.slug || '')
	if (!SLUG.test(slug)) return send(res, 400, { error: 'Unknown post.' })
	const comments = (await listComments(slug))
		.filter((c) => !c.hidden)
		.map(publicView)
	return send(res, 200, { comments })
}

async function handlePost(req, res) {
	const body = req.body || {}
	const slug = String(body.slug || '')
	if (!SLUG.test(slug)) return send(res, 400, { error: 'Unknown post.' })

	// Visitors can flag a comment; enough flags hide it until reviewed
	if (body.action === 'report') {
		const id = String(body.id || '')
		const reporter = String(body.reporter || '').slice(0, 64)
		if (!ID.test(id) || !reporter)
			return send(res, 400, { error: 'Bad report.' })
		const raw = await redis('HGET', key(slug), id)
		if (!raw) return send(res, 404, { error: 'Comment not found.' })

		const reportsKey = `reports:${slug}:${id}`
		await redis('SADD', reportsKey, reporter)
		const count = await redis('SCARD', reportsKey)
		const comment = JSON.parse(raw)
		if (count >= REPORTS_TO_HIDE && !comment.hidden) {
			comment.hidden = true
			await redis('HSET', key(slug), id, JSON.stringify(comment))
		}
		return send(res, 200, { ok: true })
	}

	const name = String(body.name || '').trim() || 'Anonymous'
	const text = String(body.text || '')
		.replace(/\r\n/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim()
	const problem = validate(name, text)
	if (problem) return send(res, 422, { error: problem })

	const existing = await listComments(slug)
	if (existing.some((c) => normalise(c.text) === normalise(text)))
		return send(res, 409, { error: 'That comment has already been posted.' })

	const comment = {
		id: randomBytes(8).toString('hex'),
		name,
		text,
		createdAt: new Date().toISOString(),
		hidden: false
	}
	await redis('HSET', key(slug), comment.id, JSON.stringify(comment))
	await redis('ZADD', 'comments:recent', Date.now(), `${slug}/${comment.id}`)
	return send(res, 201, { comment: publicView(comment) })
}

// Moderation: hide, unhide or delete one comment
async function handleAdminChange(req, res) {
	if (!isAdmin(req)) return send(res, 401, { error: 'Wrong key.' })
	const body = req.body || {}
	const slug = String(body.slug || '')
	const id = String(body.id || '')
	if (!SLUG.test(slug) || !ID.test(id))
		return send(res, 400, { error: 'Bad request.' })

	if (req.method === 'DELETE') {
		await redis('HDEL', key(slug), id)
		await redis('DEL', `reports:${slug}:${id}`)
		await redis('ZREM', 'comments:recent', `${slug}/${id}`)
		return send(res, 200, { ok: true })
	}

	const raw = await redis('HGET', key(slug), id)
	if (!raw) return send(res, 404, { error: 'Comment not found.' })
	const comment = { ...JSON.parse(raw), hidden: Boolean(body.hidden) }
	await redis('HSET', key(slug), id, JSON.stringify(comment))
	if (!comment.hidden) await redis('DEL', `reports:${slug}:${id}`)
	return send(res, 200, { ok: true })
}

export default async function handler(req, res) {
	try {
		if (req.method === 'GET') return await handleGet(req, res)
		if (req.method === 'POST') return await handlePost(req, res)
		if (req.method === 'PATCH' || req.method === 'DELETE')
			return await handleAdminChange(req, res)
		res.setHeader('Allow', 'GET, POST, PATCH, DELETE')
		return send(res, 405, { error: 'Method not allowed.' })
	} catch (err) {
		console.error(err)
		return send(res, 500, { error: 'Comments are unavailable right now.' })
	}
}
