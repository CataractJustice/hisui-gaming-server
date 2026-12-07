const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { createFrameCaptureRouter, createCaptureId, CAPTURE_ID_PATTERN } = require('../server/frame-captures');
const { validateFrameBuffer, isSafeResourceName, MAX_SIZE } = require('../server/frame-capture-validator');
const { buildFrameBuffer } = require('./helpers/frame-buffer-builder');

// Limits that a test about something else will not run into
const MANY_UPLOADS = { uploadsPerMinute: 100000, bytesPerHour: 1e12 };

// A server with only the frame capture routes, a game called "yumenikki", in a folder of its own
async function withServer(options, run) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-captures-'));
	const uploadDir = path.join(root, 'uploads');
	const app = express();
	app.use(createFrameCaptureRouter({
		uploadDir,
		isValidGame: (name) => name === 'yumenikki' || name === 'other',
		...options,
	}));
	const server = await new Promise((resolve) => {
		const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
	});
	const base = `http://127.0.0.1:${server.address().port}`;
	try {
		await run({ base, root, uploadDir });
	} finally {
		await new Promise((resolve) => server.close(resolve));
		fs.rmSync(root, { recursive: true, force: true });
	}
}

function upload(base, body, { headers = {}, query = '?game=yumenikki' } = {}) {
	return fetch(`${base}/api/frame-buffer/upload${query}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/octet-stream', ...headers },
		body,
	});
}

// A GET with the path exactly as written, nothing normalized on the way
function rawGet(base, rawPath) {
	return new Promise((resolve, reject) => {
		const url = new URL(base);
		const request = http.request({ host: url.hostname, port: url.port, path: rawPath, method: 'GET' }, (response) => {
			const chunks = [];
			response.on('data', (chunk) => chunks.push(chunk));
			response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
		});
		request.on('error', reject);
		request.end();
	});
}

function listFiles(directory) {
	const found = [];
	for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
		const entryPath = path.join(directory, entry.name);
		if (entry.isDirectory()) found.push(...listFiles(entryPath));
		else found.push(entryPath);
	}
	return found;
}

test('an upload is kept and can be downloaded again', async () => {
	await withServer({}, async ({ base, uploadDir }) => {
		const capture = buildFrameBuffer();
		const response = await upload(base, capture);
		assert.equal(response.status, 200);
		const result = await response.json();
		assert.equal(result.success, true);
		assert.equal(result.size, capture.length);
		assert.equal(result.gameId, 'yumenikki');
		assert.match(result.filename, /^[A-Za-z0-9]{14}\.bin$/);
		assert.deepEqual(fs.readFileSync(path.join(uploadDir, 'yumenikki', result.filename)), capture);

		const download = await rawGet(base, `/captures/yumenikki/${result.filename.replace('.bin', '')}`);
		assert.equal(download.status, 200);
		assert.deepEqual(download.body, capture);
		assert.equal(download.headers['content-type'], 'application/octet-stream');
		assert.equal(download.headers['x-content-type-options'], 'nosniff');
	});
});

test('the upload folder can be inside of a hidden folder', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-captures-'));
	try {
		const uploadDir = path.join(root, '.hidden', '.config', 'uploads');
		const app = express();
		app.use(createFrameCaptureRouter({ uploadDir, isValidGame: () => true }));
		const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
		try {
			const base = `http://127.0.0.1:${server.address().port}`;
			const capture = buildFrameBuffer();
			const result = await (await upload(base, capture)).json();
			const download = await rawGet(base, `/captures/yumenikki/${result.filename.replace('.bin', '')}`);
			assert.equal(download.status, 200);
			assert.deepEqual(download.body, capture);
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('the game can be given in the header or in the query, and has to be a known one', async () => {
	await withServer({}, async ({ base }) => {
		const capture = buildFrameBuffer();
		assert.equal((await upload(base, capture, { query: '', headers: { 'X-Game-Id': 'other' } })).status, 200);
		assert.equal((await upload(base, capture, { query: '?game=other' })).status, 200);
		assert.equal((await upload(base, capture, { query: '' })).status, 400);
		assert.equal((await upload(base, capture, { query: '?game=nothere' })).status, 400);
		// A repeated parameter is not a name
		assert.equal((await upload(base, capture, { query: '?game=yumenikki&game=other' })).status, 400);
	});
});

test('the game cannot be used to write outside of the upload folder', async () => {
	await withServer({ isValidGame: () => true, limits: MANY_UPLOADS }, async ({ base, root, uploadDir }) => {
		const capture = buildFrameBuffer();
		const attempts = [
			{ query: '?game=..' },
			{ query: '?game=../escape' },
			{ query: '?game=..%2Fescape' },
			{ query: '?game=..%5Cescape' },
			{ query: '?game=yumenikki/../../escape' },
			{ query: '?game=%2Fetc' },
			{ query: '?game=C%3A%5Cescape' },
			{ query: '?game=a%00b' },
			{ query: '?game=' + 'a'.repeat(65) },
			{ query: '', headers: { 'X-Game-Id': '../../escape' } },
			{ query: '', headers: { 'X-Game-Id': '..\\escape' } },
		];
		for (const attempt of attempts) {
			const response = await upload(base, capture, attempt);
			assert.equal(response.status, 400, JSON.stringify(attempt));
		}
		// Nothing was written anywhere: no file, no folder next to the upload folder
		assert.deepEqual(fs.readdirSync(root).filter((name) => name !== 'uploads'), []);
		if (fs.existsSync(uploadDir)) assert.deepEqual(listFiles(uploadDir), []);
	});
});

test('captures cannot be downloaded from outside of the upload folder', async () => {
	await withServer({}, async ({ base, root, uploadDir }) => {
		fs.mkdirSync(path.join(uploadDir, 'yumenikki'), { recursive: true });
		fs.writeFileSync(path.join(root, 'secret.bin'), 'secret');
		fs.writeFileSync(path.join(uploadDir, 'secret.bin'), 'secret');
		fs.writeFileSync(path.join(uploadDir, 'yumenikki', 'AAAAAAAAAAAAAA.bin'), 'fine');

		assert.equal((await rawGet(base, '/captures/yumenikki/AAAAAAAAAAAAAA')).status, 200);

		const attempts = [
			'/captures/..%2F/secret',
			'/captures/%2e%2e/secret',
			'/captures/yumenikki/..%2Fsecret',
			'/captures/yumenikki/..%2F..%2Fsecret',
			'/captures/..%2F..%2Fuploads/secret',
			'/captures/yumenikki/%2e%2e%2f%2e%2e%2fsecret',
			'/captures/yumenikki/AAAAAAAAAAAAAA.bin',
			'/captures/yumenikki/AAAAAAAAAAAAA',
			'/captures/yumenikki/AAAAAAAAAAAAAAA',
			'/captures/yumenikki/AAAAAAAAAAAAA%00',
			'/captures/yumenikki/AAAAAAAAAAAA%2E%2E',
			'/captures/%5C..%5Csecret/AAAAAAAAAAAAAA',
			'/captures/yumenikki%2F..%2F..%2Fsecret/x',
		];
		for (const attempt of attempts) {
			const response = await rawGet(base, attempt);
			assert.equal(response.status, 404, attempt);
			assert.notEqual(response.body.toString(), 'secret', attempt);
		}
	});
});

test('only well formed frame buffers are kept', async () => {
	await withServer({ limits: MANY_UPLOADS }, async ({ base, uploadDir }) => {
		const good = buildFrameBuffer();
		const bad = {
			'empty': Buffer.alloc(0),
			'not a frame buffer': Buffer.from('<html><script>alert(1)</script></html>'),
			'random bytes': Buffer.from(Array.from({ length: 500 }, (_, i) => (i * 7919) % 251)),
			'cut off': good.subarray(0, good.length - 1),
			'cut in half': good.subarray(0, good.length >> 1),
			'data after the end': Buffer.concat([good, Buffer.from([0])]),
			'old version': buildFrameBuffer({ version: 1 }),
			'future version': buildFrameBuffer({ version: 3 }),
			'wrong magic': buildFrameBuffer({ magic: 0x12345678 }),
			'a screen that is too wide': buildFrameBuffer({ screenWidth: 100000 }),
			'a screen of zero': buildFrameBuffer({ screenWidth: 0 }),
			'a window that is too big': buildFrameBuffer({ tileWindow: [200, 2], tileCount: 400 }),
			'a negative window': buildFrameBuffer({ tileWindow: [-1, 2], tileCount: 0 }),
			'a window that does not match its tiles': buildFrameBuffer({ tileWindow: [3, 2], tileCount: 5 }),
			'too many tables entries': buildFrameBuffer({ tables: [162, 144, 144, 100000] }),
			'a huge number of sprites': buildFrameBuffer({ sprites: [], spriteCount: 0xffffffff }),
			'more sprites than there are': buildFrameBuffer({ sprites: [{ name: 'Hero' }], spriteCount: 2 }),
			'sprites over the limit': buildFrameBuffer({ sprites: [], spriteCount: 4097 }),
			'a chipset in another folder': buildFrameBuffer({ chipset: '../../x' }),
			'a chipset with a slash': buildFrameBuffer({ chipset: 'a/b' }),
			'a parallax with a backslash': buildFrameBuffer({ parallax: 'a\\b' }),
			'a panorama with dots': buildFrameBuffer({ panorama: 'a..b' }),
			'a sprite in another folder': buildFrameBuffer({ sprites: [{ name: '../../api/auth/logout' }] }),
			'a sprite name with a control character': buildFrameBuffer({ sprites: [{ name: 'a\nb' }] }),
			'a sprite name that is too long': buildFrameBuffer({ sprites: [{ name: 'a'.repeat(256) }] }),
			'an unknown sprite type': buildFrameBuffer({ sprites: [{ name: 'Hero', type: 10 }] }),
			'a nametag with an unsafe system graphic': buildFrameBuffer({ sprites: [{ name: '', type: 9, text: 'x', system: '../x' }] }),
			'a nametag with a long text': buildFrameBuffer({ sprites: [{ name: '', type: 9, text: 'x'.repeat(65) }] }),
		};
		for (const [what, body] of Object.entries(bad)) {
			const response = await upload(base, body);
			assert.equal(response.status, 400, what);
		}
		// Not even the folder was made
		assert.equal(fs.existsSync(uploadDir), false);

		// The good ones, including the biggest ones that are allowed
		const fine = [
			good,
			buildFrameBuffer({ tileWindow: [0, 0] }),
			buildFrameBuffer({ tileWindow: [128, 128] }),
			buildFrameBuffer({ chipset: '', parallax: '', panorama: '', sprites: [] }),
			buildFrameBuffer({ chipset: 'ファ (2)', sprites: [{ name: 'a'.repeat(255) }] }),
			buildFrameBuffer({ sprites: [{ name: '', type: 9, text: 'x'.repeat(64) }] }),
			buildFrameBuffer({ sprites: Array.from({ length: 4096 }, () => ({ name: 'Hero' })) }),
		];
		for (const body of fine) {
			assert.equal(body.length <= MAX_SIZE, true);
			assert.equal((await upload(base, body)).status, 200);
		}
	});
});

test('the content type has to be binary, and the size is limited', async () => {
	await withServer({}, async ({ base, uploadDir }) => {
		const good = buildFrameBuffer();
		assert.equal((await upload(base, good, { headers: { 'Content-Type': 'text/plain' } })).status, 415);
		assert.equal((await upload(base, good, { headers: { 'Content-Type': 'application/json' } })).status, 415);
		assert.equal((await upload(base, Buffer.alloc(MAX_SIZE + 1))).status, 413);
		assert.equal((await upload(base, Buffer.alloc(MAX_SIZE * 4))).status, 413);
		assert.equal(fs.existsSync(uploadDir) ? listFiles(uploadDir).length : 0, 0);
	});
});

test('one address can only upload so often', async () => {
	let time = 1_000_000;
	await withServer({ limits: { uploadsPerMinute: 3 }, now: () => time }, async ({ base }) => {
		const good = buildFrameBuffer();
		for (let i = 0; i < 3; i++) assert.equal((await upload(base, good)).status, 200);
		const blocked = await upload(base, good);
		assert.equal(blocked.status, 429);
		assert.equal(blocked.headers.get('retry-after'), '60');
		// Uploads that are not accepted count too
		time += 30_000;
		assert.equal((await upload(base, Buffer.alloc(0))).status, 429);
		time += 31_000;
		assert.equal((await upload(base, good)).status, 200);
	});
});

test('one address can only upload so much per hour', async () => {
	let time = 1_000_000;
	const good = buildFrameBuffer();
	await withServer({ limits: { bytesPerHour: good.length * 2 + 10 }, now: () => time }, async ({ base }) => {
		assert.equal((await upload(base, good)).status, 200);
		assert.equal((await upload(base, good)).status, 200);
		time += 61_000;
		assert.equal((await upload(base, good)).status, 429);
		time += 3_600_000;
		assert.equal((await upload(base, good)).status, 200);
	});
});

test('the captures cannot take more room than allowed', async () => {
	const good = buildFrameBuffer();
	await withServer({ limits: { maxTotalBytes: good.length * 2 + 5 } }, async ({ base, uploadDir }) => {
		assert.equal((await upload(base, good)).status, 200);
		assert.equal((await upload(base, good)).status, 200);
		assert.equal((await upload(base, good)).status, 507);
		assert.equal(listFiles(uploadDir).length, 2);
	});
});

test('what is already in the folder counts for the room', async () => {
	const good = buildFrameBuffer();
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-captures-'));
	try {
		const uploadDir = path.join(root, 'uploads');
		fs.mkdirSync(path.join(uploadDir, 'yumenikki'), { recursive: true });
		fs.writeFileSync(path.join(uploadDir, 'yumenikki', 'AAAAAAAAAAAAAA.bin'), Buffer.alloc(1000));
		const app = express();
		app.use(createFrameCaptureRouter({ uploadDir, isValidGame: () => true, limits: { maxTotalBytes: 1000 + good.length - 1 } }));
		const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
		try {
			const base = `http://127.0.0.1:${server.address().port}`;
			assert.equal((await upload(base, good)).status, 507);
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('capture ids are random, 14 letters and digits, and never repeat', () => {
	const seen = new Set();
	const counts = new Map();
	for (let i = 0; i < 5000; i++) {
		const id = createCaptureId();
		assert.match(id, CAPTURE_ID_PATTERN);
		assert.equal(seen.has(id), false);
		seen.add(id);
		for (const character of id) counts.set(character, (counts.get(character) || 0) + 1);
	}
	// All 62 characters show up, none much more than the others (expected 1129 each)
	assert.equal(counts.size, 62);
	for (const count of counts.values()) assert.ok(count > 800 && count < 1500, `count ${count}`);
});

test('file names are checked the way the engine checks them', () => {
	const safe = ['', 'Hero 01', 'Hero(2)_v1.5', 'a.b', '.hidden', 'ファ', 'a'.repeat(255)];
	for (const name of safe) assert.equal(isSafeResourceName(Buffer.from(name)), true, name);
	const unsafe = ['.', '..', '../x', 'a/b', 'a\\b', 'a..b', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'a\nb', 'a\u0000b', 'a\u007fb', 'a'.repeat(256)];
	for (const name of unsafe) assert.equal(isSafeResourceName(Buffer.from(name)), false, JSON.stringify(name));
});

test('the validator takes what the builder makes and nothing it cut', () => {
	assert.deepEqual(validateFrameBuffer(buildFrameBuffer()), { ok: true });
	const good = buildFrameBuffer({ sprites: [{ name: 'Hero' }, { name: '', type: 9, text: 'Player' }] });
	assert.deepEqual(validateFrameBuffer(good), { ok: true });
	for (let length = 0; length < good.length; length++) {
		assert.equal(validateFrameBuffer(good.subarray(0, length)).ok, false, `length ${length}`);
	}
	assert.equal(validateFrameBuffer('text').ok, false);
	assert.equal(validateFrameBuffer(null).ok, false);
});

// Made by the real engine (Player in the browser), not by the builder of this test: a bedroom and a
// busy scene with a bridge. If the layout in the engine and in the validator ever differ, this fails.
const ENGINE_CAPTURES = ['engine-capture-room.bin', 'engine-capture-bridge.bin'].map((name) => ({
	name,
	bytes: fs.readFileSync(path.join(__dirname, 'fixtures', name)),
}));

test('the validator takes what the real engine makes', () => {
	for (const { name, bytes } of ENGINE_CAPTURES) {
		assert.deepEqual(validateFrameBuffer(bytes), { ok: true }, name);
		// ... and not a byte less, or more
		assert.equal(validateFrameBuffer(bytes.subarray(0, bytes.length - 1)).ok, false, name);
		assert.equal(validateFrameBuffer(Buffer.concat([bytes, Buffer.from([0])])).ok, false, name);
	}
});

test('a capture of the real engine can be uploaded and downloaded', async () => {
	await withServer({ limits: MANY_UPLOADS }, async ({ base }) => {
		for (const { name, bytes } of ENGINE_CAPTURES) {
			const response = await upload(base, bytes);
			assert.equal(response.status, 200, name);
			const { filename } = await response.json();
			const download = await rawGet(base, `/captures/yumenikki/${filename.replace('.bin', '')}`);
			assert.deepEqual(download.body, bytes, name);
		}
	});
});

test('the validator survives every single changed byte of a real capture', () => {
	const { bytes } = ENGINE_CAPTURES[1];
	let accepted = 0;
	for (let i = 0; i < bytes.length; i++) {
		for (const value of [0x00, 0x01, 0x2e, 0x2f, 0x7f, 0x80, 0xff]) {
			const changed = Buffer.from(bytes);
			changed[i] = value;
			if (validateFrameBuffer(changed).ok) accepted++;
		}
	}
	// Most changes are to numbers, which the engine puts in range itself, so plenty are accepted
	assert.ok(accepted > bytes.length, `accepted ${accepted}`);
});

test('the validator survives every single changed byte', () => {
	const good = buildFrameBuffer({ sprites: [{ name: 'Hero' }, { name: '', type: 9, text: 'Player' }] });
	for (let i = 0; i < good.length; i++) {
		for (const value of [0x00, 0x01, 0x7f, 0x80, 0xff]) {
			const changed = Buffer.from(good);
			changed[i] = value;
			const result = validateFrameBuffer(changed);
			assert.equal(typeof result.ok, 'boolean');
		}
	}
});
