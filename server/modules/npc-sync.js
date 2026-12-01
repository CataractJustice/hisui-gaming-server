const MData = require("../../multplayerdata/mdata");
const LogHelper = require("../../loghelper");

const PacketSlot = Object.freeze({
	eventWalk: 19,
	eventWalkAway: 20,
	eventWalkTowards: 21,
	eventWalkRandom: 22,
	eventOwnershipRequest: 24,
	eventOwnership: 25,
	eventOwnershipRelease: 26,
	eventOwnershipReleaseAll: 27
});

const handledSlots = new Set([
	PacketSlot.eventWalk,
	PacketSlot.eventWalkAway,
	PacketSlot.eventWalkTowards,
	PacketSlot.eventWalkRandom,
	PacketSlot.eventOwnershipRequest,
	PacketSlot.eventOwnership,
	PacketSlot.eventOwnershipRelease,
	PacketSlot.eventOwnershipReleaseAll
]);

class NpcSyncModule {
	constructor(mapServer) {
		this.mapServer = mapServer;
		this.clients = new Set();
		this.requests = new Map();
		this.owners = new Map();
	}

	isSlotHandledByThisModule(slot) {
		return handledSlots.has(slot);
	}

	clientJoined(client) {
		this.clients.add(client);
	}

	clientLeft(client) {
		this.clients.delete(client);

		const changedEvents = [];
		for (const [eventId, requesters] of this.requests) {
			if (requesters.delete(client)) {
				changedEvents.push(eventId);
			}
		}
		for (const eventId of changedEvents) {
			this.reassignEvent(eventId);
		}
	}

	processPacket(client, slot, data) {
		if (!Buffer.isBuffer(data)) {
			LogHelper.warn(`Rejected NPC sync packet with invalid data for slot ${slot}`);
			return;
		}

		switch (slot) {
			case PacketSlot.eventOwnershipRequest:
				if (!this.hasExactLength(slot, data, 2)) return;
				this.addOwnershipRequest(client, data.readUInt16LE(0));
				break;
			case PacketSlot.eventOwnershipRelease:
				if (!this.hasExactLength(slot, data, 2)) return;
				this.removeOwnershipRequest(client, data.readUInt16LE(0));
				break;
			case PacketSlot.eventOwnershipReleaseAll:
				if (!this.hasExactLength(slot, data, 0)) return;
				this.removeAllOwnershipRequests(client);
				break;
			case PacketSlot.eventOwnership:
				LogHelper.warn("Rejected client-sent NPC ownership notification");
				break;
			case PacketSlot.eventWalk:
				if (!this.hasExactLength(slot, data, 6)) return;
				this.relayEventMovement(client, slot, data);
				break;
			case PacketSlot.eventWalkAway:
			case PacketSlot.eventWalkTowards:
			case PacketSlot.eventWalkRandom:
				if (!this.hasExactLength(slot, data, 2)) return;
				this.broadcastEventPacket(client, slot, data);
				break;
			default:
				break;
		}
	}

	hasExactLength(slot, data, expectedLength) {
		if (data.length === expectedLength) {
			return true;
		}
		LogHelper.warn(`Rejected NPC sync packet for slot ${slot}: expected ${expectedLength} data bytes, received ${data.length}`);
		return false;
	}

	addOwnershipRequest(client, eventId) {
		let requesters = this.requests.get(eventId);
		if (!requesters) {
			requesters = new Set();
			this.requests.set(eventId, requesters);
		}
		requesters.add(client);
		this.reassignEvent(eventId);
	}

	removeOwnershipRequest(client, eventId) {
		const requesters = this.requests.get(eventId);
		if (!requesters || !requesters.delete(client)) {
			return;
		}
		this.reassignEvent(eventId);
	}

	removeAllOwnershipRequests(client) {
		const changedEvents = [];
		for (const [eventId, requesters] of this.requests) {
			if (requesters.delete(client)) {
				changedEvents.push(eventId);
			}
		}
		for (const eventId of changedEvents) {
			this.reassignEvent(eventId);
		}
	}

	reassignEvent(eventId) {
		const requesters = this.requests.get(eventId);
		if (!requesters || requesters.size === 0) {
			this.requests.delete(eventId);
		}

		const previousOwner = this.owners.get(eventId) || null;
		const nextOwner = this.chooseOwner(eventId);
		if (nextOwner) {
			this.owners.set(eventId, nextOwner);
		} else {
			this.owners.delete(eventId);
		}

		if (previousOwner === nextOwner) {
			return;
		}
		if (previousOwner && this.clients.has(previousOwner)) {
			this.sendEventPacket(previousOwner, PacketSlot.eventOwnershipRelease, eventId);
		}
		if (nextOwner) {
			this.sendEventPacket(nextOwner, PacketSlot.eventOwnership, eventId);
		}
	}

	chooseOwner(eventId) {
		const requesters = this.requests.get(eventId);
		if (!requesters || requesters.size === 0) {
			return null;
		}

		const previousOwner = this.owners.get(eventId);
		let selectedOwner = requesters.has(previousOwner) ? previousOwner : null;
		let selectedLoad = selectedOwner ? this.getOwnedEventCount(selectedOwner) : Infinity;

		for (const requester of requesters) {
			const load = this.getOwnedEventCount(requester);
			if (load < selectedLoad) {
				selectedOwner = requester;
				selectedLoad = load;
			}
		}
		return selectedOwner;
	}

	getOwnedEventCount(client) {
		let count = 0;
		for (const owner of this.owners.values()) {
			if (owner === client) count++;
		}
		return count;
	}

	relayEventMovement(client, slot, data) {
		const eventId = data.readUInt16LE(0);
		if (this.owners.get(eventId) !== client) {
			LogHelper.warn(`Rejected NPC sync packet for event ${eventId} from a client without ownership`);
			return;
		}
		this.broadcastEventPacket(client, slot, data);
	}

	broadcastEventPacket(client, slot, data) {
		this.mapServer.broadcastMData(
			MData.make(client, slot, Buffer.from(data), MData.scope.map)
		);
	}

	sendEventPacket(client, slot, eventId) {
		const data = Buffer.alloc(2);
		data.writeUInt16LE(eventId, 0);
		client.sendMDataPacket(
			MData.make(client, slot, data, MData.scope.map),
			true
		);
	}
}

module.exports = { NpcSyncModule };