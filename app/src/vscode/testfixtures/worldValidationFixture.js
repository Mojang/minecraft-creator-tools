// Stand-in for worldValidationWorker.js in WorldValidationProcess.spec.ts. The "start" message's
// folderPath picks the behavior.
process.once("message", (start) => {
  switch (start.folderPath) {
    case "result":
      process.send({ type: "progress", message: "Scanning world" });
      process.send(
        {
          type: "result",
          items: [{ itemType: 1, generatorId: "WORLDDATA", message: "Unexpected command", projectItemPath: "/db" }],
        },
        () => process.disconnect()
      );
      break;

    case "hang":
      process.send({ type: "progress", message: String(process.pid) });
      setInterval(() => {}, 1000);
      break;

    case "crash":
      process.stderr.write("Something went wrong in the scan\n", () => process.exit(3));
      break;

    case "oom":
      // What V8 prints when the heap limit is reached: the message, then a native stack trace longer than the
      // stderr tail the host keeps for the failure message.
      process.stderr.write(
        "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n" +
          " 1: 0x100000000 node::OOMErrorHandler [node]\n".repeat(200),
        () => process.exit(134)
      );
      break;
  }
});
