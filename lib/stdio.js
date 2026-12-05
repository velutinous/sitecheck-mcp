/**
 * The stdio transport: one JSON message per line in, one per line out.
 * Requests run side by side, so a slow scan never blocks a quick one.
 */
const MAX_LINE = 4 * 1024 * 1024;

/**
 * @param {{handle:(m:unknown)=>Promise<object|null>, parseError:()=>object}} server
 * @param {{input:import("node:stream").Readable, output:import("node:stream").Writable}} streams
 * @returns {Promise<void>} resolves when the input has closed and every reply has been written
 */
export function serve(server, { input, output }) {
  const pending = new Set();
  const send = (message) => {
    if (message) output.write(`${JSON.stringify(message)}\n`); // JSON.stringify never emits a raw newline
  };

  const receive = (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return send(server.parseError());
    }
    const work = server.handle(message).then(send, () => {});
    pending.add(work);
    work.finally(() => pending.delete(work));
  };

  return new Promise((resolve) => {
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let skipping = false; // inside a line that went over the limit

    input.on("data", (chunk) => {
      buffer += decoder.decode(chunk, { stream: true });
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (skipping) skipping = false;
        else receive(line);
      }
      if (buffer.length > MAX_LINE) {
        buffer = "";
        if (!skipping) send(server.parseError());
        skipping = true;
      }
    });

    input.on("end", async () => {
      if (buffer.trim() && !skipping) receive(buffer);
      await Promise.allSettled([...pending]); // closing stdin is the shutdown signal: finish what is running, then leave
      resolve();
    });
  });
}
