'use strict';

// Builds frame buffers (version 2) the way the engine writes them, with every number zero.
// Options let a test break one thing at a time.

class ByteWriter {
	constructor() {
		this.chunks = [];
	}

	u8(value) {
		this.chunks.push(Buffer.from([value]));
	}

	u32(value) {
		const chunk = Buffer.alloc(4);
		chunk.writeUInt32LE(value >>> 0);
		this.chunks.push(chunk);
	}

	i32(value) {
		const chunk = Buffer.alloc(4);
		chunk.writeInt32LE(value);
		this.chunks.push(chunk);
	}

	zeros(count) {
		this.chunks.push(Buffer.alloc(count));
	}

	string(text) {
		const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
		this.u32(bytes.length);
		this.chunks.push(bytes);
	}

	toBuffer() {
		return Buffer.concat(this.chunks);
	}
}

function buildFrameBuffer(options = {}) {
	const {
		magic = 0x46505245,
		version = 2,
		screenWidth = 320,
		screenHeight = 240,
		chipset = 'Chipset01',
		parallax = 'Sky',
		tileWindow = [3, 2],
		// How many tile ids are written per layer, when not width * height
		tileCount = tileWindow[0] * tileWindow[1],
		// Sizes of the passability and substitution tables
		tables = [162, 144, 144, 144],
		panorama = 'Sky',
		// { name, type, text, system }
		sprites = [{ name: 'Hero' }],
		// What the file says about the number of sprites, when not sprites.length
		spriteCount = sprites.length,
		trailingBytes = 0,
	} = options;

	const writer = new ByteWriter();
	writer.u32(magic);
	writer.u32(version);
	writer.zeros(12); // frame number, timestamp, map id
	writer.i32(screenWidth);
	writer.i32(screenHeight);
	writer.string(chipset);
	writer.string(parallax);
	writer.zeros(34); // render state
	writer.zeros(54); // screen effects
	writer.zeros(84); // the two tilemap layers

	writer.i32(tileWindow[0]);
	writer.i32(tileWindow[1]);
	for (let layer = 0; layer < 2; layer++) {
		writer.u32(tileCount);
		writer.zeros(tileCount * 2);
	}
	for (const size of tables) {
		writer.u32(size);
		writer.zeros(size);
	}

	writer.zeros(25); // panorama
	writer.string(panorama);

	writer.u32(spriteCount);
	for (const sprite of sprites) {
		const type = sprite.type || 0;
		writer.zeros(144);
		writer.string(sprite.name === undefined ? '' : sprite.name);
		writer.zeros(5);
		writer.u8(type);
		if (type === 9) {
			writer.string(sprite.text || '');
			writer.string(sprite.system === undefined ? 'System' : sprite.system);
		}
	}
	writer.zeros(trailingBytes);
	return writer.toBuffer();
}

module.exports = { buildFrameBuffer, ByteWriter };
