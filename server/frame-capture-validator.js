'use strict';

// Checks that an uploaded frame capture is a well formed frame buffer before the server keeps it.
//
// A capture is made by one player and opened by others, so the server must never hand out something
// that only looks like a capture. This mirrors the reader in the engine
// (EasyRPGPlayerMultiplayerMod/src/frame_buffer.cpp, FrameBufferFormat in frame_buffer.h): change
// both together, and bump VERSION. The engine still checks everything itself, this is the first line.
//
// Only the structure is checked here: sizes, counts, names and the types of sprites. Numbers such as
// positions or zoom are brought into range by the engine when it reads the capture.

const MAGIC = 0x46505245; // "ERPF"
const VERSION = 2;

const MAX_SIZE = 1024 * 1024;
const MAX_SPRITES = 4096;
const MAX_NAME_LENGTH = 255;
const MAX_NAMETAG_LENGTH = 64;
const MIN_SCREEN_SIZE = 16;
const MAX_SCREEN_WIDTH = 1920;
const MAX_SCREEN_HEIGHT = 1080;
const MAX_TILE_WINDOW_SIZE = 128;
const MAX_TABLE_SIZE = 256;

// Sizes of the fixed parts of the layout
const RENDER_STATE_BYTES = 4 * 4 + 2 + 4 * 4;
const SCREEN_EFFECT_BYTES = 16 + 4 + 4 + 4 + 1 + 4 + 4 + 4 + 4 + 1 + 4 + 4;
const TILEMAP_LAYER_BYTES = 4 * 4 + 8 + 2 + 16;
const PANORAMA_BYTES = 4 * 4 + 8 + 1;
// A sprite up to and including its "dirty" flag, then (after the name) is_tile_character and tile_id
const SPRITE_BYTES_BEFORE_NAME = 144;
const SPRITE_BYTES_AFTER_NAME = 5;
const MIN_SPRITE_BYTES = SPRITE_BYTES_BEFORE_NAME + 4 + SPRITE_BYTES_AFTER_NAME + 1;
const NAMETAG_SPRITE_TYPE = 9;

const DOT = 0x2e;
// / \ : * ? " < > |  cannot be in a Windows file name, so no game has them in one
const FORBIDDEN_NAME_BYTES = new Set([0x2f, 0x5c, 0x3a, 0x2a, 0x3f, 0x22, 0x3c, 0x3e, 0x7c]);

class InvalidFrameBuffer extends Error {}

function isSafeResourceName(bytes) {
	if (bytes.length > MAX_NAME_LENGTH) return false;
	if (bytes.length === 1 && bytes[0] === DOT) return false;
	let previousWasDot = false;
	for (const byte of bytes) {
		if (byte < 0x20 || byte === 0x7f || FORBIDDEN_NAME_BYTES.has(byte)) return false;
		if (byte === DOT) {
			// ".." would climb out of the folder the file is requested from
			if (previousWasDot) return false;
			previousWasDot = true;
		} else {
			previousWasDot = false;
		}
	}
	return true;
}

class Reader {
	constructor(buffer) {
		this.buffer = buffer;
		this.position = 0;
	}

	get left() {
		return this.buffer.length - this.position;
	}

	need(bytes) {
		if (bytes > this.left) throw new InvalidFrameBuffer('unexpected end of data');
	}

	skip(bytes) {
		this.need(bytes);
		this.position += bytes;
	}

	u8() {
		this.need(1);
		return this.buffer[this.position++];
	}

	u32() {
		this.need(4);
		const value = this.buffer.readUInt32LE(this.position);
		this.position += 4;
		return value;
	}

	i32() {
		this.need(4);
		const value = this.buffer.readInt32LE(this.position);
		this.position += 4;
		return value;
	}

	// An element count that is followed by count * elementSize bytes
	count(maxCount, elementSize) {
		const count = this.u32();
		if (count > maxCount) throw new InvalidFrameBuffer('too many elements');
		if (count * elementSize > this.left) throw new InvalidFrameBuffer('elements run past the end of the data');
		return count;
	}

	// A length prefixed string, as bytes
	string(maxLength) {
		const length = this.u32();
		if (length > maxLength) throw new InvalidFrameBuffer('string too long');
		if (length > this.left) throw new InvalidFrameBuffer('string runs past the end of the data');
		const bytes = this.buffer.subarray(this.position, this.position + length);
		this.position += length;
		return bytes;
	}

	// A file name the engine will request from the game files
	resourceName() {
		const bytes = this.string(MAX_NAME_LENGTH);
		if (!isSafeResourceName(bytes)) throw new InvalidFrameBuffer('unsafe file name');
	}
}

function read(reader) {
	if (reader.u32() !== MAGIC) throw new InvalidFrameBuffer('not a frame buffer');
	if (reader.u32() !== VERSION) throw new InvalidFrameBuffer('unsupported version');
	reader.skip(4 + 4 + 4); // frame number, timestamp, map id

	const screenWidth = reader.i32();
	const screenHeight = reader.i32();
	if (screenWidth < MIN_SCREEN_SIZE || screenWidth > MAX_SCREEN_WIDTH ||
			screenHeight < MIN_SCREEN_SIZE || screenHeight > MAX_SCREEN_HEIGHT) {
		throw new InvalidFrameBuffer('invalid screen size');
	}

	reader.resourceName(); // chipset
	reader.resourceName(); // parallax
	reader.skip(RENDER_STATE_BYTES);
	reader.skip(SCREEN_EFFECT_BYTES);
	reader.skip(2 * TILEMAP_LAYER_BYTES);

	// The visible tiles: one id per tile for the lower and for the upper layer
	const windowWidth = reader.i32();
	const windowHeight = reader.i32();
	if (windowWidth < 0 || windowWidth > MAX_TILE_WINDOW_SIZE ||
			windowHeight < 0 || windowHeight > MAX_TILE_WINDOW_SIZE) {
		throw new InvalidFrameBuffer('invalid tile window size');
	}
	const tileCount = windowWidth * windowHeight;
	for (let layer = 0; layer < 2; layer++) {
		const count = reader.count(tileCount, 2);
		if (count !== tileCount) throw new InvalidFrameBuffer('tile window does not match its size');
		reader.skip(count * 2);
	}
	// Passability and substitution tables of both layers
	for (let table = 0; table < 4; table++) {
		reader.skip(reader.count(MAX_TABLE_SIZE, 1));
	}

	reader.skip(PANORAMA_BYTES);
	reader.resourceName();

	const spriteCount = reader.count(MAX_SPRITES, MIN_SPRITE_BYTES);
	for (let i = 0; i < spriteCount; i++) {
		reader.skip(SPRITE_BYTES_BEFORE_NAME);
		reader.resourceName();
		reader.skip(SPRITE_BYTES_AFTER_NAME);
		const type = reader.u8();
		if (type > NAMETAG_SPRITE_TYPE) throw new InvalidFrameBuffer('unknown sprite type');
		if (type === NAMETAG_SPRITE_TYPE) {
			reader.string(MAX_NAMETAG_LENGTH); // the text
			reader.resourceName(); // the system graphic
		}
	}

	if (reader.left !== 0) throw new InvalidFrameBuffer('unexpected data after the end');
}

/**
 * @param {Buffer} buffer the uploaded bytes
 * @returns {{ok: true} | {ok: false, error: string}}
 */
function validateFrameBuffer(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
		return { ok: false, error: 'empty' };
	}
	if (buffer.length > MAX_SIZE) {
		return { ok: false, error: 'larger than the maximum frame buffer size' };
	}
	try {
		read(new Reader(buffer));
		return { ok: true };
	} catch (error) {
		if (error instanceof InvalidFrameBuffer) {
			return { ok: false, error: error.message };
		}
		throw error;
	}
}

module.exports = {
	validateFrameBuffer,
	isSafeResourceName,
	MAX_SIZE,
	VERSION,
};
