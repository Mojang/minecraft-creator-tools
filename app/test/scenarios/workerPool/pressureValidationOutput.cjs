const { isMainThread, parentPort } = require("node:worker_threads");

// Exercise the real TaskWorker's final output/result race, not a replacement validation task.
if (!isMainThread && parentPort) {
  const postMessage = parentPort.postMessage.bind(parentPort);
  parentPort.postMessage = (result, ...args) => {
    if (result?.type === "task-result" && result.success === true) {
      for (let index = 0; index < 256; index++) {
        process.stderr.write(`worker-output-tail:${index}:${"x".repeat(4096)}\n`);
      }
    }
    return postMessage(result, ...args);
  };
}
