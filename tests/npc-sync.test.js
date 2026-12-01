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

test("elects the first map client, relays binary state, and transfers control", () => {
	const first = makeClient(10);
	const second = makeClient(11);
	const mapServer = { id: 23, clients: { 10: first } };
	const npcSync = new NpcSyncModule(mapServer);

	npcSync.clientJoined(first);
	assert.equal(getSubtypePackets(first, 0).at(-1).blob.readUInt32LE(1), 10);
	assert.equal(getSubtypePackets(first, 0).at(-1).forceEcho, true);

	mapServer.clients[11] = second;
	npcSync.clientJoined(second);
	assert.equal(getSubtypePackets(second, 0).at(-1).blob.readUInt32LE(1), 10);

	npcSync.processPacket(second, makePosition(4, 1));
	assert.equal(getSubtypePackets(first, 2).length, 0);

	const update = makePosition(4, 2, 0);
	npcSync.processPacket(first, update);
	assert.deepEqual(getSubtypePackets(second, 2).at(-1).blob, update);

	const late = makeClient(12);
	mapServer.clients[12] = late;
	npcSync.clientJoined(late);
	assert.deepEqual(getSubtypePackets(late, 2).at(-1).blob, update);

	delete mapServer.clients[10];
	npcSync.clientLeft(first);
	assert.equal(getSubtypePackets(second, 0).at(-1).blob.readUInt32LE(1), 11);
	assert.deepEqual(getSubtypePackets(second, 2).at(-1).blob, update);
});

test("clears retained NPC state when the last map client leaves", () => {
	const client = makeClient(12);
	const mapServer = { id: 9, clients: { 12: client } };
	const npcSync = new NpcSyncModule(mapServer);

	npcSync.clientJoined(client);
	npcSync.processPacket(client, makeSprite(1, "Npc"));
	delete mapServer.clients[12];
	npcSync.clientLeft(client);

	mapServer.clients[13] = makeClient(13);
	npcSync.clientJoined(mapServer.clients[13]);
	assert.equal(npcSync.states.size, 0);
	assert.equal(getSubtypePackets(mapServer.clients[13], 2).length, 0);
});

test("transfers control when the current controller relinquishes it", () => {
	const first = makeClient(20);
	const second = makeClient(21);
	const mapServer = { id: 5, clients: { 20: first, 21: second } };
	const npcSync = new NpcSyncModule(mapServer);
	npcSync.clientJoined(first);
	npcSync.clientJoined(second);

	npcSync.processPacket(first, Buffer.from([3]));

	assert.equal(npcSync.owner, second);
	assert.equal(getSubtypePackets(first, 0).at(-1).blob.readUInt32LE(1), 21);
	assert.equal(getSubtypePackets(second, 0).at(-1).blob.readUInt32LE(1), 21);
});

test("a map client can claim control again when no controller is assigned", () => {
	const client = makeClient(22);
	const mapServer = { id: 5, clients: { 22: client } };
	const npcSync = new NpcSyncModule(mapServer);
	npcSync.clientJoined(client);

	npcSync.processPacket(client, Buffer.from([3]));
	assert.equal(npcSync.owner, null);
	npcSync.processPacket(client, Buffer.from([4]));

	assert.equal(npcSync.owner, client);
	assert.equal(getSubtypePackets(client, 0).at(-1).blob.readUInt32LE(1), 22);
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

	mapServer.disconnectClient(client);
	assert.equal(gameServer.mapservers[17], undefined);
	assert.equal(gameServer.getMap(17).npcSync.states.size, 0);
});
