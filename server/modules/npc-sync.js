const config = require("../../conf/conf");
const LogHelper = require("../../loghelper");
const MData = require("../../multplayerdata/mdata");

const NPC_SYNC_SLOT = 427;
const MESSAGE_OWNER = 0;
const MESSAGE_CLIENT_ID = 1;
const MESSAGE_STATE = 2;
const MESSAGE_RELEASE = 3;
const MESSAGE_CLAIM = 4;
const STATE_POSITION = 0;
const STATE_SPRITE = 1;
const STATE_ACTIVITY = 2;

function validateState(packet, reportInvalid) {
	const reject = reason => {
		reportInvalid(reason);
		return false;
	};
	if (packet.length < 4 || packet.readUInt8(0) !== MESSAGE_STATE) {
		return reject("state header is invalid");
	}

	const eventId = packet.readUInt16LE(1);
	if (eventId === 0) {
		return reject("event id must be greater than 0");
	}
	switch (packet.readUInt8(3)) {
		case STATE_POSITION: {
			if (packet.length !== 15) {
				return reject(`position state must be 15 bytes; received ${packet.length}`);
			}
			const fields = [
				["x", packet.readUInt16LE(4), 65535],
				["y", packet.readUInt16LE(6), 65535],
				["direction", packet.readUInt8(8), 7],
				["facing", packet.readUInt8(9), 3],
				["jumping", packet.readUInt8(10), 1],
				["beginX", packet.readUInt16LE(11), 65535],
				["beginY", packet.readUInt16LE(13), 65535]
			];
			for (const [field, value, max] of fields) {
				if (value > max) {
					return reject(`${field} must be in [0, ${max}]; received ${value}`);
				}
			}
			return true;
		}
		case STATE_SPRITE: {
			if (packet.length < 8) {
				return reject(`sprite state must be at least 8 bytes; received ${packet.length}`);
			}
			const nameLength = packet.readUInt8(7);
			if (nameLength > 128 || packet.length !== 8 + nameLength) {
				return reject(`sprite name length ${nameLength} does not match packet size ${packet.length}`);
			}
			if (packet.readUInt8(5) > 1) {
				return reject(`hidden must be 0 or 1; received ${packet.readUInt8(5)}`);
			}
			if (packet.readUInt8(6) > 7) {
				return reject(`transparency must be in [0, 7]; received ${packet.readUInt8(6)}`);
			}
			return true;
		}
		case STATE_ACTIVITY:
			return packet.length === 5 && packet.readUInt8(4) <= 1
				? true
				: reject("activity state must contain one boolean byte");
		default:
			return reject(`unsupported state type ${packet.readUInt8(3)}`);
	}
}

class NpcSyncModule {
	constructor(mapServer) {
		this.mapServer = mapServer;
		this.owner = null;
		this.members = [];
		this.states = new Map();
	}

	clientJoined(client) {
		this.members.push(client);
		if (!this.owner) {
			this.owner = client;
			this.broadcastOwner();
		} else {
			this.sendOwner(client);
		}

		for (const state of this.states.values()) {
			this.sendState(client, state, true);
		}
	}

	clientLeft(client) {
		this.members = this.members.filter(member => member !== client);
		if (this.owner !== client) {
			return;
		}

		this.owner = this.members[0] || null;
		if (this.owner) {
			this.broadcastOwner();
			for (const state of this.states.values()) {
				this.sendState(this.owner, state, true);
			}
		} else {
			this.states.clear();
		}
	}

	processPacket(client, packet) {
		if (packet.length === 1 && packet.readUInt8(0) === MESSAGE_CLAIM) {
			if (!this.owner && this.members.includes(client)) {
				this.owner = client;
				this.broadcastOwner();
			}
			return;
		}

		if (packet.length === 1 && packet.readUInt8(0) === MESSAGE_RELEASE) {
			if (client === this.owner) {
				this.releaseOwner(client);
			}
			return;
		}

		const maxStateSize = config.rules.npcSync.maxStateSize;
		if (client !== this.owner) {
			return;
		}
		const eventId = packet.length >= 3 ? packet.readUInt16LE(1) : "unknown";
		if (packet.length > maxStateSize) {
			LogHelper.warn(`Rejected oversized NPC sync state from client ${client.connectionId}, event ${eventId}: maximum ${maxStateSize} bytes; received ${packet.length}; state=${packet.toString("hex")}`);
			return;
		}
		if (!validateState(packet, reason => {
			LogHelper.warn(`Rejected invalid NPC sync state from client ${client.connectionId}, event ${eventId}: ${reason}; state=${packet.toString("hex")}`);
		})) {
			return;
		}

		const stateType = packet.readUInt8(3);
		const key = `${eventId}:${stateType}`;
		const retainedState = Buffer.from(packet);
		this.states.set(key, retainedState);
		for (const recipient of this.members) {
			if (recipient !== client) {
				this.sendState(recipient, retainedState);
			}
		}
	}

	releaseOwner(client) {
		this.owner = this.members.find(member => member !== client) || null;
		if (this.owner) {
			this.broadcastOwner();
			for (const state of this.states.values()) {
				this.sendState(this.owner, state, true);
			}
		} else {
			this.states.clear();
			this.broadcastOwner();
		}
	}

	sendOwner(client) {
		const owner = this.owner || client;
		const payload = Buffer.alloc(5);
		payload.writeUInt8(MESSAGE_OWNER, 0);
		payload.writeUInt32LE(this.owner ? this.owner.connectionId : 0, 1);
		client.sendMDataPacket(MData.make(owner, NPC_SYNC_SLOT, payload, MData.scope.map), true);
	}

	broadcastOwner() {
		for (const client of this.members) {
			this.sendOwner(client);
		}
	}

	sendState(client, state, forceEcho = false) {
		client.sendMDataPacket(MData.make(this.owner, NPC_SYNC_SLOT, state, MData.scope.map), forceEcho);
	}
}

function sendClientId(client) {
	const payload = Buffer.alloc(5);
	payload.writeUInt8(MESSAGE_CLIENT_ID, 0);
	payload.writeUInt32LE(client.connectionId, 1);
	client.sendMDataPacket(MData.make(client, NPC_SYNC_SLOT, payload, MData.scope.direct), true);
}

module.exports = { NpcSyncModule, NPC_SYNC_SLOT, sendClientId };
