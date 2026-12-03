const test = require("node:test");
const assert = require("node:assert/strict");
const selectGamePage = require("../server/game-page");

test("selects the mobile page for common mobile browser user agents", () => {
	for (const userAgent of [
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
		"Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36",
		"Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1",
	]) {
		assert.equal(selectGamePage(userAgent), "mobile-game.html");
	}
});

test("uses the mobile client hint when the user agent is not informative", () => {
	assert.equal(selectGamePage("Desktop Browser", "?1"), "mobile-game.html");
});

test("keeps the desktop page for desktop and missing user agents", () => {
	assert.equal(selectGamePage("Mozilla/5.0 (X11; Linux x86_64) Chrome/120.0.0.0", "?0"), "game.html");
	assert.equal(selectGamePage(), "game.html");
});
