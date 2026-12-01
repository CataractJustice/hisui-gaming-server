const assert = require("node:assert/strict");
const test = require("node:test");
const { NpcSyncModule, NPC_SYNC_SLOT, sendClientId } = require("../server/modules/npc-sync");
const GameServer = require("../server/gameserver");
const MapServer = require("../server/mapserver");
const MData = require("../multplayerdata/mdata");
const LogHelper = require("../loghelper");

function makeClient(connectionId) {
	const sent = [];
	return {
		connectionId,
		sendMDataPacket: (packet, forceEcho = false) => sent.push({
			...packet,
			blob: Buffer.from(packet.blob),
			forceEcho
		}),
		sent
	};
}

function makePosition(eventId, x, direction = 2) {
	const packet = Buffer.alloc(15);
	packet.writeUInt8(2, 0);
	packet.writeUInt16LE(eventId, 1);
	packet.writeUInt8(0, 3);
	packet.writeUInt16LE(x, 4);
	packet.writeUInt16LE(1, 6);
	packet.writeUInt8(direction, 8);
	packet.writeUInt8(2, 9);
	packet.writeUInt8(0, 10);
	packet.writeUInt16LE(x, 11);
	packet.writeUInt16LE(1, 13);
	return packet;
}

function makeSprite(eventId, name) {
	const nameBytes = Buffer.from(name);
	const packet = Buffer.alloc(8 + nameBytes.length);
	packet.writeUInt8(2, 0);
	packet.writeUInt16LE(eventId, 1);
	packet.writeUInt8(1, 3);
	packet.writeUInt8(0, 4);
	packet.writeUInt8(0, 5);
	packet.writeUInt8(0, 6);
	packet.writeUInt8(nameBytes.length, 7);
	nameBytes.copy(packet, 8);
	return packet;
}

function getSubtypePackets(client, subtype) {
	return client.sent.filter(packet => packet.slot === NPC_SYNC_SLOT && packet.blob[0] === subtype);
}

function availabilityPacket(available) {
	return Buffer.from([3, available ? 1 : 0]);
}

function capabilitiesPacket(eventId, capabilities) {
	const packet = Buffer.alloc(4);
	packet.writeUInt8(4, 0);
	packet.writeUInt16LE(eventId, 1);
	packet.writeUInt8(capabilities, 3);
	return packet;
}

function movementIntentPacket(eventId, clientId, movement) {
	const packet = Buffer.alloc(8);
	packet.writeUInt8(5, 0);
	packet.writeUInt16LE(eventId, 1);
	packet.writeUInt32LE(clientId, 3);
	packet.writeUInt8(movement, 7);
	return packet;
}

function eventSyncRequestPacket(eventId, clientId, wantsSync) {
	const packet = Buffer.alloc(8);
	packet.writeUInt8(6, 0);
	packet.writeUInt16LE(eventId, 1);
	packet.writeUInt32LE(clientId, 3);
	packet.writeUInt8(wantsSync ? 1 : 0, 7);
	return packet;
}

function advertise(npcSync, client, eventIds, capabilities = 3) {
	npcSync.processPacket(client, availabilityPacket(true));
	for (const eventId of eventIds) {
		npcSync.processPacket(client, capabilitiesPacket(eventId, capabilities));
	}
}

function eventOwner(npcSync, eventId, channel = 0) {
	return npcSync.owners.get(`${eventId}:${channel}`) || null;
}

test("balances event ownership and relays state only from the assigned controller", () => {
	const first = makeClient(10);
	const second = makeClient(11);
	const mapServer = { id: 23, clients: { 10: first } };
	const npcSync = new NpcSyncModule(mapServer);

	npcSync.clientJoined(first);
	mapServer.clients[11] = second;
	npcSync.clientJoined(second);
	advertise(npcSync, first, [4, 5, 6, 7]);
	advertise(npcSync, second, [4, 5, 6, 7]);

	const firstOwned = [4, 5, 6, 7].filter(eventId => eventOwner(npcSync, eventId) === first);
	const secondOwned = [4, 5, 6, 7].filter(eventId => eventOwner(npcSync, eventId) === second);
	assert.equal(firstOwned.length, 2);
	assert.equal(secondOwned.length, 2);

	const positionOwner = eventOwner(npcSync, 4);
	const otherClient = positionOwner === first ? second : first;
	npcSync.processPacket(otherClient, makePosition(4, 1));
	assert.equal(getSubtypePackets(positionOwner, 2).length, 0);

	const update = makePosition(4, 2, 0);
	npcSync.processPacket(positionOwner, update);
	assert.deepEqual(getSubtypePackets(otherClient, 2).at(-1).blob, update);

	const late = makeClient(12);
	mapServer.clients[12] = late;
	npcSync.clientJoined(late);
	assert.deepEqual(getSubtypePackets(late, 2).at(-1).blob, update);
	assert.ok(getSubtypePackets(late, 0).some(packet =>
		packet.blob.readUInt16LE(1) === 4 && packet.blob.readUInt8(3) === 0
		&& packet.blob.readUInt32LE(4) === positionOwner.connectionId));

	delete mapServer.clients[10];
	npcSync.clientLeft(first);
	assert.equal(eventOwner(npcSync, 4), second);
	assert.ok(getSubtypePackets(second, 2).some(packet => packet.forceEcho
		&& packet.blob.equals(update)));
});

test("clears retained NPC state when the last map client leaves", () => {
	const client = makeClient(12);
	const mapServer = { id: 9, clients: { 12: client } };
	const npcSync = new NpcSyncModule(mapServer);

	npcSync.clientJoined(client);
	advertise(npcSync, client, [1]);
	npcSync.processPacket(client, makeSprite(1, "Npc"));
	delete mapServer.clients[12];
	npcSync.clientLeft(client);

	mapServer.clients[13] = makeClient(13);
	npcSync.clientJoined(mapServer.clients[13]);
	assert.equal(npcSync.states.size, 0);
	assert.equal(getSubtypePackets(mapServer.clients[13], 2).length, 0);
});

test("menu availability releases controls and returning clients rejoin the balance", () => {
	const first = makeClient(20);
	const second = makeClient(21);
	const mapServer = { id: 5, clients: { 20: first, 21: second } };
	const npcSync = new NpcSyncModule(mapServer);
	npcSync.clientJoined(first);
	npcSync.clientJoined(second);
	advertise(npcSync, first, [1, 2, 3, 4]);
	advertise(npcSync, second, [1, 2, 3, 4]);

	npcSync.processPacket(first, availabilityPacket(false));
	for (const eventId of [1, 2, 3, 4]) {
		assert.equal(eventOwner(npcSync, eventId), second);
	}

	advertise(npcSync, first, [1, 2, 3, 4]);
	const firstOwned = [1, 2, 3, 4].filter(eventId => eventOwner(npcSync, eventId) === first);
	const secondOwned = [1, 2, 3, 4].filter(eventId => eventOwner(npcSync, eventId) === second);
	assert.equal(firstOwned.length, 2);
	assert.equal(secondOwned.length, 2);
});

test("dropping position eligibility reassigns only movement control", () => {
	const first = makeClient(30);
	const second = makeClient(31);
	const mapServer = { id: 6, clients: { 30: first, 31: second } };
	const npcSync = new NpcSyncModule(mapServer);
	npcSync.clientJoined(first);
	npcSync.clientJoined(second);
	advertise(npcSync, first, [7]);
	advertise(npcSync, second, [7]);

	const previousPositionOwner = eventOwner(npcSync, 7, 0);
	const previousMetadataOwner = eventOwner(npcSync, 7, 1);
	const newPositionOwner = previousPositionOwner === first ? second : first;
	npcSync.processPacket(
		previousPositionOwner,
		eventSyncRequestPacket(7, previousPositionOwner.connectionId, true)
	);
	npcSync.processPacket(previousPositionOwner, capabilitiesPacket(7, 2));

	assert.equal(eventOwner(npcSync, 7, 0), newPositionOwner);
	assert.equal(eventOwner(npcSync, 7, 1), previousMetadataOwner);
	assert.equal(npcSync.eventSyncRequests.size, 0);
	assert.equal(getSubtypePackets(newPositionOwner, 6).at(-1).blob.readUInt8(7), 0);

	const rejectedUpdate = makePosition(7, 10);
	npcSync.processPacket(previousPositionOwner, rejectedUpdate);
	assert.equal(getSubtypePackets(newPositionOwner, 2).length, 0);
	const sprite = makeSprite(7, "Npc");
	npcSync.processPacket(previousMetadataOwner, sprite);
	assert.deepEqual(getSubtypePackets(newPositionOwner, 2).at(-1).blob, sprite);
	const update = makePosition(7, 11);
	npcSync.processPacket(newPositionOwner, update);
	assert.deepEqual(getSubtypePackets(previousPositionOwner, 2).at(-1).blob, update);
});

test("relays and retains per-client movement intents and clears them when unavailable", () => {
	const first = makeClient(35);
	const second = makeClient(36);
	const mapServer = { id: 6, clients: { 35: first, 36: second } };
	const npcSync = new NpcSyncModule(mapServer);
	npcSync.clientJoined(first);
	npcSync.clientJoined(second);
	advertise(npcSync, first, [7], 1);

	const intent = movementIntentPacket(7, first.connectionId, 1);
	npcSync.processPacket(first, intent);
	assert.deepEqual(getSubtypePackets(second, 5).at(-1).blob, intent);

	const updatedIntent = movementIntentPacket(7, first.connectionId, 2);
	npcSync.processPacket(first, updatedIntent);
	assert.deepEqual(getSubtypePackets(second, 5).at(-1).blob, updatedIntent);

	const late = makeClient(37);
	mapServer.clients[37] = late;
	npcSync.clientJoined(late);
	assert.deepEqual(getSubtypePackets(late, 5).at(-1).blob, updatedIntent);

	npcSync.processPacket(first, movementIntentPacket(7, second.connectionId, 2));
	assert.equal(getSubtypePackets(second, 5).length, 2);

	npcSync.processPacket(first, availabilityPacket(false));
	const cleared = getSubtypePackets(second, 5).at(-1).blob;
	assert.equal(cleared.readUInt16LE(1), 7);
	assert.equal(cleared.readUInt32LE(3), first.connectionId);
	assert.equal(cleared.readUInt8(7), 0);

	const latest = makeClient(38);
	mapServer.clients[38] = latest;
	npcSync.clientJoined(latest);
	assert.equal(getSubtypePackets(latest, 5).length, 0);
});

test("relays per-event sync requests and clears them on opt-out or unavailability", () => {
	const first = makeClient(45);
	const second = makeClient(46);
	const mapServer = { id: 8, clients: { 45: first, 46: second } };
	const npcSync = new NpcSyncModule(mapServer);
	npcSync.clientJoined(first);
	npcSync.clientJoined(second);
	advertise(npcSync, first, [9], 1);

	const request = eventSyncRequestPacket(9, first.connectionId, true);
	npcSync.processPacket(first, request);
	assert.deepEqual(getSubtypePackets(second, 6).at(-1).blob, request);

	const late = makeClient(47);
	mapServer.clients[47] = late;
	npcSync.clientJoined(late);
	assert.deepEqual(getSubtypePackets(late, 6).at(-1).blob, request);

	npcSync.processPacket(first, eventSyncRequestPacket(9, second.connectionId, true));
	assert.equal(getSubtypePackets(second, 6).length, 1);

	npcSync.processPacket(first, eventSyncRequestPacket(9, first.connectionId, false));
	assert.equal(getSubtypePackets(second, 6).at(-1).blob.readUInt8(7), 0);
	assert.equal(npcSync.eventSyncRequests.size, 0);

	npcSync.processPacket(first, request);
	npcSync.processPacket(first, availabilityPacket(false));
	assert.equal(getSubtypePackets(second, 6).at(-1).blob.readUInt8(7), 0);
	assert.equal(npcSync.eventSyncRequests.size, 0);
});

test("rejects malformed binary fields with diagnostic detail", () => {
	const client = makeClient(40);
	const mapServer = { id: 8, clients: { 40: client } };
	const npcSync = new NpcSyncModule(mapServer);
	const warnings = [];
	const originalWarn = LogHelper.warn;
	LogHelper.warn = message => warnings.push(message);

	try {
		npcSync.clientJoined(client);
		advertise(npcSync, client, [6], 1);
		npcSync.processPacket(client, makePosition(6, 1, 8));
	} finally {
		LogHelper.warn = originalWarn;
	}

	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /event 6/);
	assert.match(warnings[0], /direction must be in \[0, 7\]/);
	assert.match(warnings[0], /state=/);
});

test("sends a client's connection id as a direct-scope datapacket", () => {
	const client = makeClient(41);
	sendClientId(client);
	assert.equal(client.sent[0].scope, MData.scope.direct);
	assert.equal(client.sent[0].slot, NPC_SYNC_SLOT);
	assert.equal(client.sent[0].blob.readUInt8(0), 1);
	assert.equal(client.sent[0].blob.readUInt32LE(1), 41);
	assert.equal(client.sent[0].forceEcho, true);
});

test("preprocesses NPC slot traffic from ordinary datapackets", () => {
	const owner = makeClient(50);
	const recipient = makeClient(51);
	const mapServer = new MapServer(12, {});
	mapServer.clients[owner.connectionId] = owner;
	mapServer.clients[recipient.connectionId] = recipient;
	mapServer.npcSync.clientJoined(owner);
	mapServer.npcSync.clientJoined(recipient);
	advertise(mapServer.npcSync, owner, [3]);
	advertise(mapServer.npcSync, recipient, [3]);

	const state = makePosition(3, 22);
	const packet = Buffer.alloc(3 + state.length);
	packet.writeUInt8(1, 0);
	packet.writeUInt16LE(NPC_SYNC_SLOT, 1);
	state.copy(packet, 3);
	mapServer.processPacket(owner, packet);

	assert.deepEqual(getSubtypePackets(recipient, 2).at(-1).blob, state);
	assert.equal(mapServer.mdata.getFull()[NPC_SYNC_SLOT], undefined);
});

test("removes an empty map server so re-entry starts with fresh state", () => {
	const gameServer = new GameServer("test", {});
	const mapServer = gameServer.getMap(17);
	const client = makeClient(30);
	client.mdata = { getFull: () => [] };
	mapServer.connectClient(client);
	assert.equal(gameServer.mapservers[17], mapServer);
	advertise(mapServer.npcSync, client, [1]);
	mapServer.npcSync.processPacket(client, makePosition(1, 8));
	assert.equal(mapServer.npcSync.states.size, 1);

	mapServer.disconnectClient(client);
	assert.equal(gameServer.mapservers[17], undefined);
	assert.equal(gameServer.getMap(17).npcSync.states.size, 0);
});
