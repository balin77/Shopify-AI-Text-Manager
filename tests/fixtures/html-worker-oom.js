// A worker that runs out of memory when asked to, and answers otherwise.
import { parentPort } from "node:worker_threads";

parentPort.on("message", ({ id, input }) => {
  if (input === "hog") {
    const hog = [];
    for (;;) hog.push(new Array(1000).fill(hog.length));
  }
  parentPort.postMessage({ id, ok: true, result: { title: input } });
});
parentPort.postMessage({ ready: true });
