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
	eventOwnershipReleaseAll: 27,
	eventZChange: 29
});

const packetNames = Object.freeze({
	[PacketSlot.eventWalk]: "eventwalk",
	[PacketSlot.eventWalkAway]: "eventwalkaway",
	[PacketSlot.eventWalkTowards]: "eventwalktowards",
	[PacketSlot.eventWalkRandom]: "eventwalkrandom",
	[PacketSlot.eventOwnershipRequest]: "eventownershiprequest",
	[PacketSlot.eventOwnership]: "eventownership",
	[PacketSlot.eventOwnershipRelease]: "eventownershiprelease",
	[PacketSlot.eventOwnershipReleaseAll]: "eventownershipreleaseall",
	[PacketSlot.eventZChange]: "eventzchange"
});

const handledSlots = new Set([
	PacketSlot.eventWalk,
	PacketSlot.eventWalkAway,
	PacketSlot.eventWalkTowards,
	PacketSlot.eventWalkRandom,
	PacketSlot.eventOwnershipRequest,
	PacketSlot.eventOwnership,
	PacketSlot.eventOwnershipRelease,
	PacketSlot.eventOwnershipReleaseAll,
	PacketSlot.eventZChange
]);

class NpcSyncModule {
	constructor(mapServer) {
		this.mapServer = mapServer;
		this.clients = new Set();
		this.requests = new Map();
		this.owners = new Map();
		// Event layers per player: client -> Map<eventId, layer>
		this.eventLayers = new Map();
	}

	isSlotHandledByThisModule(slot) {
		return handledSlots.has(slot);
	}

	clientJoined(client) {
		this.clients.add(client);
		this.logNpcEvent(`client joined id=${client.connectionId} map=${this.mapServer.id}`);
		// Send all event layers from all players currently in the map to the new client
		for (const [ownerClient, layers] of this.eventLayers) {
			for (const [eventId, layer] of layers) {
				this.sendEventLayerPacket(client, ownerClient, eventId, layer);
			}
		}
	}

	clientLeft(client) {
		this.clients.delete(client);
		this.logNpcEvent(`client left id=${client.connectionId} map=${this.mapServer.id}`);
		this.eventLayers.delete(client);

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
		this.logNpcPacket("received", client, slot, data);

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
				if (!this.hasExactLength(slot, data, 4)) return;
				this.relayEventMovement(client, slot, data);
				break;
			case PacketSlot.eventZChange:
				if (!this.hasExactLength(slot, data, 3)) return;
				this.reportEventZChange(client, data.readUInt16LE(0), data.readUInt8(2));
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
		this.logNpcEvent(
			`ownership event=${eventId} from=${previousOwner?.connectionId ?? "none"} to=${nextOwner?.connectionId ?? "none"}`
		);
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
		const packed = data.readUInt32LE(0);
		const eventId = packed & 0x3fff;
		if (this.owners.get(eventId) !== client) {
			LogHelper.warn(`Rejected NPC sync packet for event ${eventId} from a client without ownership`);
			return;
		}
		this.broadcastEventPacket(client, slot, data);
	}

	reportEventZChange(client, eventId, layer) {
		let layers = this.eventLayers.get(client);
		if (!layers) {
			layers = new Map();
			this.eventLayers.set(client, layers);
		}
		layers.set(eventId, layer);
		this.logNpcEvent(`event layer change event=${eventId} layer=${layer}`);
		const data = Buffer.alloc(3);
		data.writeUInt16LE(eventId, 0);
		data.writeUInt8(layer, 2);
		this.broadcastEventPacket(client, PacketSlot.eventZChange, data);
	}

	sendEventLayerPacket(destinationClient, ownerClient, eventId, layer) {
		const data = Buffer.alloc(3);
		data.writeUInt16LE(eventId, 0);
		data.writeUInt8(layer, 2);
		this.logNpcPacket("send", destinationClient, PacketSlot.eventZChange, data, `destination=${destinationClient.connectionId}`);
		destinationClient.sendMDataPacket(
			MData.make(ownerClient, PacketSlot.eventZChange, data, MData.scope.map),
			true
		);
	}

	broadcastEventPacket(client, slot, data) {
		this.logNpcPacket("broadcast", client, slot, data);
		this.mapServer.broadcastMData(
			MData.make(client, slot, Buffer.from(data), MData.scope.map)
		);
	}

	sendEventPacket(client, slot, eventId) {
		const data = Buffer.alloc(2);
		data.writeUInt16LE(eventId, 0);
		this.logNpcPacket("send", client, slot, data, `destination=${client.connectionId}`);
		client.sendMDataPacket(
			MData.make(client, slot, data, MData.scope.map),
			true
		);
	}

	logNpcPacket(direction, client, slot, data, extra = "") {
		if (!LogHelper.npcVerbose) {
			return;
		}
		const packetName = packetNames[slot] || "unknown";
		const event = data.length >= 4 && slot === PacketSlot.eventWalk
			? ` event=${data.readUInt32LE(0) & 0x3fff}`
			: (data.length >= 2 ? ` event=${data.readUInt16LE(0)}` : "");
		let position = "";
		if (slot === PacketSlot.eventWalk && data.length === 4) {
			const packed = data.readUInt32LE(0);
			const x = (packed >> 14) & 0x1ff;
			const y = (packed >> 23) & 0x1ff;
			position = ` position=${x},${y}`;
		}
		let layerInfo = "";
		if (slot === PacketSlot.eventZChange && data.length === 3) {
			layerInfo = ` layer=${data.readUInt8(2)}`;
		}
		const suffix = extra ? ` ${extra}` : "";
		LogHelper.log(
			`[NPC sync] ${direction} client=${client.connectionId} map=${this.mapServer.id} packet=${packetName}(${slot}) bytes=${data.length} payload=${data.toString("hex")}${event}${position}${layerInfo}${suffix}`
		);
	}

	logNpcEvent(message) {
		if (LogHelper.npcVerbose) {
			LogHelper.log(`[NPC sync] ${message}`);
		}
	}
}

module.exports = { NpcSyncModule };
