export const CONTEXT_WINDOW_PRESETS: readonly number[] = [128_000, 200_000, 256_000, 272_000, 300_000, 400_000, 500_000];

// [喵喵喵]: 输出上限使用十进制，不能把 64k 转成会超出上游上限的 65536。
export const MAX_TOKENS_PRESETS: readonly number[] = [16_000, 32_000, 64_000, 128_000];

export function cycleNumericPreset(current: number, presets: readonly number[], direction: "left" | "right"): number {
	if (direction === "left") {
		for (let i = presets.length - 1; i >= 0; i--) if (presets[i]! < current) return presets[i]!;
	} else {
		for (const preset of presets) if (preset > current) return preset;
	}
	return current;
}

export function parsePositiveIntegerWithUnit(rawInput: string): number | undefined {
	const match = /^([0-9]+(?:\.[0-9]+)?)\s*([km])?$/i.exec(rawInput.trim());
	if (!match) return undefined;
	const number = Number.parseFloat(match[1]!);
	if (!Number.isFinite(number) || number <= 0) return undefined;
	const unit = match[2]?.toLowerCase();
	// [喵喵喵]: 沿用输入约定，无单位且小于 1000 的值按 K 解释。
	const value = Math.round(number * (unit === "m" ? 1_000_000 : unit === "k" || number < 1000 ? 1_000 : 1));
	return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
