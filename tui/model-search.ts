const EXACT_MATCH_SCORE = 50_000;
const PREFIX_MATCH_SCORE = 40_000;
const SEGMENT_PREFIX_MATCH_SCORE = 30_000;
const SUBSTRING_MATCH_SCORE = 20_000;
const FUZZY_MATCH_SCORE = 10_000;

function splitSearchTokens(text: string): string[] {
	return text.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

function getFuzzySpan(modelId: string, token: string): number | undefined {
	let searchStart = 0;
	let firstMatchIndex = -1;
	let lastMatchIndex = -1;
	for (const character of token) {
		const matchIndex = modelId.indexOf(character, searchStart);
		if (matchIndex < 0) return undefined;
		if (firstMatchIndex < 0) firstMatchIndex = matchIndex;
		lastMatchIndex = matchIndex;
		searchStart = matchIndex + character.length;
	}
	return lastMatchIndex - firstMatchIndex + 1;
}

function rankToken(modelId: string, token: string): number | undefined {
	if (modelId === token) return EXACT_MATCH_SCORE;
	if (modelId.startsWith(token)) return PREFIX_MATCH_SCORE - modelId.length;
	const segment = modelId.split(/[\s/:._-]+/).filter(Boolean).findIndex((part) => part.startsWith(token));
	if (segment >= 0) return SEGMENT_PREFIX_MATCH_SCORE - segment * 100 - modelId.length;
	const substring = modelId.indexOf(token);
	if (substring >= 0) return SUBSTRING_MATCH_SCORE - substring * 100 - modelId.length;
	const span = getFuzzySpan(modelId, token);
	return span === undefined ? undefined : FUZZY_MATCH_SCORE - span * 10 - modelId.length;
}

export function sortModelIdsForSearch(modelIds: string[], searchText: string): string[] {
	const tokens = splitSearchTokens(searchText);
	if (!tokens.length) return [...modelIds].sort((a, b) => a.localeCompare(b));
	const ranked: { id: string; score: number }[] = [];
	for (const id of modelIds) {
		const scores = tokens.map((token) => rankToken(id.toLowerCase(), token));
		if (scores.every((score) => score !== undefined)) ranked.push({ id, score: scores.reduce((sum, score) => sum + score, 0) - id.length });
	}
	return ranked.sort((a, b) => b.score - a.score || a.id.length - b.id.length || a.id.localeCompare(b.id)).map((item) => item.id);
}
