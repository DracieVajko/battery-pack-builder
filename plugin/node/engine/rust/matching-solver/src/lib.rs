//! Cell-matching search for the battery pack builder, in Rust.
//!
//! Zero dependencies. Compiled to `wasm32-unknown-unknown` and loaded by
//! `matching-wasm.cjs`; `matching.cjs` keeps its JavaScript search as the
//! fallback, so the plugin works on a machine without Rust.
//!
//! The algorithm is deliberately the same as the JavaScript one: the cost of a
//! complete assignment is recomputed in full for every candidate swap, the best
//! swap is applied, and the round repeats until nothing improves. An earlier
//! incremental version went stale and silently stopped finding improvements;
//! this port must not reintroduce that class of bug by caching partial sums.
//!
//! ABI, all f64 in linear memory (see matching-wasm.cjs):
//!   input   [n, s, p, rounds, w0..w3, (capacity, ir) * n, slots (s*p)]
//!   output  [status, swaps, slots (s*p)]

const MAX_N: usize = 2048;
const MAX_IO: usize = MAX_N * 3 + 16;

static mut INPUT: [f64; MAX_IO] = [0.0; MAX_IO];
static mut OUTPUT: [f64; MAX_IO] = [0.0; MAX_IO];

#[no_mangle]
pub extern "C" fn input_ptr() -> *mut f64 {
    std::ptr::addr_of_mut!(INPUT) as *mut f64
}

#[no_mangle]
pub extern "C" fn output_ptr() -> *mut f64 {
    std::ptr::addr_of_mut!(OUTPUT) as *mut f64
}

/// Cost of a complete assignment. Mirrors `costOf` in matching.cjs exactly:
/// no accumulated state, nothing carried between calls.
fn cost(
    slots: &[usize],
    s: usize,
    p: usize,
    cap: &[f64],
    ir: &[f64],
    w: &[f64; 4],
    caps: &mut [f64],
    irs: &mut [f64],
) -> f64 {
    let mut cap_total = 0.0;
    let mut ir_total = 0.0;
    for g in 0..s {
        let mut c = 0.0;
        let mut inv = 0.0;
        for i in 0..p {
            let k = slots[g * p + i];
            c += cap[k];
            inv += 1.0 / ir[k];
        }
        caps[g] = c;
        irs[g] = if inv > 0.0 { 1.0 / inv } else { 0.0 };
        cap_total += c;
        ir_total += irs[g];
    }
    let cap_mean = cap_total / (s as f64);
    let ir_mean = ir_total / (s as f64);
    let mut cap_worst = 0.0;
    let mut ir_worst = 0.0;
    for g in 0..s {
        let dc = (caps[g] - cap_mean).abs() / cap_mean;
        if dc > cap_worst {
            cap_worst = dc;
        }
        let di = (irs[g] - ir_mean).abs() / ir_mean;
        if di > ir_worst {
            ir_worst = di;
        }
    }
    let mut within_cap = 0.0;
    let mut within_ir = 0.0;
    if p >= 2 {
        for g in 0..s {
            let mut cmin = f64::INFINITY;
            let mut cmax = f64::NEG_INFINITY;
            let mut imin = f64::INFINITY;
            let mut imax = f64::NEG_INFINITY;
            let mut csum = 0.0;
            let mut isum = 0.0;
            for i in 0..p {
                let k = slots[g * p + i];
                let c = cap[k];
                let r = ir[k];
                if c < cmin {
                    cmin = c;
                }
                if c > cmax {
                    cmax = c;
                }
                if r < imin {
                    imin = r;
                }
                if r > imax {
                    imax = r;
                }
                csum += c;
                isum += r;
            }
            let cm = csum / (p as f64);
            let im = isum / (p as f64);
            let sc = if cm != 0.0 { (cmax - cmin) / cm } else { 0.0 };
            let si = if im != 0.0 { (imax - imin) / im } else { 0.0 };
            if sc > within_cap {
                within_cap = sc;
            }
            if si > within_ir {
                within_ir = si;
            }
        }
    }
    w[0] * cap_worst + w[1] * ir_worst + w[2] * within_cap + w[3] * within_ir
}

/// Best-improvement swap search. Returns the number of applied swaps.
#[allow(clippy::too_many_arguments)]
fn improve(
    slots: &mut [usize],
    s: usize,
    p: usize,
    cap: &[f64],
    ir: &[f64],
    w: &[f64; 4],
    rounds: usize,
    caps: &mut [f64],
    irs: &mut [f64],
) -> usize {
    let mut best = cost(slots, s, p, cap, ir, w, caps, irs);
    let mut swaps = 0usize;
    for _ in 0..rounds {
        let mut pick: Option<(usize, usize)> = None;
        // Relative tolerance: an equal arrangement summed in a different order
        // differs in the last bits, and without it the search chases noise.
        let mut pick_score = best - 1e-9 * (best.abs() + 1e-12);
        for a in 0..s {
            for b in (a + 1)..s {
                for i in 0..p {
                    for j in 0..p {
                        let ia = a * p + i;
                        let ib = b * p + j;
                        slots.swap(ia, ib);
                        let ev = cost(slots, s, p, cap, ir, w, caps, irs);
                        slots.swap(ia, ib);
                        if ev < pick_score {
                            pick_score = ev;
                            pick = Some((ia, ib));
                        }
                    }
                }
            }
        }
        match pick {
            None => break,
            Some((ia, ib)) => {
                slots.swap(ia, ib);
                best = cost(slots, s, p, cap, ir, w, caps, irs);
                swaps += 1;
            }
        }
    }
    swaps
}

fn solve_inner() -> i32 {
    let input: &[f64] = unsafe { std::slice::from_raw_parts(input_ptr() as *const f64, MAX_IO) };
    let output: &mut [f64] = unsafe { std::slice::from_raw_parts_mut(output_ptr(), MAX_IO) };

    let n = input[0] as usize;
    let s = input[1] as usize;
    let p = input[2] as usize;
    let rounds = input[3] as usize;
    let w = [input[4], input[5], input[6], input[7]];

    if n == 0 || s == 0 || p == 0 || s * p != n || n > MAX_N {
        output[0] = 0.0;
        return 0;
    }

    let mut cap = vec![0.0f64; n];
    let mut ir = vec![0.0f64; n];
    for k in 0..n {
        cap[k] = input[8 + 2 * k];
        ir[k] = input[8 + 2 * k + 1];
        if !(cap[k] > 0.0) || !(ir[k] > 0.0) {
            output[0] = 0.0;
            return 0;
        }
    }
    let mut slots = vec![0usize; n];
    for k in 0..n {
        let idx = input[8 + 2 * n + k];
        if !(0.0..(n as f64)).contains(&idx) {
            output[0] = 0.0;
            return 0;
        }
        slots[k] = idx as usize;
    }
    // The assignment must be a permutation: every cell exactly once.
    let mut seen = vec![false; n];
    for &k in slots.iter() {
        if seen[k] {
            output[0] = 0.0;
            return 0;
        }
        seen[k] = true;
    }

    let mut caps = vec![0.0f64; s];
    let mut irs = vec![0.0f64; s];
    let swaps = improve(&mut slots, s, p, &cap, &ir, &w, rounds, &mut caps, &mut irs);

    output[0] = 1.0;
    output[1] = swaps as f64;
    for k in 0..n {
        output[2 + k] = slots[k] as f64;
    }
    1
}

#[no_mangle]
pub extern "C" fn solve() -> i32 {
    solve_inner()
}
