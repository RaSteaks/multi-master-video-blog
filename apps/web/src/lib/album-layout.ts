/**
 * Equal-area rows for the album grid: where to break, and how wide each photo is.
 *
 * Every photo aims for the same area, a square `target` tall, so its ideal row height
 * is `target / sqrt(ratio)`: a 2:3 portrait wants a row 1.5× as tall as a 3:2 landscape,
 * and the two end up the same size instead of the portrait shrinking to a sliver.
 * Rows still share one height and fill the width, so the photos keep their shape and
 * source order. Every break is chosen at once, minimising each photo's squared log
 * distance from its ideal (20% too small costs what 20% too large does), so rows tend
 * to break where the orientation changes.
 *
 * A panorama (2.4:1 or wider) always takes a row of its own at the full width, and no
 * photo is narrower than half the target when it shares a row, so a portrait that would
 * be squeezed in beside a landscape gets a row to itself instead.
 *
 * Returns two numbers per photo: its width, and the space left after it when it
 * ends a row (-1 otherwise). The trailing space keeps a short row left aligned and
 * stops the next photo from wrapping up into it.
 *
 * Self-contained ES5 on purpose: `albumLayoutScript` inlines this function's source
 * so the server-rendered page is arranged before its first paint.
 */
export function justifyRows(ratios: number[], width: number, gap: number, target: number, max: number) {
  var count = ratios.length;
  var best = [0];
  var from = [0];
  var i: number, j: number, k: number, sum: number, logs: number, squares: number, size: number, wide: boolean, narrow: number;
  var height: number, shown: number, x: number, cost: number, total: number;
  for (i = 1; i <= count; i++) {
    best[i] = Infinity;
    from[i] = i - 1;
    sum = logs = squares = 0;
    wide = false;
    narrow = Infinity;
    for (j = i - 1; j >= 0; j--) {
      size = i - j;
      // A panorama is never shared: once a row holds one, any longer row does too.
      if (ratios[j] >= 2.4) wide = true;
      if (size > 1 && wide) break;
      sum += ratios[j];
      narrow = Math.min(narrow, ratios[j]);
      x = Math.log(ratios[j]) / 2;
      logs += x;
      squares += x * x;
      height = (width - gap * (size - 1)) / sum;
      // Longer rows only get shorter. A single photo always forms a row.
      if (size > 1 && (height < target * 0.4 || narrow * Math.min(height, max) < target / 2)) break;
      // The final row stops at its photos' ideal instead of stretching to fill.
      shown = Math.min(height, i === count && !wide ? target * Math.exp(-logs / size) : max);
      // Σ (ln(shown / ideal))², with ideal = target / sqrt(ratio), from running sums.
      x = Math.log(shown / target);
      cost = wide ? 0 : size * x * x + 2 * x * logs + squares;
      // A row that cannot fill the width below the ceiling leaves a ragged edge.
      if (i < count && !wide && height > max) cost += 4 * (height / max - 1) + 1;
      total = best[j] + cost;
      if (total < best[i]) {
        best[i] = total;
        from[i] = j;
      }
    }
  }
  var placed: number[] = [];
  var used: number, itemWidth: number;
  for (i = count; i > 0; i = j) {
    j = from[i];
    size = i - j;
    sum = logs = 0;
    for (k = j; k < i; k++) {
      sum += ratios[k];
      logs += Math.log(ratios[k]) / 2;
    }
    wide = size === 1 && ratios[j] >= 2.4;
    height = (width - gap * (size - 1)) / sum;
    height = Math.min(height, i === count && !wide ? target * Math.exp(-logs / size) : max);
    used = gap * (size - 1);
    for (k = j; k < i; k++) {
      // Rounded down so a row can never outgrow the list and wrap.
      itemWidth = Math.floor(ratios[k] * height * 10) / 10;
      used += itemWidth;
      placed[k * 2] = itemWidth;
      placed[k * 2 + 1] = -1;
    }
    placed[i * 2 - 1] = Math.max(0, Math.floor((width - 0.5 - used) * 10) / 10);
  }
  return placed;
}

export type AlbumGridMetrics = { width: number; gap: number; target: number; max: number };

/**
 * No row is taller than this share of the window, so every photo can be seen whole.
 * `albumLayoutScript` repeats the same formula.
 */
export function viewportRowCeiling(max: number, viewportHeight: number) {
  return Math.min(max, Math.max(160, Math.floor(viewportHeight * 0.8)));
}

/** The list's own CSS decides the numbers; null while it is not a wrapping row layout. */
export function readAlbumGridMetrics(list: HTMLElement): AlbumGridMetrics | null {
  const style = getComputedStyle(list);
  const width = list.getBoundingClientRect().width;
  const target = parseFloat(style.getPropertyValue("--album-row-target"));
  const max = parseFloat(style.getPropertyValue("--album-row-max"));
  if (style.display !== "flex" || !width || !target || !max) return null;
  return { width, gap: parseFloat(style.columnGap) || 0, target, max: viewportRowCeiling(max, window.innerHeight) };
}

/**
 * Arranges the server-rendered list that precedes the script, before React hydrates.
 * A streamed page is parsed inside a hidden container, so it waits for a width.
 */
export const albumLayoutScript = `(function(){var l=document.currentScript.previousElementSibling,n=0,f=${justifyRows.toString()};
function go(){if(!l||l.hasAttribute("data-arranged"))return;var w=l.getBoundingClientRect().width;
if(!w){if(n++<900)requestAnimationFrame(go);return}
var s=getComputedStyle(l),t=parseFloat(s.getPropertyValue("--album-row-target")),m=parseFloat(s.getPropertyValue("--album-row-max"));
if(s.display!=="flex"||!t||!m)return;
m=Math.min(m,Math.max(160,Math.floor(innerHeight*.8)));
var c=l.children,r=[],i;for(i=0;i<c.length;i++)r.push(parseFloat(c[i].style.getPropertyValue("--album-photo-ratio"))||.8);
var p=f(r,w,parseFloat(s.columnGap)||0,t,m);
for(i=0;i<c.length;i++){c[i].style.setProperty("--album-photo-grow","0");c[i].style.setProperty("--album-photo-width",p[i*2]+"px");
c[i].style.setProperty("--album-photo-end",(p[i*2+1]<0?0:p[i*2+1])+"px")}}
go()})()`;
