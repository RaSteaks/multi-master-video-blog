// A laboratory card's size on wide screens, shared by the CMS schema, API and web.
// The 自由网格 layout is a 12-column grid whose rows are as tall as a column is wide;
// a card spans whole cells, so every edge lands on a grid line. Absent values mean
// the initial size, half the width and five rows, which matches the old two columns.
const CARD_COLUMNS = Object.freeze({ min: 3, max: 12, initial: 6 });
const CARD_ROWS = Object.freeze({ min: 4, max: 10, initial: 5 });

function isCardSpan(value, range) {
  return Number.isSafeInteger(value) && value >= range.min && value <= range.max;
}

module.exports = { CARD_COLUMNS, CARD_ROWS, isCardSpan };
