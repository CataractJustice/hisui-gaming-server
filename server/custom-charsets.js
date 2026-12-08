const fs = require('fs');
const path = require('path');

const supportedExtensions = new Set(['.png', '.xyz']);

let cachedCustomCharacters = null;

function getCustomCharsets(directory) 
{
	if(cachedCustomCharacters) 
	{
		return cachedCustomCharacters;	
	}
	let entries;
	try 
	{
		entries = fs.readdirSync(directory, { withFileTypes: true });
	} catch (error) 
	{
		if (error.code === 'ENOENT') return {};
		throw error;
	}
	const list = {};
	for(const entry of entries) 
	{
		if (!entry.isFile()) continue;
		list[`${path.parse(entry.name).name.toLowerCase()}`]  = entry.name;
	}
	cachedCustomCharacters = list;
	return list;
}

module.exports = {
	getCustomCharsets,
};
