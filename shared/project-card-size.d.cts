export type CardSpanRange = Readonly<{ min: number; max: number; initial: number }>;
export const CARD_COLUMNS: CardSpanRange;
export const CARD_ROWS: CardSpanRange;
export function isCardSpan(value: unknown, range: CardSpanRange): value is number;
