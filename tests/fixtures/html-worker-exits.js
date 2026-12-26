// A worker that dies on its first job (html-worker.server.test.ts).
import { parentPort } from "node:worker_threads";

parentPort.on("message", () => process.exit(3));
parentPort.postMessage({ ready: true });
