// Runs the combat simulation off the main thread and reports running totals, so the page can
// show an estimate straight away and sharpen it while the run continues.
import { CombatSim, expectedLoot } from "./sim.js";

let data = null;
let job = 0;

const CHUNK_HOURS = 5;

onmessage = (ev) => {
  const msg = ev.data;
  if (msg.type === "init") {
    data = msg.data;
    return;
  }
  if (msg.type === "run") {
    job = msg.id;
    run(msg.id, msg.setup, msg.hours);
  }
};

function run(id, setup, hours) {
  let sim;
  try {
    sim = new CombatSim(data, setup);
  } catch (err) {
    postMessage({ type: "error", id, message: String(err?.message ?? err) });
    return;
  }
  const hourTicks = 3600 * data.ticksPerSecond;
  let done = 0;
  const step = () => {
    if (id !== job) return; // a newer setup replaced this run
    const n = Math.min(CHUNK_HOURS, hours - done);
    let alive = true;
    try {
      alive = sim.run(n * hourTicks);
    } catch (err) {
      postMessage({ type: "error", id, message: String(err?.message ?? err) });
      return;
    }
    done += n;
    const finished = !alive || done >= hours;
    postMessage({ type: "result", id, hours: sim.tick / hourTicks, target: hours, finished, stalled: !alive, res: sim.res, loot: expectedLoot(data, sim), warnings: sim.warnings });
    // Yield between chunks so a "run" message for a new setup can get in.
    if (!finished) setTimeout(step, 0);
  };
  step();
}
