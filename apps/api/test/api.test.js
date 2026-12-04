import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import dotenv from 'dotenv';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import request from 'supertest';

dotenv.config({ path: new URL('../.env', import.meta.url), quiet: true });
// Assert development defaults independently of the real deployment's .env settings.
process.env.NODE_ENV = 'test';
process.env.COOKIE_SECURE = '';
process.env.PUBLIC_API_URL = '';
// Never send real email from tests; notification tests enable a fake sender explicitly.
process.env.RESEND_API_KEY = '';
process.env.EMAIL_FROM = '';
// No season resets unless a test opts in, so backdated fixtures never straddle a real boundary.
process.env.SEASONS_START = '2100-01-01';
const schema = `todoer_test_${randomUUID().replaceAll('-', '')}`;
process.env.API_DB_SCHEMA = schema;
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL });
// Modules that load src/db.js are imported dynamically in before(): a static import would build the
// connection pool before API_DB_SCHEMA is set, and the tests would run against the real schema.
let app, pool, uploadDirectory, first, second;
let dateFromToday, foldScore, gradeDone, gradeOpen, labelFor, scoreFor;
const password = 'test-only-password';
const firstToken = `tdr_${randomUUID().replaceAll('-', '')}`;
const secondToken = `tdr_${randomUUID().replaceAll('-', '')}`;
const allOn = { assigned: true, completed: true, updates: true, achievements: true, afk: true, seasons: true };
const hash = (value) => createHash('sha256').update(value).digest('hex');
const api = (method, url, token = firstToken) => request(app)[method](url).set('Authorization', `Bearer ${token}`);
const create = async (body = {}, token = firstToken) => (await api('post', '/api/tasks', token).send(body).expect(201)).body.task;
const patch = async (id, body) => (await api('patch', `/api/tasks/${id}`).send(body).expect(200)).body.task;

async function withEnv(values, run) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// Model a direct remote connection, rather than Supertest's loopback socket.
const remoteClient = (req, res) => {
  Object.defineProperty(req.socket, 'remoteAddress', { value: '203.0.113.10' });
  app(req, res);
};

// Generate an actual 1x1 RGBA PNG with valid checksums, rather than relying on a fixture file.
function png() {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    let crc = 0xffffffff;
    for (const byte of body) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([length, body, checksum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0, 255]))), chunk('IEND', Buffer.alloc(0))]);
}

before(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  const uploadsRoot = fileURLToPath(new URL('../uploads/', import.meta.url));
  // app initialization creates the root on normal boot; tests always get a distinct child directory.
  const { mkdir } = await import('node:fs/promises');
  await mkdir(uploadsRoot, { recursive: true });
  uploadDirectory = await mkdtemp(path.join(uploadsRoot, 'integration-'));
  process.env.API_UPLOAD_DIR = uploadDirectory;
  ({ pool } = await import('../src/db.js'));
  // Safety net: every test writes and deletes rows, so refuse to run unless the pool is confined to the throwaway schema.
  const { rows: [{ search_path: searchPath }] } = await pool.query('SHOW search_path');
  if (searchPath !== schema) throw new Error(`Refusing to run: connection search_path is "${searchPath}", expected the isolated test schema "${schema}"`);
  ({ dateFromToday, foldScore, gradeDone, gradeOpen, labelFor, scoreFor } = await import('../src/lib/score.js'));
  const { migrate } = await import('../scripts/migrate.js');
  await migrate();
  await migrate(); // Applied migrations are safe to rerun.
  const passwordHash = await bcrypt.hash(password, 12);
  const { rows } = await pool.query(`INSERT INTO users (username, display_name, color, password_hash) VALUES
    ('maxim_test', 'Maxim Test', 'blue', $1), ('partner_test', 'Teammate Test', 'orange', $1)
    RETURNING id, username, display_name AS "displayName", color`, [passwordHash]);
  [first, second] = rows;
  await pool.query('INSERT INTO api_tokens (user_id, token_hash) VALUES ($1,$2), ($3,$4)', [first.id, hash(firstToken), second.id, hash(secondToken)]);
  ({ app } = await import('../src/app.js'));
});

after(async () => {
  if (pool) await pool.end();
  // Only the randomly generated test schema is ever dropped; public data is untouched.
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
  if (uploadDirectory) await rm(uploadDirectory, { recursive: true, force: true });
});

test('health is public, API resources require authentication', async () => {
  assert.deepEqual((await request(app).get('/api/health').expect(200)).body, { ok: true });
  for (const url of ['/api/me', '/api/users', '/api/tasks', '/api/counts', '/api/projects', '/api/tags', '/api/tokens', '/api/score', '/api/stats']) {
    assert.deepEqual((await request(app).get(url).expect(401)).body, { error: 'unauthorized' });
  }
  await api('get', '/api/me', 'tdr_invalid').expect(401);
  await request(app).get('/api/me').set('Cookie', 'todoer_session=%broken').expect(401);
});

test('login is case-insensitive, cookie sessions expire and logout revokes them', async () => {
  await request(app).post('/api/auth/login').send({ username: 'unknown', password }).expect(401);
  await request(app).post('/api/auth/login').send({ username: first.username, password: 'wrong' }).expect(401);
  const browser = request.agent(app);
  const login = await browser.post('/api/auth/login').send({ username: first.username.toUpperCase(), password }).expect(200);
  assert.deepEqual(login.body.user, first);
  const cookie = login.headers['set-cookie'][0];
  assert.match(cookie, /todoer_session=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.doesNotMatch(cookie, /; Secure/);
  assert.match(cookie, /Max-Age=34560000/);
  const session = (await pool.query("SELECT *, expires_at = 'infinity' AS forever FROM sessions")).rows[0];
  assert.equal(session.forever, true);
  assert.notEqual(session.id, cookie.split(';')[0].split('=')[1]);
  const me = await browser.get('/api/me').expect(200);
  assert.deepEqual(me.body, { user: { ...first, activeProjectId: null, email: null, emailNotifications: true, emailPreferences: allOn, githubLogin: null, birthday: null }, teammate: second });
  // Each app load renews the cookie so a browser session never lapses.
  const renewed = me.headers['set-cookie']?.[0] ?? '';
  assert.equal(renewed.split(';')[0], cookie.split(';')[0]);
  assert.match(renewed, /Max-Age=34560000/);
  assert.match(renewed, /HttpOnly/);
  const tokenMe = await request(app).get('/api/me').set('Authorization', `Bearer ${firstToken}`).expect(200);
  assert.equal(tokenMe.headers['set-cookie'], undefined);
  await browser.post('/api/auth/logout').expect(200, { ok: true });
  await browser.get('/api/me').expect(401);
  await request(app).get('/api/me').set('Cookie', cookie.split(';')[0]).expect(401);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM sessions')).rows[0].count, 0);
  const tokenLogout = await browser.post('/api/auth/login').send({ username: first.username, password }).expect(200);
  await browser.post('/api/auth/logout').set('Authorization', `Bearer ${firstToken}`).expect(200);
  await request(app).get('/api/me').set('Cookie', tokenLogout.headers['set-cookie'][0].split(';')[0]).expect(401);
  await browser.post('/api/auth/login').send({ username: first.username, password }).expect(200);
  await pool.query("UPDATE sessions SET expires_at = now() - interval '1 second'");
  await browser.get('/api/me').expect(401);
});

test('session cookies use Secure for COOKIE_SECURE=true or production, including logout', async (t) => {
  for (const [name, nodeEnv, secureEnv, secure] of [
    ['development default', 'development', undefined, false],
    ['explicit secure cookies', 'development', 'true', true],
    ['production default', 'production', undefined, true],
    ['production with COOKIE_SECURE=false', 'production', 'false', true],
  ]) {
    await t.test(name, () => withEnv({ NODE_ENV: nodeEnv, COOKIE_SECURE: secureEnv }, async () => {
      const login = await request(app).post('/api/auth/login').send({ username: first.username, password }).expect(200);
      const cookie = login.headers['set-cookie'][0];
      assert.equal(/; Secure(?:;|$)/.test(cookie), secure);
      assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Lax/);
      const logout = await api('post', '/api/auth/logout').set('Cookie', cookie.split(';')[0]).expect(200);
      assert.equal(/; Secure(?:;|$)/.test(logout.headers['set-cookie'][0]), secure);
    }));
  }
});

test('only loopback proxies can supply forwarded client IPs and protocol', async () => {
  assert.equal(app.get('trust proxy'), 'loopback');
  const trust = app.get('trust proxy fn');
  for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(trust(ip), true, ip);
  for (const ip of ['203.0.113.10', '10.0.0.1', '2001:db8::1']) assert.equal(trust(ip), false, ip);

  const remote = await request(remoteClient).get('/api/agent').set('Host', 'api.example.test')
    .set('X-Forwarded-Proto', 'https').set('X-Forwarded-For', '198.51.100.1').expect(200);
  assert.ok(remote.text.includes('**http://api.example.test**'));
  const proxied = await request(app).get('/api/agent').set('Host', 'api.example.test')
    .set('X-Forwarded-Proto', 'https').expect(200);
  assert.ok(proxied.text.includes('**https://api.example.test**'));
});

test('remote clients cannot bypass the login rate limit by changing X-Forwarded-For', async () => {
  for (let i = 0; i < 21; i++) {
    await request(remoteClient).post('/api/auth/login').set('X-Forwarded-For', `198.51.100.${i + 1}`)
      .send({ username: first.username, password: 'wrong' }).expect(i < 20 ? 401 : 429);
  }
});

test('bearer tokens act as their owner, are hashed, and update last_used_at', async () => {
  const me = await api('get', '/api/me', secondToken).expect(200);
  assert.deepEqual(me.body, { user: { ...second, activeProjectId: null, email: null, emailNotifications: true, emailPreferences: allOn, githubLogin: null, birthday: null }, teammate: first });
  const token = (await pool.query('SELECT token_hash, last_used_at FROM api_tokens WHERE user_id = $1', [second.id])).rows[0];
  assert.equal(token.token_hash, hash(secondToken));
  assert.ok(token.last_used_at);
  assert.equal((await api('get', '/api/users').expect(200)).body.users.length, 2);
});

test('profile updates ignore unknown fields and password changes require current password', async () => {
  await api('patch', '/api/me').send({ password: 'new-password' }).expect(400);
  await api('patch', '/api/me').send({ password: 'new-password', currentPassword: 'incorrect' }).expect(400);
  const changed = await api('patch', '/api/me').send({ displayName: 'Temporary Name', password: 'new-password', currentPassword: password, color: 'red' }).expect(200);
  assert.equal(changed.body.user.displayName, 'Temporary Name');
  assert.equal(changed.body.user.color, 'blue');
  await request(app).post('/api/auth/login').send({ username: first.username, password: 'new-password' }).expect(200);
  await api('patch', '/api/me').send({ displayName: first.displayName, password, currentPassword: 'new-password' }).expect(200);
});

test('personal tokens support creation, listing, ownership checks, and revocation', async () => {
  const { body } = await api('post', '/api/tokens').send({ name: 'Test agent' }).expect(201);
  assert.match(body.secret, /^tdr_/);
  await api('get', '/api/me', body.secret).expect(200);
  const tokens = (await api('get', '/api/tokens').expect(200)).body.tokens;
  assert.ok(tokens.some((token) => token.id === body.token.id && token.lastUsedAt));
  assert.ok(tokens.every((token) => !('token_hash' in token) && !('secret' in token)));
  await api('delete', `/api/tokens/${body.token.id}`, secondToken).expect(404);
  await api('delete', `/api/tokens/${body.token.id}`).expect(200, { ok: true });
  await api('get', '/api/me', body.secret).expect(401);
});

test('create accepts no body at all and returns a fully hydrated default task', async () => {
  const start = Date.now();
  const task = (await api('post', '/api/tasks').expect(201)).body.task;
  assert.equal(task.title, ''); assert.equal(task.notes, '');
  assert.equal(task.done, false); assert.equal(task.doneAt, null);
  assert.equal(task.list, 'now'); assert.equal(task.priority, 0);
  assert.equal(task.dueDate, dateFromToday(7)); assert.equal(task.projectId, null); assert.equal(task.project, null);
  assert.deepEqual(task.assignees, [first]); assert.deepEqual(task.createdBy, first);
  assert.deepEqual(task.tags, []); assert.deepEqual(task.attachments, []);
  assert.ok(task.position >= start && task.position <= Date.now());
  assert.ok(task.createdAt && task.updatedAt);
  assert.deepEqual((await api('get', `/api/tasks/${task.id}`).expect(200)).body.task, task);
});

test('create ignores unknown fields, defaults assignees, and supports explicit unassigned', async () => {
  const task = await create({ title: '', createdBy: second.id, surprise: 'ignored', position: -123 });
  assert.equal(task.createdBy.id, first.id);
  assert.notEqual(task.position, -123);
  assert.ok(!('surprise' in task));
  assert.deepEqual((await create({ assignees: [] })).assignees, []);
});

test('assignees resolve me, teammate, usernames, display names, IDs, and deduplicate', async () => {
  for (const value of ['me', first.username.toUpperCase(), first.displayName.toUpperCase(), first.id]) {
    assert.deepEqual((await create({ assignees: [value] })).assignees, [first]);
  }
  for (const value of ['teammate', second.username.toUpperCase(), second.displayName.toLowerCase(), second.id]) {
    assert.deepEqual((await create({ assignees: [value] })).assignees, [second]);
  }
  const task = await create({ assignees: ['me', 'teammate', first.id] });
  assert.equal(task.assignees.length, 2);
  const other = await create({ assignees: ['me'] }, secondToken);
  assert.deepEqual(other.assignees, [second]);
});

test('unknown users return a helpful 400 and roll back task creation', async () => {
  const before = (await pool.query('SELECT count(*)::int AS count FROM tasks')).rows[0].count;
  const result = await api('post', '/api/tasks').send({ assignees: ['nobody'], tags: ['should-not-exist'] }).expect(400);
  assert.match(result.body.error, /Valid users/);
  assert.match(result.body.error, /partner_test/);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM tasks')).rows[0].count, before);
});

test('task fields validate dates and priorities, done toggles doneAt, and position is editable', async () => {
  let task = await create({ title: 'Fields', notes: 'Details', priority: 3, list: 'later', dueDate: '2028-02-29', done: true });
  assert.equal(task.dueDate, '2028-02-29'); assert.ok(task.doneAt);
  task = await patch(task.id, { done: false, position: 123.5, dueDate: null, notes: '' });
  assert.equal(task.doneAt, null); assert.equal(task.done, false); assert.equal(task.position, 123.5); assert.equal(task.dueDate, null);
  await api('post', '/api/tasks').send({ dueDate: '2027-02-29' }).expect(400);
  await api('post', '/api/tasks').send({ priority: 4 }).expect(400);
  await api('post', '/api/tasks').send({ list: 'someday' }).expect(400);
  await api('patch', `/api/tasks/${task.id}`).send({ done: 'true' }).expect(400);
});

test('PATCH done true preserves doneAt until a false-to-true transition', async () => {
  let task = await create({ done: true });
  const originalDoneAt = '2001-02-03T04:05:06.000Z';
  await pool.query('UPDATE tasks SET done_at = $2 WHERE id = $1', [task.id, originalDoneAt]);
  task = await patch(task.id, { done: true, title: 'Still done' });
  assert.equal(task.done, true); assert.equal(task.doneAt, originalDoneAt);
  task = await patch(task.id, { notes: 'Edit without toggling completion' });
  assert.equal(task.doneAt, originalDoneAt);
  task = await patch(task.id, { done: false });
  assert.equal(task.doneAt, null);
  const start = Date.now();
  task = await patch(task.id, { done: true });
  assert.ok(Date.parse(task.doneAt) >= start);
  assert.equal((await patch(task.id, { done: true })).doneAt, task.doneAt);
});

test('every task view matches the shared contract and all includes both lists', async () => {
  const title = 'viewfixture';
  const mine = await create({ title });
  const fromOther = await create({ title, assignees: ['teammate'] }, secondToken);
  const theirs = await create({ title, assignees: ['teammate'] });
  const both = await create({ title, assignees: ['me', 'teammate'] });
  const unassigned = await create({ title, assignees: [] });
  const later = await create({ title, list: 'later', assignees: [] });
  const completed = await create({ title, done: true });
  const laterCompleted = await create({ title, list: 'later', done: true });
  const views = {
    mine: [mine, fromOther, both], mine_created: [mine, both], mine_from_teammate: [fromOther],
    teammate: [theirs, both], unassigned: [unassigned], later: [later],
    completed: [completed, laterCompleted], all: [mine, fromOther, theirs, both, unassigned, later],
  };
  for (const [view, expected] of Object.entries(views)) {
    const result = await api('get', '/api/tasks').query({ view, q: title }).expect(200);
    assert.deepEqual(result.body.tasks.map((task) => task.id).sort(), expected.map((task) => task.id).sort(), view);
    assert.ok(result.body.tasks.every((task) => task.createdBy && Array.isArray(task.assignees) && Array.isArray(task.attachments)));
  }
  assert.equal((await api('get', '/api/tasks').query({ view: 'all', done: 'all', q: title }).expect(200)).body.tasks.length, 8);
  assert.equal((await api('get', '/api/tasks').query({ view: 'later', done: 'all', q: title }).expect(200)).body.tasks.length, 2);
});

test('task filters combine, identifiers work in filters, limits validate, and search includes notes', async () => {
  const task = await create({ title: 'Filter case', notes: 'UniqueNeEdLe 100%_literal', tags: ['FilterTag'], assignees: ['teammate'] });
  const tagId = task.tags[0].id;
  for (const tag of ['filtertag', tagId]) {
    const result = await api('get', '/api/tasks').query({ assignee: second.displayName, createdBy: first.username.toUpperCase(), list: 'now', tag, q: 'uniqueneedle', done: 'false' }).expect(200);
    assert.deepEqual(result.body.tasks.map((row) => row.id), [task.id]);
  }
  assert.equal((await api('get', '/api/tasks').query({ q: '100%_literal' }).expect(200)).body.tasks.length, 1);
  assert.equal((await api('get', '/api/tasks').query({ limit: 1 }).expect(200)).body.tasks.length, 1);
  await api('get', '/api/tasks').query({ limit: 1001 }).expect(400);
  await api('get', '/api/tasks').query({ done: 'maybe' }).expect(400);
  await api('get', '/api/tasks').query({ assignee: 'unknown' }).expect(400);
  await api('get', '/api/tasks').query({ view: 'invalid' }).expect(400);
});

test('task lists sort by descending position and completed view by doneAt', async () => {
  const a = await create({ title: 'orderfixture A' });
  const b = await create({ title: 'orderfixture B' });
  await patch(a.id, { position: 10 }); await patch(b.id, { position: 20 });
  assert.deepEqual((await api('get', '/api/tasks').query({ q: 'orderfixture' }).expect(200)).body.tasks.map((task) => task.id), [b.id, a.id]);
  await patch(b.id, { done: true }); await patch(a.id, { done: true });
  assert.deepEqual((await api('get', '/api/tasks').query({ q: 'orderfixture', view: 'completed' }).expect(200)).body.tasks.map((task) => task.id), [a.id, b.id]);
});

test('handoff exclusively assigns the recipient from every initial assignment', async (t) => {
  for (const [name, assignees, to, expected] of [
    ['me-only → teammate (default)', ['me'], undefined, second],
    ['both → teammate', ['me', 'teammate'], 'teammate', second],
    ['teammate-only → me', ['teammate'], 'me', first],
    ['unassigned → teammate', [], 'teammate', second],
  ]) {
    await t.test(name, async () => {
      const task = await create({ assignees });
      const response = await api('post', `/api/tasks/${task.id}/handoff`).send(to ? { to } : {}).expect(200);
      assert.deepEqual(response.body.task.assignees, [expected]);
      const returned = await api('post', `/api/tasks/${task.id}/handoff`, secondToken).send({ to: first.displayName }).expect(200);
      assert.deepEqual(returned.body.task.assignees, [first]);
    });
  }
});

test('PATCH replaces, adds, removes, and deduplicates assignees and tags', async () => {
  let task = await create({ tags: ['alpha', 'beta'] });
  task = await patch(task.id, { addAssignees: ['teammate', 'me'], addTags: ['gamma', 'ALPHA'], removeTags: ['beta'] });
  assert.equal(task.assignees.length, 2);
  assert.deepEqual(task.tags.map((tag) => tag.name), ['alpha', 'gamma']);
  task = await patch(task.id, { removeAssignees: [first.displayName], removeTags: [task.tags[0].id, 'does-not-exist'] });
  assert.deepEqual(task.assignees, [second]); assert.deepEqual(task.tags.map((tag) => tag.name), ['gamma']);
  task = await patch(task.id, { assignees: [], tags: [] });
  assert.deepEqual(task.assignees, []); assert.deepEqual(task.tags, []);
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM tags WHERE name = 'does-not-exist'")).rows[0].count, 0);
});

test('multipart creates an image task with JSON arrays, dimensions, and a private authenticated file', async () => {
  const result = await api('post', '/api/tasks').field('title', 'Image capture').field('assignees', '["me","teammate"]').field('tags', '["screenshot"]').field('priority', '2').field('done', 'false').attach('files', png(), { filename: 'tiny.png', contentType: 'image/png' }).expect(201);
  const task = result.body.task;
  assert.equal(task.assignees.length, 2); assert.equal(task.priority, 2);
  const attachment = task.attachments[0];
  assert.equal(attachment.width, 1); assert.equal(attachment.height, 1);
  assert.equal(attachment.mimeType, 'image/png'); assert.equal(attachment.filename, 'tiny.png');
  assert.equal(attachment.taskId, task.id); assert.ok(attachment.createdAt);
  assert.equal(attachment.url, `/api/attachments/${attachment.id}/file`);
  await request(app).get(attachment.url).expect(401);
  const image = await api('get', attachment.url).expect(200);
  assert.deepEqual(image.body, png());
  assert.equal(image.headers['content-type'], 'image/png');
  assert.equal(image.headers['cache-control'], 'private, max-age=31536000, immutable');
  assert.equal(image.headers['x-content-type-options'], 'nosniff');
  assert.ok((await readdir(uploadDirectory)).includes(`${attachment.id}.png`));
  await api('delete', `/api/attachments/${attachment.id}`).expect(200, { ok: true });
  await api('get', attachment.url).expect(404);
  await assert.rejects(stat(path.join(uploadDirectory, `${attachment.id}.png`)), { code: 'ENOENT' });
  assert.deepEqual((await api('get', `/api/tasks/${task.id}`).expect(200)).body.task.attachments, []);
});

test('multipart preserves UTF-8 macOS screenshot and non-Latin filenames on both upload routes', async () => {
  for (const filename of ['Screenshot 2026-10-24 at 10.00.00 AM.png', 'скриншот.png']) {
    const created = await api('post', '/api/tasks').attach('files', png(), { filename, contentType: 'image/png' }).expect(201);
    const task = created.body.task;
    assert.equal(task.attachments[0].filename, filename);
    const attached = await api('post', `/api/tasks/${task.id}/attachments`)
      .attach('files', png(), { filename, contentType: 'image/png' }).expect(200);
    assert.deepEqual(attached.body.task.attachments.map((attachment) => attachment.filename), [filename, filename]);
    const stored = await pool.query('SELECT filename FROM attachments WHERE task_id = $1', [task.id]);
    assert.ok(stored.rows.every((row) => row.filename === filename));
  }
});

test('multipart ignores empty optional scalars while preserving empty title and notes', async () => {
  const response = await api('post', '/api/tasks').field('title', '').field('notes', '')
    .field('list', '').field('priority', '').field('done', '').field('dueDate', '').field('projectId', '')
    .attach('files', png(), 'empty-fields.png').expect(201);
  const task = response.body.task;
  assert.equal(task.title, ''); assert.equal(task.notes, '');
  assert.equal(task.list, 'now'); assert.equal(task.priority, 0);
  assert.equal(task.done, false); assert.equal(task.doneAt, null);
  assert.equal(task.dueDate, dateFromToday(7)); assert.equal(task.projectId, null);
  assert.deepEqual(task.assignees, [first]);
  assert.equal(task.attachments.length, 1);
});

test('multipart supports repeated fields, omitted assignees, empty fields, and JSON empty arrays', async () => {
  let response = await api('post', '/api/tasks').field('assignees', 'me').field('assignees', 'teammate').field('tags', 'repeat-a').field('tags', 'repeat-b').expect(201);
  assert.equal(response.body.task.assignees.length, 2); assert.equal(response.body.task.tags.length, 2);
  response = await api('post', '/api/tasks').field('title', 'Omitted assignees').expect(201);
  assert.deepEqual(response.body.task.assignees, [first]);
  for (const value of ['', '[]']) {
    response = await api('post', '/api/tasks').field('assignees', value).field('tags', value).expect(201);
    assert.deepEqual(response.body.task.assignees, []); assert.deepEqual(response.body.task.tags, []);
  }
  await api('post', '/api/tasks').field('assignees', '[broken').expect(400);
});

test('existing task uploads work and deleting a task deletes its files', async () => {
  const task = await create();
  const response = await api('post', `/api/tasks/${task.id}/attachments`).attach('files', png(), 'one.png').attach('files', png(), 'two.png').expect(200);
  assert.equal(response.body.task.attachments.length, 2);
  const names = response.body.task.attachments.map((attachment) => `${attachment.id}.png`);
  await api('delete', `/api/tasks/${task.id}`).expect(200, { ok: true });
  await api('get', `/api/tasks/${task.id}`).expect(404);
  for (const name of names) await assert.rejects(stat(path.join(uploadDirectory, name)), { code: 'ENOENT' });
});

test('SVG, false MIME declarations, and non-image uploads are rejected without creating files or tasks', async () => {
  const beforeFiles = await readdir(uploadDirectory);
  const beforeTasks = (await pool.query('SELECT count(*)::int AS count FROM tasks')).rows[0].count;
  for (const [buffer, filename, contentType] of [[Buffer.from('<svg/>'), 'bad.svg', 'image/svg+xml'], [Buffer.from('hello'), 'fake.png', 'image/png'], [Buffer.from('hello'), 'hello.txt', 'text/plain']]) {
    await api('post', '/api/tasks').attach('files', buffer, { filename, contentType }).expect(415);
  }
  // Failure after the first image was written must roll back both the task and that file.
  await api('post', '/api/tasks').attach('files', png(), 'good.png').attach('files', Buffer.from('bad'), { filename: 'bad.png', contentType: 'image/png' }).expect(415);
  assert.deepEqual(await readdir(uploadDirectory), beforeFiles);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM tasks')).rows[0].count, beforeTasks);
});

test('oversized images return 413 and empty attachment requests return 400', async () => {
  const response = await api('post', '/api/tasks').attach('files', Buffer.alloc(20 * 1024 * 1024 + 1), { filename: 'large.png', contentType: 'image/png' }).expect(413);
  assert.ok(response.body.error);
  const task = await create();
  await api('post', `/api/tasks/${task.id}/attachments`).field('title', 'no file').expect(400);
});

test('projects support CRUD, open counts, filters, hydration, and null tasks on deletion', async () => {
  const { body: initial } = await api('post', '/api/projects').send({}).expect(201);
  assert.equal(initial.project.name, 'New Project'); assert.equal(initial.project.color, 'blue');
  const id = initial.project.id;
  const updated = await api('patch', `/api/projects/${id}`).send({ name: 'Test Project', color: 'purple', emoji: '🌱', position: 12 }).expect(200);
  assert.equal(updated.body.project.emoji, '🌱');
  const open = await create({ projectId: id });
  await create({ projectId: id, done: true });
  assert.deepEqual(open.project, { id, name: 'Test Project', color: 'purple', emoji: '🌱' });
  assert.equal((await api('get', '/api/projects').expect(200)).body.projects.find((project) => project.id === id).openCount, 1);
  assert.equal((await api('get', '/api/tasks').query({ projectId: id, done: 'all' }).expect(200)).body.tasks.length, 2);
  await api('patch', `/api/projects/${id}`).send({ emoji: null }).expect(200);
  // GitHub repos: URL or owner/name, normalized, deduped; invalid rejected with a readable error; [] clears.
  assert.deepEqual(initial.project.githubRepos, []);
  assert.equal(initial.project.githubRepo, null);
  let repo = await api('patch', `/api/projects/${id}`).send({ githubRepos: ['https://github.com/MaximKabaev/customs-ai.git', ' ', 'MaximKabaev/customsai-frontend/', 'maximkabaev/Customs-AI'] }).expect(200);
  assert.deepEqual(repo.body.project.githubRepos, ['MaximKabaev/customs-ai', 'MaximKabaev/customsai-frontend']);
  assert.equal(repo.body.project.githubRepo, 'MaximKabaev/customs-ai');
  assert.deepEqual((await api('get', '/api/projects').expect(200)).body.projects.find((project) => project.id === id).githubRepos, ['MaximKabaev/customs-ai', 'MaximKabaev/customsai-frontend']);
  assert.match((await api('patch', `/api/projects/${id}`).send({ githubRepos: ['o/r', 'not a repo'] }).expect(400)).body.error, /^Enter each GitHub repo as owner\/name \("not a repo"/);
  await api('patch', `/api/projects/${id}`).send({ githubRepos: 'o/r' }).expect(400);
  assert.equal((await api('patch', `/api/projects/${id}`).send({ name: 'Test Project' }).expect(200)).body.project.githubRepos.length, 2);
  repo = await api('patch', `/api/projects/${id}`).send({ githubRepos: [] }).expect(200);
  assert.deepEqual(repo.body.project.githubRepos, []);
  assert.equal(repo.body.project.githubRepo, null);
  // Legacy single-repo field still works: sets a one-repo list, "" clears.
  repo = await api('patch', `/api/projects/${id}`).send({ githubRepo: 'https://github.com/o/legacy' }).expect(200);
  assert.deepEqual(repo.body.project.githubRepos, ['o/legacy']);
  assert.equal((await api('patch', `/api/projects/${id}`).send({ githubRepo: 'not a repo' }).expect(400)).body.error.startsWith('Enter each GitHub repo'), true);
  assert.deepEqual((await api('patch', `/api/projects/${id}`).send({ githubRepo: '' }).expect(200)).body.project.githubRepos, []);
  const withRepo = await api('post', '/api/projects').send({ name: 'QA repo', githubRepos: ['o/r/', 'o/web'] }).expect(201);
  assert.deepEqual(withRepo.body.project.githubRepos, ['o/r', 'o/web']);
  await api('delete', `/api/projects/${withRepo.body.project.id}`).expect(200);
  const legacy = await api('post', '/api/projects').send({ name: 'QA legacy repo', githubRepo: 'o/r' }).expect(201);
  assert.deepEqual(legacy.body.project.githubRepos, ['o/r']);
  await api('delete', `/api/projects/${legacy.body.project.id}`).expect(200);
  await api('delete', `/api/projects/${id}`).expect(200, { ok: true });
  const remaining = (await api('get', `/api/tasks/${open.id}`).expect(200)).body.task;
  assert.equal(remaining.projectId, null); assert.equal(remaining.project, null);
  await api('post', '/api/tasks').send({ projectId: randomUUID() }).expect(400);
});

test('tags deduplicate case-insensitively, support CRUD, and removal preserves tasks', async () => {
  const created = (await api('post', '/api/tags').send({ name: 'UniqueTag', color: 'red' }).expect(201)).body.tag;
  const existing = (await api('post', '/api/tags').send({ name: 'UNIQUETAG', color: 'blue' }).expect(200)).body.tag;
  assert.deepEqual(existing, created);
  const task = await create({ tags: [created.id, 'uniquetag'] });
  assert.deepEqual(task.tags, [created]);
  await create({ tags: [created.id], done: true });
  assert.equal((await api('get', '/api/tags').expect(200)).body.tags.find((tag) => tag.id === created.id).count, 1);
  const changed = await api('patch', `/api/tags/${created.id}`).send({ name: 'RenamedTag', color: 'green' }).expect(200);
  assert.equal(changed.body.tag.color, 'green');
  await api('delete', `/api/tags/${created.id}`).expect(200, { ok: true });
  assert.deepEqual((await api('get', `/api/tasks/${task.id}`).expect(200)).body.task.tags, []);
});

test('counts match each view for each authenticated user', async () => {
  for (const token of [firstToken, secondToken]) {
    const counts = (await api('get', '/api/counts', token).expect(200)).body;
    const mapping = { mine: 'mine', mineCreated: 'mine_created', mineFromTeammate: 'mine_from_teammate', teammate: 'teammate', later: 'later', unassigned: 'unassigned', completed: 'completed' };
    assert.deepEqual(Object.keys(counts).sort(), Object.keys(mapping).sort());
    for (const [key, view] of Object.entries(mapping)) {
      const tasks = (await api('get', '/api/tasks', token).query({ view, limit: 1000 }).expect(200)).body.tasks;
      assert.equal(counts[key], tasks.length, `${key} matches ${view}`);
    }
  }
});

test('Later tasks never have assignees; assigning someone moves the task to Now', async () => {
  const ids = [];
  const track = (task) => { ids.push(task.id); return task; };
  const names = (task) => task.assignees.map((u) => u.username).sort();
  try {
    // Create in Later: default and explicit assignees are dropped (explicit list wins).
    const a = track(await create({ title: 'QA later default', list: 'later' }));
    assert.deepEqual([a.list, names(a)], ['later', []]);
    const b = track(await create({ title: 'QA later explicit', list: 'later', assignees: ['me', 'teammate'] }));
    assert.deepEqual([b.list, names(b)], ['later', []]);
    // Moving to Later clears assignees.
    const c = track(await create({ title: 'QA now both', assignees: ['me', 'teammate'] }));
    assert.deepEqual(names(await patch(c.id, { list: 'later' })), []);
    // Assigning (replace or add) plans the task: it moves to Now.
    let moved = await patch(a.id, { addAssignees: ['teammate'] });
    assert.deepEqual([moved.list, names(moved)], ['now', [second.username]]);
    moved = await patch(b.id, { assignees: ['me'] });
    assert.deepEqual([moved.list, names(moved)], ['now', [first.username]]);
    // Same request says Later explicitly: Later wins, nobody assigned.
    const both = await patch(c.id, { list: 'later', assignees: ['me'] });
    assert.deepEqual([both.list, names(both)], ['later', []]);
    // Clearing or removing assignees on a Later task keeps it on Later.
    assert.equal((await patch(c.id, { assignees: [] })).list, 'later');
    assert.equal((await patch(c.id, { removeAssignees: ['me'] })).list, 'later');
    // Handoff plans it too.
    const handed = (await api('post', `/api/tasks/${c.id}/handoff`).send({ to: 'teammate' }).expect(200)).body.task;
    assert.deepEqual([handed.list, names(handed)], ['now', [second.username]]);
    // Multipart create in Later also ignores assignees.
    const upload = (await api('post', '/api/tasks').field('title', 'QA later upload').field('list', 'later').field('assignees', 'me').expect(201)).body.task;
    track(upload);
    assert.deepEqual([upload.list, names(upload)], ['later', []]);
  } finally {
    for (const id of ids) await api('delete', `/api/tasks/${id}`);
  }
});

test('counts and tag counts can be scoped to one project', async () => {
  const { project } = (await api('post', '/api/projects').send({ name: 'QA scoped counts' }).expect(201)).body;
  const tag = `qa-scope-${randomUUID().slice(0, 8)}`;
  const tasks = [];
  try {
    tasks.push(await create({ title: 'QA scoped mine', projectId: project.id, tags: [tag] }));
    tasks.push(await create({ title: 'QA scoped later', projectId: project.id, list: 'later', assignees: [] }));
    tasks.push(await create({ title: 'QA unscoped', tags: [tag] }));
    const scoped = (await api('get', '/api/counts').query({ projectId: project.id }).expect(200)).body;
    assert.deepEqual(scoped, { mine: 1, mineCreated: 1, mineFromTeammate: 0, teammate: 0, later: 1, unassigned: 0, completed: 0 });
    for (const [key, view] of Object.entries({ mine: 'mine', later: 'later', unassigned: 'unassigned' })) {
      const list = (await api('get', '/api/tasks').query({ view, projectId: project.id }).expect(200)).body.tasks;
      assert.equal(scoped[key], list.length, key);
    }
    const all = (await api('get', '/api/counts').expect(200)).body;
    assert.ok(all.mine >= 2);
    const tagCount = (query) => api('get', '/api/tags').query(query).expect(200).then((r) => r.body.tags.find((t) => t.name === tag).count);
    assert.equal(await tagCount({ projectId: project.id }), 1);
    assert.equal(await tagCount({}), 2);
    await api('get', '/api/counts').query({ projectId: 'nope' }).expect(400);
  } finally {
    for (const task of tasks) await api('delete', `/api/tasks/${task.id}`);
    await api('delete', `/api/projects/${project.id}`);
    const { tags } = (await api('get', '/api/tags').expect(200)).body;
    const created = tags.find((t) => t.name === tag);
    if (created) await api('delete', `/api/tags/${created.id}`);
  }
});

test('agent instructions are public markdown, derive the request origin, and describe every endpoint', async () => {
  const result = await request(app).get('/api/agent').set('Host', 'localhost:3000').set('X-Forwarded-Proto', 'http').expect(200);
  assert.match(result.headers['content-type'], /^text\/markdown; charset=utf-8$/);
  for (const text of ['http://localhost:3000', '$TODOER_TOKEN', 'view=all&done=all', 'q=', 'Confirm before deleting', 'handoff', 'Maxim Test', 'Teammate Test', 'GET /api/health', 'PATCH /api/me', 'DELETE /api/tokens/:id', 'GET /api/counts', 'POST /api/tasks/:id/attachments']) assert.ok(result.text.includes(text), text);
  const alias = await request(app).get('/agent').set('Host', 'api.example.test').set('X-Forwarded-Proto', 'https').expect(200);
  assert.match(alias.text, /https:\/\/api.example.test/);
});

test('PUBLIC_API_URL overrides proxy origins everywhere in both agent routes and drops localhost hints', async () => {
  for (const base of ['https://api.todo.customsai.org', 'https://custom-api.example.test/']) {
    await withEnv({ PUBLIC_API_URL: base }, async () => {
      for (const route of ['/api/agent', '/agent']) {
        const response = await request(app).get(route).set('Host', 'localhost:4000')
          .set('X-Forwarded-Proto', 'http').expect(200);
        const normalized = base.replace(/\/$/, '');
        assert.ok(response.text.includes(`Preferred direct API base URL: **${normalized}**`));
        assert.ok(response.text.includes(`export TODOER_BASE='${normalized}'`));
        assert.doesNotMatch(response.text, /localhost|\{\{[A-Z]+\}\}/);
        if (base.includes('custom-api')) assert.ok(!response.text.includes('api.todo.customsai.org'));
      }
    });
  }
});

test('agent guide maps common requests to exclusive handoff, sharing, views, search, and concise task summaries', async () => {
  const { text } = await request(app).get('/api/agent').expect(200);
  for (const phrase of ['Common requests → what to call', 'pass to German', 'Give it to me', '"to": "me"',
    '"to": "teammate"', '"addAssignees": ["me", "teammate"]', '"list": "later"',
    'view=mine', 'view=mine_from_teammate', 'Remove/delete X', 'confirm with the human',
    'exactly the recipient', 'both title and notes', 'search before creating',
    'title (use "Untitled" if empty)', 'assignees (or "Unassigned")', 'tags, due date if present, and list']) {
    assert.ok(text.includes(phrase), phrase);
  }
});

test('not found, invalid JSON, invalid UUID, and validation failures use consistent JSON errors', async () => {
  for (const [method, url] of [['get', '/api/tasks'], ['patch', '/api/tasks'], ['delete', '/api/tasks'], ['post', '/api/tasks/HANDOFF_PLACEHOLDER']]) {
    const path = url.includes('HANDOFF_PLACEHOLDER') ? `/api/tasks/${randomUUID()}/handoff` : `${url}/${randomUUID()}`;
    const result = await api(method, path).send({}).expect(404);
    assert.equal(typeof result.body.error, 'string');
  }
  await api('get', '/api/tasks/not-a-uuid').expect(400);
  await api('post', '/api/tasks').set('Content-Type', 'application/json').send('{broken').expect(400);
  const invalid = await api('post', '/api/tasks').send({ assignees: 'me' }).expect(400);
  assert.equal(invalid.body.error, 'Invalid request'); assert.ok(invalid.body.details);
  await api('get', '/api/unknown').expect(404);
});


test('active project is an explicit per-user UI preference, validated and cleared on deletion', async () => {
  const { project } = (await api('post', '/api/projects').send({ name: 'QA active project' }).expect(201)).body;
  let task;
  try {
    assert.equal((await api('get', '/api/me').expect(200)).body.user.activeProjectId, null);
    assert.equal((await api('patch', '/api/me').send({ activeProjectId: project.id }).expect(200)).body.user.activeProjectId, project.id);
    assert.equal((await api('get', '/api/me').expect(200)).body.user.activeProjectId, project.id);
    assert.equal((await api('get', '/api/me', secondToken).expect(200)).body.user.activeProjectId, null);
    for (const activeProjectId of ['invalid', randomUUID()]) {
      await api('patch', '/api/me').send({ activeProjectId }).expect(400);
    }
    // Agent task calls neither apply nor change the preference.
    task = await create({ title: 'QA preference isolation' });
    assert.equal(task.projectId, null);
    await patch(task.id, { projectId: project.id });
    await patch(task.id, { projectId: null });
    assert.equal((await api('get', '/api/me').expect(200)).body.user.activeProjectId, project.id);
    await api('patch', '/api/me').send({ displayName: first.displayName }).expect(200);
    assert.equal((await api('get', '/api/me').expect(200)).body.user.activeProjectId, project.id);
    assert.equal((await api('patch', '/api/me').send({ activeProjectId: null }).expect(200)).body.user.activeProjectId, null);
    await api('patch', '/api/me').send({ activeProjectId: project.id }).expect(200);
    await api('delete', `/api/projects/${project.id}`, secondToken).expect(200);
    assert.equal((await api('get', '/api/me').expect(200)).body.user.activeProjectId, null);
    assert.equal((await api('get', '/api/me', secondToken).expect(200)).body.user.activeProjectId, null);
    const users = (await api('get', '/api/users').expect(200)).body.users;
    assert.ok(users.every((u) => !('activeProjectId' in u)));
    assert.ok(!('activeProjectId' in task.createdBy));
  } finally {
    if (task) await api('delete', `/api/tasks/${task.id}`);
    await api('delete', `/api/projects/${project.id}`);
    await api('patch', '/api/me').send({ activeProjectId: null });
    await api('patch', '/api/me', secondToken).send({ activeProjectId: null });
  }
});


test('task webUrl is omitted when unset, included on every response when configured', async () => {
  await withEnv({ PUBLIC_WEB_URL: undefined }, async () => {
    const task = await create({ title: 'QA no web origin' });
    assert.equal(Object.hasOwn(task, 'webUrl'), false);
    const found = await api('get', `/api/tasks/${task.id}`).expect(200);
    assert.equal(Object.hasOwn(found.body.task, 'webUrl'), false);
    const list = await api('get', '/api/tasks?view=all').expect(200);
    assert.ok(list.body.tasks.every((t) => !Object.hasOwn(t, 'webUrl')));
  });
  await withEnv({ PUBLIC_WEB_URL: 'https://todo.customsai.org///' }, async () => {
    const task = await create({ title: 'QA web link' });
    const expected = `https://todo.customsai.org/tasks/${task.id}`;
    assert.equal(task.webUrl, expected);
    assert.equal((await api('get', `/api/tasks/${task.id}`).expect(200)).body.task.webUrl, expected);
    assert.equal((await patch(task.id, { notes: 'QA edit' })).webUrl, expected);
    assert.equal((await api('post', `/api/tasks/${task.id}/handoff`).send({}).expect(200)).body.task.webUrl, expected);
    const list = await api('get', '/api/tasks?view=all').expect(200);
    assert.ok(list.body.tasks.every((t) => t.webUrl === `https://todo.customsai.org/tasks/${t.id}`));
    const instructions = await request(app).get('/api/agent').expect(200);
    assert.match(instructions.text, /webUrl.*clickable Markdown link/);
  });
});

test('email is private to its owner, editable, unique, and a login identifier', async () => {
  const me = await api('get', '/api/me').expect(200);
  assert.equal(me.body.user.email, null);
  assert.equal(me.body.user.emailNotifications, true);
  assert.equal(Object.hasOwn(me.body.teammate, 'email'), false);
  assert.equal((await api('patch', '/api/me').send({ email: 'not an email' }).expect(400)).body.error, 'Enter a valid email address');
  const set = await api('patch', '/api/me').send({ email: '  Maxim.Test@Example.com ' }).expect(200);
  assert.equal(set.body.user.email, 'Maxim.Test@Example.com');
  assert.equal(set.body.user.activeProjectId, null);
  const taken = await api('patch', '/api/me', secondToken).send({ email: 'maxim.test@example.COM' }).expect(409);
  assert.equal(taken.body.error, 'That email is already in use');
  const users = await api('get', '/api/users').expect(200);
  assert.ok(users.body.users.every((user) => !Object.hasOwn(user, 'email')));
  const login = await request(app).post('/api/auth/login').send({ username: 'MAXIM.TEST@example.com', password }).expect(200);
  assert.equal(login.body.user.id, first.id);
  assert.equal(Object.hasOwn(login.body.user, 'email'), false);
  await request(app).post('/api/auth/login').send({ username: 'maxim.test@example.com', password: 'wrong' }).expect(401);
  const off = await api('patch', '/api/me').send({ emailNotifications: false }).expect(200);
  assert.deepEqual([off.body.user.email, off.body.user.emailNotifications], ['Maxim.Test@Example.com', false]);
  const cleared = await api('patch', '/api/me').send({ email: '', emailNotifications: true }).expect(200);
  assert.equal(cleared.body.user.email, null);
  await request(app).post('/api/auth/login').send({ username: 'maxim.test@example.com', password }).expect(401);
  await api('patch', '/api/me').send({ email: null }).expect(200);
});

test('task changes involving the teammate are batched into one email digest per recipient', async () => {
  const { flushNotifications } = await import('../src/lib/notifications.js');
  const outbox = [];
  const send = async (message) => { outbox.push(message); };
  const flush = () => flushNotifications({ send, quiet: 0, maxWait: 0 });
  await withEnv({ RESEND_API_KEY: 're_test', EMAIL_FROM: 'todoer <todo@example.com>', PUBLIC_WEB_URL: 'https://todo.example.com' }, async () => {
    await pool.query('DELETE FROM notification_events');
    // No email on file: nothing is queued.
    await create({ title: 'QA no email yet', assignees: ['teammate'] });
    assert.equal((await pool.query('SELECT 1 FROM notification_events')).rowCount, 0);
    await api('patch', '/api/me', secondToken).send({ email: 'partner@example.com' }).expect(200);

    const handed = await create({ title: 'QA handed over' });
    await api('post', `/api/tasks/${handed.id}/handoff`).send({ to: 'teammate' }).expect(200);
    await patch(handed.id, { title: 'QA handed over v2', notes: 'one' });
    await patch(handed.id, { notes: 'two' });
    await patch(handed.id, { position: 12345 }); // Reordering alone is not news.
    const own = await create({ title: 'QA not involved' });
    await patch(own.id, { done: true });
    const theirs = await create({ title: 'QA theirs' }, secondToken);
    await patch(theirs.id, { done: true, dueDate: '2026-11-05', priority: 3, addTags: ['qa-mail'] });
    await api('patch', `/api/tasks/${theirs.id}`, secondToken).send({ done: false }).expect(200); // Their own edit.
    const doomed = await create({ title: 'QA doomed', assignees: ['teammate'] });
    await api('delete', `/api/tasks/${doomed.id}`).expect(200);

    assert.equal(await flush(), 1);
    assert.equal(outbox.length, 1);
    const [mail] = outbox;
    assert.equal(mail.to, 'partner@example.com');
    assert.equal(mail.subject, 'Maxim Test updated 3 tasks');
    assert.match(mail.idempotencyKey, /^todoer-[0-9a-f]{32}$/);
    assert.match(mail.text, /^Hi Teammate Test,/);
    assert.match(mail.text, /“QA handed over v2”\n  - Maxim Test assigned it to you\n  - Maxim Test dropped it\n  - Maxim Test renamed it \(was “QA handed over”\)\n  - Maxim Test edited the notes\n  https:\/\/todo\.example\.com\/tasks\//);
    assert.equal(mail.text.match(/edited the notes/g).length, 1);
    assert.match(mail.text, /Maxim Test completed it\n  - Maxim Test set the due date to Nov 5\n  - Maxim Test set the priority to high\n  - Maxim Test added the tag #qa-mail/);
    assert.match(mail.text, /“QA doomed”\n  - Maxim Test created it\n  - Maxim Test assigned it to you\n  - Maxim Test deleted it\n\n/);
    assert.doesNotMatch(mail.text, /not involved|no email yet|reopened|position/);
    assert.match(mail.html, /<a href="https:\/\/todo\.example\.com\/tasks\/[0-9a-f-]+"/);
    assert.equal((await pool.query('SELECT 1 FROM notification_events')).rowCount, 0);
    assert.equal(await flush(), 0);

    // Not yet quiet: held back. A failed send keeps events for a retry with the same key.
    await patch(handed.id, { title: '<b>QA & co</b>' });
    assert.equal(await flushNotifications({ send, quiet: 60000, maxWait: 60000 }), 0);
    const failing = async (message) => { outbox.push(message); throw new Error('boom'); };
    const originalError = console.error;
    console.error = () => {};
    try { assert.equal(await flushNotifications({ send: failing, quiet: 0, maxWait: 0 }), 0); }
    finally { console.error = originalError; }
    assert.equal(await flush(), 1);
    assert.equal(outbox.at(-1).idempotencyKey, outbox.at(-2).idempotencyKey);
    assert.equal(outbox.at(-1).subject, 'Maxim Test updated “<b>QA & co</b>”');
    assert.match(outbox.at(-1).html, /&lt;b&gt;QA &amp; co&lt;\/b&gt;/);

    // Notifications off: nothing is queued.
    await api('patch', '/api/me', secondToken).send({ emailNotifications: false }).expect(200);
    await patch(handed.id, { done: true });
    assert.equal((await pool.query('SELECT 1 FROM notification_events')).rowCount, 0);
    await api('patch', '/api/me', secondToken).send({ email: null, emailNotifications: true }).expect(200);
  });
});

test('per-type email preferences: validated, merged, and applied to digests at queue and send time', async () => {
  const { flushNotifications } = await import('../src/lib/notifications.js');
  assert.equal((await api('patch', '/api/me').send({ emailPreferences: { nope: false } }).expect(400)).body.error !== undefined, true);
  await api('patch', '/api/me').send({ emailPreferences: { afk: 'no' } }).expect(400);
  const merged = await api('patch', '/api/me').send({ emailPreferences: { afk: false, seasons: false } }).expect(200);
  assert.deepEqual(merged.body.user.emailPreferences, { ...allOn, afk: false, seasons: false });
  const again = await api('patch', '/api/me').send({ emailPreferences: { seasons: true } }).expect(200);
  assert.deepEqual(again.body.user.emailPreferences, { ...allOn, afk: false });
  assert.equal(Object.hasOwn((await api('get', '/api/me', secondToken).expect(200)).body.teammate, 'emailPreferences'), false);
  await api('patch', '/api/me').send({ emailPreferences: { afk: true } }).expect(200);

  const outbox = [];
  const send = async (message) => { outbox.push(message); };
  const flush = () => flushNotifications({ send, quiet: 0, maxWait: 0 });
  await withEnv({ RESEND_API_KEY: 're_test', EMAIL_FROM: 'todoer <todo@example.com>', PUBLIC_WEB_URL: 'https://todo.example.com' }, async () => {
    await pool.query('DELETE FROM notification_events');
    await api('patch', '/api/me', secondToken).send({ email: 'partner.prefs@example.com', emailPreferences: { updates: false } }).expect(200);
    // Updates off: assignment (with its creation) and completion still arrive, edits don't.
    const task = await create({ title: 'QA prefs', assignees: ['teammate'] });
    await patch(task.id, { notes: 'edited', priority: 2 });
    await patch(task.id, { done: true });
    assert.equal(await flush(), 1);
    assert.match(outbox[0].text, /“QA prefs”\n  - Maxim Test created it\n  - Maxim Test assigned it to you\n  - Maxim Test completed it\n/);
    assert.doesNotMatch(outbox[0].text, /notes|priority/);
    assert.match(outbox[0].text, /Good boy score/);

    // Completions off: no score section; a batch with nothing wanted queues nothing.
    await api('patch', '/api/me', secondToken).send({ emailPreferences: { completed: false } }).expect(200);
    await patch(task.id, { done: false });
    await patch(task.id, { notes: 'again' });
    assert.equal((await pool.query('SELECT 1 FROM notification_events')).rowCount, 0);

    // Preferences changed after queueing are honoured at send time; fully filtered batches are dropped.
    await api('patch', '/api/me', secondToken).send({ emailPreferences: { updates: true, completed: true } }).expect(200);
    await patch(task.id, { done: true });
    await patch(task.id, { notes: 'third' });
    await api('patch', '/api/me', secondToken).send({ emailPreferences: { completed: false } }).expect(200);
    assert.equal(await flush(), 1);
    assert.match(outbox[1].text, /edited the notes/);
    assert.doesNotMatch(outbox[1].text, /completed it|Good boy score/);
    await api('patch', '/api/me', secondToken).send({ emailPreferences: { updates: false } }).expect(200);
    await patch(task.id, { notes: 'fourth' });
    await api('patch', '/api/me', secondToken).send({ emailPreferences: { updates: true } }).expect(200);
    await api('patch', '/api/me', secondToken).send({ emailPreferences: { assigned: false } }).expect(200);
    await patch(task.id, { notes: 'fifth' });
    await api('patch', '/api/me', secondToken).send({ emailPreferences: { updates: false } }).expect(200);
    assert.equal(await flush(), 0);
    assert.equal((await pool.query('SELECT 1 FROM notification_events')).rowCount, 0);

    // Assignments off: handing over a task only reports the other changes.
    await api('patch', '/api/me', secondToken).send({ emailPreferences: { updates: true } }).expect(200);
    const handed = await create({ title: 'QA handed prefs', dueDate: '2030-01-02' });
    await api('post', `/api/tasks/${handed.id}/handoff`).send({ to: 'teammate' }).expect(200);
    assert.equal((await pool.query('SELECT 1 FROM notification_events')).rowCount, 1);
    assert.equal(await flush(), 1);
    assert.match(outbox[2].text, /Maxim Test dropped it/);
    assert.doesNotMatch(outbox[2].text, /assigned it to you/);
    await api('patch', '/api/me', secondToken).send({ email: null, emailPreferences: allOn }).expect(200);
  });
});

const backdate = (id, days) => pool.query("UPDATE tasks SET created_at = created_at - $2 * interval '1 day' WHERE id = $1", [id, days]);
const board = async (token = firstToken) => (await api('get', '/api/score', token).expect(200)).body;

test('tasks planned for Now default to a one-week due date; Later stays undated until planned', async () => {
  assert.equal((await create({ title: 'QA default due' })).dueDate, dateFromToday(7));
  assert.equal((await create({ title: 'QA explicit', dueDate: '2030-01-02' })).dueDate, '2030-01-02');
  assert.equal((await create({ title: 'QA no date wanted', dueDate: null })).dueDate, null);
  const later = await create({ title: 'QA later', list: 'later' });
  assert.equal(later.dueDate, null);
  // Assigning someone plans it: it moves to Now with a fresh week.
  assert.equal((await patch(later.id, { assignees: ['me'] })).dueDate, dateFromToday(7));
  // Planning an old task with a past date refreshes it; an explicit date in the same request wins.
  const stale = await create({ title: 'QA stale', list: 'later' });
  await pool.query("UPDATE tasks SET due_date = '2020-01-01' WHERE id = $1", [stale.id]);
  assert.equal((await patch(stale.id, { list: 'now' })).dueDate, dateFromToday(7));
  await patch(stale.id, { list: 'later' });
  assert.equal((await patch(stale.id, { list: 'now', dueDate: '2031-05-06' })).dueDate, '2031-05-06');
  // A future date survives planning, and handoff plans a Later task the same way.
  await patch(stale.id, { list: 'later', dueDate: '2031-05-06' });
  assert.equal((await patch(stale.id, { list: 'now' })).dueDate, '2031-05-06');
  const handed = await create({ title: 'QA handoff later', list: 'later' });
  assert.equal((await api('post', `/api/tasks/${handed.id}/handoff`).send({ to: 'teammate' }).expect(200)).body.task.dueDate, dateFromToday(7));
});

test('score grading, weighting and labels', () => {
  assert.deepEqual([0, 1, 2, 7, 30].map(gradeDone), [100, 80, 70, 30, 30]);
  assert.deepEqual([1, 2, 6, 9].map(gradeOpen), [50, 40, 0, 0]);
  assert.equal(foldScore([]), 50);
  // Only weight and grade matter, not insertion order; zero-weight events are ignored.
  const events = [{ key: 'a', time: 2, weight: 1, grade: 100 }, { key: 'b', time: 1, weight: 1, grade: 0 }, { key: 'c', time: 3, weight: 0, grade: 0 }];
  assert.equal(foldScore(events), foldScore([...events].reverse()));
  assert.equal(foldScore([{ key: 'a', time: 1, weight: 1, grade: 100 }]), 58); // one task can't swing a fresh score
  assert.ok(foldScore(Array.from({ length: 40 }, (_, i) => ({ key: `${i}`, time: i, weight: 1, grade: 100 }))) > 95);
  assert.deepEqual([100, 99, 80, 65, 50, 35, 10, 1, 0, -5].map(labelFor), ['Perfect boy', 'Best boy ever', 'Very good boy', 'Good boy', 'Doing okay', 'Naughty', 'Bad boy', 'Bad boy', 'FIRED', 'FIRED']);
  // Replay: tasks created after asOf are ignored and later completions count as still open.
  const day = 86400000, now = new Date('2026-06-15T12:00:00Z');
  const row = { id: 't', userId: 'u', done: true, doneAt: now, createdAt: new Date(now - 3 * day), priority: 0, empty: false, deadline: new Date(now - 1 * day) };
  assert.equal(scoreFor([row], 'u', now), foldScore([{ key: 't', time: now, weight: 1, grade: 80 }]));
  assert.equal(scoreFor([row], 'u', new Date(now - 2 * day)), 50);
  assert.equal(scoreFor([row], 'u', new Date(now - 4 * day)), 50);
  assert.equal(scoreFor([{ ...row, done: false, doneAt: null }], 'u', now), foldScore([{ key: 't', time: now, weight: 1, grade: 50 }]));
});

test('scoreboard: idle people keep their score, completions on time win, neglect and reopening are reflected', async () => {
  await pool.query('DELETE FROM tasks');
  let state = await board();
  assert.deepEqual([state.me.score, state.teammate.score, state.leader, state.lead, state.me.label], [50, 50, null, 0, 'Doing okay']);
  assert.deepEqual(state.me.user, first);
  assert.deepEqual(state.teammate.user, second);

  // German works through 3 tasks on time: German rises, Maxim (nothing assigned) does not move.
  const theirs = [];
  for (const title of ['QA one', 'QA two', 'QA three']) {
    const task = await create({ title, assignees: ['partner_test'] });
    await backdate(task.id, 1);
    theirs.push(task);
  }
  assert.equal((await board()).teammate.score, 50); // open and on time is neutral
  for (const task of theirs) await api('patch', `/api/tasks/${task.id}`, secondToken).send({ done: true }).expect(200);
  state = await board();
  assert.equal(state.me.score, 50);
  assert.equal(state.teammate.score, 69);
  assert.deepEqual([state.leader, state.lead, state.teammate.label], ['teammate', 19, 'Good boy']);
  assert.deepEqual([state.teammate.doneThisWeek, state.teammate.trend, state.teammate.overdue, state.me.doneThisWeek], [3, 19, 0, 0]);
  // The mirror view for German.
  const mirror = await board(secondToken);
  assert.deepEqual([mirror.me.score, mirror.teammate.score, mirror.leader, mirror.lead], [69, 50, 'me', 19]);

  // Maxim sits on an overdue task: his score drops while it is open, recovers (not fully) once done,
  // and reopening brings the penalty back.
  const late = await create({ title: 'QA overdue', dueDate: dateFromToday(-3) });
  state = await board();
  assert.equal(state.me.overdue, 1);
  assert.ok(state.me.score < 50, `expected a penalty, got ${state.me.score}`);
  const penalized = state.me.score;
  await patch(late.id, { done: true });
  const redeemed = (await board()).me.score;
  assert.ok(redeemed > penalized && redeemed <= 50, `done late should beat open overdue: ${penalized} -> ${redeemed}`);
  await patch(late.id, { done: false });
  assert.equal((await board()).me.score, penalized);
  await patch(late.id, { dueDate: dateFromToday(7) });
  assert.equal((await board()).me.score, 50);

  // Quick-add-and-done, empty tasks and Later tasks barely or never count; a shared task counts for both.
  const before = (await board()).me.score;
  await create({ title: 'QA instant', done: true });
  await create({ done: true });
  await create({ title: 'QA parked', list: 'later' });
  assert.ok(Math.abs((await board()).me.score - before) <= 2);
  const shared = await create({ title: 'QA shared', assignees: ['me', 'partner_test'], dueDate: dateFromToday(-4) });
  state = await board();
  assert.equal(state.me.overdue, 1); assert.equal(state.teammate.overdue, 1);
});

test('email digests carry the good boy score when a task is completed', async () => {
  const { flushNotifications } = await import('../src/lib/notifications.js');
  const outbox = [];
  await withEnv({ RESEND_API_KEY: 're_test', EMAIL_FROM: 'todoer <todo@example.com>', PUBLIC_WEB_URL: 'https://todo.example.com' }, async () => {
    await pool.query('DELETE FROM tasks'); await pool.query('DELETE FROM notification_events');
    await api('patch', '/api/me', secondToken).send({ email: 'partner@example.com' }).expect(200);
    // German creates a task for Maxim, who finishes it a day after creating it, on time.
    const task = await create({ title: 'QA score mail', assignees: [first.username] }, secondToken);
    await backdate(task.id, 1);
    await pool.query('DELETE FROM notification_events');
    await patch(task.id, { title: 'QA score mail!' }); // not a completion: no score yet
    await patch(task.id, { done: true });
    const send = async (message) => { outbox.push(message); };
    assert.equal(await flushNotifications({ send, quiet: 0, maxWait: 0 }), 1);
    const [mail] = outbox;
    assert.match(mail.text, /Good boy score\n  Teammate Test \(you\): 50 · Doing okay \(±0\)\n  Maxim Test: 58 · Doing okay \(\+8\)\n  Maxim Test leads by 8\n/);
    assert.match(mail.html, /Good boy score/);
    assert.match(mail.html, /<strong[^>]*>58<\/strong> · Doing okay \(\+8\)/);
    // Edits and reopening alone carry no score block.
    await patch(task.id, { done: false });
    outbox.length = 0;
    assert.equal(await flushNotifications({ send, quiet: 0, maxWait: 0 }), 1);
    assert.doesNotMatch(outbox[0].text, /Good boy score/);
    await api('patch', '/api/me', secondToken).send({ email: null }).expect(200);
  });
});


test('Later review respects age, completion, snoozing, due dates and concurrent workers', async () => {
  const { resurfaceLaterTasks } = await import('../src/lib/later-review.js');
  const old = await create({ title: 'Review me', list: 'later', dueDate: '2020-01-01' });
  const fresh = await create({ title: 'Too soon', list: 'later' });
  const done = await create({ title: 'Finished', list: 'later', done: true });
  const future = await create({ title: 'Future date', list: 'later', dueDate: '2099-01-01' });
  const ids = [old.id, fresh.id, done.id, future.id];
  try {
    const { rows: [initial] } = await pool.query('SELECT later_since = created_at AS matches FROM tasks WHERE id = $1', [fresh.id]);
    assert.equal(initial.matches, true);
    await pool.query("UPDATE tasks SET later_since = now() - interval '15 days' WHERE id = ANY($1::uuid[])", [[old.id, done.id, future.id]]);
    await pool.query("UPDATE tasks SET later_since = now() - interval '335 hours' WHERE id = $1", [fresh.id]);
    await patch(old.id, { title: 'Edited without snoozing', list: 'later' });
    await Promise.all([resurfaceLaterTasks(), resurfaceLaterTasks()]);
    const get = async (id) => (await api('get', `/api/tasks/${id}`).expect(200)).body.task;
    const reviewed = await get(old.id);
    assert.equal(reviewed.list, 'now');
    assert.ok(Math.abs(Date.now() - Date.parse(reviewed.resurfacedAt)) < 5000);
    assert.equal((await get(fresh.id)).resurfacedAt, null);
    assert.equal((await patch(old.id, { notes: 'Keep origin' })).resurfacedAt, reviewed.resurfacedAt);
    assert.equal(reviewed.assignees.length, 1);
    assert.ok([first.id, second.id].includes(reviewed.assignees[0].id));
    assert.equal(reviewed.dueDate, dateFromToday(7));
    assert.equal((await get(future.id)).dueDate, '2099-01-01');
    assert.equal((await get(fresh.id)).list, 'later');
    assert.equal((await get(done.id)).list, 'later');
    const snoozed = await patch(old.id, { list: 'later' });
    assert.equal(snoozed.assignees.length, 0);
    const { rows: [timer] } = await pool.query('SELECT later_since FROM tasks WHERE id = $1', [old.id]);
    assert.ok(Math.abs(Date.now() - timer.later_since.getTime()) < 5000);
    await resurfaceLaterTasks();
    assert.equal((await get(old.id)).list, 'later');
    await pool.query("UPDATE tasks SET later_since = now() - interval '336 hours' WHERE id = $1", [old.id]);
    await resurfaceLaterTasks();
    assert.equal((await get(old.id)).list, 'now');
    const { rows: [cleared] } = await pool.query('SELECT later_since FROM tasks WHERE id = $1', [old.id]);
    assert.equal(cleared.later_since, null);
  } finally {
    await pool.query('DELETE FROM tasks WHERE id = ANY($1::uuid[])', [ids]);
  }
});

test('completion returns the caller’s real rating change, with no repeated award', async () => {
  const own = await create({ title: 'QA rating reward', priority: 3 });
  const teammate = await create({ title: 'QA teammate reward', assignees: ['teammate'] });
  const later = await create({ title: 'QA Later reward', list: 'later' });
  const empty = await create();
  try {
    const before = (await api('get', '/api/score').expect(200)).body.me.score;
    const response = (await api('patch', `/api/tasks/${own.id}`).send({ done: true }).expect(200)).body;
    const after = (await api('get', '/api/score').expect(200)).body.me.score;
    assert.deepEqual(response.scoreChange, { before, after, delta: after - before });
    assert.equal((await api('patch', `/api/tasks/${own.id}`).send({ done: true }).expect(200)).body.scoreChange, undefined);
    assert.equal((await api('patch', `/api/tasks/${own.id}`).send({ done: false }).expect(200)).body.scoreChange, undefined);
    for (const task of [teammate, later, empty]) {
      const { scoreChange } = (await api('patch', `/api/tasks/${task.id}`).send({ done: true }).expect(200)).body;
      assert.equal(scoreChange.delta, 0);
      assert.equal(scoreChange.before, scoreChange.after);
    }
  } finally {
    await pool.query('DELETE FROM tasks WHERE id = ANY($1::uuid[])', [[own.id, teammate.id, later.id, empty.id]]);
  }
});

test('rating delta isolates the edited task from unrelated concurrent completions', async () => {
  const { taskScoreChange } = await import('../src/lib/score.js');
  const now = new Date('2026-11-10T12:00:00Z');
  const other = { id: 'other', userId: first.id, done: true, doneAt: now,
    createdAt: new Date('2026-11-01'), deadline: new Date('2026-11-11'), priority: 3, empty: false };
  const result = taskScoreChange([], [other], 'later-task', first.id, now);
  assert.ok(result.after > 50);
  assert.equal(result.delta, 0);
});

test('Later assignments email each assignee once, including self-claims and automatic reviews', async () => {
  const { resurfaceLaterTasks } = await import('../src/lib/later-review.js');
  const { flushNotifications } = await import('../src/lib/notifications.js');
  await withEnv({ RESEND_API_KEY: 're_test', EMAIL_FROM: 'todoer <todo@example.com>', PUBLIC_WEB_URL: 'https://todo.example.com' }, async () => {
    await pool.query('DELETE FROM notification_events');
    await pool.query("UPDATE users SET email = username || '@example.com', email_notifications = true");
    try {
      for (const [method, body, recipient] of [
        ['patch', { assignees: ['teammate'] }, second.id],
        ['handoff', { to: 'teammate' }, second.id],
        ['patch', { assignees: ['me'] }, first.id],
        ['handoff', { to: 'me' }, first.id],
      ]) {
        const task = await create({ title: 'QA manual Later assignment', list: 'later' });
        await api(method === 'handoff' ? 'post' : 'patch', `/api/tasks/${task.id}${method === 'handoff' ? '/handoff' : ''}`).send(body).expect(200);
        const { rows } = await pool.query('SELECT recipient_id, actor_id FROM notification_events WHERE task_id = $1', [task.id]);
        assert.deepEqual(rows, [{ recipient_id: recipient, actor_id: first.id }]);
      }
      await pool.query('DELETE FROM notification_events');
      const task = await create({ title: 'QA automatic Later review', list: 'later' });
      const age = () => pool.query("UPDATE tasks SET later_since = now() - interval '337 hours' WHERE id = $1", [task.id]);
      await age();
      await Promise.all([resurfaceLaterTasks(), resurfaceLaterTasks()]);
      const { rows } = await pool.query(`SELECT e.recipient_id, e.actor_id, a.user_id FROM notification_events e
        JOIN task_assignees a ON a.task_id = e.task_id WHERE e.task_id = $1`, [task.id]);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].recipient_id, rows[0].user_id);
      assert.equal(rows[0].actor_id, null);
      const outbox = [];
      await flushNotifications({ send: async (mail) => outbox.push(mail), quiet: 0, maxWait: 0 });
      const mail = outbox.find((mail) => mail.text.includes('QA automatic Later review'));
      assert.ok(mail);
      assert.match(mail.text, /todoer brought it back from Later after two weeks/);
      assert.match(mail.text, /todoer assigned it to you for review/);
      assert.ok(mail.text.includes(`https://todo.example.com/tasks/${task.id}`));
      await patch(task.id, { list: 'later' });
      await pool.query('DELETE FROM notification_events');
      await age();
      await resurfaceLaterTasks();
      assert.equal((await pool.query('SELECT 1 FROM notification_events WHERE task_id = $1', [task.id])).rowCount, 1);
      await patch(task.id, { list: 'later' });
      await pool.query('DELETE FROM notification_events');
      await pool.query('UPDATE users SET email_notifications = false');
      await age();
      await resurfaceLaterTasks();
      assert.equal((await pool.query('SELECT 1 FROM notification_events')).rowCount, 0);
    } finally {
      await pool.query('UPDATE users SET email = NULL, email_notifications = true');
      await pool.query('DELETE FROM notification_events');
    }
  });
});

test('AFK penalty: -5 for each finished day with open tasks and no completion, announced to both people', async () => {
  const { applyAfkPenalties, sendAfkEmails } = await import('../src/lib/afk.js');
  const DAY = 86400000, T0 = Date.now();
  const at = (days) => new Date(T0 + days * DAY);
  await pool.query('DELETE FROM tasks'); await pool.query('DELETE FROM afk_days');
  // The first run only records a baseline, so history is never penalized.
  assert.deepEqual(await applyAfkPenalties(at(-3)), []);
  const base = await board();
  const task = await create({ title: 'QA afk', assignees: ['me'], dueDate: dateFromToday(30) }); // not overdue: isolates AFK
  await backdate(task.id, 5);
  // Two finished days with an open task and nothing completed: two penalties for Maxim. German has
  // nothing assigned, so his empty days never count.
  const applied = await applyAfkPenalties(at(-1));
  assert.deepEqual(applied.map((entry) => [entry.userId, entry.points]), [[first.id, 5], [first.id, 5]]);
  assert.deepEqual(await applyAfkPenalties(at(-1)), []); // each day is decided once
  let state = await board();
  assert.equal(state.me.score, base.me.score - 10);
  assert.equal(state.teammate.score, base.teammate.score);
  assert.equal(state.me.afkPenaltyThisWeek, 10);
  assert.equal(state.teammate.afkPenaltyThisWeek, 0);

  const outbox = [];
  const send = async (message) => { outbox.push(message); };
  await withEnv({ RESEND_API_KEY: 're_test', EMAIL_FROM: 'todoer <todo@example.com>', PUBLIC_WEB_URL: 'https://todo.example.com' }, async () => {
    await api('patch', '/api/me').send({ email: 'maxim.afk@example.com' }).expect(200);
    await api('patch', '/api/me', secondToken).send({ email: 'partner.afk@example.com' }).expect(200);
    // AFK emails turned off: the other person's preference is respected, then restored.
    await api('patch', '/api/me', secondToken).send({ emailPreferences: { afk: false } }).expect(200);
    assert.equal(await sendAfkEmails({ send, now: at(-1) }), 2); // 2 days x 1 recipient
    assert.equal(outbox.every((mail) => mail.to === 'maxim.afk@example.com'), true);
    await pool.query('UPDATE afk_days SET emailed = false');
    outbox.length = 0;
    await api('patch', '/api/me', secondToken).send({ emailPreferences: { afk: true } }).expect(200);
    assert.equal(await sendAfkEmails({ send, now: at(-1) }), 4); // 2 days x 2 recipients
    assert.equal(await sendAfkEmails({ send, now: at(-1) }), 0); // never twice
    const mine = outbox.filter((mail) => mail.to === 'maxim.afk@example.com');
    const theirs = outbox.filter((mail) => mail.to === 'partner.afk@example.com');
    assert.equal(mine.length, 2); assert.equal(theirs.length, 2);
    assert.equal(mine[0].subject, 'AFK penalty applied: −5 good boy points');
    assert.match(mine[0].text, /You completed no tasks and pushed no commits on .* while you had 1 open task, so 5 points were taken\./);
    assert.match(mine[1].text, /That's 2 AFK days in a row\./);
    assert.match(mine[1].text, /Complete a task or push a commit today to avoid another one\./);
    assert.equal(theirs[0].subject, 'Maxim Test got an AFK penalty (−5)');
    assert.match(theirs[0].text, /Teammate Test \(you\): \d+ · /);
    assert.notEqual(mine[0].idempotencyKey, mine[1].idempotencyKey);
    await api('patch', '/api/me').send({ email: null }).expect(200);
    await api('patch', '/api/me', secondToken).send({ email: null }).expect(200);
  });

  // Completing a task stops it: yesterday (still open at its end) is penalized, today is not.
  await patch(task.id, { done: true });
  const later = await applyAfkPenalties(at(1));
  assert.deepEqual(later.map((entry) => [entry.userId, entry.day]), [[first.id, dateFromToday(-1)]]);
  const { rows } = await pool.query("SELECT points FROM afk_days WHERE user_id = $1 AND day = $2::date", [first.id, dateFromToday(0)]);
  assert.deepEqual(rows, [{ points: 0 }]);
  await pool.query('DELETE FROM afk_days');
});

test('GitHub: link a login in /api/me; signed webhooks record pushes (any branch) and merges', async () => {
  const { createHmac } = await import('node:crypto');
  // Linking: tolerant input, validated, unique across the two people, clearable.
  let { body } = await api('patch', '/api/me').send({ githubLogin: 'https://github.com/Maxim-Test/' }).expect(200);
  assert.equal(body.user.githubLogin, 'Maxim-Test');
  await api('patch', '/api/me').send({ githubLogin: 'not a login!' }).expect(400);
  await api('patch', '/api/me', secondToken).send({ githubLogin: '@maxim-test' }).expect(409);
  ({ body } = await api('patch', '/api/me', secondToken).send({ githubLogin: '@Partner-Test' }).expect(200));
  assert.equal(body.user.githubLogin, 'Partner-Test');
  ({ body } = await api('get', '/api/me').expect(200));
  assert.equal(body.user.githubLogin, 'Maxim-Test');
  assert.equal(body.teammate.githubLogin, undefined); // private to each person

  const secret = 'whsec_test';
  const hook = (event, payload, { delivery = randomUUID(), sign = secret } = {}) => {
    const raw = JSON.stringify(payload);
    return request(app).post('/api/github/webhook').set('content-type', 'application/json').set('x-github-event', event)
      .set('x-github-delivery', delivery).set('x-hub-signature-256', `sha256=${createHmac('sha256', sign).update(raw).digest('hex')}`).send(raw);
  };
  const push = (login, extra = {}) => ({ ref: 'refs/heads/feature/x', compare: 'https://github.com/o/r/compare/a...b', deleted: false,
    commits: [{ id: 'a' }, { id: 'b' }], sender: { login, type: 'User' }, repository: { full_name: 'o/r' }, ...extra });
  await pool.query('DELETE FROM github_events');
  await withEnv({ GITHUB_WEBHOOK_SECRET: undefined }, () => hook('push', push('Maxim-Test')).expect(503));
  await withEnv({ GITHUB_WEBHOOK_SECRET: secret }, async () => {
    await hook('push', push('Maxim-Test'), { sign: 'wrong' }).expect(401);
    assert.equal((await hook('ping', { zen: 'hi' }).expect(200)).body.pong, true);
    const delivery = randomUUID();
    assert.equal((await hook('push', push('maxim-test'), { delivery }).expect(200)).body.recorded, true);
    assert.equal((await hook('push', push('maxim-test'), { delivery }).expect(200)).body.recorded, false); // redelivery
    assert.equal((await hook('push', push('Maxim-Test', { deleted: true, commits: [] })).expect(200)).body.recorded, false);
    assert.equal((await hook('push', push('dependabot[bot]', { sender: { login: 'dependabot[bot]', type: 'Bot' } })).expect(200)).body.recorded, false);
    const merged = { action: 'closed', sender: { login: 'Partner-Test', type: 'User' }, repository: { full_name: 'o/r' },
      pull_request: { merged: true, merged_by: { login: 'Partner-Test' }, base: { ref: 'main' }, commits: 3, html_url: 'https://github.com/o/r/pull/1' } };
    assert.equal((await hook('pull_request', merged).expect(200)).body.recorded, true);
    assert.equal((await hook('pull_request', { ...merged, pull_request: { ...merged.pull_request, merged: false } }).expect(200)).body.recorded, false);
  });
  const { rows } = await pool.query('SELECT kind, github_login, repo, ref, commits FROM github_events ORDER BY kind');
  assert.deepEqual(rows, [{ kind: 'merge', github_login: 'Partner-Test', repo: 'o/r', ref: 'main', commits: 3 },
    { kind: 'push', github_login: 'maxim-test', repo: 'o/r', ref: 'feature/x', commits: 2 }]);

  // Only repos attached to a project count: nothing yet, until o/r is attached (repo match is case-insensitive).
  await pool.query('DELETE FROM tasks');
  await create({ title: 'QA gh open', assignees: ['me'] });
  const repos = await attachRepos([]);
  let state = await board();
  assert.deepEqual([state.me.activity.commits, state.me.activity.atRisk, state.teammate.activity.merges], [0, true, 0]);
  await attachRepos(['O/R'], repos);
  // Today's activity on the scoreboard counts them (login match is case-insensitive).
  state = await board();
  assert.deepEqual(state.me.activity, { day: dateFromToday(0), completed: 0, commits: 2, merges: 0, active: true, atRisk: false, githubLinked: true });
  assert.equal(state.teammate.activity.merges, 1);
  await pool.query('DELETE FROM github_events');
  state = await board();
  assert.equal(state.me.activity.atRisk, true);
  assert.equal(state.teammate.activity.atRisk, false); // nothing assigned
  await api('patch', '/api/me').send({ githubLogin: '' }).expect(200);
  assert.equal((await board()).me.activity.githubLinked, false);
  await api('patch', '/api/me', secondToken).send({ githubLogin: null }).expect(200);
  await pool.query('DELETE FROM tasks'); await pool.query('DELETE FROM projects WHERE id = $1', [repos]);
});

// Attach exactly these GitHub repos to a QA project (created on first use); returns its id. Detaches
// every other project's repos so earlier tests can't connect a repo by accident.
async function attachRepos(githubRepos, id = null) {
  await pool.query("UPDATE projects SET github_repos = '{}'");
  if (id) { await pool.query('UPDATE projects SET github_repos = $2 WHERE id = $1', [id, githubRepos]); return id; }
  return (await api('post', '/api/projects').send({ name: 'QA connected repos', githubRepos }).expect(201)).body.project.id;
}

test('AFK: a day with GitHub commits but no completed task is not penalized', async () => {
  const { applyAfkPenalties } = await import('../src/lib/afk.js');
  const DAY = 86400000, T0 = Date.now();
  await pool.query('DELETE FROM tasks'); await pool.query('DELETE FROM afk_days'); await pool.query('DELETE FROM github_events');
  await api('patch', '/api/me').send({ githubLogin: 'Maxim-Test' }).expect(200);
  await applyAfkPenalties(new Date(T0 - 2 * DAY)); // baseline: day -3, so days -2 and -1 are judged
  const task = await create({ title: 'QA afk gh', assignees: ['me'], dueDate: dateFromToday(30) });
  await backdate(task.id, 5);
  const repos = await attachRepos(['o/r']);
  // Pushed on the day two days ago (noon of that day) and yesterday, but yesterday's repo isn't attached.
  await pool.query(`INSERT INTO github_events (delivery_id, kind, github_login, repo, commits, at)
    VALUES ('d1', 'push', 'maxim-test', 'o/r', 1, (($1::date)::timestamp + interval '12 hours') AT TIME ZONE 'UTC'),
      ('d2', 'push', 'maxim-test', 'o/elsewhere', 3, (($2::date)::timestamp + interval '12 hours') AT TIME ZONE 'UTC')`, [dateFromToday(-2), dateFromToday(-1)]);
  const applied = await applyAfkPenalties(new Date(T0));
  assert.deepEqual(applied.map((entry) => [entry.userId, entry.day]), [[first.id, dateFromToday(-1)]]);
  const { rows } = await pool.query("SELECT points FROM afk_days WHERE user_id = $1 AND day = $2::date", [first.id, dateFromToday(-2)]);
  assert.deepEqual(rows, [{ points: 0 }]);
  await api('patch', '/api/me').send({ githubLogin: null }).expect(200);
  await pool.query('DELETE FROM afk_days'); await pool.query('DELETE FROM github_events'); await pool.query('DELETE FROM tasks');
  await pool.query('DELETE FROM projects WHERE id = $1', [repos]);
});

test('AFK penalties fold into the score as direct deductions, floored at 0', () => {
  assert.equal(foldScore([{ key: 'p', time: 1, penalty: 5 }]), 45);
  assert.equal(foldScore([{ key: 'a', time: 1, weight: 1, grade: 100 }, { key: 'p', time: 2, penalty: 5 }]), 53);
  assert.equal(foldScore(Array.from({ length: 20 }, (_, i) => ({ key: `p${i}`, time: i, penalty: 5 }))), 0);
});

test('season resets set every score to exactly 15 and restore the prior memory', () => {
  const strong = { key: 'a', time: 1, weight: 10, grade: 100 };
  const weak = { key: 'a', time: 1, weight: 10, grade: 0 };
  assert.equal(foldScore([strong]), 83);
  assert.equal(foldScore([strong, { key: 'reset:x', time: 2, reset: true }]), 15);
  assert.equal(foldScore([weak, { key: 'reset:x', time: 2, reset: true }]), 15);
  assert.equal(foldScore([{ key: 'reset:x', time: 2, reset: true }]), 15);
  // After the reset one task moves the score as much as on a fresh start (memory back to 5).
  assert.equal(foldScore([strong, { key: 'reset:x', time: 2, reset: true }, { key: 'b', time: 3, weight: 1, grade: 100 }]), 29);
  // At the same instant the reset comes last: the last day's AFK penalty belongs to the old season.
  assert.equal(foldScore([{ key: 'reset:x', time: 2, reset: true }, { key: 'zzz', time: 2, penalty: 10 }]), 15);
});

test('seasons: results are frozen at the boundary, scores reset to 15, tally and emails', async () => {
  const { finalizeSeasons, sendSeasonEmails } = await import('../src/lib/seasons.js');
  const { scoreboard, startOfDay, addDays, addMonths } = await import('../src/lib/score.js');
  const month = `${dateFromToday(0).slice(0, 7)}-01`;
  const boundary = startOfDay(month);
  const DAY = 86400000;
  const after = (days) => new Date(boundary.getTime() + days * DAY);
  await pool.query('DELETE FROM tasks'); await pool.query('DELETE FROM afk_days'); await pool.query('DELETE FROM seasons');
  try {
  await withEnv({ SEASONS_START: month }, async () => {
    // Before the boundary Maxim finished three high-priority tasks on time; German had nothing.
    const done = [];
    for (let i = 0; i < 3; i++) {
      const task = await create({ title: `QA season ${i}`, assignees: ['me'], priority: 3 });
      await pool.query(`UPDATE tasks SET created_at = $2, done = true, done_at = $3, due_date = $4 WHERE id = $1`,
        [task.id, new Date(boundary.getTime() - 4 * DAY), new Date(boundary.getTime() - 2 * DAY), addDays(month, -1)]);
      done.push(task);
    }
    const final = scoreFor((await (await import('../src/lib/score.js')).loadScoreRows(pool)), first.id, boundary);
    assert.ok(final > 70, `expected a strong season, got ${final}`);

    const [season] = await finalizeSeasons(after(0.01));
    assert.equal(season.id, addMonths(month, -1).slice(0, 7));
    assert.equal(season.number, 1);
    assert.deepEqual(season.scores, { [first.id]: final, [second.id]: 50 });
    assert.equal(season.winnerId, first.id);
    const carried = season.carried[first.id];
    assert.equal(carried, 15);
    assert.equal(season.carried[second.id], 15);
    assert.deepEqual(await finalizeSeasons(after(0.02)), []); // decided once

    // The live board shows the reset score and the new season; the trend doesn't count the reset as a drop.
    const view = await scoreboard(pool, first, second, after(2));
    assert.equal(view.me.score, carried);
    assert.equal(view.me.trend, 0);
    let state = await board();
    assert.equal(state.season.id, month.slice(0, 7));
    assert.equal(state.season.number, 2);
    assert.deepEqual(state.season.tally, { me: 1, teammate: 0, ties: 0 });
    assert.equal(state.season.previous.winner, 'me');
    assert.deepEqual(state.season.previous.me, { score: final, label: labelFor(final), carriedOver: carried });
    assert.deepEqual(state.season.previous.teammate, { score: 50, label: 'Doing okay', carriedOver: 15 });
    const mirror = await board(secondToken);
    assert.equal(mirror.season.previous.winner, 'teammate');
    assert.deepEqual(mirror.season.tally, { me: 0, teammate: 1, ties: 0 });

    // Editing old tasks later moves the live score but never the frozen result.
    await patch(done[0].id, { done: false });
    state = await board();
    assert.equal(state.season.previous.me.score, final);
    assert.notEqual(state.me.score, carried);

    const outbox = [];
    await withEnv({ RESEND_API_KEY: 're_test', EMAIL_FROM: 'todoer <todo@example.com>', PUBLIC_WEB_URL: 'https://todo.example.com' }, async () => {
      await api('patch', '/api/me').send({ email: 'maxim.season@example.com' }).expect(200);
      await api('patch', '/api/me', secondToken).send({ email: 'partner.season@example.com' }).expect(200);
      const send = async (mail) => { outbox.push(mail); };
      assert.equal(await sendSeasonEmails({ send, now: after(1) }), 2);
      assert.equal(await sendSeasonEmails({ send, now: after(1) }), 0);
      await api('patch', '/api/me').send({ email: null }).expect(200);
      await api('patch', '/api/me', secondToken).send({ email: null }).expect(200);
    });
    const [mine, theirs] = ['maxim.season@example.com', 'partner.season@example.com'].map((to) => outbox.find((mail) => mail.to === to));
    assert.match(mine.subject, /^You won Season 1 \(.+\)!$/);
    assert.match(theirs.subject, /^Maxim Test won Season 1 \(.+\)$/);
    assert.match(mine.text, new RegExp(`You won Season 1 with ${final} points\\.`));
    // People are listed in account order, which ties for the two test users: check each part.
    assert.match(theirs.text, /Seasons won: .*Maxim Test 1/);
    assert.match(theirs.text, /Seasons won: .*Teammate Test 0/);
    assert.match(theirs.text, new RegExp(`New season, fresh start: .*Maxim Test ${carried}`));
    assert.match(theirs.text, /New season, fresh start: .*Teammate Test 15/);
    assert.match(theirs.text, /https:\/\/todo\.example\.com\/stats/);
    assert.notEqual(mine.idempotencyKey, theirs.idempotencyKey);
  });
  } finally {
    await pool.query('UPDATE users SET email = NULL');
    await pool.query('DELETE FROM seasons'); await pool.query('DELETE FROM tasks');
  }
});

test('stats: score history, head-to-head totals, streaks, records and activity', async () => {
  await pool.query('DELETE FROM tasks'); await pool.query('DELETE FROM afk_days'); await pool.query('DELETE FROM github_events');
  await api('patch', '/api/me').send({ githubLogin: 'Maxim-Test' }).expect(200);
  // Maxim: done yesterday (on time) and today (late); German: one open task Maxim assigned to him.
  const a = await create({ title: 'QA stats a', assignees: ['me'] });
  const b = await create({ title: 'QA stats b', assignees: ['me'], dueDate: dateFromToday(-3) });
  await create({ title: 'QA stats c', assignees: [second.username] });
  await create({ title: '', assignees: ['me'] }); // empty: never counted as completed
  await pool.query(`UPDATE tasks SET created_at = now() - interval '3 days', done = true, done_at = now() - interval '1 day' WHERE id = $1`, [a.id]);
  await pool.query(`UPDATE tasks SET created_at = now() - interval '5 days' WHERE id = $1`, [b.id]);
  await patch(b.id, { done: true });
  const repos = await attachRepos(['o/r']);
  await pool.query(`INSERT INTO github_events (delivery_id, kind, github_login, repo, commits, at)
    VALUES ('s1', 'push', 'maxim-test', 'o/r', 4, now()), ('s2', 'push', 'maxim-test', 'o/elsewhere', 9, now())`); // unattached: ignored
  await pool.query(`INSERT INTO afk_days (user_id, day, points, applied_at) VALUES ($1, $2::date, 5, now() - interval '2 days')`, [second.id, dateFromToday(-3)]);

  const { body } = await api('get', '/api/stats').expect(200);
  const state = await board();
  assert.equal(body.timezone, process.env.SCORE_TIMEZONE || 'UTC');
  assert.deepEqual(body.season, state.season);
  assert.deepEqual(body.seasons, []);
  assert.equal(body.history.at(-1).day, dateFromToday(0));
  assert.deepEqual([body.history.at(-1).me, body.history.at(-1).teammate], [state.me.score, state.teammate.score]);
  assert.equal(body.history[0].day, dateFromToday(-5));
  const me = body.me;
  assert.equal(me.user.id, first.id);
  assert.deepEqual([me.score, me.label], [state.me.score, state.me.label]);
  assert.equal(me.allTime.completed, 2);
  assert.equal(me.allTime.onTime, 1);
  assert.equal(me.allTime.onTimeRate, 0.5);
  assert.equal(me.allTime.commits, 4);
  assert.equal(me.allTime.activeDays, 2);
  assert.equal(me.allTime.created, 4);
  assert.equal(me.allTime.assignedToTeammate, 1);
  assert.ok(me.allTime.medianHoursToDone > 24);
  assert.equal(me.open, 1);
  assert.deepEqual(me.streak, { current: 2, best: 2 });
  assert.equal(me.bestDay.completed, 1);
  assert.equal(me.weekdays.reduce((x, y) => x + y, 0), 2);
  assert.equal(me.hours.length, 24);
  assert.equal(me.activity.length, 182);
  assert.deepEqual(me.activity.at(-1), { day: dateFromToday(0), completed: 1, commits: 4, merges: 0 });
  assert.equal(me.best.score >= me.worst.score, true);
  const other = body.teammate;
  assert.equal(other.user.id, second.id);
  assert.equal(other.allTime.completed, 0);
  assert.equal(other.allTime.onTimeRate, null);
  assert.equal(other.allTime.afkDays, 1);
  assert.equal(other.allTime.afkPoints, 5);
  assert.equal(other.bestDay, null);
  assert.deepEqual(other.streak, { current: 0, best: 0 });
  // The teammate sees the same data mirrored.
  const mirror = (await api('get', '/api/stats', secondToken).expect(200)).body;
  assert.equal(mirror.me.user.id, second.id);
  assert.deepEqual(mirror.history.map((h) => [h.me, h.teammate]), body.history.map((h) => [h.teammate, h.me]));
  await api('patch', '/api/me').send({ githubLogin: null }).expect(200);
  await pool.query('DELETE FROM github_events'); await pool.query('DELETE FROM afk_days'); await pool.query('DELETE FROM tasks');
  await pool.query('DELETE FROM projects WHERE id = $1', [repos]);
});

test('achievements: derived milestones, streaks, punctuality, seasons and progress', async () => {
  const { deriveFor } = await import('../src/lib/achievements.js');
  await withEnv({ SCORE_TIMEZONE: 'UTC' }, async () => {
    const P = { id: 'p' }, O = { id: 'o' };
    const at = (iso) => new Date(iso);
    const day = (n) => `2026-06-${String(n).padStart(2, '0')}`;
    // One task a day: created the day before at 10:00, completed at 01:00 (on time), June 1..20.
    const rows = Array.from({ length: 20 }, (_, i) => ({
      id: `t${i}`, userId: 'p', priority: 0, empty: false, done: true,
      createdAt: i ? at(`${day(i)}T10:00:00Z`) : at('2026-05-31T10:00:00Z'), doneAt: at(`${day(i + 1)}T01:00:00Z`),
      deadline: at(`${day(i + 8)}T00:00:00Z`),
    }));
    const github = Array.from({ length: 10 }, (_, i) => ({ kind: 'merge', commits: 0, at: at(`${day(i + 1)}T12:00:00Z`) }));
    const now = at('2026-06-20T12:00:00Z');
    const got = deriveFor({ person: P, other: O, rows, github, delegated: [at('2026-06-01T00:00:00Z')], seasons: [], now });
    assert.deepEqual(got['first-bone'], { unlockedAt: at('2026-06-01T01:00:00Z'), progress: { current: 1, target: 1 } });
    assert.ok(got['score-80'].unlockedAt && got['score-90'].unlockedAt);
    assert.equal(got['score-95'].unlockedAt, null);
    assert.ok(got['score-95'].progress.current >= 90 && got['score-95'].progress.current < 95);
    assert.deepEqual(got['streak-7'].unlockedAt, at('2026-06-07T01:00:00Z'));
    assert.deepEqual(got['streak-30'], { unlockedAt: null, progress: { current: 20, target: 30 } });
    assert.deepEqual(got.clockwork.unlockedAt, at('2026-06-20T01:00:00Z'));
    assert.deepEqual(got['clean-slate'].unlockedAt, at('2026-06-07T00:00:00Z')); // May 31 .. June 6
    assert.deepEqual(got['night-owl'].unlockedAt, at('2026-06-01T01:00:00Z'));
    assert.equal(got['early-bird'].unlockedAt, null);
    assert.equal(got['early-bird'].progress, null);
    assert.deepEqual(got['weekend-warrior'].progress, { current: 2, target: 5 });
    assert.deepEqual(got.shipper.unlockedAt, at('2026-06-10T12:00:00Z'));
    assert.deepEqual(got.delegator.progress, { current: 1, target: 25 });
    assert.deepEqual(got.zoomies.progress, { current: 1, target: 10 });
    assert.equal(got['season-champion'].unlockedAt, null);
    assert.equal(got['redemption-arc'].unlockedAt, null);
    // Nothing is earned before it happens.
    const early = deriveFor({ person: P, other: O, rows, github, delegated: [], seasons: [], now: at('2026-06-05T12:00:00Z') });
    assert.equal(early['streak-7'].unlockedAt, null);
    assert.equal(early.shipper.unlockedAt, null);

    // Three consecutive won seasons: champion, dynasty, top dog (led every day); a comeback needs a 15-point deficit.
    const seasons = [1, 2, 3].map((n) => ({ id: `s${n}`, number: n, winnerId: 'p',
      startsAt: at(`${day(1 + (n - 1) * 3)}T00:00:00Z`), endsAt: at(`${day(4 + (n - 1) * 3)}T00:00:00Z`) }));
    const later = deriveFor({ person: P, other: O, rows, github, delegated: [], seasons, now });
    assert.deepEqual(later['season-champion'].unlockedAt, seasons[0].endsAt);
    assert.deepEqual(later.dynasty.unlockedAt, seasons[2].endsAt);
    assert.equal(later['comeback-kid'].unlockedAt, null);
    // P's first completion lands at 01:00 on June 1, so P leads at the end of every day.
    assert.deepEqual(later['top-dog'].unlockedAt, seasons[0].endsAt);
    const lost = deriveFor({ person: O, other: P, rows, github: [], delegated: [], seasons, now });
    assert.equal(lost['season-champion'].unlockedAt, null);
    assert.deepEqual(lost.dynasty.progress, { current: 0, target: 3 });

    // Redemption arc: sink under 45 with an overdue task, then climb back to 80.
    const sink = [{ id: 'late', userId: 'p', priority: 3, empty: false, done: true, createdAt: at('2026-05-01T10:00:00Z'),
      deadline: at('2026-05-02T00:00:00Z'), doneAt: at('2026-05-20T10:00:00Z') }];
    const arc = deriveFor({ person: P, other: O, rows: [...sink, ...rows], github: [], delegated: [], seasons: [], now });
    assert.ok(arc['redemption-arc'].unlockedAt, 'expected the redemption arc');
  });
});

test('achievements: stored when earned, shown on Stats, emailed once (backfill stays quiet)', async () => {
  const { syncAchievements, sendAchievementEmails } = await import('../src/lib/achievements.js');
  await pool.query('DELETE FROM tasks'); await pool.query('DELETE FROM achievements');
  try {
    // An old completion (backfill: never emailed) and a fresh one today.
    const old = await create({ title: 'QA ach old', assignees: ['me'] });
    // Midday UTC, so time-of-day badges (night owl, early bird) don't depend on when the suite runs.
    await pool.query(`UPDATE tasks SET created_at = now() - interval '20 days', done = true,
      done_at = date_trunc('day', now()) - interval '19 days' + interval '12 hours' WHERE id = $1`, [old.id]);
    const { created } = await syncAchievements(pool);
    // Date-based secrets may also match the backdated day, depending on the calendar: ignore those.
    const { ACHIEVEMENTS } = await import('../src/lib/achievements.js');
    const visible = new Set(ACHIEVEMENTS.filter((entry) => !entry.hidden).map((entry) => entry.id));
    assert.deepEqual(created.filter((row) => visible.has(row.id)).map((row) => [row.userId, row.id]), [[first.id, 'first-bone']]);
    assert.equal((await pool.query("SELECT emailed FROM achievements WHERE id = 'first-bone'")).rows[0].emailed, true);

    const { body } = await api('get', '/api/stats').expect(200);
    assert.equal(body.achievements.length, 54);
    const bone = body.achievements.find((entry) => entry.id === 'first-bone');
    assert.equal(bone.title, 'First Bone');
    assert.equal(bone.me.unlocked, true);
    assert.equal(bone.teammate.unlocked, false);
    assert.deepEqual(bone.teammate.progress, { current: 0, target: 1 });
    assert.deepEqual(body.achievements.find((entry) => entry.id === 'century').me.progress, { current: 1, target: 100 });
    assert.equal(body.achievements.find((entry) => entry.id === 'night-owl').me.progress, null);
    const mirror = (await api('get', '/api/stats', secondToken).expect(200)).body;
    assert.equal(mirror.achievements.find((entry) => entry.id === 'first-bone').teammate.unlocked, true);

    // A permanent unlock survives the task being reopened.
    await patch(old.id, { done: false });
    assert.equal((await api('get', '/api/stats').expect(200)).body.achievements.find((entry) => entry.id === 'first-bone').me.unlocked, true);

    // German completes his first task now: announced to both people in one email each, exactly once.
    const fresh = await create({ title: 'QA ach new', assignees: ['me'] }, secondToken);
    await pool.query(`UPDATE tasks SET created_at = now() - interval '1 hour' WHERE id = $1`, [fresh.id]);
    await api('patch', `/api/tasks/${fresh.id}`, secondToken).send({ done: true }).expect(200);
    // Yesterday at midday UTC: still inside the email window, never a night-owl/early-bird hour.
    await pool.query(`UPDATE tasks SET created_at = date_trunc('day', now()) - interval '13 hours',
      done_at = date_trunc('day', now()) - interval '12 hours' WHERE id = $1`, [fresh.id]);
    const outbox = [];
    await withEnv({ RESEND_API_KEY: 're_test', EMAIL_FROM: 'todoer <todo@example.com>', PUBLIC_WEB_URL: 'https://todo.example.com' }, async () => {
      await api('patch', '/api/me').send({ email: 'maxim.ach@example.com' }).expect(200);
      await api('patch', '/api/me', secondToken).send({ email: 'partner.ach@example.com' }).expect(200);
      await syncAchievements(pool);
      const send = async (mail) => { outbox.push(mail); };
      assert.equal(await sendAchievementEmails({ send }), 2);
      assert.equal(await sendAchievementEmails({ send }), 0);
    });
    const [mine, theirs] = ['maxim.ach@example.com', 'partner.ach@example.com'].map((to) => outbox.find((mail) => mail.to === to));
    assert.equal(mine.subject, 'Teammate Test unlocked “First Bone”');
    assert.equal(theirs.subject, 'You unlocked “First Bone”!');
    assert.match(theirs.text, /You: First Bone \(Complete your first task or push your first commit\)/);
    assert.match(theirs.text, /https:\/\/todo\.example\.com\/stats/);
    assert.notEqual(mine.idempotencyKey, theirs.idempotencyKey);
    // The badge art rides along as an inline image.
    assert.equal(theirs.attachments.length, 1);
    assert.equal(theirs.attachments[0].filename, 'first-bone.png');
    assert.equal(theirs.attachments[0].content_id, 'achievement-first-bone');
    assert.equal(Buffer.from(theirs.attachments[0].content, 'base64').subarray(1, 4).toString(), 'PNG');
    assert.match(theirs.html, /<img src="cid:achievement-first-bone"/);
  } finally {
    await pool.query('UPDATE users SET email = NULL');
    await pool.query('DELETE FROM achievements'); await pool.query('DELETE FROM tasks');
  }
});

test('achievements: GitHub activity merges into the task badges and powers the code, team and secret ones', async () => {
  const { deriveFor } = await import('../src/lib/achievements.js');
  await withEnv({ SCORE_TIMEZONE: 'UTC' }, async () => {
    const P = { id: 'p', birthday: '06-03', createdAt: new Date('2025-06-01T00:00:00Z') }, O = { id: 'o' };
    const at = (iso) => new Date(iso);
    const push = (iso, commits, repo = 'me/a', ref = 'main') => ({ kind: 'push', commits, repo, ref, at: at(iso) });
    // Saturday June 6 and Sunday June 7, 2026; June 3 is the birthday; 02:00 is night-owl time.
    const github = [
      push('2026-06-01T02:00:00Z', 12, 'me/a'), push('2026-06-01T12:00:00Z', 20, 'me/b', 'feature'),
      push('2026-06-03T12:00:00Z', 30, 'me/c'), push('2026-06-04T12:00:00Z', 40, 'me/d', 'x'),
      push('2026-06-06T12:00:00Z', 1, 'me/a', 'y'), push('2026-06-07T12:00:00Z', 1, 'me/a'),
    ];
    const otherGithub = [push('2026-06-03T18:00:00Z', 1, 'me/c')];
    // A task assigned to both, done by... either: both earn Dynamic Duo. One sat open 70 days.
    const task = (id, userId, extra) => ({ id, userId, priority: 0, empty: false, done: true, createdAt: at('2026-05-01T10:00:00Z'),
      doneAt: at('2026-06-02T10:00:00Z'), deadline: at('2026-06-30T00:00:00Z'), ...extra });
    const rows = [task('shared', 'p'), task('shared', 'o'), task('old', 'p', { createdAt: at('2026-03-01T10:00:00Z'), doneAt: at('2026-06-05T10:00:00Z') })];
    const now = at('2026-06-08T12:00:00Z');
    const got = deriveFor({ person: P, other: O, rows, github, otherGithub, now });
    assert.deepEqual(got['first-bone'].unlockedAt, at('2026-06-01T02:00:00Z')); // a push beats the first completion
    assert.deepEqual(got['night-owl'].unlockedAt, at('2026-06-01T02:00:00Z'));
    assert.deepEqual(got.zoomies.unlockedAt, at('2026-06-01T12:00:00Z')); // 32 commits that day
    assert.deepEqual(got.overdrive.unlockedAt, null);
    assert.deepEqual(got.overdrive.progress, { current: 16, target: 20 }); // 40 commits ≈ 16 of 20
    assert.deepEqual(got['commits-100'].unlockedAt, at('2026-06-04T12:00:00Z'));
    assert.deepEqual(got['commits-500'].progress, { current: 104, target: 500 });
    assert.deepEqual(got['commit-machine'].unlockedAt, at('2026-06-04T12:00:00Z'));
    assert.deepEqual(got.polyglot.unlockedAt, at('2026-06-04T12:00:00Z'));
    assert.deepEqual(got['branch-explorer'].unlockedAt, at('2026-06-06T12:00:00Z')); // a/main, b/feature, c/main, d/x, a/y
    assert.deepEqual(got['weekend-warrior'].unlockedAt, at('2026-06-07T12:00:00Z'));
    assert.deepEqual(got['tag-team'].unlockedAt, at('2026-06-03T18:00:00Z'));
    assert.deepEqual(got['dynamic-duo'].unlockedAt, at('2026-06-02T10:00:00Z'));
    assert.deepEqual(deriveFor({ person: O, other: P, rows, github: otherGithub, otherGithub: github, now })['dynamic-duo'].unlockedAt, at('2026-06-02T10:00:00Z'));
    assert.deepEqual(got['big-push'].unlockedAt, at('2026-06-01T02:00:00Z'));
    assert.deepEqual(got['birthday-boy'].unlockedAt, at('2026-06-03T12:00:00Z'));
    assert.deepEqual(got.anniversary.unlockedAt, at('2026-06-01T00:00:00Z'));
    assert.deepEqual(got.archaeologist.unlockedAt, at('2026-06-05T10:00:00Z'));
    assert.equal(got['new-year'].unlockedAt, null);
    // Pushes on June 1, 3, 4, 6, 7 and completions on June 2 and 5: seven active days in a row.
    assert.deepEqual(got['streak-7'].unlockedAt, at('2026-06-07T12:00:00Z'));
    // Commit champion: more commits than the teammate in a finished season.
    const seasons = [{ id: 's1', number: 1, winnerId: 'o', startsAt: at('2026-06-01T00:00:00Z'), endsAt: at('2026-06-08T00:00:00Z') }];
    assert.deepEqual(deriveFor({ person: P, other: O, rows, github, otherGithub, seasons, now })['commit-champion'].unlockedAt, seasons[0].endsAt);
    assert.equal(deriveFor({ person: O, other: P, rows, github: otherGithub, otherGithub: github, seasons, now })['commit-champion'].unlockedAt, null);
  });
});

test('achievements: hidden ones stay secret from anyone who has not earned them, on Stats and in emails', async () => {
  const { syncAchievements, sendAchievementEmails } = await import('../src/lib/achievements.js');
  await pool.query('DELETE FROM tasks'); await pool.query('DELETE FROM achievements');
  try {
    // German finishes a task that sat open for 70 days: a hidden achievement.
    const relic = await create({ title: 'QA ach relic', assignees: ['me'] }, secondToken);
    await pool.query(`UPDATE tasks SET created_at = now() - interval '70 days', due_date = NULL WHERE id = $1`, [relic.id]);
    await api('patch', `/api/tasks/${relic.id}`, secondToken).send({ done: true }).expect(200);
    await syncAchievements(pool);

    const mine = (await api('get', '/api/stats').expect(200)).body.achievements;
    const secrets = mine.filter((entry) => entry.hidden);
    assert.ok(secrets.length >= 3);
    for (const entry of secrets) {
      assert.match(entry.id, /^secret-\d+$/);
      assert.equal(entry.title, null); assert.equal(entry.description, null); assert.equal(entry.me.progress, null);
    }
    assert.ok(!JSON.stringify(mine).includes('archaeologist'));
    // Placeholders still show the real icon, under a hash name that gives nothing away, and the file exists.
    const { existsSync } = await import('node:fs');
    for (const entry of secrets) {
      assert.match(entry.art, /^\/achievements\/s\/[0-9a-f]{16}\.png$/);
      assert.ok(existsSync(new URL(`../../web/public${entry.art}`, import.meta.url)), entry.art);
    }
    for (const entry of mine.filter((item) => !item.hidden)) assert.equal(entry.art, `/achievements/${entry.id}.png`);
    assert.equal(secrets.filter((entry) => entry.teammate.unlocked).length, 1); // Maxim sees that German has *a* secret

    const his = (await api('get', '/api/stats', secondToken).expect(200)).body.achievements;
    const revealed = his.find((entry) => entry.id === 'archaeologist');
    assert.equal(revealed.hidden, true);
    assert.equal(revealed.title, 'Archaeologist');
    assert.equal(revealed.me.unlocked, true);
    assert.equal(revealed.art, secrets.find((entry) => entry.teammate.unlocked).art); // the same icon both see
    assert.equal(his.filter((entry) => entry.title === null).length, secrets.length - 1);

    const outbox = [];
    await withEnv({ RESEND_API_KEY: 're_test', EMAIL_FROM: 'todoer <todo@example.com>', PUBLIC_WEB_URL: 'https://todo.example.com' }, async () => {
      await api('patch', '/api/me').send({ email: 'maxim.secret@example.com' }).expect(200);
      await api('patch', '/api/me', secondToken).send({ email: 'partner.secret@example.com' }).expect(200);
      await pool.query('UPDATE achievements SET emailed = false');
      assert.equal(await sendAchievementEmails({ send: async (mail) => { outbox.push(mail); } }), 2);
    });
    const toMaxim = outbox.find((mail) => mail.to === 'maxim.secret@example.com');
    const toGerman = outbox.find((mail) => mail.to === 'partner.secret@example.com');
    assert.match(toMaxim.text, /Teammate Test: A secret achievement/);
    assert.ok(!/archaeolog/i.test(toMaxim.text + toMaxim.html + toMaxim.subject + JSON.stringify(toMaxim.attachments.map((file) => file.filename))));
    assert.match(toGerman.text, /You: Archaeologist/);
  } finally {
    await pool.query('UPDATE users SET email = NULL');
    await pool.query('DELETE FROM achievements'); await pool.query('DELETE FROM tasks');
  }
});

test('birthday is private, validated, and clearable', async () => {
  assert.equal((await api('patch', '/api/me').send({ birthday: '02-29' }).expect(200)).body.user.birthday, '02-29');
  await api('patch', '/api/me').send({ birthday: '02-30' }).expect(400);
  await api('patch', '/api/me').send({ birthday: '2026-02-01' }).expect(400);
  assert.equal((await api('get', '/api/me').expect(200)).body.user.birthday, '02-29');
  assert.equal((await api('get', '/api/me', secondToken).expect(200)).body.teammate.birthday, undefined);
  assert.equal((await api('patch', '/api/me').send({ birthday: '' }).expect(200)).body.user.birthday, null);
});

test('achievements: date, time and tie secrets', async () => {
  const { deriveFor, ACHIEVEMENTS } = await import('../src/lib/achievements.js');
  const { existsSync } = await import('node:fs');
  for (const entry of ACHIEVEMENTS) assert.ok(existsSync(new URL(`../../web/public${entry.art}`, import.meta.url)), `missing art ${entry.art}`);
  await withEnv({ SCORE_TIMEZONE: 'UTC' }, async () => {
    const at = (iso) => new Date(iso);
    const push = (iso) => ({ kind: 'push', commits: 1, repo: 'me/a', ref: 'main', at: at(iso) });
    // Oct 31 2025, Friday Feb 13 2026 at 13:37, Dec 25 2026; Thursday Nov 13 2025 does not count.
    const github = [push('2025-10-31T09:00:00Z'), push('2025-11-13T09:00:00Z'), push('2026-02-13T13:37:10Z'), push('2026-12-25T09:00:00Z')];
    const seasons = [{ id: 's1', number: 1, winnerId: null, startsAt: at('2026-11-01T00:00:00Z'), endsAt: at('2026-12-01T00:00:00Z') }];
    const now = at('2026-12-26T00:00:00Z');
    const got = deriveFor({ person: { id: 'p' }, other: { id: 'o' }, rows: [], github, seasons, now });
    assert.deepEqual(got.halloween.unlockedAt, at('2025-10-31T09:00:00Z'));
    assert.deepEqual(got['friday-13'].unlockedAt, at('2026-02-13T13:37:10Z'));
    assert.deepEqual(got.leet.unlockedAt, at('2026-02-13T13:37:10Z'));
    assert.deepEqual(got.christmas.unlockedAt, at('2026-12-25T09:00:00Z'));
    assert.deepEqual(got['season-tie'].unlockedAt, seasons[0].endsAt);
    assert.equal(deriveFor({ person: { id: 'p' }, rows: [], github: [], seasons, now })['season-tie'].unlockedAt, null);
  });
});

// A project, and a create-only token for it owned by the first user.
async function reportToken(name = 'CustomsAI') {
  const { body: { project } } = await api('post', '/api/projects').send({ name: 'Reports' }).expect(201);
  const { body } = await api('post', '/api/tokens').send({ name, scope: 'create', projectId: project.id }).expect(201);
  const report = (data) => api('post', '/api/tasks', body.secret).send(data);
  return { project, token: body.token, secret: body.secret, report };
}

test('create-only tokens need a project, are listed with their scope, and never widen to full access', async () => {
  const { project, token, secret, report } = await reportToken();
  assert.match(secret, /^tdc_/);
  assert.deepEqual([token.scope, token.projectId], ['create', project.id]);
  const listed = (await api('get', '/api/tokens').expect(200)).body.tokens;
  assert.equal(listed.find(({ id }) => id === token.id).scope, 'create');
  assert.ok(listed.some(({ scope, projectId }) => scope === 'full' && projectId === null));
  await api('post', '/api/tokens').send({ scope: 'create' }).expect(400);
  await api('post', '/api/tokens').send({ projectId: project.id }).expect(400);
  await api('post', '/api/tokens').send({ scope: 'full', projectId: project.id }).expect(400);
  await api('post', '/api/tokens').send({ scope: 'other', projectId: project.id }).expect(400);
  await api('post', '/api/tokens').send({ scope: 'create', projectId: randomUUID() }).expect(400);
  await assert.rejects(pool.query('UPDATE api_tokens SET project_id = NULL WHERE id = $1', [token.id]), { code: '23514' });
  // Deleting the project revokes the token.
  await report({ title: 'QA before' }).expect(201);
  await api('delete', `/api/projects/${project.id}`).expect(200);
  await report({ title: 'QA after' }).expect(401);
  assert.equal((await pool.query('SELECT 1 FROM api_tokens WHERE id = $1', [token.id])).rowCount, 0);
});

test('create-only tokens are refused everywhere except POST /api/tasks', async () => {
  const { project, token, secret, report } = await reportToken();
  const task = await create({ title: 'QA private', projectId: project.id });
  const before = (await pool.query('SELECT count(*)::int AS n FROM tasks')).rows[0].n;
  for (const [method, url] of [
    ['get', '/api/me'], ['patch', '/api/me'], ['get', '/api/users'], ['get', '/api/tokens'], ['post', '/api/tokens'],
    ['delete', `/api/tokens/${token.id}`], ['post', '/api/auth/logout'], ['get', '/api/tasks'], ['head', '/api/tasks'], ['put', '/api/tasks'], ['get', `/api/tasks/${task.id}`],
    ['patch', `/api/tasks/${task.id}`], ['delete', `/api/tasks/${task.id}`], ['post', `/api/tasks/${task.id}`], ['post', `/api/tasks/${task.id}/handoff`],
    ['post', `/api/tasks/${task.id}/attachments`], ['get', `/api/attachments/${randomUUID()}/file`], ['delete', `/api/attachments/${randomUUID()}`],
    ['get', '/api/projects'], ['post', '/api/projects'], ['delete', `/api/projects/${project.id}`], ['get', '/api/tags'], ['post', '/api/tags'],
    ['get', '/api/counts'], ['get', '/api/score'], ['get', '/api/stats'], ['post', '/api//tasks'], ['post', '/api/tasks/../tokens'], ['post', '/api/anything'],
  ]) assert.equal((await api(method, url, secret)).status, 403, `${method} ${url}`);
  // A session cookie sent alongside does not lift the restriction.
  const login = await request(app).post('/api/auth/login').send({ username: 'maxim_test', password }).expect(200);
  await api('get', '/api/tasks', secret).set('Cookie', login.headers['set-cookie'][0].split(';')[0]).expect(403);
  // Nor can it create outside its project, complete tasks, upload files, or send anything but JSON.
  await report({ projectId: (await create()).id }).expect(403);
  await report({ projectId: null }).expect(403);
  for (const extra of [{ done: true }, { position: 1 }, { createdBy: second.id }, { addAssignees: ['me'] }]) await report({ title: 'QA extra', ...extra }).expect(400);
  await api('post', '/api/tasks', secret).attach('files', png(), 'a.png').expect(415);
  await api('post', '/api/tasks', secret).type('form').send('title=x').expect(415);
  await api('post', '/api/tasks', secret).expect(415);
  const unknown = await report({ assignees: ['nobody'] }).expect(400);
  assert.deepEqual(unknown.body, { error: 'Unknown user in assignees' });
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM tasks')).rows[0].n, before + 1); // only create() above
});

test('reports land in the token project with a reporter, and belong to neither person', async () => {
  const { project, report } = await reportToken();
  const tag = (await api('post', '/api/tags').send({ name: 'qa-report' })).body.tag;
  const people = { assignees: ['maxim_test', 'partner_test'] };
  const counts = async (token) => (await api('get', `/api/counts?projectId=${project.id}`, token).expect(200)).body;
  const created = async () => (await api('get', '/api/stats').expect(200)).body.me.allTime.created;
  const createdBefore = await created();
  const { body } = await report({ title: ' Wrong\ncode\0 ', notes: 'a\0b\nc', reportedBy: 'Ivan\r\nPetrov', tags: ['QA-REPORT', 'qa-unknown-tag'], ...people }).expect(201);
  assert.deepEqual(body, { task: { id: body.task.id }, duplicate: false });
  const { task } = (await api('get', `/api/tasks/${body.task.id}`).expect(200)).body;
  assert.deepEqual([task.title, task.notes, task.reportedBy, task.projectId, task.createdBy.id, task.dueDate], ['Wrong code', 'ab\nc', 'Ivan Petrov', project.id, first.id, dateFromToday(7)]);
  assert.deepEqual(task.tags.map(({ id }) => id), [tag.id]);
  assert.equal(task.assignees.length, 2);
  assert.equal((await pool.query("SELECT 1 FROM tags WHERE name = 'qa-unknown-tag'")).rowCount, 0);
  for (const [token, view] of [[firstToken, 'mine_created'], [secondToken, 'mine_from_teammate']]) {
    assert.equal((await api('get', `/api/tasks?view=${view}&projectId=${project.id}`, token)).body.tasks.length, 0);
    const { mine, mineCreated, mineFromTeammate } = await counts(token);
    assert.deepEqual([mine, mineCreated, mineFromTeammate], [1, 0, 0]);
  }
  assert.equal(await created(), createdBefore);

  // Defaults: unassigned, reported by the token's name; people's own tasks have no reporter.
  const bare = (await api('get', `/api/tasks/${(await report({}).expect(201)).body.task.id}`)).body.task;
  assert.deepEqual([bare.title, bare.assignees, bare.reportedBy], ['', [], 'CustomsAI']);
  const later = (await api('get', `/api/tasks/${(await report({ list: 'later', ...people }).expect(201)).body.task.id}`)).body.task;
  assert.deepEqual([later.list, later.assignees, later.dueDate], ['later', [], null]);
  assert.equal((await create({ reportedBy: 'Spoof' })).reportedBy, null);
  await report({ title: 'x'.repeat(501) }).expect(400);
  await withEnv({ PUBLIC_WEB_URL: 'https://todo.example.com/' }, async () => {
    const { body: linked } = await report({ title: 'QA link' }).expect(201);
    assert.equal(linked.task.webUrl, `https://todo.example.com/tasks/${linked.task.id}`);
  });
});

test('externalId makes retries safe: concurrent, after edits, moves, deletion and token rotation', async () => {
  const { project, report } = await reportToken();
  const burst = await Promise.all(Array.from({ length: 8 }, () => report({ title: 'QA burst', externalId: 'r-1' })));
  assert.deepEqual(burst.map(({ status }) => status).sort(), [200, 200, 200, 200, 200, 200, 200, 201]);
  const taskId = burst[0].body.task.id;
  assert.ok(burst.every(({ body, status }) => body.task.id === taskId && body.duplicate === (status === 200)));
  assert.equal((await pool.query("SELECT 1 FROM tasks WHERE title = 'QA burst'")).rowCount, 1);
  assert.notEqual((await report({ externalId: 'r-2' }).expect(201)).body.task.id, taskId);

  const again = async () => assert.deepEqual((await report({ title: 'QA again', externalId: 'r-1' }).expect(200)).body, { task: { id: taskId }, duplicate: true });
  await patch(taskId, { title: 'QA edited', done: true, projectId: null });
  await again();
  await api('delete', `/api/tasks/${taskId}`).expect(200);
  await again();
  const { body: { secret } } = await api('post', '/api/tokens', secondToken).send({ scope: 'create', projectId: project.id }).expect(201);
  assert.equal((await api('post', '/api/tasks', secret).send({ externalId: 'r-1' }).expect(200)).body.duplicate, true);
  // Another project has its own ids, and a rejected report does not use one up.
  assert.equal((await (await reportToken()).report({ externalId: 'r-1' }).expect(201)).body.duplicate, false);
  await report({ externalId: 'r-3', dueDate: '2026-02-31' }).expect(400);
  await report({ externalId: 'r-3' }).expect(201);
  await api('post', '/api/tasks').send({ externalId: 'r-9' }).expect(400);
});

test('reports email their assignees, including the token owner, in the name of todoer', async () => {
  const { flushNotifications } = await import('../src/lib/notifications.js');
  const { report } = await reportToken();
  await withEnv({ RESEND_API_KEY: 're_test', EMAIL_FROM: 'todoer <todo@example.com>' }, async () => {
    await pool.query('DELETE FROM notification_events');
    await api('patch', '/api/me').send({ email: 'report-owner@example.com' }).expect(200);
    await report({ title: 'QA nobody', externalId: 'm-0' }).expect(201);
    await report({ title: 'QA mail', externalId: 'm-1', reportedBy: 'Ivan', assignees: ['maxim_test'] }).expect(201);
    await report({ title: 'QA mail', externalId: 'm-1', reportedBy: 'Ivan', assignees: ['maxim_test'] }).expect(200);
    const outbox = [];
    await flushNotifications({ send: async (message) => { outbox.push(message); }, quiet: 0, maxWait: 0 });
    assert.deepEqual(outbox.map(({ to, subject }) => [to, subject]), [['report-owner@example.com', 'todoer updated “QA mail”']]);
    assert.match(outbox[0].text, /todoer received a report from Ivan\n  - todoer assigned it to you\n/);
    await api('patch', '/api/me').send({ email: null }).expect(200);
  });
});

test('a create-only token can assign its reports to one person by default', async () => {
  const { project } = await reportToken();
  const { body: { token, secret } } = await api('post', '/api/tokens').send({ scope: 'create', projectId: project.id, assignee: 'partner_test' }).expect(201);
  assert.equal(token.assigneeId, second.id);
  assert.equal((await api('get', '/api/tokens')).body.tokens.find(({ id }) => id === token.id).assigneeId, second.id);
  const assignees = async (data) => {
    const { body: { task } } = await api('post', '/api/tasks', secret).send(data).expect(201);
    return (await api('get', `/api/tasks/${task.id}`).expect(200)).body.task.assignees.map(({ id }) => id);
  };
  assert.deepEqual(await assignees({ title: 'QA default' }), [second.id]);
  assert.deepEqual(await assignees({ assignees: ['maxim_test'] }), [first.id]);
  assert.deepEqual(await assignees({ assignees: [] }), []);
  assert.deepEqual(await assignees({ list: 'later' }), []);
  await api('post', '/api/tokens').send({ assignee: 'partner_test' }).expect(400);
  await api('post', '/api/tokens').send({ scope: 'create', projectId: project.id, assignee: 'nobody' }).expect(400);
});

test('the report assignee migration gives existing tokens and unclaimed open reports to maxim only', async () => {
  const { readFile } = await import('node:fs/promises');
  const sql = await readFile(new URL('../migrations/020_report_assignee.sql', import.meta.url), 'utf8');
  const { token, report } = await reportToken();
  const reported = async (data) => (await report(data).expect(201)).body.task.id;
  const open = await reported({}), taken = await reported({ assignees: ['partner_test'] }), later = await reported({ list: 'later' }), done = await reported({});
  await patch(done, { done: true });
  const own = await create({ assignees: [] });
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('ALTER TABLE api_tokens DROP COLUMN assignee_id');
    await db.query("UPDATE users SET username = 'maxim' WHERE id = $1", [first.id]);
    await db.query(sql);
    const { rows } = await db.query('SELECT task_id, user_id FROM task_assignees WHERE task_id = ANY($1::uuid[])', [[open, taken, later, done, own.id]]);
    assert.deepEqual(new Map(rows.map((row) => [row.task_id, row.user_id])), new Map(rows.map((row) => [row.task_id, row.task_id === open ? first.id : second.id])));
    assert.deepEqual(rows.map((row) => row.task_id).sort(), [open, taken].sort());
    assert.equal((await db.query('SELECT assignee_id FROM api_tokens WHERE id = $1', [token.id])).rows[0].assignee_id, first.id);
    assert.equal((await db.query("SELECT 1 FROM api_tokens WHERE scope = 'full' AND assignee_id IS NOT NULL")).rowCount, 0);
  } finally { await db.query('ROLLBACK'); db.release(); }
});
