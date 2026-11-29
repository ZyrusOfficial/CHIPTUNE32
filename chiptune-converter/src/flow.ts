// Choosing the notes: the best set of notes with at most K sounding at any moment.
//
// This is the "maximum-weight K-colourable subgraph of an interval graph" problem. A set of time intervals can be played
// on K buzzers exactly when no moment has more than K of them overlapping, and the best such set can be found exactly
// with a minimum-cost flow (Arkin and Silverberg, 1987): send K units of flow along the timeline; each note is a shortcut
// edge that earns its weight; the notes whose edges carry flow are the chosen ones.

export interface Interval {
  start: number; // ms
  end: number; // ms, > start
  weight: number;
}

export function selectBest(items: Interval[], k: number): boolean[] {
  const n = items.length;
  const chosen = new Array<boolean>(n).fill(false);
  if (n === 0 || k <= 0) return chosen;

  const times = Array.from(new Set(items.flatMap((i) => [i.start, i.end]))).sort((a, b) => a - b);
  const idx = new Map<number, number>();
  times.forEach((t, i) => idx.set(t, i));
  const V = times.length;

  const to: number[] = [];
  const cap: number[] = [];
  const cost: number[] = [];
  const head = new Array<number>(V).fill(-1);
  const nxt: number[] = [];
  const addEdge = (u: number, v: number, c: number, w: number): number => {
    const e = to.length;
    to.push(v); cap.push(c); cost.push(w); nxt.push(head[u]); head[u] = e;
    to.push(u); cap.push(0); cost.push(-w); nxt.push(head[v]); head[v] = e + 1;
    return e;
  };
  for (let i = 0; i + 1 < V; i++) addEdge(i, i + 1, k, 0);
  const itemEdge: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const w = Math.round(items[i].weight * 100);
    itemEdge[i] = addEdge(idx.get(items[i].start)!, idx.get(items[i].end)!, 1, -w);
  }

  const S = 0;
  const T = V - 1;
  // Potentials (Johnson): every edge points forward in time, so shortest paths from the start come from one pass in time order.
  const h = new Float64Array(V).fill(Infinity);
  h[S] = 0;
  for (let u = 0; u < V; u++) {
    if (h[u] === Infinity) continue;
    for (let e = head[u]; e !== -1; e = nxt[e]) if (cap[e] > 0 && h[u] + cost[e] < h[to[e]]) h[to[e]] = h[u] + cost[e];
  }

  // small binary heap of (distance, node)
  let hd: number[] = [];
  let hn: number[] = [];
  const push = (d: number, v: number) => {
    let i = hd.length;
    hd.push(d);
    hn.push(v);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (hd[p] <= d) break;
      hd[i] = hd[p]; hn[i] = hn[p]; i = p;
    }
    hd[i] = d; hn[i] = v;
  };
  const pop = (): [number, number] => {
    const rd = hd[0];
    const rn = hn[0];
    const ld = hd.pop()!;
    const ln = hn.pop()!;
    const m = hd.length;
    if (m > 0) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= m) break;
        if (c + 1 < m && hd[c + 1] < hd[c]) c++;
        if (hd[c] >= ld) break;
        hd[i] = hd[c]; hn[i] = hn[c]; i = c;
      }
      hd[i] = ld; hn[i] = ln;
    }
    return [rd, rn];
  };

  let flow = 0;
  const dist = new Float64Array(V);
  const pe = new Int32Array(V);
  while (flow < k) {
    dist.fill(Infinity);
    pe.fill(-1);
    dist[S] = 0;
    hd = [];
    hn = [];
    push(0, S);
    while (hd.length) {
      const [d, u] = pop();
      if (d > dist[u]) continue;
      for (let e = head[u]; e !== -1; e = nxt[e]) {
        if (cap[e] <= 0) continue;
        const v = to[e];
        if (h[v] === Infinity) continue;
        const nd = d + cost[e] + h[u] - h[v];
        if (nd < dist[v]) {
          dist[v] = nd;
          pe[v] = e;
          push(nd, v);
        }
      }
    }
    if (dist[T] === Infinity) break;
    for (let v = 0; v < V; v++) if (dist[v] < Infinity) h[v] += dist[v];
    let f = k - flow;
    for (let v = T; v !== S; v = to[pe[v] ^ 1]) f = Math.min(f, cap[pe[v]]);
    for (let v = T; v !== S; v = to[pe[v] ^ 1]) {
      cap[pe[v]] -= f;
      cap[pe[v] ^ 1] += f;
    }
    flow += f;
  }
  for (let i = 0; i < n; i++) chosen[i] = cap[itemEdge[i]] === 0;
  return chosen;
}
