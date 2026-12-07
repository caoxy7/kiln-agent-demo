export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  let ended = false;
  try {
    while (!ended) {
      const read = await reader.read();
      ended = read.done;
      buffer += decoder.decode(read.value, { stream: !ended });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      if (ended && buffer) lines.push(buffer);
      for (const raw of lines) {
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (!line && data.length) {
          const event = data.join("\n");
          data = [];
          yield event;
        } else if (line.startsWith("data:")) {
          const value = line.slice(5);
          data.push(value.startsWith(" ") ? value.slice(1) : value);
        }
      }
    }
    if (data.length) yield data.join("\n");
  } finally {
    if (!ended) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
