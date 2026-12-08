'use strict';

// Routes for frame captures (screenshots): a player uploads one, anybody can open it by its id.
//
// Captures are made by one player and read by other players' clients, and the upload is open to
// anybody, so this is written to not trust the request:
//  - the game and the capture id are checked against fixed patterns before they get near a path,
//  - what is uploaded must be a well formed frame buffer (see frame-capture-validator.js),
//  - how much one address can upload, and how much the folder may hold, is limited,
//  - ids are random and unguessable, and a file is never overwritten.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { validateFrameBuffer, MAX_SIZE } = require('./frame-capture-validator');

const CAPTURE_ID_LENGTH = 14;
const CAPTURE_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const CAPTURE_ID_PATTERN = /^[A-Za-z0-9]{14}$/;
const GAME_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const DEFAULT_LIMITS = {
	// Uploads one address can start per minute
	uploadsPerMinute: 30,
	// Bytes one address can upload per hour
	bytesPerHour: 100 * 1024 * 1024,
	// Bytes all captures together may take on disk
	maxTotalBytes: 2 * 1024 * 1024 * 1024,
};

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
// More addresses than this are tracked at once, the ones that did not upload lately are dropped
const MAX_TRACKED_ADDRESSES = 10000;

function createCaptureId() {
	let id = '';
	while (id.length < CAPTURE_ID_LENGTH) {
		for (const byte of crypto.randomBytes(CAPTURE_ID_LENGTH * 2)) {
			// 248 = 4 * 62: the bytes above it are skipped so that no character is more likely than another
			if (byte < 248 && id.length < CAPTURE_ID_LENGTH) {
				id += CAPTURE_ID_ALPHABET[byte % CAPTURE_ID_ALPHABET.length];
			}
		}
	}
	return id;
}

/** Remembers what every address uploaded lately. */
class UploadLimiter {
	constructor({ uploadsPerMinute, bytesPerHour, now = Date.now }) {
		this.uploadsPerMinute = uploadsPerMinute;
		this.bytesPerHour = bytesPerHour;
		this.now = now;
		this.addresses = new Map();
	}

	#entry(address) {
		let entry = this.addresses.get(address);
		if (!entry) {
			if (this.addresses.size >= MAX_TRACKED_ADDRESSES) this.#sweep();
			entry = { starts: [], uploads: [] };
			this.addresses.set(address, entry);
		}
		const cutoffMinute = this.now() - MINUTE;
		while (entry.starts.length && entry.starts[0] <= cutoffMinute) entry.starts.shift();
		const cutoffHour = this.now() - HOUR;
		while (entry.uploads.length && entry.uploads[0].time <= cutoffHour) entry.uploads.shift();
		return entry;
	}

	#sweep() {
		const cutoff = this.now() - HOUR;
		for (const [address, entry] of this.addresses) {
			const last = Math.max(entry.starts[entry.starts.length - 1] || 0, entry.uploads.length ? entry.uploads[entry.uploads.length - 1].time : 0);
			if (last <= cutoff) this.addresses.delete(address);
		}
		// Still full: forget the oldest ones
		while (this.addresses.size >= MAX_TRACKED_ADDRESSES) {
			this.addresses.delete(this.addresses.keys().next().value);
		}
	}

	/** Counts an upload that is starting. False when the address started too many lately. */
	allowStart(address) {
		const entry = this.#entry(address);
		if (entry.starts.length >= this.uploadsPerMinute) return false;
		entry.starts.push(this.now());
		return true;
	}

	/** True when uploading this many more bytes would be more than the address may in an hour. */
	wouldExceedBytes(address, bytes) {
		const entry = this.#entry(address);
		const uploaded = entry.uploads.reduce((sum, upload) => sum + upload.bytes, 0);
		return uploaded + bytes > this.bytesPerHour;
	}

	addBytes(address, bytes) {
		this.#entry(address).uploads.push({ time: this.now(), bytes });
	}
}

function measureDirectory(directory, depth = 0) {
	if (depth > 3) return 0;
	let total = 0;
	let entries;
	try {
		entries = fs.readdirSync(directory, { withFileTypes: true });
	} catch (error) {
		return 0;
	}
	for (const entry of entries) {
		const entryPath = path.join(directory, entry.name);
		try {
			if (entry.isDirectory()) total += measureDirectory(entryPath, depth + 1);
			else if (entry.isFile()) total += fs.statSync(entryPath).size;
		} catch (error) {
			// A file that vanished while measuring does not count
		}
	}
	return total;
}

/** How much the captures may take on disk in total. */
class StorageQuota {
	constructor(directory, maxBytes) {
		this.used = measureDirectory(directory);
		this.maxBytes = maxBytes;
	}

	reserve(bytes) {
		if (this.used + bytes > this.maxBytes) return false;
		this.used += bytes;
		return true;
	}

	release(bytes) {
		this.used = Math.max(0, this.used - bytes);
	}
}

function isInside(directory, filePath) {
	const relative = path.relative(directory, filePath);
	return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * @param {object} options
 * @param {string} options.uploadDir folder the captures are kept in, one subfolder per game
 * @param {(name: string) => boolean} options.isValidGame whether the game exists
 * @param {Function} [options.authMiddleware] sets req.auth when the request is signed in
 * @param {{log: Function, warn: Function}} [options.logger]
 * @param {object} [options.limits] see DEFAULT_LIMITS
 * @param {Function} [options.saveCapture] saves a capture reference for the signed-in account
 * @param {() => number} [options.now] clock, for tests
 */
function createFrameCaptureRouter({ uploadDir, isValidGame, authMiddleware, logger, limits = {}, saveCapture, now = Date.now }) {
	const settings = { ...DEFAULT_LIMITS };
	for (const key of Object.keys(DEFAULT_LIMITS)) {
		if (Number.isFinite(limits[key]) && limits[key] > 0) settings[key] = limits[key];
	}
	const log = logger || { log() {}, warn() {} };
	const root = path.resolve(uploadDir);
	const limiter = new UploadLimiter({ ...settings, now });
	const quota = new StorageQuota(root, settings.maxTotalBytes);
	const router = express.Router();

	function gameIdFrom(req) {
		const value = req.headers['x-game-id'] !== undefined ? req.headers['x-game-id'] : req.query.game;
		// A repeated query parameter is an array, which is not a game name
		if (typeof value !== 'string' || !GAME_ID_PATTERN.test(value)) return null;
		return isValidGame(value) ? value : null;
	}

	function rejectTooMany(req, res, next) {
		if (!limiter.allowStart(req.ip)) {
			res.set('Retry-After', '60');
			return res.status(429).json({ error: 'Too many uploads, try again in a minute' });
		}
		next();
	}

	function requireBinary(req, res, next) {
		if (!req.is('application/octet-stream')) {
			return res.status(415).json({ error: 'Frame buffers are sent as application/octet-stream' });
		}
		const declared = Number(req.headers['content-length']);
		if (Number.isFinite(declared) && declared > MAX_SIZE) {
			return res.status(413).json({ error: 'Frame buffer too large' });
		}
		next();
	}

	const readBody = express.raw({ type: 'application/octet-stream', limit: MAX_SIZE });

	router.post('/api/frame-buffer/upload', authMiddleware || ((req, res, next) => next()), rejectTooMany, requireBinary, readBody, async (req, res) => {
		const gameId = gameIdFrom(req);
		if (!gameId) {
			return res.status(400).json({ error: 'Unknown game' });
		}

		const body = req.body;
		if (!Buffer.isBuffer(body) || body.length === 0) {
			return res.status(400).json({ error: 'Frame buffer required' });
		}
		const check = validateFrameBuffer(body);
		if (!check.ok) {
			log.warn(`Rejected frame buffer for ${gameId} (${body.length} bytes): ${check.error}`);
			return res.status(400).json({ error: `Invalid frame buffer: ${check.error}` });
		}
		if (limiter.wouldExceedBytes(req.ip, body.length)) {
			res.set('Retry-After', '3600');
			return res.status(429).json({ error: 'Too much uploaded lately, try again later' });
		}
		if (!quota.reserve(body.length)) {
			log.warn('Frame capture storage is full');
			return res.status(507).json({ error: 'No room for more frame buffers' });
		}

		try {
			const directory = path.join(root, gameId);
			if (!isInside(root, directory)) throw new Error('game folder outside of the upload folder');
			await fs.promises.mkdir(directory, { recursive: true });

			// An id that exists already is never overwritten, a new one is tried
			for (let attempt = 0; attempt < 5; attempt++) {
				const captureId = createCaptureId();
				const filePath = path.join(directory, `${captureId}.bin`);
				if (!isInside(root, filePath)) throw new Error('capture outside of the upload folder');
				try {
					await fs.promises.writeFile(filePath, body, { flag: 'wx' });
				} catch (error) {
					if (error.code === 'EEXIST') continue;
					throw error;
				}
				limiter.addBytes(req.ip, body.length);
				log.log(`Frame buffer uploaded: ${gameId}/${captureId}.bin (${body.length} bytes)`);
				if (typeof saveCapture === 'function' && req.auth?.accountId) {
					try {
						saveCapture(req.auth.accountId, gameId, captureId);
					} catch (saveError) {
						log.warn(`Failed to save capture reference: ${saveError.message}`);
					}
				}
				return res.json({ success: true, filename: `${captureId}.bin`, size: body.length, gameId });
			}
			throw new Error('no free capture id');
		} catch (error) {
			quota.release(body.length);
			log.warn(`Failed to save frame buffer: ${error.message}`);
			return res.status(500).json({ error: 'Failed to save frame buffer' });
		}
	});

	router.get('/captures/:gameId/:filename', (req, res) => {
		const { gameId, filename } = req.params;
		if (!GAME_ID_PATTERN.test(gameId) || !CAPTURE_ID_PATTERN.test(filename)) {
			return res.status(404).json({ error: 'Capture not found' });
		}
		const filePath = path.join(root, gameId, `${filename}.bin`);
		if (!isInside(root, filePath)) {
			return res.status(404).json({ error: 'Capture not found' });
		}

		res.set({
			'Content-Type': 'application/octet-stream',
			// The file is data, never a page: nothing in it may be run or shown by the browser
			'X-Content-Type-Options': 'nosniff',
			'Content-Security-Policy': "default-src 'none'; sandbox",
		});
		// With a root, only the part of the path below it is checked for dot files: the folder the
		// server runs from may well be in one (.t3, .config, ...)
		res.sendFile(`${filename}.bin`, { root: path.dirname(filePath), dotfiles: 'deny' }, (error) => {
			if (error && !res.headersSent) {
				res.status(404).json({ error: 'Capture not found' });
			}
		});
	});

	// Errors of the body parser (too large, cut off) are answered like the other rejections
	router.use((error, req, res, next) => {
		if (res.headersSent) return next(error);
		if (error && error.status === 413) return res.status(413).json({ error: 'Frame buffer too large' });
		if (error && error.status >= 400 && error.status < 500) return res.status(400).json({ error: 'Bad request' });
		return next(error);
	});

	return router;
}

module.exports = {
	createFrameCaptureRouter,
	createCaptureId,
	UploadLimiter,
	StorageQuota,
	CAPTURE_ID_PATTERN,
	GAME_ID_PATTERN,
	DEFAULT_LIMITS,
};
