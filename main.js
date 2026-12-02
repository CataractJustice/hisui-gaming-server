const MainServer = require("./server/mainserver");
const ConsoleCommands = require('./consolecommands');
const conf = require("./conf/conf");
const LogHelper = require("./loghelper");

LogHelper.npcVerbose = process.argv.includes("--npc-verbose");

function main() {
	if (LogHelper.npcVerbose) {
		LogHelper.log("NPC sync verbose packet logging enabled");
	}
	new MainServer(conf.server);
	new ConsoleCommands();
}

main();