import { accentColors, type FlatEventRecord } from '@atmo-dev/kit/events-data';

export function coverAccent(event: Pick<FlatEventRecord, 'theme'>) {
	const accent = event.theme?.accentColor;
	return accentColors.find((color) => color === accent);
}
