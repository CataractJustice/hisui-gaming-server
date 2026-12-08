const MOBILE_USER_AGENT =
	/android|iphone|ipad|ipod|mobile|blackberry|iemobile|opera mini|webos|windows phone|kindle|silk|tablet/i;

function selectGamePage(userAgent, mobileHint) {
	if (mobileHint === "?1" || MOBILE_USER_AGENT.test(userAgent || "")) {
		return "mobile-game.html";
	}
	return "game.html";
}

module.exports = selectGamePage;
