const config = require("../../conf/conf");
const LogHelper = require("../../loghelper");
const MData = require("../../multplayerdata/mdata");

const NPC_SYNC_SLOT = 427;
const MESSAGE_EVENT_OWNER = 0;
const MESSAGE_CLIENT_ID = 1;
const MESSAGE_STATE = 2;
const MESSAGE_AVAILABILITY = 3;
const MESSAGE_EVENT_CAPABILITIES = 4;
const MESSAGE_EVENT_MOVEMENT = 5;
const MESSAGE_EVENT_SYNC_REQUEST = 6;
const STATE_POSITION = 0;
const STATE_SPRITE = 1;
const STATE_ACTIVITY = 2;
const CONTROL_POSITION = 0;
const CONTROL_METADATA = 1;
const CAPABILITY_POSITION = 1;
const CAPABILITY_METADATA = 2;

function controlKey(eventId, channel) {
	return `${eventId}:${channel}`;
}

function channelForState(stateType) {
	return stateType === STATE_POSITION ? CONTROL_POSITION : CONTROL_METADATA;
}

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
		this.members = [];
		this.available = new Map();
		this.eligible = new Map();
		this.owners = new Map();
		this.states = new Map();
		this.movementIntents = new Map();
		this.eventSyncRequests = new Map();
	}

	clientJoined(client) {
		this.members.push(client);
		this.available.set(client, false);
		this.eligible.set(client, new Map());

		for (const [key, owner] of this.owners) {
			const [eventId, channel] = key.split(":").map(Number);
			this.sendEventOwner(client, eventId, channel, owner);
		}

		for (const state of this.states.values()) {
			this.sendState(client, state, true);
		}

		for (const intent of this.movementIntents.values()) {
			this.sendMovementIntent(client, intent.client, intent.packet);
		}

		for (const request of this.eventSyncRequests.values()) {
			this.sendEventSyncRequest(client, request.client, request.packet);
		}
	}

	clientLeft(client) {
		this.members = this.members.filter(member => member !== client);
		this.available.delete(client);
		this.eligible.delete(client);
		this.clearMovementIntents(client);
		this.clearEventSyncRequests(client);
		if (!this.members.length) {
			this.owners.clear();
			this.states.clear();
			return;
		}
		this.rebalance();
	}

	processPacket(client, packet) {
		if (!this.members.includes(client)) {
			return;
		}

		if (packet.length > 0 && packet.readUInt8(0) === MESSAGE_AVAILABILITY) {
			if (packet.length !== 2 || packet.readUInt8(1) > 1) {
				return;
			}
			const available = packet.readUInt8(1) === 1;
			this.available.set(client, available);
			if (!available) {
				this.eligible.get(client).clear();
				this.clearMovementIntents(client);
				this.clearEventSyncRequests(client);
			}
			this.rebalance();
			return;
		}

		if (packet.length > 0 && packet.readUInt8(0) === MESSAGE_EVENT_CAPABILITIES) {
			if (packet.length !== 4 || !this.available.get(client)) {
				return;
			}
			const eventId = packet.readUInt16LE(1);
			const capabilities = packet.readUInt8(3);
			if (eventId === 0 || capabilities > (CAPABILITY_POSITION | CAPABILITY_METADATA)) {
				return;
			}
			const clientEligibility = this.eligible.get(client);
			if (capabilities === 0) {
				clientEligibility.delete(eventId);
			} else {
				clientEligibility.set(eventId, capabilities);
			}
			if (!(capabilities & CAPABILITY_POSITION)) {
				this.clearEventSyncRequest(client, eventId);
			}
			this.rebalance();
			return;
		}

		if (packet.length > 0 && packet.readUInt8(0) === MESSAGE_EVENT_MOVEMENT) {
			if (packet.length !== 8 || !this.available.get(client)) {
				return;
			}
			const eventId = packet.readUInt16LE(1);
			const clientId = packet.readUInt32LE(3);
			const movement = packet.readUInt8(7);
			if (eventId === 0 || clientId !== client.connectionId || movement > 2) {
				return;
			}
			if (movement !== 0
					&& !(this.eligible.get(client).get(eventId) & CAPABILITY_POSITION)) {
				return;
			}

			const key = `${clientId}:${eventId}`;
			if (movement === 0) {
				if (this.movementIntents.delete(key)) {
					this.broadcastMovementIntent(client, packet);
				}
				return;
			}

			const retainedPacket = Buffer.from(packet);
			const existing = this.movementIntents.get(key);
			if (existing && existing.packet.equals(retainedPacket)) {
				return;
			}
			this.movementIntents.set(key, { client, packet: retainedPacket });
			this.broadcastMovementIntent(client, retainedPacket);
			return;
		}

		if (packet.length > 0 && packet.readUInt8(0) === MESSAGE_EVENT_SYNC_REQUEST) {
			if (packet.length !== 8 || !this.available.get(client)) {
				return;
			}
			const eventId = packet.readUInt16LE(1);
			const clientId = packet.readUInt32LE(3);
			const wantsSync = packet.readUInt8(7);
			if (eventId === 0 || clientId !== client.connectionId || wantsSync > 1) {
				return;
			}
			if (wantsSync !== 0
					&& !(this.eligible.get(client).get(eventId) & CAPABILITY_POSITION)) {
				return;
			}

			const key = `${clientId}:${eventId}`;
			if (wantsSync === 0) {
				if (this.eventSyncRequests.delete(key)) {
					this.broadcastEventSyncRequest(client, packet);
				}
				return;
			}

			const retainedPacket = Buffer.from(packet);
			const existing = this.eventSyncRequests.get(key);
			if (existing && existing.packet.equals(retainedPacket)) {
				return;
			}
			this.eventSyncRequests.set(key, { client, packet: retainedPacket });
			this.broadcastEventSyncRequest(client, retainedPacket);
			return;
		}

		if (packet.length < 4 || packet.readUInt8(0) !== MESSAGE_STATE) {
			return;
		}
		const eventId = packet.readUInt16LE(1);
		const stateType = packet.readUInt8(3);
		if (eventId === 0 || stateType > STATE_ACTIVITY
				|| this.owners.get(controlKey(eventId, channelForState(stateType))) !== client) {
			return;
		}

		const maxStateSize = config.rules.npcSync.maxStateSize;
		if (packet.length > maxStateSize) {
			LogHelper.warn(`Rejected oversized NPC sync state from client ${client.connectionId}, event ${eventId}: maximum ${maxStateSize} bytes; received ${packet.length}; state=${packet.toString("hex")}`);
			return;
		}

		if (!validateState(packet, reason => {
			const eventId = packet.length >= 3 ? packet.readUInt16LE(1) : "unknown";
			LogHelper.warn(`Rejected invalid NPC sync state from client ${client.connectionId}, event ${eventId}: ${reason}; state=${packet.toString("hex")}`);
		})) {
			return;
		}

		const key = `${eventId}:${stateType}`;
		const retainedState = Buffer.from(packet);
		this.states.set(key, retainedState);
		for (const recipient of this.members) {
			if (recipient !== client) {
				this.sendState(recipient, retainedState);
			}
		}
	}

	rebalance() {
		for (const channel of [CONTROL_POSITION, CONTROL_METADATA]) {
			const capability = channel === CONTROL_POSITION
				? CAPABILITY_POSITION
				: CAPABILITY_METADATA;
			const counts = new Map(this.members.map(member => [member, 0]));
			const eventIds = new Set();
			for (const client of this.members) {
				if (!this.available.get(client)) {
					continue;
				}
				for (const [eventId, capabilities] of this.eligible.get(client)) {
					if (capabilities & capability) {
						eventIds.add(eventId);
					}
				}
			}

			const desired = new Map();
			for (const eventId of [...eventIds].sort((a, b) => a - b)) {
				const candidates = this.members.filter(member =>
					this.available.get(member)
					&& (this.eligible.get(member).get(eventId) & capability));
				if (!candidates.length) {
					continue;
				}
				const owner = candidates.reduce((leastLoaded, candidate) =>
					counts.get(candidate) < counts.get(leastLoaded) ? candidate : leastLoaded);
				desired.set(eventId, owner);
				counts.set(owner, counts.get(owner) + 1);
			}

			const affectedEvents = new Set([
				...Array.from(this.owners.keys())
					.filter(key => Number(key.split(":")[1]) === channel)
					.map(key => Number(key.split(":")[0])),
				...desired.keys()
			]);
			for (const eventId of affectedEvents) {
				const key = controlKey(eventId, channel);
				const oldOwner = this.owners.get(key) || null;
				const newOwner = desired.get(eventId) || null;
				if (oldOwner === newOwner) {
					continue;
				}
				if (newOwner) {
					this.owners.set(key, newOwner);
				} else {
					this.owners.delete(key);
				}
				this.broadcastEventOwner(eventId, channel, newOwner);
				if (newOwner) {
					for (const state of this.states.values()) {
						if (state.readUInt16LE(1) === eventId
								&& channelForState(state.readUInt8(3)) === channel) {
							this.sendState(newOwner, state, true);
						}
					}
				}
			}
		}
	}

	sendEventOwner(client, eventId, channel, owner) {
		const payload = Buffer.alloc(8);
		payload.writeUInt8(MESSAGE_EVENT_OWNER, 0);
		payload.writeUInt16LE(eventId, 1);
		payload.writeUInt8(channel, 3);
		payload.writeUInt32LE(owner ? owner.connectionId : 0, 4);
		client.sendMDataPacket(MData.make(owner || client, NPC_SYNC_SLOT, payload, MData.scope.map), true);
	}

	broadcastEventOwner(eventId, channel, owner) {
		for (const client of this.members) {
			this.sendEventOwner(client, eventId, channel, owner);
		}
	}

	sendState(client, state, forceEcho = false) {
		const channel = channelForState(state.readUInt8(3));
		const owner = this.owners.get(controlKey(state.readUInt16LE(1), channel));
		client.sendMDataPacket(MData.make(owner || client, NPC_SYNC_SLOT, state, MData.scope.map), forceEcho);
	}

	clearMovementIntents(client) {
		for (const [key, intent] of this.movementIntents) {
			if (intent.client !== client) {
				continue;
			}
			this.movementIntents.delete(key);
			const packet = Buffer.from(intent.packet);
			packet.writeUInt8(0, 7);
			this.broadcastMovementIntent(client, packet);
		}
	}

	clearEventSyncRequests(client) {
		for (const [key, request] of this.eventSyncRequests) {
			if (request.client !== client) {
				continue;
			}
			this.eventSyncRequests.delete(key);
			const packet = Buffer.from(request.packet);
			packet.writeUInt8(0, 7);
			this.broadcastEventSyncRequest(client, packet);
		}
	}

	clearEventSyncRequest(client, eventId) {
		const key = `${client.connectionId}:${eventId}`;
		const request = this.eventSyncRequests.get(key);
		if (!request || request.client !== client) {
			return;
		}
		this.eventSyncRequests.delete(key);
		const packet = Buffer.from(request.packet);
		packet.writeUInt8(0, 7);
		this.broadcastEventSyncRequest(client, packet);
	}

	broadcastMovementIntent(client, packet) {
		for (const recipient of this.members) {
			this.sendMovementIntent(recipient, client, packet);
		}
	}

	sendMovementIntent(recipient, source, packet) {
		recipient.sendMDataPacket(
			MData.make(source, NPC_SYNC_SLOT, packet, MData.scope.map),
			true
		);
	}

	broadcastEventSyncRequest(client, packet) {
		for (const recipient of this.members) {
			this.sendEventSyncRequest(recipient, client, packet);
		}
	}

	sendEventSyncRequest(recipient, source, packet) {
		recipient.sendMDataPacket(
			MData.make(source, NPC_SYNC_SLOT, packet, MData.scope.map),
			true
		);
	}
}

function sendClientId(client) {
	const payload = Buffer.alloc(5);
	payload.writeUInt8(MESSAGE_CLIENT_ID, 0);
	payload.writeUInt32LE(client.connectionId, 1);
	client.sendMDataPacket(MData.make(client, NPC_SYNC_SLOT, payload, MData.scope.direct), true);
}

module.exports = { NpcSyncModule, NPC_SYNC_SLOT, sendClientId };
