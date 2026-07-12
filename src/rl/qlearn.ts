// Tabular Q-learning. The harvester's decision problem is tiny (a handful of
// states x 3 macro actions), so a table is the honest tool — no network, no
// framework, and the learned policy is directly readable.
export class QLearner {
  readonly numStates: number;
  readonly numActions: number;
  q: Float64Array;
  alpha: number;
  gamma: number;

  constructor(numStates: number, numActions: number, alpha = 0.2, gamma = 0.98,
              optimism = 10) {
    this.numStates = numStates;
    this.numActions = numActions;
    // Optimistic init: untried (state, action) pairs look valuable, so the
    // greedy policy keeps probing them until experience talks it out of it.
    // Without this, rarely-visited states (e.g. "full while sinks are full")
    // deadlock at ~0 and the actions leading TO them never get picked.
    this.q = new Float64Array(numStates * numActions).fill(optimism);
    this.alpha = alpha;
    this.gamma = gamma;
  }

  valuesFor(state: number): number[] {
    const base = state * this.numActions;
    return Array.from(this.q.slice(base, base + this.numActions));
  }

  best(state: number): number {
    const vals = this.valuesFor(state);
    let bestA = 0;
    for (let a = 1; a < vals.length; a++) if (vals[a] > vals[bestA]) bestA = a;
    return bestA;
  }

  choose(state: number, epsilon: number): number {
    if (Math.random() < epsilon) return Math.floor(Math.random() * this.numActions);
    return this.best(state);
  }

  // Semi-MDP update: `reward` is the within-option discounted return and
  // `gammaPow` is gamma^k for the option's k ticks (defaults reduce to the
  // classic one-step rule).
  update(s: number, a: number, reward: number, s2: number, done: boolean, gammaPow = this.gamma) {
    const idx = s * this.numActions + a;
    const target = done ? reward : reward + gammaPow * Math.max(...this.valuesFor(s2));
    this.q[idx] += this.alpha * (target - this.q[idx]);
  }

  toJSON() {
    return {
      numStates: this.numStates,
      numActions: this.numActions,
      alpha: this.alpha,
      gamma: this.gamma,
      q: Array.from(this.q),
    };
  }

  static fromJSON(data: ReturnType<QLearner["toJSON"]>): QLearner {
    const l = new QLearner(data.numStates, data.numActions, data.alpha, data.gamma);
    l.q = Float64Array.from(data.q);
    return l;
  }
}
